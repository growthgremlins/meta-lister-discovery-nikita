import { randomToken, sha256Hex, signB64 } from '../../shared/crypto.js';
import { profileGrantText } from '../../shared/signing.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { signInPathFor, type EnrollmentRequest, type EnrollmentState, type SessionState } from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { accountTarget, checkedFacebookAccount } from './accounts.js';
import { assertTenantAccess, audit, iso, notFound, retryOnUniqueRace } from './util.js';

/*
 * Remote sign-in sessions (acceptance gate B; blueprint B05 "one controller at a time"). The rules, in plain words:
 *  - A sign-in opens only for an account that needs one: new (PENDING_ENROLLMENT) or paused by M10 (NEEDS_ATTENTION).
 *    Never for an account that is signed in and working, and never for a site without a sign-in path.
 *  - At most one sign-in is open per dealership computer.
 *  - Starting a session sets the account to ENROLLING, so claimJob (which needs READY) hands it no jobs.
 *  - A session cannot start, or go live, while the account has a CLAIMED or SENDING job.
 *  - The account becomes READY only when the worker's session check saw LOGGED_IN as the expected user.
 *  - A session that never went live gives the account back its earlier status. Any other ending leaves the account
 *    NEEDS_ATTENTION, because someone may have changed the browser's sign-in.
 *  - Revoking the dealership computer ends its open sessions in the revoke's own transaction, and their accounts become
 *    NEEDS_ATTENTION (DEVICE_REVOKED) however far the session got, so support sees why.
 *  - Lock order in every transaction here: enrollment_sessions rows first, then accounts rows.
 *  - Screen pictures and keystrokes never touch this module or the database.
 *
 * Session checks (task sgn-1) use the same table and the same rules, with an id starting "chk_" and a short life: the
 * worker opens no screen and takes no input, looks once whether the expected user is signed in, and the session ends
 * with that answer. LOGGED_IN keeps or makes the account READY; any other answer, or a check that could not run once it
 * went live, takes it out of READY (NEEDS_ATTENTION). A check never picked up gives the account its status back.
 */

export const ENROLLMENT_LIMITS = {
  /** The dealership computer must pick the request up within this time. */
  requestSeconds: 120,
  /** The worker ends a session after this long without viewer input. */
  idleSeconds: 600,
  /** The worker ends any session after this long. */
  maxSeconds: 1800,
  /** The cloud's own backstop after maxSeconds, for a worker that vanished. Later than the worker's end on purpose. */
  graceSeconds: 60,
  /** A viewer ticket must be used within this time, and only once. */
  ticketSeconds: 60,
} as const;

/** A session check's limits: one page load needs far less than a sign-in. */
export const SESSION_CHECK_LIMITS = {
  idleSeconds: 60,
  maxSeconds: 120,
} as const;

/**
 * A session check is refused while the box's last heartbeat is older than this. The same number as the devices page's
 * ONLINE_WITHIN_SECONDS (src/cloud/dashboard/devices-page.ts), kept here because a service must not import a dashboard
 * page (the dashboard imports the services). test/cloud.facebook-sign-in.test.ts keeps the two equal.
 */
export const SESSION_CHECK_ONLINE_WITHIN_SECONDS = 60;

const SESSION_CHECK_PREFIX = 'chk_';
/** Session checks share the sign-in table; their ids tell them apart (no migration needed). */
export const isSessionCheck = (row: Row | { enrollment_id: string }): boolean => String(row['enrollment_id']).startsWith(SESSION_CHECK_PREFIX);

const OPEN_STATES = ['REQUESTED', 'ACTIVE'];
/** Check answers plan C's Accounts page already explains. Any other ending of a live sign-in is "not finished". */
const CHECK_REASONS = ['LOGGED_OUT', 'CHALLENGED', 'WRONG_ACCOUNT'];

export interface EnrollmentEnd {
  enrollment_id: string;
  account_id: string;
  state: EnrollmentState;
  reason: string | null;
}

type EndState = Exclude<EnrollmentState, 'REQUESTED' | 'ACTIVE'>;
type Actor = { type: 'staff' | 'device' | 'system'; id: string | null };
const SYSTEM: Actor = { type: 'system', id: null };

const endOf = (row: Row): EnrollmentEnd => ({
  enrollment_id: row['enrollment_id'],
  account_id: row['account_id'],
  state: row['state'],
  reason: row['end_reason'] ?? null,
});

/** Why a session nobody ended in time is over. */
const staleReason = (row: Row): string => (row['state'] === 'REQUESTED' ? 'DEVICE_DID_NOT_CONNECT' : 'MAX_DURATION');

async function hasActiveJob(tx: Db, accountId: string): Promise<boolean> {
  return Boolean(await tx.one("SELECT 1 FROM jobs WHERE account_id = $1 AND state IN ('CLAIMED', 'SENDING') LIMIT 1", [accountId]));
}

/**
 * Ends a session and settles the account's status in the same transaction. The caller holds the session row lock.
 * With `flagAs`, an account still ENROLLING becomes NEEDS_ATTENTION with that reason, whatever the session's state.
 */
async function closeOut(tx: Db, row: Row, state: EndState, reason: string | null, actor: Actor, flagAs?: string): Promise<EnrollmentEnd> {
  await tx.query(
    'UPDATE enrollment_sessions SET state = $2, end_reason = $3, ended_at = now(), viewer_ticket_hash = NULL WHERE enrollment_id = $1',
    [row['enrollment_id'], state, reason],
  );
  if (flagAs !== undefined && state !== 'COMPLETED') {
    await tx.query("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = $2, updated_at = now() WHERE account_id = $1 AND status = 'ENROLLING'", [
      row['account_id'],
      flagAs,
    ]);
  } else if (state === 'COMPLETED') {
    await tx.query("UPDATE accounts SET status = 'READY', status_reason = NULL, updated_at = now() WHERE account_id = $1 AND status <> 'DISABLED'", [
      row['account_id'],
    ]);
    // A standing invite (sgn-4, sign-in-invites.ts) that started this sign-in is used up for good, in this transaction.
    const consumed = await tx.query(
      'UPDATE sign_in_invites SET consumed_at = now() WHERE enrollment_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL RETURNING invite_id',
      [row['enrollment_id']],
    );
    for (const invite of consumed) {
      await audit(tx, {
        tenantId: row['tenant_id'],
        actorType: 'system',
        actorId: null,
        action: 'REMOTE_SIGN_IN_INVITE_CONSUMED',
        target: String(invite['invite_id']),
        data: { account_id: row['account_id'], enrollment_id: row['enrollment_id'] },
      });
    }
  } else if (row['state'] === 'REQUESTED') {
    // The browser was never opened for this session, so what we knew about the account still holds.
    await tx.query("UPDATE accounts SET status = $2, status_reason = $3, updated_at = now() WHERE account_id = $1 AND status = 'ENROLLING'", [
      row['account_id'],
      row['prior_status'],
      row['prior_status_reason'] ?? null,
    ]);
  } else {
    // The detail stays on the session row (end_reason). The account gets a reason plan C's Accounts page can word.
    const notFinished = isSessionCheck(row) ? 'SESSION_CHECK_FAILED' : 'ENROLLMENT_NOT_FINISHED';
    const accountReason = reason && CHECK_REASONS.includes(reason) ? reason : notFinished;
    await tx.query("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = $2, updated_at = now() WHERE account_id = $1 AND status = 'ENROLLING'", [
      row['account_id'],
      accountReason,
    ]);
  }
  await audit(tx, {
    tenantId: row['tenant_id'],
    actorType: actor.type,
    actorId: actor.id,
    action: isSessionCheck(row) ? `SESSION_CHECK_${state}` : `ENROLLMENT_${state}`,
    target: row['enrollment_id'],
    data: { account_id: row['account_id'], reason },
  });
  return { enrollment_id: row['enrollment_id'], account_id: row['account_id'], state, reason };
}

/** Staff presses "Start sign-in". Asking again while a session is open returns that session. */
export async function startEnrollment(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<{ enrollment: Row; created: boolean }> {
  return retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) => {
      // Sessions first, then the account: the lock order of every transaction in this module. The open sessions of
      // this account and of its dealership computer are all locked here, oldest first.
      const open = await tx.query(
        `SELECT *, (expires_at > now()) AS fresh FROM enrollment_sessions
         WHERE state IN ('REQUESTED', 'ACTIVE')
           AND (account_id = $1 OR device_id = (SELECT device_id FROM accounts WHERE account_id = $1))
         ORDER BY created_at FOR UPDATE`,
        [accountId],
      );
      const locked = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
      if (!locked) throw notFound('NO_SUCH_ACCOUNT');
      assertTenantAccess(staff, locked['tenant_id']);
      const mine = open.find((row) => row['fresh'] && row['account_id'] === accountId);
      if (mine && isSessionCheck(mine)) throw new HttpError(409, 'SESSION_CHECK_OPEN', 'a session check is running for this account; try again in a minute');
      if (mine) return { enrollment: mine, created: false };
      // One live screen per dealership computer until the G10 numbers say more fit (O05).
      if (open.some((row) => row['fresh'])) throw new HttpError(409, 'DEVICE_BUSY_SIGNING_IN');
      for (const stale of open) await closeOut(tx, stale, 'EXPIRED', staleReason(stale), SYSTEM);
      const account = (await tx.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]))!;
      // The one start rule the dashboard pages use too (sgn-3), here with the facts read under the locks.
      const device = await tx.one('SELECT status FROM devices WHERE device_id = $1', [account['device_id']]);
      const refusal = signInStartRefusal(account, {
        facebookSignIn: cloud.config.facebookSignIn,
        live: { deviceStatus: device?.['status'], busy: await hasActiveJob(tx, accountId) },
      });
      if (refusal) throw refusal;
      const prior = account['status'] === 'ENROLLING' ? 'NEEDS_ATTENTION' : account['status'];
      const enrollment = (await tx.one(
        `INSERT INTO enrollment_sessions (enrollment_id, tenant_id, dealership_id, account_id, device_id, requested_by, state,
                                          prior_status, prior_status_reason, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'REQUESTED', $7, $8, now() + make_interval(secs => $9)) RETURNING *`,
        [
          newId('enr'),
          account['tenant_id'],
          account['dealership_id'],
          accountId,
          account['device_id'],
          staff.userId,
          prior,
          account['status_reason'] ?? null,
          ENROLLMENT_LIMITS.requestSeconds,
        ],
      ))!;
      await tx.query("UPDATE accounts SET status = 'ENROLLING', status_reason = NULL, updated_at = now() WHERE account_id = $1", [accountId]);
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'ENROLLMENT_REQUESTED',
        target: enrollment['enrollment_id'],
        data: { account_id: accountId },
      });
      return { enrollment, created: true };
    }),
  );
}

/**
 * Why this account has no sign-in path, or null (sgn-1; shared with the dashboard in sgn-3). 409
 * EXTERNAL_GATE_NOT_PASSED for a site without one: live Marketplace is an unpassed external gate (O01, O02), and
 * Facebook has a path only while META_LISTER_FACEBOOK_SIGN_IN=enabled at the cloud. Then a Facebook account must still
 * pass the Facebook account rules (an older row, or a rename, may not): 409 FACEBOOK_ADDRESS_NOT_ALLOWED or
 * FACEBOOK_HANDLE_INVALID, from checkedFacebookAccount.
 */
export function signInPathRefusal(account: Row, opts: { facebookSignIn: boolean }): HttpError | null {
  const platform = String(account['platform']);
  if (signInPathFor(platform, { facebookSignIn: opts.facebookSignIn }) === null) return new HttpError(409, 'EXTERNAL_GATE_NOT_PASSED');
  if (platform !== 'facebook_marketplace') return null;
  try {
    checkedFacebookAccount(account['platform_base_url'], account['external_handle'], 409);
    return null;
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
}

/**
 * The one rule for "can this account start a sign-in" (task sgn-3), or null when it can. startEnrollment and the
 * dashboard's accounts and enroll pages all use it with the cloud's facebookSignIn setting, so they cannot disagree.
 * In order: DISABLED (ACCOUNT_DISABLED); the sign-in path and the Facebook account rules (signInPathRefusal); READY
 * (ACCOUNT_ALREADY_SIGNED_IN: a live screen on an account that is signed in and working is never needed; changing this
 * is the owner's, decision 3). With `live`, the facts read when Start is pressed come next: the username we expect
 * (without it the worker could not tell the right person from someone else, M10: ACCOUNT_HANDLE_MISSING), the
 * dealership computer (DEVICE_NOT_ACTIVE) and a running job (ACCOUNT_BUSY). The pages call it without `live`; those
 * three come back from the press as the page's notice, as before.
 */
export function signInStartRefusal(
  account: Row,
  opts: { facebookSignIn: boolean; live?: { deviceStatus: unknown; busy: boolean } },
): HttpError | null {
  if (account['status'] === 'DISABLED') return new HttpError(409, 'ACCOUNT_DISABLED');
  const path = signInPathRefusal(account, opts);
  if (path) return path;
  if (account['status'] === 'READY') return new HttpError(409, 'ACCOUNT_ALREADY_SIGNED_IN');
  if (!opts.live) return null;
  if (!account['external_handle']) return new HttpError(409, 'ACCOUNT_HANDLE_MISSING');
  if (opts.live.deviceStatus !== 'ACTIVE') return new HttpError(409, 'DEVICE_NOT_ACTIVE');
  if (opts.live.busy) return new HttpError(409, 'ACCOUNT_BUSY');
  return null;
}

/** Throws signInPathRefusal's answer (the session check's path check). */
function assertSignInPath(cloud: Cloud, account: Row): void {
  const refusal = signInPathRefusal(account, { facebookSignIn: cloud.config.facebookSignIn });
  if (refusal) throw refusal;
}

/**
 * Staff asks the dealership computer to look whether the account is still signed in as the expected user (task sgn-1).
 * Allowed for tenant and platform admins, for testmarket and (setting on) Facebook accounts, whatever their status
 * except DISABLED. Asking again while a check is open returns that check, even if the box has gone quiet since. A new
 * check is refused while the box is offline (no heartbeat within SESSION_CHECK_ONLINE_WITHIN_SECONDS), while a sign-in
 * or another session is open on the box, and while a job is running on the account. The account is ENROLLING while the
 * check is open, so it gets no jobs.
 */
export async function startSessionCheck(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<{ enrollment: Row; created: boolean }> {
  return retryOnUniqueRace(() =>
    cloud.db.tx(async (tx) => {
      // The same lock order as startEnrollment: sessions first, then the account.
      const open = await tx.query(
        `SELECT *, (expires_at > now()) AS fresh FROM enrollment_sessions
         WHERE state IN ('REQUESTED', 'ACTIVE')
           AND (account_id = $1 OR device_id = (SELECT device_id FROM accounts WHERE account_id = $1))
         ORDER BY created_at FOR UPDATE`,
        [accountId],
      );
      const locked = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
      if (!locked) throw notFound('NO_SUCH_ACCOUNT');
      assertTenantAccess(staff, locked['tenant_id']);
      if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
      if (locked['status'] === 'DISABLED') throw new HttpError(409, 'ACCOUNT_DISABLED');
      assertSignInPath(cloud, locked);
      if (!locked['external_handle']) throw new HttpError(409, 'ACCOUNT_HANDLE_MISSING');
      // An open check is returned before the box's state is looked at: asking again must not turn a check that is
      // already waiting for the box into an error because a heartbeat is late.
      const mine = open.find((row) => row['fresh'] && row['account_id'] === accountId);
      if (mine && !isSessionCheck(mine)) throw new HttpError(409, 'ENROLLMENT_OPEN', 'a sign-in is open for this account');
      if (mine) return { enrollment: mine, created: false };
      const device = await tx.one(
        `SELECT status, (last_seen_at IS NOT NULL AND last_seen_at > now() - make_interval(secs => $2)) AS online
         FROM devices WHERE device_id = $1`,
        [locked['device_id'], SESSION_CHECK_ONLINE_WITHIN_SECONDS],
      );
      if (device?.['status'] !== 'ACTIVE') throw new HttpError(409, 'DEVICE_NOT_ACTIVE');
      if (device['online'] !== true) {
        throw new HttpError(
          409,
          'DEVICE_OFFLINE',
          `the dealership computer is offline (no heartbeat in the last ${SESSION_CHECK_ONLINE_WITHIN_SECONDS} seconds); try again when it is back`,
        );
      }
      if (open.some((row) => row['fresh'])) throw new HttpError(409, 'DEVICE_BUSY_SIGNING_IN');
      for (const stale of open) await closeOut(tx, stale, 'EXPIRED', staleReason(stale), SYSTEM);
      if (await hasActiveJob(tx, accountId)) throw new HttpError(409, 'ACCOUNT_BUSY');
      const account = (await tx.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]))!;
      const prior = account['status'] === 'ENROLLING' ? 'NEEDS_ATTENTION' : account['status'];
      const enrollment = (await tx.one(
        `INSERT INTO enrollment_sessions (enrollment_id, tenant_id, dealership_id, account_id, device_id, requested_by, state,
                                          prior_status, prior_status_reason, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'REQUESTED', $7, $8, now() + make_interval(secs => $9)) RETURNING *`,
        [
          newId('chk'),
          account['tenant_id'],
          account['dealership_id'],
          accountId,
          account['device_id'],
          staff.userId,
          prior,
          account['status_reason'] ?? null,
          ENROLLMENT_LIMITS.requestSeconds,
        ],
      ))!;
      await tx.query("UPDATE accounts SET status = 'ENROLLING', status_reason = NULL, updated_at = now() WHERE account_id = $1", [accountId]);
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'SESSION_CHECK_REQUESTED',
        target: enrollment['enrollment_id'],
        data: { account_id: accountId },
      });
      return { enrollment, created: true };
    }),
  );
}

/** A session (sign-in or check) for an admin API answer: its state joined with the account's current status. */
export async function sessionCheckResult(cloud: Cloud, staff: StaffPrincipal, enrollmentId: string): Promise<Row> {
  const row = await cloud.db.one(
    `SELECT e.enrollment_id, e.tenant_id, e.state, e.end_reason, a.status AS account_status, a.status_reason AS account_status_reason
     FROM enrollment_sessions e JOIN accounts a ON a.account_id = e.account_id WHERE e.enrollment_id = $1`,
    [enrollmentId],
  );
  if (!row) throw notFound('NO_SUCH_ENROLLMENT');
  assertTenantAccess(staff, row['tenant_id']);
  return row;
}

/**
 * What the dashboard page needs: the account, its open session (if any), the last one that ended, and who opened the
 * live screen of the session shown (open, else last). Sessions carry the email of the staff member who started them.
 */
export async function enrollmentOverview(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
): Promise<{ account: Row; open: Row | null; last: Row | null; watchers: Row[] }> {
  const account = await cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  const sessions = `SELECT e.*, u.email AS requested_by_email FROM enrollment_sessions e JOIN staff_users u ON u.user_id = e.requested_by
                    WHERE e.account_id = $1`;
  const open = await cloud.db.one(`${sessions} AND e.state IN ('REQUESTED', 'ACTIVE') AND e.expires_at > now()`, [accountId]);
  const last = await cloud.db.one(
    `${sessions} AND e.state NOT IN ('REQUESTED', 'ACTIVE') ORDER BY e.ended_at DESC NULLS LAST, e.created_at DESC LIMIT 1`,
    [accountId],
  );
  const shown = open ?? last;
  // From the audit trail written when a viewer ticket was used: staff email and role only, never what they saw or typed.
  const watchers = shown
    ? await cloud.db.query(
        `SELECT u.email, u.role, a.at FROM audit_events a JOIN staff_users u ON u.user_id = a.actor_id
         WHERE a.action = 'ENROLLMENT_VIEWER_CONNECTED' AND a.target = $1 AND a.tenant_id = $2 ORDER BY a.at`,
        [shown['enrollment_id'], account['tenant_id']],
      )
    : [];
  return { account, open: open ?? null, last: last ?? null, watchers };
}

/** A short-lived ticket for one viewer connection. Issuing a new one replaces any unused one. */
export async function issueViewerTicket(cloud: Cloud, staff: StaffPrincipal, enrollmentId: string): Promise<{ ticket: string; expires_at: string }> {
  const row = await cloud.db.one('SELECT tenant_id, state FROM enrollment_sessions WHERE enrollment_id = $1', [enrollmentId]);
  if (!row) throw notFound('NO_SUCH_ENROLLMENT');
  assertTenantAccess(staff, row['tenant_id']);
  if (isSessionCheck({ enrollment_id: enrollmentId })) throw new HttpError(409, 'SESSION_CHECK_HAS_NO_VIEWER');
  if (!OPEN_STATES.includes(row['state'])) throw new HttpError(409, 'ENROLLMENT_OVER');
  const ticket = randomToken(24);
  const updated = await cloud.db.one(
    `UPDATE enrollment_sessions SET viewer_ticket_hash = $2, viewer_ticket_user_id = $3, viewer_ticket_expires_at = now() + make_interval(secs => $4)
     WHERE enrollment_id = $1 AND state IN ('REQUESTED', 'ACTIVE') RETURNING viewer_ticket_expires_at`,
    [enrollmentId, sha256Hex(ticket), staff.userId, ENROLLMENT_LIMITS.ticketSeconds],
  );
  if (!updated) throw new HttpError(409, 'ENROLLMENT_OVER');
  return { ticket, expires_at: iso(updated['viewer_ticket_expires_at']) };
}

/**
 * Single use: the ticket is wiped as it is accepted, and it only works for the staff member it was issued to. Who
 * opened the live screen goes on the record (staff member and role), so watching never goes unseen.
 */
export async function redeemViewerTicket(cloud: Cloud, staff: StaffPrincipal, enrollmentId: string, ticket: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const row = await tx.one(
      `UPDATE enrollment_sessions SET viewer_ticket_hash = NULL, viewer_ticket_expires_at = NULL
       WHERE enrollment_id = $1 AND viewer_ticket_hash = $2 AND viewer_ticket_user_id = $3 AND viewer_ticket_expires_at > now()
         AND state IN ('REQUESTED', 'ACTIVE')
       RETURNING *`,
      [enrollmentId, sha256Hex(ticket), staff.userId],
    );
    if (!row) throw new HttpError(401, 'INVALID_TICKET');
    assertTenantAccess(staff, row['tenant_id']);
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'ENROLLMENT_VIEWER_CONNECTED',
      target: enrollmentId,
      data: { account_id: row['account_id'], role: staff.role },
    });
    return row;
  });
}

export async function cancelEnrollment(cloud: Cloud, staff: StaffPrincipal, enrollmentId: string): Promise<EnrollmentEnd> {
  return cloud.db.tx(async (tx) => {
    const row = await tx.one('SELECT * FROM enrollment_sessions WHERE enrollment_id = $1 FOR UPDATE', [enrollmentId]);
    if (!row) throw notFound('NO_SUCH_ENROLLMENT');
    assertTenantAccess(staff, row['tenant_id']);
    if (!OPEN_STATES.includes(row['state'])) return endOf(row);
    return closeOut(tx, row, 'CANCELLED', null, { type: 'staff', id: staff.userId });
  });
}

/**
 * Run by the cloud's timer: requests nobody picked up, live sessions past their hard end, and every open session of a
 * dealership computer that was revoked (it may be lost or stolen, so it gets no more keystrokes).
 */
export async function expireEnrollments(cloud: Cloud): Promise<EnrollmentEnd[]> {
  return cloud.db.tx(async (tx) => {
    const rows = await tx.query(
      `SELECT e.*, d.status AS device_status FROM enrollment_sessions e JOIN devices d ON d.device_id = e.device_id
       WHERE e.state IN ('REQUESTED', 'ACTIVE') AND (e.expires_at < now() OR d.status <> 'ACTIVE')
       ORDER BY e.created_at FOR UPDATE OF e SKIP LOCKED`,
    );
    const ended: EnrollmentEnd[] = [];
    for (const row of rows) {
      ended.push(
        row['device_status'] !== 'ACTIVE'
          ? await closeOut(tx, row, 'FAILED', 'DEVICE_REVOKED', SYSTEM, 'DEVICE_REVOKED')
          : await closeOut(tx, row, 'EXPIRED', staleReason(row), SYSTEM),
      );
    }
    return ended;
  });
}

/**
 * For revokeDevice, as the first lock it takes (sessions come first in the lock order): the device's open sessions,
 * oldest first, the same order startEnrollment locks them in.
 */
export async function lockOpenEnrollmentsForDevice(tx: Db, deviceId: string): Promise<Row[]> {
  return tx.query("SELECT * FROM enrollment_sessions WHERE device_id = $1 AND state IN ('REQUESTED', 'ACTIVE') ORDER BY created_at FOR UPDATE", [
    deviceId,
  ]);
}

/** The device's open session ids, read without a lock (revokeDevice's check for a start that committed meanwhile). */
export async function openEnrollmentIdsForDevice(tx: Db, deviceId: string): Promise<string[]> {
  const rows = await tx.query("SELECT enrollment_id FROM enrollment_sessions WHERE device_id = $1 AND state IN ('REQUESTED', 'ACTIVE')", [deviceId]);
  return rows.map((row) => String(row['enrollment_id']));
}

/**
 * revokeDevice ends the sessions it locked with lockOpenEnrollmentsForDevice: FAILED (DEVICE_REVOKED), and each
 * account NEEDS_ATTENTION (DEVICE_REVOKED). The live links close on the relay's next sweep, which reads these rows.
 */
export async function endEnrollmentsOfRevokedDevice(tx: Db, rows: Row[], staffUserId: string): Promise<EnrollmentEnd[]> {
  const ended: EnrollmentEnd[] = [];
  for (const row of rows) ended.push(await closeOut(tx, row, 'FAILED', 'DEVICE_REVOKED', { type: 'staff', id: staffUserId }, 'DEVICE_REVOKED'));
  return ended;
}

/**
 * Sign-ins waiting for this device, handed out in the heartbeat response. Each carries a profile grant (the cloud's
 * signature that this device may hold this account's browser profile) when, and only when, the account is assigned to
 * this very device in this device's tenant and dealership: root on the box provisions the profile's lock anchor only
 * against that signature (src/ops/profile-anchor.ts).
 */
export async function pendingEnrollmentsForDevice(db: Db, device: DevicePrincipal, signingPrivateKeyPem?: string): Promise<EnrollmentRequest[]> {
  const rows = await db.query(
    `SELECT e.enrollment_id, a.account_id, a.platform, a.platform_base_url, a.external_handle,
            a.tenant_id AS account_tenant_id, a.dealership_id AS account_dealership_id, a.device_id AS account_device_id
     FROM enrollment_sessions e JOIN accounts a ON a.account_id = e.account_id
     WHERE e.device_id = $1 AND e.tenant_id = $2 AND e.state = 'REQUESTED' AND e.expires_at > now()
     ORDER BY e.created_at`,
    [device.deviceId, device.tenantId],
  );
  return rows.map((row): EnrollmentRequest => {
    if (isSessionCheck(row)) {
      // No profile grant: a session check never creates a profile.
      return {
        enrollment_id: row['enrollment_id'],
        account: accountTarget(row),
        idle_seconds: SESSION_CHECK_LIMITS.idleSeconds,
        max_seconds: SESSION_CHECK_LIMITS.maxSeconds,
        mode: 'session_check',
      };
    }
    const request: EnrollmentRequest = {
      enrollment_id: row['enrollment_id'],
      account: accountTarget(row),
      idle_seconds: ENROLLMENT_LIMITS.idleSeconds,
      max_seconds: ENROLLMENT_LIMITS.maxSeconds,
    };
    const assignedHere =
      row['account_device_id'] === device.deviceId && row['account_tenant_id'] === device.tenantId && row['account_dealership_id'] === device.dealershipId;
    if (signingPrivateKeyPem && assignedHere) {
      const fields = { tenant_id: device.tenantId, dealership_id: device.dealershipId, device_id: device.deviceId, account_id: String(row['account_id']) };
      request.profile_grant = signB64(signingPrivateKeyPem, profileGrantText(fields));
    }
    return request;
  });
}

/** The session row, locked, only for its own device and only while that device is ACTIVE (a revoked box gets nothing). */
async function lockForDevice(tx: Db, device: DevicePrincipal, enrollmentId: string): Promise<Row> {
  const row = await tx.one(
    `SELECT e.*, (e.expires_at > now()) AS fresh FROM enrollment_sessions e JOIN devices d ON d.device_id = e.device_id
     WHERE e.enrollment_id = $1 AND e.device_id = $2 AND e.tenant_id = $3 AND d.status = 'ACTIVE'
     FOR UPDATE OF e`,
    [enrollmentId, device.deviceId, device.tenantId],
  );
  if (!row) throw notFound('NO_SUCH_ENROLLMENT');
  return row;
}

/**
 * The worker opened its stream: the session goes live. Checked again here because claimJob reads the account status
 * without a lock, so on real PostgreSQL a claim can land between "start" and "connect".
 */
export async function activateEnrollment(cloud: Cloud, device: DevicePrincipal, enrollmentId: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const row = await lockForDevice(tx, device, enrollmentId);
    if (row['state'] !== 'REQUESTED' || !row['fresh']) throw new HttpError(409, 'ENROLLMENT_NOT_REQUESTED');
    if (await hasActiveJob(tx, row['account_id'])) throw new HttpError(409, 'ACCOUNT_BUSY');
    const updated = (await tx.one(
      `UPDATE enrollment_sessions SET state = 'ACTIVE', started_at = now(), expires_at = now() + make_interval(secs => $2)
       WHERE enrollment_id = $1 RETURNING *`,
      [enrollmentId, (isSessionCheck(row) ? SESSION_CHECK_LIMITS.maxSeconds : ENROLLMENT_LIMITS.maxSeconds) + ENROLLMENT_LIMITS.graceSeconds],
    ))!;
    await tx.query("UPDATE accounts SET status = 'ENROLLING', status_reason = NULL, updated_at = now() WHERE account_id = $1 AND status <> 'DISABLED'", [
      row['account_id'],
    ]);
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'device',
      actorId: device.deviceId,
      action: isSessionCheck(row) ? 'SESSION_CHECK_ACTIVE' : 'ENROLLMENT_ACTIVE',
      target: enrollmentId,
      data: { account_id: row['account_id'] },
    });
    return updated;
  });
}

/**
 * The worker's session check. LOGGED_IN (as the expected user: the adapter compares the handle) completes the session
 * and makes the account READY. After "I'm signed in", anything else keeps the session open so the salesperson can
 * finish. After a timeout it ends the session.
 */
export async function recordEnrollmentCheck(
  cloud: Cloud,
  device: DevicePrincipal,
  enrollmentId: string,
  check: { trigger: 'finish' | 'timeout'; sessionState: SessionState | null },
): Promise<EnrollmentEnd & { ended: boolean }> {
  return cloud.db.tx(async (tx) => {
    const row = await lockForDevice(tx, device, enrollmentId);
    if (row['state'] === 'REQUESTED') throw new HttpError(409, 'ENROLLMENT_NOT_ACTIVE');
    if (row['state'] !== 'ACTIVE') return { ...endOf(row), ended: true };
    const actor: Actor = { type: 'device', id: device.deviceId };
    if (check.sessionState === 'LOGGED_IN') return { ...(await closeOut(tx, row, 'COMPLETED', null, actor)), ended: true };
    const reason = check.sessionState ?? 'CHECK_FAILED';
    if (check.trigger === 'timeout') return { ...(await closeOut(tx, row, 'EXPIRED', reason, actor)), ended: true };
    // A session check has one answer: anything but LOGGED_IN ends it, and the account leaves READY.
    if (isSessionCheck(row)) return { ...(await closeOut(tx, row, 'FAILED', reason, actor)), ended: true };
    await audit(tx, {
      tenantId: row['tenant_id'],
      actorType: 'device',
      actorId: device.deviceId,
      action: 'ENROLLMENT_NOT_SIGNED_IN_YET',
      target: enrollmentId,
      data: { session_state: reason },
    });
    return { enrollment_id: enrollmentId, account_id: row['account_id'], state: 'ACTIVE', reason, ended: false };
  });
}

/** The worker could not run the session (unsupported platform, browser error, shutdown) or its stream dropped. */
export async function failEnrollment(cloud: Cloud, device: DevicePrincipal, enrollmentId: string, reason: string): Promise<EnrollmentEnd> {
  return cloud.db.tx(async (tx) => {
    const row = await lockForDevice(tx, device, enrollmentId);
    if (!OPEN_STATES.includes(row['state'])) return endOf(row);
    return closeOut(tx, row, 'FAILED', reason, { type: 'device', id: device.deviceId });
  });
}

/**
 * Run once when the cloud starts. A live session's links to its worker and viewer lived in the memory of the cloud
 * process that stopped, so it cannot go on: it ends FAILED (CLOUD_RESTARTED). Requests still waiting for pickup stay.
 * This assumes one cloud process per database, as in the pilot.
 */
export async function failInterruptedEnrollments(cloud: Cloud): Promise<EnrollmentEnd[]> {
  return cloud.db.tx(async (tx) => {
    const rows = await tx.query("SELECT * FROM enrollment_sessions WHERE state = 'ACTIVE' ORDER BY created_at FOR UPDATE");
    const ended: EnrollmentEnd[] = [];
    for (const row of rows) ended.push(await closeOut(tx, row, 'FAILED', 'CLOUD_RESTARTED', SYSTEM));
    return ended;
  });
}
