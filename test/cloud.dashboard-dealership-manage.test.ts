// Renaming a dealership and hiding it from the dashboard's lists (task dsh-dealership-rename-hide). SIMULATED:
// synthetic dealerships; the only server is the cloud on 127.0.0.1 port 0.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { listAccounts } from '../src/cloud/services/accounts.js';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { requestListingCreate } from '../src/cloud/services/jobs.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

const PASSWORD = 'fixture-staff-password-1';
let t: TestCloud;
let server: CloudServer;
let n = 0;
let admin: CookieClient;
let operator: CookieClient;
let otherAdmin: CookieClient;
const w = { keep: '', dup: '', other: '' };

/** TEST FIXTURE: a staff member with a labelled fixture password, signed in through the real login form. */
async function signedIn(tenantId: string | null, role: StaffPrincipal['role']): Promise<CookieClient> {
  const email = `dealership-manage${++n}@dashboard.test`;
  await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
  expect((await client.postForm('/admin/login', { email, password: PASSWORD, csrf, next: '' })).status).toBe(303);
  return client;
}

async function body(client: CookieClient, urlPath: string): Promise<{ status: number; body: string }> {
  const res = await client.request(urlPath);
  return { status: res.status, body: await res.text() };
}

async function post(client: CookieClient, urlPath: string, fields: Record<string, string> = {}) {
  const csrf = /name="csrf" value="([^"]+)"/.exec((await client.text('/admin/dealerships')).body)![1]!;
  const res = await client.postForm(urlPath, { ...fields, csrf });
  return { status: res.status, body: await res.text() };
}

const audits = (action: string, target: string) => t.cloud.db.query('SELECT data FROM audit_events WHERE action = $1 AND target = $2', [action, target]);

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  w.keep = (await createDealership(t.cloud, t.tenantId, 'Pilot Dealership'))['dealership_id'] as string;
  w.dup = (await createDealership(t.cloud, t.tenantId, 'Pilot Dealership #2'))['dealership_id'] as string;
  const tenantB = (await createTenant(t.cloud, 'Manage Tenant B'))['tenant_id'] as string;
  w.other = (await createDealership(t.cloud, tenantB, 'Bravo Motors'))['dealership_id'] as string;
  admin = await signedIn(t.tenantId, 'tenant_admin');
  operator = await signedIn(t.tenantId, 'operator');
  otherAdmin = await signedIn(tenantB, 'tenant_admin');
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

describe('renaming a dealership', () => {
  it('renames it for an admin and records who did it', async () => {
    expect((await post(admin, `/admin/dealerships/${w.keep}/rename`, { name: '  Lakeside Toyota  ' })).status).toBe(303);
    const list = await body(admin, '/admin/dealerships');
    expect(list.body).toContain('Lakeside Toyota');
    expect((await audits('DEALERSHIP_RENAMED', w.keep))[0]!['data']).toMatchObject({ from: 'Pilot Dealership', to: 'Lakeside Toyota' });
  });

  it('refuses a name the group already uses, an empty name, an operator and another tenant', async () => {
    const taken = await post(admin, `/admin/dealerships/${w.dup}/rename`, { name: 'lakeside toyota' });
    expect(taken.status).toBe(409);
    expect(taken.body).toContain('already has a dealership named');
    expect((await post(admin, `/admin/dealerships/${w.dup}/rename`, { name: '   ' })).status).toBe(400);
    expect((await post(operator, `/admin/dealerships/${w.dup}/rename`, { name: 'Operator Motors' })).status).toBe(403);
    expect((await post(otherAdmin, `/admin/dealerships/${w.dup}/rename`, { name: 'Stolen Motors' })).status).toBeGreaterThanOrEqual(403);
    expect(await audits('DEALERSHIP_RENAMED', w.dup)).toHaveLength(0);
    expect((await body(operator, '/admin/dealerships')).body).not.toContain('data-rename=');
  });
});

describe('hiding a dealership from the lists', () => {
  it('takes it off the Overview and into the hidden list, keeps its pages open, and shows it again', async () => {
    const before = await body(admin, '/admin/overview');
    expect(before.body).toContain(`data-dealership="${w.dup}"`);
    expect((await post(admin, `/admin/dealerships/${w.dup}/hide`)).status).toBe(303);
    expect(await audits('DEALERSHIP_HIDDEN', w.dup)).toHaveLength(1);

    // The tenant's remaining dealerships (the fixture's own and the renamed one) are still listed; the hidden one is not.
    const overview = await body(admin, '/admin/overview');
    expect(overview.body).not.toContain(`data-dealership="${w.dup}"`);
    const list = await body(admin, '/admin/dealerships');
    const hiddenAt = list.body.indexOf('data-section="hidden-dealerships"');
    expect(hiddenAt).toBeGreaterThan(-1);
    expect(list.body.indexOf(`data-hide="${w.dup}"`)).toBeGreaterThan(hiddenAt);
    expect(list.body.indexOf(`data-hide="${w.keep}"`)).toBeLessThan(hiddenAt);
    expect((await body(admin, `/admin/overview?dealership=${w.dup}`)).status).toBe(200);
    expect((await body(admin, `/admin/dealerships/${w.dup}/setup`)).status).toBe(200);

    expect((await post(admin, `/admin/dealerships/${w.dup}/show`)).status).toBe(303);
    expect((await body(admin, '/admin/overview')).body).toContain(`data-dealership="${w.dup}"`);
    expect((await body(admin, '/admin/dealerships')).body).not.toContain('data-section="hidden-dealerships"');
    expect(await audits('DEALERSHIP_SHOWN', w.dup)).toHaveLength(1);
  });

  it('is refused for an operator and for another tenant', async () => {
    expect((await post(operator, `/admin/dealerships/${w.keep}/hide`)).status).toBe(403);
    expect((await post(otherAdmin, `/admin/dealerships/${w.keep}/hide`)).status).toBeGreaterThanOrEqual(403);
    expect(await audits('DEALERSHIP_HIDDEN', w.keep)).toHaveLength(0);
  });
});

describe('removing a turned-off account', () => {
  it('is refused while the account is on, removes a turned-off one from every list, and restores it', async () => {
    const paired = await pairTestDevice(t, w.keep);
    const id = (await addTestAccount(t, paired.device))['account_id'] as string;
    const setup = `/admin/dealerships/${w.keep}/setup`;
    const vehicle = await addTestVehicle(t, w.keep);
    const jobId = (await requestListingCreate(t.cloud, t.admin, { accountId: id, vehicleId: vehicle['vehicle_id'] })).job['job_id'] as string;
    await t.cloud.db.query("UPDATE jobs SET state = 'UNKNOWN', updated_at = now() WHERE job_id = $1", [jobId]);
    expect((await body(admin, '/admin/exceptions')).body).toContain(jobId);
    // D94: Meta Lister checks it by itself; it is not among the dealership's needs unless a card asks.
    expect((await body(admin, `/admin/overview?dealership=${w.keep}`)).body).not.toContain('data-need="JOB_UNKNOWN"');

    // On: no Remove button, and the server refuses.
    expect((await body(admin, `${setup}?open=all`)).body).not.toContain(`data-remove-account="${id}"`);
    expect((await post(admin, `${setup}/accounts/${id}/remove`)).status).toBe(409);

    expect((await post(admin, `/admin/accounts/${id}/disable`)).status).toBe(303);
    expect((await body(admin, `${setup}?open=all`)).body).toContain(`data-remove-account="${id}"`);
    expect((await post(operator, `${setup}/accounts/${id}/remove`)).status).toBe(403);
    expect((await post(otherAdmin, `/admin/accounts/${id}/remove`)).status).toBeGreaterThanOrEqual(403);
    expect((await post(admin, `${setup}/accounts/${id}/remove`)).status).toBe(303);
    expect(await audits('ACCOUNT_REMOVED', id)).toHaveLength(1);

    expect((await body(admin, `${setup}?open=all`)).body).not.toContain(id);
    expect((await listAccounts(t.cloud, t.admin)).map((a) => a['account_id'])).not.toContain(id);
    const accounts = await body(admin, '/admin/accounts');
    expect(accounts.body).toContain('data-section="removed-accounts"');
    expect(accounts.body).toContain(`action="/admin/accounts/${id}/restore"`);

    // Its old job that was being checked is no longer on Problems.
    expect((await body(admin, '/admin/exceptions')).body).not.toContain(jobId);

    expect((await post(admin, `/admin/accounts/${id}/restore`)).status).toBe(303);
    const back = (await listAccounts(t.cloud, t.admin)).find((a) => a['account_id'] === id);
    expect(back?.['status']).toBe('DISABLED');
    expect(await audits('ACCOUNT_RESTORED', id)).toHaveLength(1);
  });
});
