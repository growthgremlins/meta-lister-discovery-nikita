import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { FACEBOOK_PLATFORM } from './facebook-posting.js';
import { audit, notFound } from './util.js';

/*
 * The Store tick (#424, owner decision 2026-12-10, D96). Before Start warm-up, staff confirm on the dashboard Setup
 * page that the Store licence key is entered and "Choose photos before filling" is off in this salesperson's browser
 * profile on the box. Nothing on the box can report either setting, so the tick is the staff member's word, stored with
 * who gave it and when.
 *  - One row per account (store_ready_confirmations), with the tenant, dealership, account and the device the tick was
 *    made for. It counts only while the account is still on that box: a move to another box (another profile) needs a
 *    new tick.
 *  - Admins (tenant or platform) set or clear it; an operator gets 403 ADMIN_ONLY, another tenant's account 404, an
 *    account that is not on Facebook 409 NOT_A_FACEBOOK_ACCOUNT. Every change is audited (STORE_READY_CONFIRMED /
 *    STORE_READY_CLEARED).
 *  - It only gates a start (pilot-policy.ts warmUpBlockers, STORE_NOT_CONFIRMED). Clearing it never stops a warm-up
 *    that is already running; "Stop automatic posting" does that.
 * This module never talks to the box, the Store or Facebook.
 */

export interface StoreReadyView {
  account_id: string;
  /** The box the stored tick was made for; null when nothing was stored. */
  device_id: string | null;
  /** True only when ticked for the box the account is on now. */
  ready: boolean;
  changed_by: string | null;
  changed_at: string | null;
}

async function accountFor(db: Db, staff: StaffPrincipal, accountId: string, lock: boolean): Promise<Row> {
  const account = await db.one(
    `SELECT account_id, tenant_id, dealership_id, device_id, platform FROM accounts WHERE account_id = $1${lock ? ' FOR KEY SHARE' : ''}`,
    [accountId],
  );
  if (!account || (staff.role !== 'platform_admin' && staff.tenantId !== account['tenant_id'])) throw notFound('NO_SUCH_ACCOUNT');
  return account;
}

async function viewOf(db: Db, account: Row): Promise<StoreReadyView> {
  const row = await db.one('SELECT device_id, ready, changed_by, changed_at FROM store_ready_confirmations WHERE account_id = $1', [account['account_id']]);
  return {
    account_id: String(account['account_id']),
    device_id: row ? String(row['device_id']) : null,
    ready: Boolean(row?.['ready']) && row?.['device_id'] === account['device_id'],
    changed_by: row ? String(row['changed_by']) : null,
    changed_at: row ? new Date(row['changed_at'] as string).toISOString() : null,
  };
}

/** True when staff ticked the Store steps for `account` on the box it is on now (the warm-up readiness check). */
export async function storeReadyConfirmed(db: Db, account: Row): Promise<boolean> {
  const row = await db.one('SELECT 1 AS ok FROM store_ready_confirmations WHERE account_id = $1 AND device_id = $2 AND ready', [account['account_id'], account['device_id']]);
  return Boolean(row);
}

export async function getStoreReady(cloud: Cloud, staff: StaffPrincipal, accountId: string): Promise<StoreReadyView> {
  const account = await accountFor(cloud.db, staff, accountId, false);
  return viewOf(cloud.db, account);
}

/** Sets (`ready` true) or clears the tick for the account on its current box, audited. */
export async function setStoreReady(cloud: Cloud, staff: StaffPrincipal, accountId: string, ready: boolean): Promise<StoreReadyView> {
  return cloud.db.tx(async (tx) => {
    const account = await accountFor(tx, staff, accountId, true);
    if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
    if (account['platform'] !== FACEBOOK_PLATFORM) throw new HttpError(409, 'NOT_A_FACEBOOK_ACCOUNT');
    const was = (await viewOf(tx, account)).ready;
    await tx.query(
      `INSERT INTO store_ready_confirmations (account_id, tenant_id, dealership_id, device_id, ready, changed_by, changed_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (account_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, dealership_id = EXCLUDED.dealership_id, device_id = EXCLUDED.device_id,
         ready = EXCLUDED.ready, changed_by = EXCLUDED.changed_by, changed_at = EXCLUDED.changed_at`,
      [accountId, account['tenant_id'], account['dealership_id'], account['device_id'], ready, staff.userId],
    );
    await audit(tx, {
      tenantId: account['tenant_id'] as string,
      actorType: 'staff',
      actorId: staff.userId,
      action: ready ? 'STORE_READY_CONFIRMED' : 'STORE_READY_CLEARED',
      target: accountId,
      data: { account_id: accountId, dealership_id: account['dealership_id'], device_id: account['device_id'], ready, was },
    });
    return viewOf(tx, account);
  });
}
