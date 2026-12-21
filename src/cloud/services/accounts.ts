import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { testmarketAddressProblem } from '../../shared/test-hosts.js';
import { FACEBOOK_BASE_URL, facebookAddressProblem, normalizeFacebookHandle, type AccountTarget, type Platform } from '../../shared/protocol.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { assertTenantAccess, audit, notFound } from './util.js';

const PLATFORMS: ReadonlySet<string> = new Set<Platform>(['testmarket', 'facebook_marketplace']);

/**
 * #458 (owner, 2026-12-12): the reply mode a salesperson added on the dashboard or through the admin API starts in: a
 * Facebook account REVIEW (a person approves every reply), any other (testmarket) OFF. createAccount alone keeps OFF.
 */
export const newAccountReplyMode = (platform: string): 'OFF' | 'REVIEW' => (platform === 'facebook_marketplace' ? 'REVIEW' : 'OFF');

export async function createAccount(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: {
    deviceId: string;
    displayName: string;
    platform: string;
    platformBaseUrl?: string | null;
    externalHandle?: string | null;
    autoReply?: boolean;
    /** #458: the reply mode to start in (the table default, OFF, when absent). */
    replyMode?: 'OFF' | 'REVIEW' | 'AUTO';
  },
): Promise<Row> {
  if (!PLATFORMS.has(input.platform)) throw new HttpError(400, 'UNKNOWN_PLATFORM');
  // A testmarket account may only point at our own test app: never a live site before the owner's GO.
  if (input.platform === 'testmarket' && input.platformBaseUrl) {
    const problem = testmarketAddressProblem(input.platformBaseUrl);
    if (problem) throw new HttpError(400, 'TESTMARKET_ADDRESS_NOT_ALLOWED', `a testmarket account's web address ${problem}`);
  }
  let platformBaseUrl = input.platformBaseUrl ?? null;
  let externalHandle = input.externalHandle ?? null;
  if (input.platform === 'facebook_marketplace' && cloud.config.facebookSignIn) {
    const checked = checkedFacebookAccount(platformBaseUrl, externalHandle, 400);
    platformBaseUrl = checked.platformBaseUrl;
    externalHandle = checked.externalHandle;
  }
  return cloud.db.tx(async (tx) => {
    // FOR KEY SHARE holds off revokeDevice (FOR UPDATE) until the account exists, so the revoke then flags it; a revoke
    // that committed first is seen here as REVOKED.
    const device = await tx.one('SELECT * FROM devices WHERE device_id = $1 FOR KEY SHARE', [input.deviceId]);
    if (!device) throw notFound('NO_SUCH_DEVICE');
    assertTenantAccess(staff, device['tenant_id']);
    if (device['status'] === 'REVOKED') throw new HttpError(409, 'DEVICE_REVOKED');
    if (device['status'] !== 'ACTIVE') throw new HttpError(409, 'DEVICE_NOT_ACTIVE');
    const account = await tx.one(
      `INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform, platform_base_url, external_handle, auto_reply, reply_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10, 'OFF')) RETURNING *`,
      [
        newId('acc'),
        device['tenant_id'],
        device['dealership_id'],
        device['device_id'],
        input.displayName,
        input.platform,
        platformBaseUrl,
        externalHandle,
        input.autoReply ?? true,
        input.replyMode ?? null,
      ],
    );
    await audit(tx, { tenantId: device['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'ACCOUNT_CREATED', target: account!['account_id'] });
    return account!;
  });
}

/**
 * The Facebook account rules while META_LISTER_FACEBOOK_SIGN_IN is on at the cloud (task sgn-1): the web address must
 * be exactly FACEBOOK_BASE_URL and the handle must be one the session check can compare with the signed-in
 * profile (a vanity name or numeric id; a full profile address is accepted). Returns the stored forms. With the
 * setting off nothing here runs, so Facebook accounts keep today's loose rules.
 */
export function checkedFacebookAccount(
  address: string | null | undefined,
  handle: string | null | undefined,
  status: 400 | 409,
): { platformBaseUrl: string; externalHandle: string } {
  const problem = typeof address === 'string' && address !== '' ? facebookAddressProblem(address) : `must be exactly ${FACEBOOK_BASE_URL}`;
  if (problem) throw new HttpError(status, 'FACEBOOK_ADDRESS_NOT_ALLOWED', `a Facebook account's web address ${problem}`);
  const normalized = normalizeFacebookHandle(handle);
  if (!normalized) {
    throw new HttpError(
      status,
      'FACEBOOK_HANDLE_INVALID',
      `a Facebook account needs the salesperson's profile name or number (for example jane.doe.42 or ${FACEBOOK_BASE_URL}/jane.doe.42)`,
    );
  }
  return { platformBaseUrl: FACEBOOK_BASE_URL, externalHandle: normalized };
}

/**
 * Marks an account usable after the salesperson enrolled (or re-enrolled) it. Jobs still re-check the session. While a
 * remote sign-in is open, only that sign-in's own check may make the account READY (one controller at a time, B05).
 * A DISABLED account is refused (409 ACCOUNT_DISABLED): only staff's enable (setAccountEnabled) brings it back.
 * With Facebook sign-in on (sgn-1), a Facebook account is never made READY by hand (409 READY_NEEDS_SESSION_CHECK):
 * only a session check that sees the expected user signed in does it.
 */
export async function setAccountReady(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<Row> {
  const account = await cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  if (account['platform'] === 'facebook_marketplace' && cloud.config.facebookSignIn) {
    throw new HttpError(409, 'READY_NEEDS_SESSION_CHECK', 'a Facebook account becomes READY only when a session check finds the salesperson signed in');
  }
  // The WHERE is the guard: a disable or sign-in committed after the read above still stops the update.
  const updated = await cloud.db.one(
    `UPDATE accounts SET status = 'READY', status_reason = NULL, updated_at = now()
     WHERE account_id = $1 AND status NOT IN ('ENROLLING', 'DISABLED')
       AND NOT EXISTS (SELECT 1 FROM enrollment_sessions e WHERE e.account_id = $1 AND e.state IN ('REQUESTED', 'ACTIVE'))
     RETURNING *`,
    [accountId],
  );
  if (!updated) {
    const current = await cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [accountId]);
    throw new HttpError(409, current?.['status'] === 'DISABLED' ? 'ACCOUNT_DISABLED' : 'ENROLLMENT_OPEN');
  }
  await audit(cloud.db, { tenantId: account['tenant_id'], actorType: 'staff', actorId: staff.userId, action: 'ACCOUNT_READY', target: accountId });
  return updated;
}

/**
 * Pauses an account after a session problem (M10). A DISABLED account stays DISABLED: a job handed out before the
 * disable that comes back ACCOUNT_NOT_READY must not turn it into NEEDS_ATTENTION, which a sign-in could make READY.
 */
export async function pauseAccount(db: Db, accountId: string, reason: string): Promise<void> {
  await db.query(
    "UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = $2, updated_at = now() WHERE account_id = $1 AND status <> 'DISABLED'",
    [accountId, reason],
  );
}

export function accountTarget(account: Row): AccountTarget {
  return {
    account_id: account['account_id'],
    platform: account['platform'],
    platform_base_url: account['platform_base_url'] ?? null,
    expected_handle: account['external_handle'] ?? null,
  };
}

/**
 * The accounts staff may see. inbox_sync_scheduled_at is when the inbox scheduler (ops-4, inbox-schedule.ts) last asked
 * for this account's inbox sync, or null; its operation keys start with sync_inbox:auto: (SCHEDULED_INBOX_KEY_PREFIX).
 */
export async function listAccounts(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query(
    `SELECT a.*,
            (SELECT max(o.created_at) FROM business_operations o
              WHERE o.tenant_id = a.tenant_id AND o.account_id = a.account_id AND o.kind = 'SYNC_INBOX'
                AND o.operation_key LIKE 'sync_inbox:auto:%') AS inbox_sync_scheduled_at
     FROM accounts a WHERE ($1::text IS NULL OR a.tenant_id = $1) AND a.removed_at IS NULL ORDER BY a.created_at`,
    [staff.role === 'platform_admin' ? null : staff.tenantId],
  );
}
