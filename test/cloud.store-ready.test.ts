import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { setAccountCities } from '../src/cloud/services/account-locations.js';
import { createAccount } from '../src/cloud/services/accounts.js';
import { facebookPostingOn } from '../src/cloud/services/facebook-posting.js';
import { startWarmUp, warmUpBlockers, WARM_UP_BLOCKERS } from '../src/cloud/services/pilot-policy.js';
import { getStoreReady, setStoreReady, storeReadyConfirmed } from '../src/cloud/services/store-ready.js';
import { createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * #424, owner decision 2026-12-10 (D96): Start warm-up is refused until staff tick, on the Setup page, that the Store
 * licence key is entered and "Choose photos before filling" is off for that salesperson. The tick is stored per
 * account (tenant, dealership, device and account ids, who and when), audited, and only gates a start: clearing it never
 * stops a warm-up that is running. SIMULATED: every account is a row in the test database (PGlite); nothing talks to
 * Facebook, the Store, the G10 or cloudhost.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let operator: StaffPrincipal;
let otherTenantAdmin: StaffPrincipal;
let box: string;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'admin@store.test', role: 'tenant_admin', password: 'store-pass-SECRET-1' }));
  operator = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'op@store.test', role: 'operator', password: 'store-pass-SECRET-2' }));
  const other = await createTenant(t.cloud, 'Store Tenant B');
  otherTenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: other['tenant_id'] as string, email: 'admin@store-b.test', role: 'tenant_admin', password: 'store-pass-SECRET-3' }),
  );
  box = (await pairTestDevice(t)).device.deviceId;
  const sourceId = newId('src');
  await t.cloud.db.query(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id, refresh_interval_minutes, last_success_at)
     VALUES ($1, $2, $3, 'website_structured', 'Main website', $4, 'Recorded in the store-ready test', $5, 360, now())`,
    [sourceId, t.tenantId, t.dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId],
  );
  await addTestVehicle(t);
});

afterAll(async () => {
  await t.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
  t.cloud.config.pilotAutoAssign = false;
});

/** A signed-in Facebook account with a city, on the online box: everything but the Store tick. */
async function readyAccount(platform = 'facebook_marketplace'): Promise<string> {
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: box,
    displayName: `Store Seller ${++counter}`,
    platform,
    platformBaseUrl: platform === 'facebook_marketplace' ? 'https://www.facebook.com' : 'http://127.0.0.1:1',
    externalHandle: `store.seller.${counter}`,
  });
  const accountId = created['account_id'] as string;
  await t.cloud.db.query("UPDATE accounts SET status = 'READY', status_reason = NULL WHERE account_id = $1", [accountId]);
  if (platform === 'facebook_marketplace') await setAccountCities(t.cloud, t.admin, accountId, { cities: [{ label: 'Austin' }] });
  await t.cloud.db.query('UPDATE devices SET last_seen_at = now() WHERE device_id = $1', [box]);
  t.cloud.config.pilotUnattended = true;
  t.cloud.config.pilotAutoAssign = true;
  return accountId;
}

const account = async (accountId: string) => (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]))!;
const audits = (action: string, accountId: string) =>
  t.cloud.db.query('SELECT actor_id, tenant_id, data FROM audit_events WHERE action = $1 AND target = $2 ORDER BY at, audit_id', [action, accountId]);
const refused = (status: number, code: string) => expect.objectContaining({ status, code });

describe('0052_store_ready_confirmations', () => {
  it('holds one row per account with the tenant, dealership, device and account ids, and refuses a row for an unknown account', async () => {
    const columns = await t.cloud.db.query<{ column_name: string; is_nullable: string }>(
      "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'store_ready_confirmations' ORDER BY column_name",
    );
    expect(columns).toEqual([
      { column_name: 'account_id', is_nullable: 'NO' },
      { column_name: 'changed_at', is_nullable: 'NO' },
      { column_name: 'changed_by', is_nullable: 'NO' },
      { column_name: 'dealership_id', is_nullable: 'NO' },
      { column_name: 'device_id', is_nullable: 'NO' },
      { column_name: 'ready', is_nullable: 'NO' },
      { column_name: 'tenant_id', is_nullable: 'NO' },
    ]);
    await expect(
      t.cloud.db.query(
        `INSERT INTO store_ready_confirmations (account_id, tenant_id, dealership_id, device_id, ready, changed_by) VALUES ('acc_nobody', $1, $2, $3, true, 'usr_x')`,
        [t.tenantId, t.dealershipId, box],
      ),
    ).rejects.toThrow();
  });
});

describe('setting and clearing the Store tick', () => {
  it('stores who ticked it and when, for the account and its box, audited', async () => {
    const accountId = await readyAccount();
    expect(await getStoreReady(t.cloud, tenantAdmin, accountId)).toMatchObject({ account_id: accountId, ready: false, changed_by: null, changed_at: null });
    const view = await setStoreReady(t.cloud, tenantAdmin, accountId, true);
    expect(view).toMatchObject({ account_id: accountId, device_id: box, ready: true, changed_by: tenantAdmin.userId });
    expect(view.changed_at).toEqual(expect.any(String));
    expect(await t.cloud.db.one('SELECT tenant_id, dealership_id, device_id, ready, changed_by FROM store_ready_confirmations WHERE account_id = $1', [accountId])).toEqual({
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
      device_id: box,
      ready: true,
      changed_by: tenantAdmin.userId,
    });
    expect(await audits('STORE_READY_CONFIRMED', accountId)).toEqual([
      { actor_id: tenantAdmin.userId, tenant_id: t.tenantId, data: { account_id: accountId, dealership_id: t.dealershipId, device_id: box, ready: true, was: false } },
    ]);
    expect(await storeReadyConfirmed(t.cloud.db, await account(accountId))).toBe(true);

    const cleared = await setStoreReady(t.cloud, t.admin, accountId, false);
    expect(cleared).toMatchObject({ ready: false, changed_by: t.admin.userId });
    expect(await audits('STORE_READY_CLEARED', accountId)).toHaveLength(1);
    expect(await storeReadyConfirmed(t.cloud.db, await account(accountId))).toBe(false);
  });

  it('refuses another tenant (404), an operator (403) and an account that is not on Facebook (409)', async () => {
    const accountId = await readyAccount();
    await expect(setStoreReady(t.cloud, otherTenantAdmin, accountId, true)).rejects.toMatchObject(refused(404, 'NO_SUCH_ACCOUNT'));
    await expect(getStoreReady(t.cloud, otherTenantAdmin, accountId)).rejects.toMatchObject(refused(404, 'NO_SUCH_ACCOUNT'));
    await expect(setStoreReady(t.cloud, operator, accountId, true)).rejects.toMatchObject(refused(403, 'ADMIN_ONLY'));
    await expect(setStoreReady(t.cloud, tenantAdmin, 'acc_missing', true)).rejects.toMatchObject(refused(404, 'NO_SUCH_ACCOUNT'));
    const testmarket = await readyAccount('testmarket');
    await expect(setStoreReady(t.cloud, tenantAdmin, testmarket, true)).rejects.toMatchObject(refused(409, 'NOT_A_FACEBOOK_ACCOUNT'));
    expect(await t.cloud.db.query('SELECT 1 FROM store_ready_confirmations WHERE account_id = ANY($1)', [[accountId, testmarket]])).toEqual([]);
  });

  it('counts only for the box it was ticked on: after a move to another box it must be ticked again', async () => {
    const accountId = await readyAccount();
    await setStoreReady(t.cloud, tenantAdmin, accountId, true);
    const other = (await pairTestDevice(t)).device.deviceId;
    await t.cloud.db.query('UPDATE accounts SET device_id = $2 WHERE account_id = $1', [accountId, other]);
    expect(await storeReadyConfirmed(t.cloud.db, await account(accountId))).toBe(false);
    expect(await getStoreReady(t.cloud, tenantAdmin, accountId)).toMatchObject({ ready: false, device_id: box });
    await setStoreReady(t.cloud, tenantAdmin, accountId, true);
    expect(await getStoreReady(t.cloud, tenantAdmin, accountId)).toMatchObject({ ready: true, device_id: other });
  });
});

describe('Start warm-up and the Store tick', () => {
  it('lists STORE_NOT_CONFIRMED until the tick is set, right after the city', () => {
    expect(WARM_UP_BLOCKERS.indexOf('STORE_NOT_CONFIRMED')).toBe(WARM_UP_BLOCKERS.indexOf('NO_CITY') + 1);
  });

  it('refuses the start with 409 WARM_UP_NOT_READY until the tick is set, then starts', async () => {
    const accountId = await readyAccount();
    expect(await warmUpBlockers(t.cloud.db, t.cloud, await account(accountId))).toEqual(['STORE_NOT_CONFIRMED']);
    await expect(startWarmUp(t.cloud, t.admin, accountId)).rejects.toMatchObject(refused(409, 'WARM_UP_NOT_READY'));
    await expect(startWarmUp(t.cloud, t.admin, accountId)).rejects.toThrow(/STORE_NOT_CONFIRMED/);
    expect(await facebookPostingOn(t.cloud.db, accountId)).toBe(false);

    await setStoreReady(t.cloud, tenantAdmin, accountId, true);
    expect(await warmUpBlockers(t.cloud.db, t.cloud, await account(accountId))).toEqual([]);
    expect(await startWarmUp(t.cloud, t.admin, accountId)).toMatchObject({ mode: 'UNATTENDED' });
  });

  it('a cleared tick refuses the start again', async () => {
    const accountId = await readyAccount();
    await setStoreReady(t.cloud, tenantAdmin, accountId, true);
    await setStoreReady(t.cloud, tenantAdmin, accountId, false);
    await expect(startWarmUp(t.cloud, t.admin, accountId)).rejects.toThrow(/STORE_NOT_CONFIRMED/);
  });

  it('clearing the tick never stops a warm-up that is already running', async () => {
    const accountId = await readyAccount();
    await setStoreReady(t.cloud, tenantAdmin, accountId, true);
    await startWarmUp(t.cloud, t.admin, accountId);
    await setStoreReady(t.cloud, tenantAdmin, accountId, false);
    expect(await facebookPostingOn(t.cloud.db, accountId)).toBe(true);
    expect(await t.cloud.db.one('SELECT mode FROM pilot_policies WHERE account_id = $1', [accountId])).toEqual({ mode: 'UNATTENDED' });
    expect(await audits('PILOT_UNATTENDED_OFF', accountId)).toEqual([]);
    expect(await audits('FACEBOOK_POSTING_DISABLED', accountId)).toEqual([]);
  });
});
