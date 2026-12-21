import { z } from 'zod';
import { HttpError } from '../../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { assertTenantAccess, audit, notFound, parseOr400 } from '../../services/util.js';
import { hostNameProblem, normalizeHostName } from '../fetch/index.js';
import { MAX_EXTRA_HOST_INTERVAL_MS, MIN_EXTRA_HOST_INTERVAL_MS } from '../fetch/source.js';

/*
 * The per-source sync rules (inventory_sources.sync_rules). Every rule has a documented default; a source stores the
 * full merged object once staff change any rule, and '{}' means "all defaults". The rule values a decision used are
 * written into vehicle_changes.reason, so a change row always says which rule produced it.
 */

export interface SyncRules {
  /** A vehicle not seen in this many complete runs in a row (and for missingHoursForGone) is GONE: marked SOLD. */
  missingRunsForGone: number;
  /** ...and it must have been missing for at least this many hours, so a burst of runs cannot take a car offline. */
  missingHoursForGone: number;
  /** A detail page that explicitly says SOLD (schema.org SoldOut) makes the vehicle GONE at once. */
  goneOnExplicitSold: boolean;
  /**
   * A complete run that sees fewer than this percentage of the vehicles present before (or none at all) is a suspect
   * run: PARTIAL with MASS_DISAPPEARANCE_HOLD, and nothing is marked missing.
   */
  minSeenPercent: number;
  /** Hosts besides the site's own that photos may be fetched from (an image CDN). '*.example.com' covers subdomains. */
  photoHosts: string[];
  /** The source is stale once its last success is older than this many refresh intervals. */
  staleAfterIntervals: number;
  /**
   * The removal cap of one run: a run that would newly make more vehicles GONE (pages that say sold, plus vehicles
   * missing long enough) than max(maxRemovalsPerRun, maxRemovalPercent % of the vehicles PRESENT before the run)
   * removes none of them and ends PARTIAL with MASS_REMOVAL_HOLD. The hold repeats until the website's reading or
   * the rule changes.
   */
  maxRemovalsPerRun: number;
  maxRemovalPercent: number;
  /**
   * The most photo downloads one run makes; 0 means no limit. A run stores every vehicle's facts first and fetches
   * photos afterwards; once this budget is used up, the remaining vehicles keep the photos they have (PHOTOS_DEFERRED)
   * and a later run fetches theirs.
   */
  photoFetchesPerRun: number;
  /**
   * The shortest pause, in milliseconds, between two requests to one of the photoHosts (an image CDN serves files and
   * can be read faster than the dealership's own website). The dealership's own host always keeps the fetcher's
   * normal pause, also for photos stored there, and a Crawl-delay or Retry-After from the photo host wins when longer.
   */
  photoHostIntervalMs: number;
  /**
   * A new vehicle the website lists without a mileage is imported with no mileage (never a made-up one). false: the
   * listing planner holds it (MILEAGE_MISSING) until staff enter a mileage. true: it may be listed, and the listing
   * says 0 miles, as the posting form needs a number for a new vehicle.
   */
  listNewWithoutMileage: boolean;
}

export const SYNC_RULE_DEFAULTS: Readonly<SyncRules> = Object.freeze({
  missingRunsForGone: 2,
  missingHoursForGone: 24,
  goneOnExplicitSold: true,
  minSeenPercent: 50,
  photoHosts: [],
  staleAfterIntervals: 2,
  maxRemovalsPerRun: 5,
  maxRemovalPercent: 10,
  photoFetchesPerRun: 1500,
  photoHostIntervalMs: 500,
  listNewWithoutMileage: false,
});

const photoHost = z
  .string()
  .max(253)
  .refine((raw) => {
    const host = normalizeHostName(raw.trim());
    if (host === null) return false;
    return hostNameProblem(host.startsWith('*.') ? host.slice(2) : host) === null;
  }, 'a host name such as images.example.com or *.example.com')
  .transform((raw) => normalizeHostName(raw.trim())!);

const RULE_SCHEMAS = {
  missingRunsForGone: z.number().int().min(1).max(100),
  missingHoursForGone: z.number().min(0).max(2160),
  goneOnExplicitSold: z.boolean(),
  minSeenPercent: z.number().min(0).max(100),
  photoHosts: z.array(photoHost).max(10),
  staleAfterIntervals: z.number().int().min(1).max(20),
  maxRemovalsPerRun: z.number().int().min(0).max(100_000),
  maxRemovalPercent: z.number().min(0).max(100),
  photoFetchesPerRun: z.number().int().min(0).max(1_000_000),
  photoHostIntervalMs: z.number().int().min(MIN_EXTRA_HOST_INTERVAL_MS).max(MAX_EXTRA_HOST_INTERVAL_MS),
  listNewWithoutMileage: z.boolean(),
} satisfies Record<keyof SyncRules, z.ZodTypeAny>;

/** A change to some rules. Strict: an unknown rule name is an error, not ignored. */
export const SyncRulesPatchSchema = z
  .object({
    missingRunsForGone: RULE_SCHEMAS.missingRunsForGone.optional(),
    missingHoursForGone: RULE_SCHEMAS.missingHoursForGone.optional(),
    goneOnExplicitSold: RULE_SCHEMAS.goneOnExplicitSold.optional(),
    minSeenPercent: RULE_SCHEMAS.minSeenPercent.optional(),
    photoHosts: RULE_SCHEMAS.photoHosts.optional(),
    staleAfterIntervals: RULE_SCHEMAS.staleAfterIntervals.optional(),
    maxRemovalsPerRun: RULE_SCHEMAS.maxRemovalsPerRun.optional(),
    maxRemovalPercent: RULE_SCHEMAS.maxRemovalPercent.optional(),
    photoFetchesPerRun: RULE_SCHEMAS.photoFetchesPerRun.optional(),
    photoHostIntervalMs: RULE_SCHEMAS.photoHostIntervalMs.optional(),
    listNewWithoutMileage: RULE_SCHEMAS.listNewWithoutMileage.optional(),
  })
  .strict();

/** The rules in force for a stored value: each valid stored rule over the defaults. Never throws. */
export function syncRulesOf(stored: unknown): SyncRules {
  const raw = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const rules: SyncRules = { ...SYNC_RULE_DEFAULTS, photoHosts: [...SYNC_RULE_DEFAULTS.photoHosts] };
  for (const key of Object.keys(RULE_SCHEMAS) as (keyof SyncRules)[]) {
    const parsed = RULE_SCHEMAS[key].safeParse(raw[key]);
    if (parsed.success) (rules as unknown as Record<string, unknown>)[key] = parsed.data;
  }
  return rules;
}

function requireAdmin(staff: StaffPrincipal): void {
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
}

async function lockSource(tx: Db, staff: StaffPrincipal, sourceId: string): Promise<Row> {
  const source = await tx.one('SELECT * FROM inventory_sources WHERE source_id = $1 FOR UPDATE', [sourceId]);
  if (!source) throw notFound();
  assertTenantAccess(staff, source['tenant_id']);
  return source;
}

/**
 * Changes some of a source's sync rules (admins only; another tenant's source is 404). The stored value becomes the
 * full merged rule set, so what a later run uses is visible in the row.
 */
export async function setSourceSyncRules(cloud: Cloud, staff: StaffPrincipal, sourceId: string, raw: unknown): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const source = await lockSource(tx, staff, sourceId);
    requireAdmin(staff);
    const patch = parseOr400(SyncRulesPatchSchema, raw);
    const before = syncRulesOf(source['sync_rules']);
    const after: SyncRules = { ...before };
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) (after as unknown as Record<string, unknown>)[key] = value;
    const updated = await tx.one('UPDATE inventory_sources SET sync_rules = $2::jsonb, updated_at = now() WHERE source_id = $1 RETURNING *', [
      sourceId,
      JSON.stringify(after),
    ]);
    await audit(tx, {
      tenantId: source['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'INVENTORY_SYNC_RULES_CHANGED',
      target: sourceId,
      data: { old: before, new: after },
    });
    return updated!;
  });
}
