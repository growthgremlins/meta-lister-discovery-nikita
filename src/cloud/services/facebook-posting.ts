import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { signInPathRefusal } from './enrollment.js';
import { localTime } from './pilot-policy.js';
import { assertTenantAccess, audit, iso, notFound } from './util.js';

/*
 * The Facebook posting switch per account (task pil-db-facebook-posting-switch, owner decision D47; migration 0030).
 *
 * It replaces the cloud settings META_LISTER_PILOT_FACEBOOK_ACCOUNT and META_LISTER_PILOT_FACEBOOK_ACCOUNTS: a
 * facebook_marketplace account is a "pilot account" (pilot-gate.ts, pilot-policy.ts) exactly while its switch is on.
 * Only a Dreidas admin (platform_admin) switches it; tenant admins and operators see the state only. Every change is
 * audited (FACEBOOK_POSTING_ENABLED / FACEBOOK_POSTING_DISABLED: who, which account, when). There is no cap on the
 * number of enabled accounts (D47 supersedes the 1 to 4 of pil-4a/pil-4f).
 *
 * Switching off stops new Facebook work for that account at once, as an account outside the old list was treated:
 * the gate refuses new requests (PLATFORM_NOT_OPEN), the admission re-reads the switch inside the transaction that
 * makes the job, and claimJob holds queued unclaimed work (facebookPostingOnSql). A CLAIMED or SENDING job is never
 * interrupted, and an UNKNOWN job stays UNKNOWN: this module never touches jobs.
 * Switching on opens nothing else: every per-action approval, unattended policy, pause and assignment rule stays.
 * Live Facebook results stay against the unverified external gates O01/O02.
 */

export const FACEBOOK_PLATFORM = 'facebook_marketplace';

/** True while the account's Facebook posting switch is on. No row means off. */
export async function facebookPostingOn(db: Db, accountId: string): Promise<boolean> {
  return Boolean(await db.one('SELECT 1 AS on FROM facebook_posting WHERE account_id = $1 AND enabled', [accountId]));
}

/** Every account whose switch is on (all tenants, or one), oldest change first. No cap. */
export async function facebookPostingAccountIds(db: Db, tenantId: string | null = null): Promise<string[]> {
  const rows = await db.query(
    'SELECT account_id FROM facebook_posting WHERE enabled AND ($1::text IS NULL OR tenant_id = $1) ORDER BY changed_at, account_id',
    [tenantId],
  );
  return rows.map((r) => r['account_id'] as string);
}

/**
 * What the dashboard banner says about Facebook (dsh-banner-live): `live` = accounts with posting on in scope (one
 * tenant, or all for null), `warmUp` = those with an UNATTENDED policy still inside the days of their daily ramp
 * (day counted from the policy's activation in the dealership's time zone, as the admission does).
 */
export async function facebookLiveCounts(db: Db, tenantId: string | null, now: Date = new Date()): Promise<{ live: number; warmUp: number }> {
  const rows = await db.query(
    `SELECT pp.mode, pp.daily_ramp, pp.activated_at, d.timezone
       FROM facebook_posting fp
       LEFT JOIN pilot_policies pp ON pp.account_id = fp.account_id
       LEFT JOIN dealerships d ON d.dealership_id = fp.dealership_id
      WHERE fp.enabled AND ($1::text IS NULL OR fp.tenant_id = $1)`,
    [tenantId],
  );
  let warmUp = 0;
  for (const r of rows) {
    if (r['mode'] !== 'UNATTENDED' || !r['activated_at']) continue;
    const ramp = (r['daily_ramp'] ?? []) as unknown[];
    if (rampDay(new Date(r['activated_at']), String(r['timezone'] ?? 'UTC'), now) <= ramp.length) warmUp++;
  }
  return { live: rows.length, warmUp };
}

/**
 * The day of the ramp an UNATTENDED policy is on (1 on the day it was activated), counted in the dealership's time zone
 * as the admission does. The account is warming up while this is at most the number of ramp days.
 */
export function rampDay(activatedAt: Date, tz: string, now: Date = new Date()): number {
  return Math.max(1, localTime(now, tz).day - localTime(activatedAt, tz).day + 1);
}

/** The SQL condition "this account's Facebook posting switch is on", for a query with the accounts row as `alias`. */
export const facebookPostingOnSql = (alias: string): string =>
  `EXISTS (SELECT 1 FROM facebook_posting fp WHERE fp.account_id = ${alias}.account_id AND fp.enabled)`;

export interface FacebookPostingView {
  account_id: string;
  tenant_id: string;
  dealership_id: string;
  enabled: boolean;
  changed_at: string | null;
  changed_by: string | null;
}

const view = (account: Row, row: Row | null | undefined): FacebookPostingView => ({
  account_id: account['account_id'],
  tenant_id: account['tenant_id'],
  dealership_id: account['dealership_id'],
  enabled: row?.['enabled'] === true,
  changed_at: row ? iso(row['changed_at']) : null,
  changed_by: row ? (row['changed_by'] as string) : null,
});

/** 404 across tenants (before any other refusal, so another tenant's account is never confirmed to exist). */
async function loadAccount(tx: Db, staff: StaffPrincipal, accountId: string, lock: boolean): Promise<Row> {
  const account = await tx.one(`SELECT * FROM accounts WHERE account_id = $1${lock ? ' FOR KEY SHARE' : ''}`, [accountId]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  assertTenantAccess(staff, account['tenant_id']);
  return account;
}

/**
 * Reads the switch with who changed it last, for the admin JSON API: a platform_admin only, with the same refusals in
 * the same order as setFacebookPosting (404 across tenants, 403 PLATFORM_ADMIN_ONLY, 409 NOT_A_FACEBOOK_ACCOUNT). The
 * dashboard shows the bare state to every staff member of the tenant through facebookPostingAccountIds.
 */
export async function getFacebookPosting(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<FacebookPostingView> {
  return cloud.db.tx(async (tx) => {
    const account = await loadAccount(tx, staff, accountId, false);
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    if (account['platform'] !== FACEBOOK_PLATFORM) throw new HttpError(409, 'NOT_A_FACEBOOK_ACCOUNT');
    return view(account, await tx.one('SELECT * FROM facebook_posting WHERE account_id = $1', [accountId]));
  });
}

/**
 * Switches Facebook posting on or off for one account. Refusals, in order: a missing account 404 NO_SUCH_ACCOUNT and
 * another tenant's account 404 NOT_FOUND; anyone but a platform_admin 403 PLATFORM_ADMIN_ONLY; a non-Facebook account (testmarket) 409
 * NOT_A_FACEBOOK_ACCOUNT; switching on an account that fails the Facebook account rules (exactly FACEBOOK_BASE_URL and a
 * valid handle, signInPathRefusal) 409 with that rule's code. Switching off is always allowed on a Facebook account, so
 * a bad row can always be stopped. Setting the state it already has changes nothing and audits nothing.
 */
export async function setFacebookPosting(cloud: Cloud, staff: StaffPrincipal, accountId: string, on: boolean): Promise<FacebookPostingView> {
  if (typeof on !== 'boolean') throw new HttpError(400, 'INVALID_INPUT', 'enabled: must be true or false');
  return cloud.db.tx(async (tx) => {
    const account = await loadAccount(tx, staff, accountId, true);
    if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
    if (account['platform'] !== FACEBOOK_PLATFORM) throw new HttpError(409, 'NOT_A_FACEBOOK_ACCOUNT');
    if (on) {
      const refusal = signInPathRefusal(account, { facebookSignIn: true });
      if (refusal) throw refusal;
    }
    const before = await tx.one('SELECT * FROM facebook_posting WHERE account_id = $1 FOR UPDATE', [accountId]);
    if ((before?.['enabled'] === true) === on) return view(account, before);
    const row = (await tx.one(
      `INSERT INTO facebook_posting (account_id, tenant_id, dealership_id, enabled, changed_at, changed_by)
       VALUES ($1, $2, $3, $4, now(), $5)
       ON CONFLICT (account_id) DO UPDATE SET enabled = EXCLUDED.enabled, changed_at = EXCLUDED.changed_at, changed_by = EXCLUDED.changed_by
       RETURNING *`,
      [accountId, account['tenant_id'], account['dealership_id'], on, staff.userId],
    ))!;
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: on ? 'FACEBOOK_POSTING_ENABLED' : 'FACEBOOK_POSTING_DISABLED',
      target: accountId,
      data: { account_id: accountId, dealership_id: account['dealership_id'], changed_at: iso(row['changed_at']) },
    });
    return view(account, row);
  });
}
