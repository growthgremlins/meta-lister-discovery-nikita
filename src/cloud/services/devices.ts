import { randomBytes } from 'node:crypto';
import { isEd25519PublicKeyPem, randomToken, sha256Hex, verifyB64 } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { PROTOCOL_VERSION, type EnrollmentRequest, type Heartbeat } from '../../shared/protocol.js';
import { deviceAuthText } from '../../shared/signing.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { listDealershipOrigins } from './dealership-origins.js';
import { recordDeviceStats } from './device-stats.js';
import { endEnrollmentsOfRevokedDevice, lockOpenEnrollmentsForDevice, openEnrollmentIdsForDevice, pendingEnrollmentsForDevice } from './enrollment.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I; 32 symbols = 5 bits each
const CHALLENGE_SECONDS = 120;

function newPairingCode(): string {
  const chars = [...randomBytes(12)].map((b) => CODE_ALPHABET[b % 32]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

const codeHash = (code: string) => sha256Hex(code.trim().toUpperCase().replace(/\s+/g, ''));

export { deviceAuthText };

/** One-time code an operator types on the box at install time. 60 bits of entropy, 15 minutes by default. */
export async function createPairingCode(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { dealershipId: string; deviceName: string },
): Promise<{ code: string; expires_at: string }> {
  const dealership = await cloud.db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [input.dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);
  const code = newPairingCode();
  const row = await cloud.db.one(
    `INSERT INTO pairing_codes (code_hash, tenant_id, dealership_id, device_name, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING expires_at`,
    [codeHash(code), dealership['tenant_id'], dealership['dealership_id'], input.deviceName, staff.userId, cloud.config.pairingCodeTtlSeconds],
  );
  await audit(cloud.db, { tenantId: dealership['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'PAIRING_CODE_CREATED', target: input.dealershipId });
  return { code, expires_at: iso(row!['expires_at']) };
}

export async function pairDevice(
  cloud: Cloud,
  input: { code: string; publicKeyPem: string; deviceName?: string; agentVersion?: string },
): Promise<{ device_id: string; tenant_id: string; dealership_id: string; cloud_signing_public_key_pem: string; protocol_version: number }> {
  if (!isEd25519PublicKeyPem(input.publicKeyPem)) throw new HttpError(400, 'INVALID_PUBLIC_KEY');
  return cloud.db.tx(async (tx) => {
    const pairing = await tx.one('SELECT *, (expires_at > now()) AS fresh FROM pairing_codes WHERE code_hash = $1 FOR UPDATE', [
      codeHash(input.code),
    ]);
    if (!pairing || pairing['used_at'] || !pairing['fresh']) throw new HttpError(400, 'INVALID_PAIRING_CODE');
    const deviceId = newId('dev');
    await tx.query(
      `INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem, agent_version, protocol_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [deviceId, pairing['tenant_id'], pairing['dealership_id'], input.deviceName ?? pairing['device_name'], input.publicKeyPem, input.agentVersion ?? null, PROTOCOL_VERSION],
    );
    await tx.query('UPDATE pairing_codes SET used_at = now(), used_by_device_id = $2 WHERE code_hash = $1', [pairing['code_hash'], deviceId]);
    await audit(tx, { tenantId: pairing['tenant_id'], actorType: 'device', actorId: deviceId, action: 'DEVICE_PAIRED', target: pairing['dealership_id'] });
    return {
      device_id: deviceId,
      tenant_id: pairing['tenant_id'],
      dealership_id: pairing['dealership_id'],
      cloud_signing_public_key_pem: cloud.config.signingKey.publicKeyPem,
      protocol_version: PROTOCOL_VERSION,
    };
  });
}

export async function issueChallenge(cloud: Cloud, deviceId: string): Promise<{ nonce: string; expires_at: string }> {
  const device = await cloud.db.one('SELECT status FROM devices WHERE device_id = $1', [deviceId]);
  if (!device) throw notFound('NO_SUCH_DEVICE');
  if (device['status'] !== 'ACTIVE') throw new HttpError(403, 'DEVICE_NOT_ACTIVE');
  const nonce = randomToken(24);
  const row = await cloud.db.one(
    'INSERT INTO device_challenges (nonce, device_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3)) RETURNING expires_at',
    [nonce, deviceId, CHALLENGE_SECONDS],
  );
  return { nonce, expires_at: iso(row!['expires_at']) };
}

/** Exchanges a signed challenge for a short-lived bearer token. The device's private key never leaves the box. */
export async function issueDeviceToken(
  cloud: Cloud,
  input: { deviceId: string; nonce: string; signature: string },
): Promise<{ token: string; expires_at: string }> {
  return cloud.db.tx(async (tx) => {
    const challenge = await tx.one(
      `SELECT c.*, (c.expires_at > now()) AS fresh, d.public_key_pem, d.status FROM device_challenges c
       JOIN devices d ON d.device_id = c.device_id WHERE c.nonce = $1 AND c.device_id = $2 FOR UPDATE OF c`,
      [input.nonce, input.deviceId],
    );
    if (!challenge || challenge['used_at'] || !challenge['fresh']) throw new HttpError(401, 'INVALID_CHALLENGE');
    if (challenge['status'] !== 'ACTIVE') throw new HttpError(403, 'DEVICE_NOT_ACTIVE');
    if (!verifyB64(challenge['public_key_pem'], deviceAuthText(input.deviceId, input.nonce), input.signature)) {
      throw new HttpError(401, 'BAD_SIGNATURE');
    }
    await tx.query('UPDATE device_challenges SET used_at = now() WHERE nonce = $1', [input.nonce]);
    const token = randomToken();
    const row = await tx.one(
      'INSERT INTO device_tokens (token_hash, device_id, expires_at) VALUES ($1, $2, now() + make_interval(secs => $3)) RETURNING expires_at',
      [sha256Hex(token), input.deviceId, cloud.config.deviceTokenTtlSeconds],
    );
    return { token, expires_at: iso(row!['expires_at']) };
  });
}

export async function authenticateDevice(cloud: Cloud, token: string): Promise<DevicePrincipal | null> {
  const row = await cloud.db.one(
    `SELECT d.device_id, d.tenant_id, d.dealership_id FROM device_tokens t JOIN devices d ON d.device_id = t.device_id
     WHERE t.token_hash = $1 AND t.expires_at > now() AND d.status = 'ACTIVE'`,
    [sha256Hex(token)],
  );
  return row ? { kind: 'device', deviceId: row['device_id'], tenantId: row['tenant_id'], dealershipId: row['dealership_id'] } : null;
}

/** A sign-in started on the box after revokeDevice locked its sign-ins: the revoke starts over to lock it in order. */
class LateEnrollment extends Error {}
const REVOKE_ATTEMPTS = 3;

/**
 * Revokes a computer in one transaction: its open sign-ins end, its tokens go, its QUEUED jobs are cancelled and its
 * accounts are flagged NEEDS_ATTENTION (DEVICE_REVOKED). A box that is already revoked answers 409 ALREADY_REVOKED. Locks follow the order in onboarding.ts: the box's open
 * sign-ins, then its accounts, then the device, then the jobs.
 */
export async function revokeDevice(cloud: Cloud, staff: StaffPrincipal, deviceId: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await revokeOnce(cloud, staff, deviceId);
    } catch (err) {
      if (!(err instanceof LateEnrollment)) throw err;
      if (attempt >= REVOKE_ATTEMPTS) throw new HttpError(409, 'DEVICE_BUSY_TRY_AGAIN');
    }
  }
}

async function revokeOnce(cloud: Cloud, staff: StaffPrincipal, deviceId: string): Promise<void> {
  await cloud.db.tx(async (tx) => {
    // The 404 check reads the device unlocked: locking it before its accounts could deadlock with a move.
    const found = await tx.one('SELECT tenant_id FROM devices WHERE device_id = $1', [deviceId]);
    if (!found) throw notFound('NO_SUCH_DEVICE');
    assertTenantAccess(staff, found['tenant_id']);
    // Sign-ins first, as startEnrollment and cancelEnrollment lock them before the account.
    const sessions = await lockOpenEnrollmentsForDevice(tx, deviceId);
    // FOR NO KEY UPDATE still grants a job insert its foreign-key KEY SHARE on the account, so a job request (which
    // then waits for the device) cannot form a cycle with this.
    const lockAccounts = () =>
      tx.query('SELECT account_id FROM accounts WHERE device_id = $1 ORDER BY account_id FOR NO KEY UPDATE', [deviceId]);
    await lockAccounts();
    const device = await tx.one('SELECT * FROM devices WHERE device_id = $1 FOR UPDATE', [deviceId]);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    // Checked under the lock, so two revokes at once give one DEVICE_REVOKED audit and one 409 (onb-1).
    if (device['status'] !== 'ACTIVE') throw new HttpError(409, 'ALREADY_REVOKED');
    // With the device locked no account can arrive (a move or a new account needs KEY SHARE on it), but one may have
    // moved in while this waited for it: lock again so every account is held before its jobs.
    await lockAccounts();
    // A start that committed after the sign-ins were locked but before the device was (its insert needs KEY SHARE on
    // the device, so none can commit from here on) is not locked yet. Locking it now would break the order and could
    // deadlock with a start or cancel holding it, so the whole revoke rolls back and starts over.
    const locked = new Set(sessions.map((row) => String(row['enrollment_id'])));
    if ((await openEnrollmentIdsForDevice(tx, deviceId)).some((id) => !locked.has(id))) throw new LateEnrollment();
    // The box is gone, so its accounts' waiting work can never run there. Only QUEUED jobs (provably never sent) are
    // cancelled. CLAIMED/SENDING/UNKNOWN stay for the reaper and reconciliation: completeJob locks such a job before
    // its account, which cannot cycle with this because only QUEUED jobs are locked here.
    const queued = await tx.query(
      `SELECT j.job_id, j.operation_id FROM jobs j JOIN accounts a ON a.account_id = j.account_id
       WHERE a.device_id = $1 AND j.state = 'QUEUED' ORDER BY j.job_id FOR UPDATE OF j`,
      [deviceId],
    );
    // It may be lost or stolen, so it gets no more keystrokes: its sign-ins end here, not at the next sweep.
    const ended = await endEnrollmentsOfRevokedDevice(tx, sessions, staff.userId);
    // The box's inventory agent goes with it: its key is forgotten and its tokens are deleted, so it can neither keep
    // polling nor sign in again (services/device-agents.ts).
    await tx.query("UPDATE devices SET status = 'REVOKED', revoked_at = now(), inventory_agent_public_key_pem = NULL WHERE device_id = $1", [deviceId]);
    await tx.query('DELETE FROM device_tokens WHERE device_id = $1', [deviceId]);
    await tx.query('DELETE FROM device_agent_tokens WHERE device_id = $1', [deviceId]);
    for (const job of queued) {
      await tx.query(
        "UPDATE jobs SET state = 'CANCELLED', failure_reason = 'DEVICE_REVOKED', lease_expires_at = NULL, finished_at = now(), updated_at = now() WHERE job_id = $1",
        [job['job_id']],
      );
      await tx.query("UPDATE business_operations SET state = 'CANCELLED', updated_at = now() WHERE operation_id = $1 AND state = 'PENDING'", [job['operation_id']]);
    }
    const flagged = await tx.query(
      `UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = 'DEVICE_REVOKED', updated_at = now()
       WHERE device_id = $1 AND status IN ('PENDING_ENROLLMENT', 'READY', 'NEEDS_ATTENTION') RETURNING account_id`,
      [deviceId],
    );
    await audit(tx, {
      tenantId: device['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'DEVICE_REVOKED',
      target: deviceId,
      data: {
        cancelled_job_ids: queued.map((j) => j['job_id']),
        flagged_account_ids: flagged.map((a) => a['account_id']),
        ended_enrollment_ids: ended.map((e) => e.enrollment_id),
      },
    });
  });
}

export async function recordHeartbeat(
  cloud: Cloud,
  device: DevicePrincipal,
  heartbeat: Heartbeat,
): Promise<{ server_time: string; accounts: Row[]; enrollments: EnrollmentRequest[]; dealer_origins: string[] }> {
  // The previous heartbeat's uptime comes back from the same statement (locked row, so two beats cannot both miss it).
  const row = await cloud.db.one(
    `UPDATE devices d SET last_seen_at = now(), agent_version = $2, protocol_version = $3, last_heartbeat = $4::jsonb
     FROM (SELECT device_id, last_heartbeat -> 'stats' -> 'uptime_s' AS prev_uptime FROM devices WHERE device_id = $1 FOR UPDATE) p
     WHERE d.device_id = p.device_id RETURNING now() AS server_time, p.prev_uptime`,
    [device.deviceId, heartbeat.agent_version, heartbeat.protocol_version, JSON.stringify(heartbeat)],
  );
  // obs-1: uptime going backwards means the worker process started again. Recorded for the health rollup's crash-loop
  // count; nothing is restarted or retried because of it. Older workers that send no uptime record nothing.
  const previous = uptimeOf(row?.['prev_uptime']);
  const current = uptimeOf(heartbeat.stats?.['uptime_s']);
  if (previous !== null && current !== null && current < previous) {
    await audit(cloud.db, {
      tenantId: device.tenantId,
      actorType: 'device',
      actorId: device.deviceId,
      action: 'WORKER_RESTARTED',
      target: device.deviceId,
      data: { previous_uptime_s: previous, uptime_s: current },
    });
  }
  // Capacity history: one sample at most every 5 minutes. Never refuses or fails the heartbeat (device-stats.ts).
  await recordDeviceStats(cloud, device, heartbeat);
  const accounts = await cloud.db.query(
    `SELECT account_id, platform, platform_base_url, external_handle, status FROM accounts
     WHERE device_id = $1 AND status <> 'DISABLED' ORDER BY created_at`,
    [device.deviceId],
  );
  // Remote sign-ins waiting for this box (acceptance gate B). The worker opens its stream for each one.
  const enrollments = await pendingEnrollmentsForDevice(cloud.db, device, cloud.config.signingKey.privateKeyPem);
  // The website origins this box may open for its dealership's vehicle pages (dealership_origins). Always present,
  // possibly empty; older workers ignore the key.
  const dealer_origins = (await listDealershipOrigins(cloud.db, device.tenantId, device.dealershipId)).map((o) => o.origin);
  return { server_time: iso(row!['server_time']), accounts, enrollments, dealer_origins };
}

/** A worker uptime in seconds from a heartbeat, or null when absent or not a sane number. */
function uptimeOf(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}
