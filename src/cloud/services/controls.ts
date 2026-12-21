import { z } from 'zod';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { assertTenantAccess, audit, iso, notFound, parseOr400, retryOnUniqueRace } from './util.js';

/*
 * Pause and resume of unsafe work (ops-3), for one dealership or for the whole platform (migration 0015_work_controls).
 *
 * While a dealership or the platform is paused:
 *  - claimJob hands out no new side-effect job (CREATE/UPDATE/RETIRE_LISTING, SEND_REPLY) for it. Queued ones wait,
 *    untouched; nothing is cancelled. Read-only jobs still run: VERIFY_OPERATION is how an UNKNOWN outcome is settled
 *    (by a read, never by sending again), and a staff-requested SYNC_INBOX or CHECK_SESSION only reads.
 *  - A job already SENDING is never interrupted or re-sent: begin-send, events and completion of a handed-out job
 *    work as usual, so it settles (VERIFIED, FAILED_NOT_SENT or UNKNOWN) like any other.
 *  - The listing planner plans nothing for it (planListings, approvePlan) and the inbox scheduler schedules nothing.
 *  - Inventory sync keeps reading: reads are safe and keep the data fresh. Only a paused source stops its sync.
 *  - The GHL runner is NOT stopped: GHL writes have their own per-link pause (ghl-api). See GHL_NOT_STOPPED.
 *
 * Resume closes the pause row and nothing else. Nothing that was skipped is replayed: the planner and the scheduler
 * decide on their next tick exactly as if the pause had never been (daily caps, intervals and the one-job-per-account
 * rule still apply), and held jobs are handed out one at a time per account, as before.
 *
 * A pause takes effect for claims, plans and schedules that start after it committed; a claim or planner pass already
 * running finishes (a job it queued then waits at claimJob).
 *
 * Who: a dealership pause by a tenant_admin of that tenant or a platform_admin (another tenant's dealership is a 404,
 * an operator a 403); the platform pause by a platform_admin only. Every change is audited with its reason; pausing a
 * paused scope, or resuming a running one, changes nothing and writes nothing.
 */

/** Said in every controls response: the platform pause does not stop GHL writes, which have their own per-link pause. */
export const GHL_NOT_STOPPED =
  'This pause does not stop the GHL runner. GHL writes have their own pause per GHL link (POST /v1/admin/ghl/links/:linkId/pause).';

export type PauseScope = 'PLATFORM' | 'DEALERSHIP';

const ReasonSchema = z.string().trim().min(1, 'a reason is required').max(500);

/** The open pauses that stop work for one dealership, platform first. Null when the dealership is not paused. */
export async function activePause(db: Db, tenantId: string, dealershipId: string): Promise<PauseScope | null> {
  const row = await db.one<{ scope: PauseScope }>(
    `SELECT scope FROM work_controls
     WHERE resumed_at IS NULL AND (scope = 'PLATFORM' OR (scope = 'DEALERSHIP' AND tenant_id = $1 AND dealership_id = $2))
     ORDER BY (scope = 'PLATFORM') DESC LIMIT 1`,
    [tenantId, dealershipId],
  );
  return row?.scope ?? null;
}

/**
 * SQL condition, for a query over rows aliased `alias` that carry tenant_id and dealership_id (jobs, accounts), that is
 * true when the row's dealership or the platform has an open pause. claimJob tests it for side-effect jobs only; the
 * inbox scheduler for the accounts it reads.
 */
export const pausedScopeSql = (alias: string): string =>
  `EXISTS (SELECT 1 FROM work_controls wc WHERE wc.resumed_at IS NULL AND (wc.scope = 'PLATFORM'
     OR (wc.scope = 'DEALERSHIP' AND wc.tenant_id = ${alias}.tenant_id AND wc.dealership_id = ${alias}.dealership_id)))`;

function view(row: Row | null | undefined) {
  if (!row) return null;
  return {
    control_id: row['control_id'] as string,
    scope: row['scope'] as PauseScope,
    tenant_id: (row['tenant_id'] ?? null) as string | null,
    dealership_id: (row['dealership_id'] ?? null) as string | null,
    reason: row['reason'] as string,
    paused_by: row['paused_by'] as string,
    paused_at: iso(row['paused_at']),
    resumed_by: (row['resumed_by'] ?? null) as string | null,
    resumed_at: row['resumed_at'] ? iso(row['resumed_at']) : null,
    resume_reason: (row['resume_reason'] ?? null) as string | null,
  };
}

export type ControlView = NonNullable<ReturnType<typeof view>>;

export interface ControlChange {
  /** False when the scope already was in the asked state; then nothing was written. */
  changed: boolean;
  /** The pause in force (after pause) or the pause just closed (after resume); null when nothing was paused. */
  control: ControlView | null;
  ghl_runner: string;
}

/** The platform pause and the dealership pauses in force that the caller may see (their own tenant's only). */
export async function getControls(cloud: Cloud, staff: StaffPrincipal): Promise<{ platform: ControlView | null; dealerships: ControlView[]; ghl_runner: string }> {
  const tenantFilter = staff.role === 'platform_admin' ? null : staff.tenantId;
  const platform = await cloud.db.one("SELECT * FROM work_controls WHERE scope = 'PLATFORM' AND resumed_at IS NULL");
  const dealerships = await cloud.db.query(
    `SELECT * FROM work_controls WHERE scope = 'DEALERSHIP' AND resumed_at IS NULL AND ($1::text IS NULL OR tenant_id = $1)
     ORDER BY paused_at, control_id`,
    [tenantFilter],
  );
  return { platform: view(platform), dealerships: dealerships.map((r) => view(r)!), ghl_runner: GHL_NOT_STOPPED };
}

/** Loads the dealership for a change of its pause: 404 across tenants or when missing, 403 for an operator. */
async function dealershipForChange(db: Db, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const dealership = await db.one('SELECT dealership_id, tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  return dealership;
}

function assertPlatformAdmin(staff: StaffPrincipal): void {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
}

const openPauseSql = (scope: PauseScope) =>
  scope === 'PLATFORM'
    ? "SELECT * FROM work_controls WHERE scope = 'PLATFORM' AND resumed_at IS NULL FOR UPDATE"
    : "SELECT * FROM work_controls WHERE scope = 'DEALERSHIP' AND dealership_id = $1 AND resumed_at IS NULL FOR UPDATE";

async function pause(cloud: Cloud, staff: StaffPrincipal, scope: PauseScope, dealership: Row | null, rawReason: unknown): Promise<ControlChange> {
  const reason = parseOr400(ReasonSchema, rawReason);
  const tenantId = (dealership?.['tenant_id'] ?? null) as string | null;
  const dealershipId = (dealership?.['dealership_id'] ?? null) as string | null;
  // Two pauses at once: the second hits the one-open-pause index, retries once and then finds the first one's row.
  return retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) => {
      const open = await tx.one(openPauseSql(scope), scope === 'PLATFORM' ? [] : [dealershipId]);
      if (open) return { changed: false, control: view(open), ghl_runner: GHL_NOT_STOPPED };
      const row = (await tx.one(
        `INSERT INTO work_controls (control_id, scope, tenant_id, dealership_id, reason, paused_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [newId('wc'), scope, tenantId, dealershipId, reason, staff.userId],
      ))!;
      await audit(tx, {
        tenantId,
        actorType: 'staff',
        actorId: staff.userId,
        action: 'WORK_PAUSED',
        target: dealershipId ?? 'platform',
        data: { scope, ...(dealershipId ? { dealership_id: dealershipId } : {}), reason, control_id: row['control_id'] },
      });
      return { changed: true, control: view(row), ghl_runner: GHL_NOT_STOPPED };
    }),
  );
}

async function resume(cloud: Cloud, staff: StaffPrincipal, scope: PauseScope, dealership: Row | null, rawReason: unknown): Promise<ControlChange> {
  const reason = parseOr400(ReasonSchema, rawReason);
  const tenantId = (dealership?.['tenant_id'] ?? null) as string | null;
  const dealershipId = (dealership?.['dealership_id'] ?? null) as string | null;
  return cloud.db.tx(async (tx) => {
    const open = await tx.one(openPauseSql(scope), scope === 'PLATFORM' ? [] : [dealershipId]);
    if (!open) return { changed: false, control: null, ghl_runner: GHL_NOT_STOPPED };
    const row = (await tx.one(
      'UPDATE work_controls SET resumed_at = now(), resumed_by = $2, resume_reason = $3 WHERE control_id = $1 RETURNING *',
      [open['control_id'], staff.userId, reason],
    ))!;
    await audit(tx, {
      tenantId,
      actorType: 'staff',
      actorId: staff.userId,
      action: 'WORK_RESUMED',
      target: dealershipId ?? 'platform',
      data: { scope, ...(dealershipId ? { dealership_id: dealershipId } : {}), reason, control_id: row['control_id'] },
    });
    return { changed: true, control: view(row), ghl_runner: GHL_NOT_STOPPED };
  });
}

export async function pauseDealership(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, reason: unknown): Promise<ControlChange> {
  return pause(cloud, staff, 'DEALERSHIP', await dealershipForChange(cloud.db, staff, dealershipId), reason);
}

export async function resumeDealership(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, reason: unknown): Promise<ControlChange> {
  return resume(cloud, staff, 'DEALERSHIP', await dealershipForChange(cloud.db, staff, dealershipId), reason);
}

export async function pausePlatform(cloud: Cloud, staff: StaffPrincipal, reason: unknown): Promise<ControlChange> {
  assertPlatformAdmin(staff);
  return pause(cloud, staff, 'PLATFORM', null, reason);
}

export async function resumePlatform(cloud: Cloud, staff: StaffPrincipal, reason: unknown): Promise<ControlChange> {
  assertPlatformAdmin(staff);
  return resume(cloud, staff, 'PLATFORM', null, reason);
}
