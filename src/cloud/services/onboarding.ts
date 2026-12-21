import { canonicalJson, sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { accountTarget, createAccount, newAccountReplyMode } from './accounts.js';
import { createDealershipByStaff, createTenantByStaff, refuseDuplicateDealershipName } from './tenancy.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

/*
 * Onboarding and support operations (issue #31). The rules, in plain words:
 *  - Everything is tenant-scoped: another tenant's dealership, account, device or code simply does not exist (404).
 *  - Lock order, here and in revokeDevice: enrollment_sessions rows, then accounts rows, then devices rows, then jobs
 *    rows. A move locks the account, then its new computer (FOR KEY SHARE), then the QUEUED jobs. A revoke reads the
 *    computer unlocked for the 404 check, then locks its accounts (FOR NO KEY UPDATE, by account_id), the computer
 *    (FOR UPDATE) and its QUEUED jobs. completeJob locks its own CLAIMED/SENDING/UNKNOWN job before the account; that
 *    cannot form a cycle, because these paths lock only QUEUED jobs, and claimJob skips rows that are locked.
 *    The job request paths (jobs.ts, inbox.ts) and createAccount follow the same order: the account FOR KEY SHARE (so
 *    a move or rename commits first and is then read, or waits), then its device FOR KEY SHARE, refused when REVOKED.
 *  - An account is renamed, disabled or moved only while no remote sign-in is open for it.
 *  - An account moves to a replacement computer only when it has no CLAIMED, SENDING or UNKNOWN job. Its QUEUED jobs
 *    (never sent) move with it; it then needs a sign-in on the new computer, because its browser profile stays behind.
 *  - Pairing codes are stored as hashes only. Staff see the code's random id (pairing_codes.id), never the code or hash.
 */

const scope = (staff: StaffPrincipal): string | null => (staff.role === 'platform_admin' ? null : staff.tenantId);
const OPEN_ENROLLMENT = "state IN ('REQUESTED', 'ACTIVE')";
const BLOCKING_JOB_STATES = "state IN ('CLAIMED', 'SENDING', 'UNKNOWN')";

export async function listDealerships(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT d.dealership_id, d.tenant_id, t.name AS tenant_name, d.name, d.timezone, d.created_at, d.hidden_at
     FROM dealerships d JOIN tenants t ON t.tenant_id = d.tenant_id
     WHERE ($1::text IS NULL OR d.tenant_id = $1) ORDER BY d.created_at, d.dealership_id`,
    [scope(staff)],
  );
}

/** Tenants with how many dealerships each has: every tenant for a platform_admin, only its own for anyone else. */
export async function listTenants(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  const rows = await cloud.db.query(
    `SELECT t.tenant_id, t.name, t.created_at,
            (SELECT count(*)::int FROM dealerships d WHERE d.tenant_id = t.tenant_id) AS dealership_count
     FROM tenants t WHERE ($1::text IS NULL OR t.tenant_id = $1) ORDER BY t.created_at, t.tenant_id`,
    [scope(staff)],
  );
  return rows.map((r) => ({ ...r, created_at: iso(r['created_at']), dealership_count: Number(r['dealership_count']) }));
}

/** A new tenant (dealer group). Only a platform_admin creates tenants. */
export async function createTenantChecked(cloud: Cloud, staff: StaffPrincipal, name: string): Promise<Row> {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) throw new HttpError(400, 'INVALID_INPUT', 'Give the group a name of up to 120 characters.');
  return createTenantByStaff(cloud, staff, trimmed);
}

/** True when the runtime knows the IANA time zone (e.g. America/Chicago). */
export function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * A new dealership inside a tenant. Checked in this order, so another tenant's group answers 404 before any role
 * question: the tenant is visible to the staff member, the staff member is an admin, the tenant exists, the time zone
 * (when given) is a real IANA zone.
 */
export async function createDealershipChecked(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { tenantId: string; name: string; timezone?: string | undefined },
): Promise<Row> {
  assertTenantAccess(staff, input.tenantId);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  if (!(await cloud.db.one('SELECT 1 FROM tenants WHERE tenant_id = $1', [input.tenantId]))) throw notFound('NO_SUCH_TENANT');
  const name = input.name.trim();
  if (!name || name.length > 120) throw new HttpError(400, 'INVALID_INPUT', 'Give the dealership a name of up to 120 characters.');
  if (input.timezone !== undefined && (input.timezone.length > 64 || !isKnownTimeZone(input.timezone))) {
    throw new HttpError(400, 'INVALID_INPUT', 'The time zone must be an IANA name such as America/Chicago.');
  }
  // A name the group already uses is refused here, before anything is written, with the existing dealership named
  // (createDealershipByStaff checks again under a lock, for two requests at once).
  await refuseDuplicateDealershipName(cloud.db, input.tenantId, name);
  return createDealershipByStaff(cloud, staff, { tenantId: input.tenantId, name, timezone: input.timezone });
}

export const AUTHORIZED_BY_MAX = 300;

/**
 * Adds a salesperson account (testmarket unless `platform` says otherwise: the setup page adds Facebook Marketplace
 * accounts, D47) and records who authorized it, in one transaction: createAccount's checks
 * and ACCOUNT_CREATED audit, then ACCOUNT_AUTHORIZATION_NOTED with the staff member's free-text note. The note is a
 * record of who said yes, not consent wording: the employee consent text is open owner decision O06.
 */
export async function addSalespersonAccount(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { deviceId: string; displayName: string; platformBaseUrl: string; externalHandle: string | null; platform?: string },
  authorizedBy: string,
): Promise<Row> {
  const note = authorizedBy.trim();
  if (!note) throw new HttpError(400, 'AUTHORIZED_BY_REQUIRED', 'Say who authorized this account (name and role).');
  if (note.length > AUTHORIZED_BY_MAX) throw new HttpError(400, 'INVALID_INPUT', `The authorized-by note is at most ${AUTHORIZED_BY_MAX} characters.`);
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > 120) throw new HttpError(400, 'INVALID_INPUT', 'Give the account a name of up to 120 characters.');
  return cloud.db.tx(async (tx) => {
    const account = await createAccount({ ...cloud, db: tx }, staff, {
      deviceId: input.deviceId,
      displayName,
      platform: input.platform ?? 'testmarket',
      platformBaseUrl: input.platformBaseUrl,
      externalHandle: input.externalHandle,
      // #458 (owner, 2026-12-12): a new Facebook salesperson starts with every reply approved by a person.
      replyMode: newAccountReplyMode(input.platform ?? 'testmarket'),
    });
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ACCOUNT_AUTHORIZATION_NOTED',
      target: account['account_id'],
      data: { authorized_by: note, dealership_id: account['dealership_id'], device_id: account['device_id'] },
    });
    return account;
  });
}

/** Locks the account's open sign-ins, then the account (the enrollment lock order). Refuses while a sign-in is open. */
async function lockAccountNotEnrolling(tx: Db, staff: StaffPrincipal, accountId: string): Promise<Row> {
  const open = await tx.query(`SELECT enrollment_id FROM enrollment_sessions WHERE account_id = $1 AND ${OPEN_ENROLLMENT} FOR UPDATE`, [accountId]);
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  if (open.length > 0 || account['status'] === 'ENROLLING') throw new HttpError(409, 'ENROLLMENT_OPEN');
  return account;
}

export async function renameAccount(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
  input: { displayName?: string; externalHandle?: string | null },
): Promise<Row> {
  if (input.displayName === undefined && input.externalHandle === undefined) throw new HttpError(400, 'NOTHING_TO_CHANGE');
  return cloud.db.tx(async (tx) => {
    const account = await lockAccountNotEnrolling(tx, staff, accountId);
    const updated = (await tx.one(
      `UPDATE accounts SET display_name = $2, external_handle = $3, updated_at = now() WHERE account_id = $1 RETURNING *`,
      [accountId, input.displayName ?? account['display_name'], input.externalHandle === undefined ? account['external_handle'] : input.externalHandle],
    ))!;
    // The worker's wrong-account check (M10) compares against the handle in the job payload. Waiting work must carry
    // the corrected handle, or a job queued before the fix would pass the check as the wrong person.
    const rewritten = (account['external_handle'] ?? null) !== (updated['external_handle'] ?? null) ? await retargetWaitingWork(tx, updated) : [];
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ACCOUNT_RENAMED',
      target: accountId,
      data: {
        display_name: { from: account['display_name'], to: updated['display_name'] },
        external_handle: { from: account['external_handle'] ?? null, to: updated['external_handle'] ?? null },
        retargeted_job_ids: rewritten,
      },
    });
    return updated;
  });
}

/**
 * Gives the account's never-sent work the account's current identity: QUEUED jobs and their PENDING or IN_DOUBT
 * operations (a reconcile that finds nothing re-queues from the operation). Refused while a job is CLAIMED or SENDING,
 * because the worker already holds the old payload; the caller retries once that job is finished.
 */
async function retargetWaitingWork(tx: Db, account: Row): Promise<string[]> {
  const queued = await tx.query("SELECT job_id, payload FROM jobs WHERE account_id = $1 AND state = 'QUEUED' ORDER BY job_id FOR UPDATE", [account['account_id']]);
  if (await tx.one("SELECT 1 FROM jobs WHERE account_id = $1 AND state IN ('CLAIMED', 'SENDING') LIMIT 1", [account['account_id']])) {
    throw new HttpError(409, 'ACCOUNT_BUSY');
  }
  const target = accountTarget(account);
  const retarget = (payload: Row): { payload: string; hash: string } => {
    const next = { ...payload, account: target };
    return { payload: JSON.stringify(next), hash: sha256Hex(canonicalJson(next)) };
  };
  for (const job of queued) {
    const next = retarget(job['payload']);
    await tx.query('UPDATE jobs SET payload = $2::jsonb, payload_hash = $3, updated_at = now() WHERE job_id = $1', [job['job_id'], next.payload, next.hash]);
  }
  const operations = await tx.query("SELECT operation_id, payload FROM business_operations WHERE account_id = $1 AND state IN ('PENDING', 'IN_DOUBT')", [account['account_id']]);
  for (const op of operations) {
    const next = retarget(op['payload']);
    await tx.query('UPDATE business_operations SET payload = $2::jsonb, payload_hash = $3, updated_at = now() WHERE operation_id = $1', [op['operation_id'], next.payload, next.hash]);
  }
  return queued.map((j) => j['job_id']);
}

/**
 * Turns an account off (no job is handed out for it; claimJob needs READY) or back on. A re-enabled account waits as
 * NEEDS_ATTENTION until staff marks it ready or a sign-in completes, because nobody knows what happened meanwhile.
 * Disabling is the stop control, so it is never refused for a job already handed out: that job's ids are returned and
 * audited, and its outcome cannot undo the DISABLED status (pauseAccount and setAccountReady leave DISABLED alone).
 */
export async function setAccountEnabled(cloud: Cloud, staff: StaffPrincipal, accountId: string, enabled: boolean): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const account = await lockAccountNotEnrolling(tx, staff, accountId);
    const isDisabled = account['status'] === 'DISABLED';
    const inFlight = (await tx.query("SELECT job_id FROM jobs WHERE account_id = $1 AND state IN ('CLAIMED', 'SENDING') ORDER BY job_id", [accountId])).map((j) => j['job_id']);
    if (enabled === !isDisabled) return { ...account, in_flight_job_ids: inFlight }; // already in the wanted state
    const updated = enabled
      ? await tx.one("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = 'REENABLED', updated_at = now() WHERE account_id = $1 RETURNING *", [accountId])
      : await tx.one("UPDATE accounts SET status = 'DISABLED', status_reason = 'DISABLED_BY_STAFF', updated_at = now() WHERE account_id = $1 RETURNING *", [accountId]);
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: enabled ? 'ACCOUNT_ENABLED' : 'ACCOUNT_DISABLED',
      target: accountId,
      data: { from: account['status'], in_flight_job_ids: inFlight },
    });
    return { ...updated!, in_flight_job_ids: inFlight };
  });
}

/**
 * Removes a turned-off account from the dashboard's lists, or restores it (admins only). The row and its history stay.
 * Only a DISABLED account can be removed (409 ACCOUNT_NOT_OFF), so nothing runs for a removed account; a restored one
 * comes back DISABLED. Audited ACCOUNT_REMOVED / ACCOUNT_RESTORED.
 */
export async function setAccountRemoved(cloud: Cloud, staff: StaffPrincipal, accountId: string, removed: boolean): Promise<Row> {
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  return cloud.db.tx(async (tx) => {
    const account = await lockAccountNotEnrolling(tx, staff, accountId);
    if (Boolean(account['removed_at']) === removed) return account;
    if (removed && account['status'] !== 'DISABLED') throw new HttpError(409, 'ACCOUNT_NOT_OFF', 'Pause the account first. Only an account that is turned off can be removed.');
    const updated = (await tx.one(`UPDATE accounts SET removed_at = ${removed ? 'now()' : 'NULL'}, updated_at = now() WHERE account_id = $1 RETURNING *`, [accountId]))!;
    await audit(tx, {
      tenantId: account['tenant_id'], actorType: 'staff', actorId: staff.userId, action: removed ? 'ACCOUNT_REMOVED' : 'ACCOUNT_RESTORED', target: accountId,
      data: { display_name: account['display_name'] },
    });
    return updated;
  });
}

/** The removed accounts the staff member may see (their own tenant's; every tenant's for a Dreidas admin). */
export async function listRemovedAccounts(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT a.account_id, a.display_name, a.platform, a.removed_at, d.name AS dealership_name
       FROM accounts a JOIN dealerships d ON d.dealership_id = a.dealership_id
      WHERE a.removed_at IS NOT NULL AND ($1::text IS NULL OR a.tenant_id = $1) ORDER BY a.removed_at DESC, a.account_id`,
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  );
}

/** Moves an account to a replacement dealership computer of the same dealership. See the rules at the top. */
export async function moveAccount(cloud: Cloud, staff: StaffPrincipal, accountId: string, newDeviceId: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const account = await lockAccountNotEnrolling(tx, staff, accountId);
    // FOR KEY SHARE holds off revokeDevice (FOR UPDATE) of the new box until this commits, without blocking heartbeats.
    // A revoke that committed first is seen here as REVOKED; a later one finds the account and its jobs on the box.
    const device = await tx.one('SELECT * FROM devices WHERE device_id = $1 FOR KEY SHARE', [newDeviceId]);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    assertTenantAccess(staff, device['tenant_id']);
    if (device['dealership_id'] !== account['dealership_id'] || device['tenant_id'] !== account['tenant_id']) {
      throw new HttpError(409, 'DEVICE_IN_ANOTHER_DEALERSHIP');
    }
    if (device['status'] !== 'ACTIVE') throw new HttpError(409, 'DEVICE_NOT_ACTIVE');
    if (device['device_id'] === account['device_id']) throw new HttpError(409, 'ALREADY_ON_THIS_DEVICE');
    const busy = async () => Boolean(await tx.one(`SELECT 1 FROM jobs WHERE account_id = $1 AND ${BLOCKING_JOB_STATES} LIMIT 1`, [accountId]));
    if (await busy()) throw new HttpError(409, 'ACCOUNT_HAS_ACTIVE_JOB');
    // Row-locks the account's QUEUED jobs, so a claim on the old computer skips them (SKIP LOCKED) until this commits.
    const moved = await tx.query("UPDATE jobs SET device_id = $2, updated_at = now() WHERE account_id = $1 AND state = 'QUEUED' RETURNING job_id", [
      accountId,
      newDeviceId,
    ]);
    // A claim (or a claim and its requeue) that committed between the first check and the lock above is seen by this
    // fresh read: refuse, roll back. Nothing unfinished may stay behind on the old box.
    const leftBehind = await tx.one(
      `SELECT 1 FROM jobs WHERE account_id = $1 AND (${BLOCKING_JOB_STATES} OR (state = 'QUEUED' AND device_id <> $2)) LIMIT 1`,
      [accountId, newDeviceId],
    );
    if (leftBehind) throw new HttpError(409, 'ACCOUNT_HAS_ACTIVE_JOB');
    const updated = (await tx.one(
      `UPDATE accounts SET device_id = $2,
         status = CASE WHEN status = 'DISABLED' THEN status ELSE 'NEEDS_ATTENTION' END,
         status_reason = CASE WHEN status = 'DISABLED' THEN status_reason ELSE 'MOVED_TO_NEW_DEVICE' END,
         updated_at = now()
       WHERE account_id = $1 RETURNING *`,
      [accountId, newDeviceId],
    ))!;
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ACCOUNT_MOVED',
      target: accountId,
      data: { from_device_id: account['device_id'], to_device_id: newDeviceId, queued_jobs_moved: moved.length },
    });
    return updated;
  });
}

// A pending code: not used and not expired. Staff name it by pairing_codes.id (migration 0013), a random id that says
// nothing about the code or its hash; the code_hash column is never selected here.
const PENDING_CODE = 'used_at IS NULL AND expires_at > now()';

export async function listPairingCodes(cloud: Cloud, staff: StaffPrincipal, dealershipId?: string): Promise<Row[]> {
  if (dealershipId) {
    const dealership = await cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
    if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
    assertTenantAccess(staff, dealership['tenant_id']);
  }
  const rows = await cloud.db.query(
    `SELECT id, tenant_id, dealership_id, device_name, created_by, expires_at FROM pairing_codes
     WHERE ${PENDING_CODE} AND ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR dealership_id = $2)
     ORDER BY expires_at, id`,
    [scope(staff), dealershipId ?? null],
  );
  return rows.map((r) => ({
    ref: r['id'],
    tenant_id: r['tenant_id'],
    dealership_id: r['dealership_id'],
    device_name: r['device_name'],
    created_by: r['created_by'],
    expires_at: iso(r['expires_at']),
  }));
}

/** Ends a pending pairing code now, found by its id. pairDevice then refuses it like an expired one. */
export async function revokePairingCode(cloud: Cloud, staff: StaffPrincipal, id: string): Promise<{ ref: string; revoked: true }> {
  return cloud.db.tx(async (tx) => {
    // Scoped in the query, so another tenant's code answers exactly like a code that does not exist.
    const row = await tx.one(
      `UPDATE pairing_codes SET expires_at = now() WHERE id = $1 AND ${PENDING_CODE} AND ($2::text IS NULL OR tenant_id = $2)
       RETURNING tenant_id, dealership_id`,
      [id, scope(staff)],
    );
    if (!row) throw notFound('NO_SUCH_PAIRING_CODE');
    await audit(tx, { tenantId: row['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'PAIRING_CODE_REVOKED', target: id, data: { dealership_id: row['dealership_id'] } });
    return { ref: id, revoked: true as const };
  });
}

export async function renameDevice(cloud: Cloud, staff: StaffPrincipal, deviceId: string, name: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const device = await tx.one('SELECT device_id, tenant_id, name FROM devices WHERE device_id = $1 FOR UPDATE', [deviceId]);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    assertTenantAccess(staff, device['tenant_id']);
    const updated = (await tx.one(
      'UPDATE devices SET name = $2 WHERE device_id = $1 RETURNING device_id, tenant_id, dealership_id, name, status',
      [deviceId, name],
    ))!;
    await audit(tx, { tenantId: device['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'DEVICE_RENAMED', target: deviceId, data: { from: device['name'], to: name } });
    return updated;
  });
}
