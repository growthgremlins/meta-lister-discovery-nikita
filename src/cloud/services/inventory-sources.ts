import { z } from 'zod';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { isUniqueViolation, type Db, type Row } from '../db/db.js';
import { inventoryAddressProblem, normalizeInventoryBaseUrl, type AddressCheckOptions } from '../inventory/address.js';
import { isAvailableSourceKind, SOURCE_KINDS, type AvailableSourceKind } from '../inventory/model.js';
import { checkSourceConfig } from '../inventory/source-config.js';
import { assertTenantAccess, audit, notFound, parseOr400 } from './util.js';

/*
 * Inventory sources: where a dealership's inventory is read from (decision D24: its own website first). This module
 * only stores and manages sources and shows what runs recorded. It fetches nothing; the sync task does that.
 *
 * Rules:
 * - Every source carries a recorded authorization: who at the dealership allowed us to read it, and the staff member
 *   who logged it. Without one there is no source, and a disabled source needs a new one to come back.
 * - Tenant admins (and platform admins) create, change, resume and disable sources. Any staff member of the tenant may
 *   pause one, because stopping is always safe.
 * - Another tenant's source does not exist for the caller (404), and lists only show the caller's tenant.
 * - Every change is audited in the same transaction, with the old and new values.
 */

const MAX_LIST = 500;
const DEFAULT_LIST = 100;

const note = z.string().trim().min(1, 'record who authorized reading this source').max(1000);
const refreshMinutes = z.number().int().min(60, 'at least 60 minutes').max(10_080, 'at most one week');

/** Who makes the requests to the dealership website: the cloud's own fetcher, or the dealership's box. */
export const COLLECTORS = ['CLOUD', 'BOX'] as const;
export type Collector = (typeof COLLECTORS)[number];

/*
 * The collector fields, as callers send them. `collector_device_id` is the column's name and is what the dashboard
 * sends; `collectorDeviceId` is accepted as the same field for callers that follow this schema's camel case. Naming
 * both with different values is refused.
 */
const collectorFields = {
  collector: z.enum(COLLECTORS).optional(),
  collector_device_id: z.string().min(1).max(100).nullable().optional(),
  collectorDeviceId: z.string().min(1).max(100).nullable().optional(),
};

export const InventorySourceInputSchema = z
  .object({
    dealershipId: z.string().min(1),
    kind: z.enum(SOURCE_KINDS),
    name: z.string().trim().min(1).max(120),
    baseUrl: z.string().trim().min(1).max(2000),
    authorizationNote: note,
    refreshIntervalMinutes: refreshMinutes.default(360),
    config: z.unknown().optional(),
    /** Default CLOUD. BOX needs a device of the same dealership: the one named, or the dealership's only active one. */
    ...collectorFields,
  })
  .strict();
export type InventorySourceInput = z.input<typeof InventorySourceInputSchema>;

export const InventorySourcePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    baseUrl: z.string().trim().min(1).max(2000).optional(),
    /** A new authorization. Required when the address moves to another host. */
    authorizationNote: note.optional(),
    refreshIntervalMinutes: refreshMinutes.optional(),
    /** Replaces the whole config, checked against the schema the source kind's adapter runs with. */
    config: z.unknown().optional(),
    /** CLOUD clears the device. BOX keeps the stored device unless one is named. A device alone means BOX. */
    ...collectorFields,
  })
  .strict();
export type InventorySourcePatch = z.input<typeof InventorySourcePatchSchema>;

/** The one device id a caller named, undefined when it named none. */
function namedDevice(input: { collector_device_id?: string | null | undefined; collectorDeviceId?: string | null | undefined }): string | null | undefined {
  const a = input.collector_device_id;
  const b = input.collectorDeviceId;
  if (a !== undefined && b !== undefined && a !== b) throw new HttpError(400, 'INVALID_INPUT', 'collector_device_id: named twice with different values');
  return a !== undefined ? a : b;
}

/**
 * The dealership's box when there is exactly one to choose: its only ACTIVE device. Null when it has none or several
 * (then staff must name one).
 */
export async function defaultCollectorDevice(db: Db, tenantId: string, dealershipId: string): Promise<{ device_id: string; name: string | null } | null> {
  const rows = await db.query("SELECT device_id, name FROM devices WHERE tenant_id = $1 AND dealership_id = $2 AND status = 'ACTIVE' ORDER BY device_id LIMIT 2", [
    tenantId,
    dealershipId,
  ]);
  if (rows.length !== 1) return null;
  return { device_id: rows[0]!['device_id'] as string, name: (rows[0]!['name'] as string | null) ?? null };
}

/**
 * The device a BOX source is collected through, checked: it must be ACTIVE and belong to the source's tenant and
 * dealership. Anything else (unknown, another tenant's, another dealership's, revoked) is one refusal, so the answer
 * does not tell a caller which devices exist elsewhere. Without a named device the dealership's only active one is
 * used; with none or several the caller must name one.
 */
async function checkedCollectorDevice(db: Db, source: { tenantId: string; dealershipId: string }, deviceId: string | null | undefined): Promise<string> {
  if (deviceId === null || deviceId === undefined) {
    const only = await defaultCollectorDevice(db, source.tenantId, source.dealershipId);
    if (!only) {
      throw new HttpError(400, 'COLLECTOR_DEVICE_REQUIRED', 'collector_device_id: collecting through the box needs one of this dealership\'s active boxes; it has none or more than one, so name it');
    }
    return only.device_id;
  }
  // FOR SHARE: a revoke of this device waits for this transaction or is seen by it.
  const device = await db.one("SELECT device_id FROM devices WHERE device_id = $1 AND tenant_id = $2 AND dealership_id = $3 AND status = 'ACTIVE' FOR SHARE", [
    deviceId,
    source.tenantId,
    source.dealershipId,
  ]);
  if (!device) {
    throw new HttpError(409, 'COLLECTOR_DEVICE_NOT_ELIGIBLE', "collector_device_id: a source is collected through an active box of its own dealership; this is not one");
  }
  return deviceId;
}

function requireAdmin(staff: StaffPrincipal): void {
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
}

/** The address as stored, or 400 with the reason. */
function checkedBaseUrl(address: string, options: AddressCheckOptions): string {
  const problem = inventoryAddressProblem(address, options);
  if (problem) throw new HttpError(400, 'INVALID_INPUT', `baseUrl: an inventory source address ${problem}`);
  return normalizeInventoryBaseUrl(address);
}

/**
 * The config as stored (defaults filled in), or 400 naming the failing field. Checked with the schema the kind's
 * adapter runs with (source-config.ts), so a saved config is one the adapter accepts and nothing else is saved.
 */
function checkedConfig(kind: AvailableSourceKind, raw: unknown): Record<string, unknown> {
  const check = checkSourceConfig(kind, raw);
  if (!check.ok) throw new HttpError(400, 'INVALID_INPUT', check.problem);
  return check.config as Record<string, unknown>;
}

/** One unique index can fail on save: one source per address at a dealership. */
function refuseDuplicate(err: unknown): never {
  if (isUniqueViolation(err)) throw new HttpError(409, 'SOURCE_EXISTS');
  throw err;
}

/** The source, locked for the rest of the transaction, after the tenant check. */
async function lockSource(tx: Db, staff: StaffPrincipal, sourceId: string): Promise<Row> {
  const source = await tx.one('SELECT * FROM inventory_sources WHERE source_id = $1 FOR UPDATE', [sourceId]);
  if (!source) throw notFound();
  assertTenantAccess(staff, source['tenant_id']);
  return source;
}

function auditSource(tx: Db, staff: StaffPrincipal, source: Row, action: string, data: Record<string, unknown>): Promise<void> {
  return audit(tx, { tenantId: source['tenant_id'], actorType: 'staff', actorId: staff.userId, action, target: source['source_id'], data });
}

/**
 * Creates a source with its recorded authorization. `options.allowTestHosts` admits our own fixture sites on loopback or
 * a private network; only tests pass it.
 */
export async function createInventorySource(cloud: Cloud, staff: StaffPrincipal, raw: InventorySourceInput, options: AddressCheckOptions = {}): Promise<Row> {
  const input = parseOr400(InventorySourceInputSchema, raw);
  const dealership = await cloud.db.one('SELECT dealership_id, tenant_id FROM dealerships WHERE dealership_id = $1', [input.dealershipId]);
  if (!dealership) throw notFound();
  assertTenantAccess(staff, dealership['tenant_id']);
  requireAdmin(staff);
  if (!isAvailableSourceKind(input.kind)) {
    throw new HttpError(400, 'SOURCE_KIND_NOT_AVAILABLE', `kind: ${input.kind} has no adapter yet; a website source is available today`);
  }
  const baseUrl = checkedBaseUrl(input.baseUrl, options);
  const config = checkedConfig(input.kind, input.config);
  const named = namedDevice(input);
  const collector: Collector = input.collector ?? (typeof named === 'string' ? 'BOX' : 'CLOUD');
  if (collector === 'CLOUD' && typeof named === 'string') throw new HttpError(400, 'INVALID_INPUT', 'collector_device_id: a box is named only for collector BOX');
  return cloud.db
    .tx(async (tx) => {
      const deviceId = collector === 'BOX' ? await checkedCollectorDevice(tx, { tenantId: dealership['tenant_id'], dealershipId: dealership['dealership_id'] }, named) : null;
      const source = (await tx.one(
        `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, config, authorization_note, authorized_by_user_id, refresh_interval_minutes, collector, collector_device_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12) RETURNING *`,
        [newId('src'), dealership['tenant_id'], dealership['dealership_id'], input.kind, input.name, baseUrl, JSON.stringify(config), input.authorizationNote, staff.userId, input.refreshIntervalMinutes, collector, deviceId],
      ))!;
      await auditSource(tx, staff, source, 'INVENTORY_SOURCE_CREATED', {
        dealership_id: source['dealership_id'],
        kind: source['kind'],
        name: source['name'],
        base_url: source['base_url'],
        refresh_interval_minutes: source['refresh_interval_minutes'],
        // Only for a source collected through a box, so the entry of a cloud source reads as it always has.
        ...(collector === 'BOX' ? { collector, collector_device_id: deviceId } : {}),
      });
      return source;
    })
    .catch(refuseDuplicate);
}

/**
 * The collector a change asks for, checked. CLOUD clears the device. BOX keeps the stored device unless one is named
 * (or, with none stored, takes the dealership's only active box). The stored device of an unchanged BOX source is not
 * checked again here: a source whose box was revoked stays as it is and waits (it never falls back to the cloud).
 */
async function nextCollector(
  tx: Db,
  source: Row,
  wanted: { collector?: Collector | undefined; deviceId: string | null | undefined },
): Promise<{ collector: Collector; collector_device_id: string | null }> {
  const stored = { collector: source['collector'] as Collector, collector_device_id: (source['collector_device_id'] as string | null) ?? null };
  if (wanted.collector === undefined && wanted.deviceId === undefined) return stored;
  const collector: Collector = wanted.collector ?? (wanted.deviceId === null ? stored.collector : 'BOX');
  if (collector === 'CLOUD') {
    if (typeof wanted.deviceId === 'string') throw new HttpError(400, 'INVALID_INPUT', 'collector_device_id: a box is named only for collector BOX');
    return { collector, collector_device_id: null };
  }
  const keep = wanted.deviceId === undefined && stored.collector === 'BOX' && stored.collector_device_id !== null;
  if (keep) return stored;
  const scope = { tenantId: source['tenant_id'] as string, dealershipId: source['dealership_id'] as string };
  return { collector, collector_device_id: await checkedCollectorDevice(tx, scope, wanted.deviceId) };
}

/**
 * Chooses who collects a source: a device id sends every request of the source through that box (it must be an ACTIVE
 * device of the source's own tenant and dealership: 409 COLLECTOR_DEVICE_NOT_ELIGIBLE otherwise); null hands the source
 * back to the cloud's own fetcher. Tenant admins only; another tenant's source answers 404. Audited.
 */
export async function assignSourceToBox(db: Db, staff: StaffPrincipal, sourceId: string, deviceId: string | null): Promise<Row> {
  if (deviceId !== null && (typeof deviceId !== 'string' || deviceId === '')) throw new HttpError(400, 'INVALID_INPUT', 'collector_device_id: a device id or null');
  return db.tx(async (tx) => {
    const source = await lockSource(tx, staff, sourceId);
    requireAdmin(staff);
    if (source['status'] === 'DISABLED') throw new HttpError(409, 'SOURCE_DISABLED');
    const next = await nextCollector(tx, source, deviceId === null ? { collector: 'CLOUD', deviceId: null } : { collector: 'BOX', deviceId });
    if (next.collector === source['collector'] && next.collector_device_id === (source['collector_device_id'] ?? null)) return source;
    const updated = (await tx.one('UPDATE inventory_sources SET collector = $2, collector_device_id = $3, updated_at = now() WHERE source_id = $1 RETURNING *', [
      sourceId,
      next.collector,
      next.collector_device_id,
    ]))!;
    await auditSource(tx, staff, source, 'INVENTORY_SOURCE_COLLECTOR_CHANGED', {
      collector: [source['collector'], next.collector],
      collector_device_id: [source['collector_device_id'] ?? null, next.collector_device_id],
    });
    return updated;
  });
}

/**
 * Changes a source. A change of host needs a new authorization: a note that differs from the stored one (see
 * isNewNote). A new authorization records the caller as the staff member who logged it, and the audit entry lists
 * each changed field as [old, new], authorized_by_user_id included. A disabled source must be resumed
 * (with a new authorization) before it can be changed.
 */
export async function updateInventorySource(
  cloud: Cloud,
  staff: StaffPrincipal,
  sourceId: string,
  raw: InventorySourcePatch,
  options: AddressCheckOptions = {},
): Promise<Row> {
  const patch = parseOr400(InventorySourcePatchSchema, raw);
  return cloud.db
    .tx(async (tx) => {
      const source = await lockSource(tx, staff, sourceId);
      requireAdmin(staff);
      if (source['status'] === 'DISABLED') throw new HttpError(409, 'SOURCE_DISABLED');
      const kind = source['kind'] as string;
      const reauthorized = isNewNote(patch.authorizationNote, source['authorization_note']);
      const next = {
        name: patch.name ?? source['name'],
        base_url: patch.baseUrl === undefined ? source['base_url'] : checkedBaseUrl(patch.baseUrl, options),
        config: patch.config === undefined ? source['config'] : isAvailableSourceKind(kind) ? checkedConfig(kind, patch.config) : refuseFeedConfig(kind),
        refresh_interval_minutes: patch.refreshIntervalMinutes ?? source['refresh_interval_minutes'],
        authorization_note: reauthorized ? patch.authorizationNote : source['authorization_note'],
        authorized_by_user_id: reauthorized ? staff.userId : source['authorized_by_user_id'],
        ...(await nextCollector(tx, source, { collector: patch.collector, deviceId: namedDevice(patch) })),
      };
      if (new URL(next.base_url).host !== new URL(source['base_url']).host && !reauthorized) {
        throw new HttpError(409, 'REAUTHORIZATION_REQUIRED', 'a source on another host needs a new authorization note; the stored one does not cover it');
      }
      const changes: Record<string, [unknown, unknown]> = {};
      for (const [field, value] of Object.entries(next)) {
        if (canonical(value) !== canonical(source[field])) changes[field] = [source[field], value];
      }
      if (Object.keys(changes).length === 0) return source;
      const updated = (await tx.one(
        `UPDATE inventory_sources SET name = $2, base_url = $3, config = $4::jsonb, refresh_interval_minutes = $5, authorization_note = $6,
           authorized_by_user_id = $7, collector = $8, collector_device_id = $9, updated_at = now()
         WHERE source_id = $1 RETURNING *`,
        [sourceId, next.name, next.base_url, JSON.stringify(next.config), next.refresh_interval_minutes, next.authorization_note, next.authorized_by_user_id, next.collector, next.collector_device_id],
      ))!;
      await auditSource(tx, staff, source, 'INVENTORY_SOURCE_UPDATED', { changes });
      return updated;
    })
    .catch(refuseDuplicate);
}

/**
 * Whether a note sent with a change is a new authorization: it must say something other than the stored note, case
 * and spacing aside. Re-sending the stored note does not authorize anything new.
 */
function isNewNote(sent: string | undefined, stored: unknown): sent is string {
  const plain = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();
  return sent !== undefined && plain(sent) !== plain(String(stored ?? ''));
}

/** JSON with object keys sorted, so a jsonb value read back in another key order is not taken for a change. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

function refuseFeedConfig(kind: string): never {
  throw new HttpError(400, 'SOURCE_KIND_NOT_AVAILABLE', `kind: ${kind} has no adapter yet`);
}

/** Stops scheduled runs. Any staff member of the tenant may pause; pausing a paused source changes nothing. */
export async function pauseInventorySource(cloud: Cloud, staff: StaffPrincipal, sourceId: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const source = await lockSource(tx, staff, sourceId);
    if (source['status'] === 'DISABLED') throw new HttpError(409, 'SOURCE_DISABLED');
    if (source['status'] === 'PAUSED') return source;
    const updated = (await tx.one("UPDATE inventory_sources SET status = 'PAUSED', updated_at = now() WHERE source_id = $1 RETURNING *", [sourceId]))!;
    await auditSource(tx, staff, source, 'INVENTORY_SOURCE_PAUSED', { from: source['status'] });
    return updated;
  });
}

/**
 * Makes a source active again. A disabled source comes back only with a new authorization note (one that differs
 * from the stored note), which also records the caller as the staff member who logged it. Resuming an active source
 * without a new note changes nothing.
 */
export async function resumeInventorySource(
  cloud: Cloud,
  staff: StaffPrincipal,
  sourceId: string,
  raw: { authorizationNote?: string } = {},
): Promise<Row> {
  const input = parseOr400(z.object({ authorizationNote: note.optional() }).strict(), raw);
  return cloud.db.tx(async (tx) => {
    const source = await lockSource(tx, staff, sourceId);
    requireAdmin(staff);
    const reauthorized = isNewNote(input.authorizationNote, source['authorization_note']);
    if (source['status'] === 'DISABLED' && !reauthorized) {
      throw new HttpError(409, 'REAUTHORIZATION_REQUIRED', 'a disabled source needs a new authorization note to come back; the stored one does not cover it');
    }
    if (source['status'] === 'ACTIVE' && !reauthorized) return source;
    const updated = (await tx.one(
      `UPDATE inventory_sources SET status = 'ACTIVE', updated_at = now(),
         authorization_note = COALESCE($2, authorization_note),
         authorized_by_user_id = CASE WHEN $2::text IS NULL THEN authorized_by_user_id ELSE $3 END
       WHERE source_id = $1 RETURNING *`,
      [sourceId, reauthorized ? input.authorizationNote : null, staff.userId],
    ))!;
    await auditSource(tx, staff, source, 'INVENTORY_SOURCE_RESUMED', {
      from: source['status'],
      reauthorized,
      ...(reauthorized
        ? { authorization_note: [source['authorization_note'], input.authorizationNote], authorized_by_user_id: [source['authorized_by_user_id'], staff.userId] }
        : {}),
    });
    return updated;
  });
}

/** Turns a source off, for example when the dealership withdraws its permission. Disabling twice changes nothing. */
export async function disableInventorySource(cloud: Cloud, staff: StaffPrincipal, sourceId: string, reason?: string): Promise<Row> {
  const why = parseOr400(z.string().trim().max(500).optional(), reason);
  return cloud.db.tx(async (tx) => {
    const source = await lockSource(tx, staff, sourceId);
    requireAdmin(staff);
    if (source['status'] === 'DISABLED') return source;
    const updated = (await tx.one("UPDATE inventory_sources SET status = 'DISABLED', updated_at = now() WHERE source_id = $1 RETURNING *", [sourceId]))!;
    await auditSource(tx, staff, source, 'INVENTORY_SOURCE_DISABLED', { from: source['status'], reason: why || null });
    return updated;
  });
}

function tenantScope(staff: StaffPrincipal): string | null {
  return staff.role === 'platform_admin' ? null : staff.tenantId;
}

function listLimit(limit: number | undefined): number {
  return Math.min(Math.max(Math.trunc(limit ?? DEFAULT_LIST), 1), MAX_LIST);
}

export async function getInventorySource(cloud: Cloud, staff: StaffPrincipal, sourceId: string): Promise<Row> {
  const source = await cloud.db.one('SELECT * FROM inventory_sources WHERE source_id = $1', [sourceId]);
  if (!source) throw notFound();
  assertTenantAccess(staff, source['tenant_id']);
  return source;
}

/** The caller's sources (every tenant's for a platform admin), optionally of one dealership. */
export async function listInventorySources(cloud: Cloud, staff: StaffPrincipal, filter: { dealershipId?: string } = {}): Promise<Row[]> {
  return cloud.db.query(
    `SELECT * FROM inventory_sources WHERE ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR dealership_id = $2)
     ORDER BY created_at, source_id`,
    [tenantScope(staff), filter.dealershipId ?? null],
  );
}

/** Recorded sync runs, newest first. Naming another tenant's source answers 404. */
export async function listSyncRuns(cloud: Cloud, staff: StaffPrincipal, filter: { sourceId?: string; limit?: number } = {}): Promise<Row[]> {
  if (filter.sourceId !== undefined) await getInventorySource(cloud, staff, filter.sourceId);
  return cloud.db.query(
    `SELECT * FROM inventory_sync_runs WHERE ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR source_id = $2)
     ORDER BY started_at DESC, run_id DESC LIMIT $3`,
    [tenantScope(staff), filter.sourceId ?? null, listLimit(filter.limit)],
  );
}

export async function getSyncRun(cloud: Cloud, staff: StaffPrincipal, runId: string): Promise<Row> {
  const run = await cloud.db.one('SELECT * FROM inventory_sync_runs WHERE run_id = $1', [runId]);
  if (!run) throw notFound();
  assertTenantAccess(staff, run['tenant_id']);
  return run;
}

/** What one run read, in source-key order. */
export async function listObservations(cloud: Cloud, staff: StaffPrincipal, runId: string, filter: { limit?: number } = {}): Promise<Row[]> {
  const run = await getSyncRun(cloud, staff, runId);
  return cloud.db.query(
    'SELECT * FROM inventory_observations WHERE tenant_id = $1 AND run_id = $2 ORDER BY source_key, observation_id LIMIT $3',
    [run['tenant_id'], runId, listLimit(filter.limit)],
  );
}

export const CANDIDATE_STATES = ['OPEN', 'RESOLVED', 'IGNORED'] as const;
export type CandidateState = (typeof CANDIDATE_STATES)[number];

/** Records that could not become vehicles, newest first. Naming another tenant's source answers 404. */
export async function listCandidates(
  cloud: Cloud,
  staff: StaffPrincipal,
  filter: { sourceId?: string; state?: CandidateState; limit?: number } = {},
): Promise<Row[]> {
  if (filter.sourceId !== undefined) await getInventorySource(cloud, staff, filter.sourceId);
  return cloud.db.query(
    `SELECT * FROM inventory_candidates WHERE ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR source_id = $2)
       AND ($3::text IS NULL OR state = $3)
     ORDER BY last_seen_at DESC, candidate_id LIMIT $4`,
    [tenantScope(staff), filter.sourceId ?? null, filter.state ?? null, listLimit(filter.limit)],
  );
}
