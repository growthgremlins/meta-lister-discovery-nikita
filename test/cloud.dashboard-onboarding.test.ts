// Dealership lifecycle from the dashboard (task onb-1): tenants and dealerships, salesperson accounts (add with an
// "authorized by" note, disable, enable, move), and pause/resume of work. Every change goes through the real forms with
// the session's CSRF value and must leave an audit entry. Testmarket only: nothing here touches a real marketplace.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;
let otherTenantId: string;
let otherDealershipId: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  otherTenantId = (await createTenant(t.cloud, 'Other Group')).tenant_id;
  otherDealershipId = (await createDealership(t.cloud, otherTenantId, 'Other Motors')).dealership_id;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

let staffCounter = 0;
const HOSTILE = `<script>alert(1)</script>"'&`;

/** TEST FIXTURE: a staff member of a tenant (null = Dreidas platform admin) with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator' = 'tenant_admin') {
  const who = { email: `onb${++staffCounter}@dashboard.test`, password: 'fixture-staff-password-1' };
  const user = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, userId: String(user['user_id']) };
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

async function signIn(who: { email: string; password: string }): Promise<{ client: CookieClient; csrf: string }> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  return { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!) };
}

const audits = (action: string, target?: string) =>
  t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND ($2::text IS NULL OR target = $2) ORDER BY at, audit_id', [action, target ?? null]);

const accountRow = async (id: string) => (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [id]))!;

/** Every page must be script-free, escape hostile values and fit a 390 px phone (viewport tag, scrolling tables). */
function expectSafePage(html: string): void {
  expect(html).not.toMatch(/<script/i);
  expect(html).toContain('name="viewport"');
  const tables = html.match(/<table/g)?.length ?? 0;
  const wrapped = html.match(/<div class="scroll"><table/g)?.length ?? 0;
  expect(wrapped).toBe(tables);
}

describe('dealerships page', () => {
  it('a platform admin lists tenants, creates a tenant and a dealership; both are audited and hostile names are escaped', async () => {
    const admin = await staffOf(null, 'platform_admin');
    const { client, csrf } = await signIn(admin);
    const page = await client.text('/admin/dealerships');
    expect(page.status).toBe(200);
    expectSafePage(page.body);
    expect(page.body).toContain('Other Group');
    expect(page.body).toContain('action="/admin/tenants/add"');

    const tenantRes = await client.postForm('/admin/tenants/add', { csrf, name: `Group ${HOSTILE}` });
    expect(tenantRes.status).toBe(303);
    const tenant = (await t.cloud.db.one('SELECT * FROM tenants WHERE name = $1', [`Group ${HOSTILE}`]))!;
    expect((await audits('TENANT_CREATED', tenant['tenant_id']))[0]).toMatchObject({ actor_id: admin.userId });

    const dealerRes = await client.postForm('/admin/dealerships/add', { csrf, tenant_id: tenant['tenant_id'], name: `Lot ${HOSTILE}`, timezone: 'America/Denver' });
    expect(dealerRes.status).toBe(303);
    const dealer = (await t.cloud.db.one('SELECT * FROM dealerships WHERE tenant_id = $1', [tenant['tenant_id']]))!;
    expect(dealer).toMatchObject({ name: `Lot ${HOSTILE}`, timezone: 'America/Denver' });
    expect((await audits('DEALERSHIP_CREATED', dealer['dealership_id']))[0]).toMatchObject({ actor_id: admin.userId, tenant_id: tenant['tenant_id'] });

    const after = await client.text('/admin/dealerships');
    expectSafePage(after.body);
    expect(after.body).toContain('Lot &lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;');
    expect(after.body).not.toContain(HOSTILE);
  });

  it('refuses an unknown time zone and an empty name before anything is created', async () => {
    const { client, csrf } = await signIn(await staffOf(null, 'platform_admin'));
    const before = (await t.cloud.db.query('SELECT 1 FROM dealerships')).length;
    expect((await client.postForm('/admin/dealerships/add', { csrf, tenant_id: t.tenantId, name: 'Zone Motors', timezone: 'Mars/Olympus' })).status).toBe(400);
    expect((await client.postForm('/admin/dealerships/add', { csrf, tenant_id: t.tenantId, name: '', timezone: 'America/Chicago' })).status).toBe(400);
    expect((await client.postForm('/admin/tenants/add', { csrf, name: '   ' })).status).toBe(400);
    expect((await t.cloud.db.query('SELECT 1 FROM dealerships')).length).toBe(before);
  });

  it("a tenant admin sees only its own tenant's dealerships, creates one there, and cannot create a tenant", async () => {
    const tenantAdmin = await staffOf(t.tenantId);
    const { client, csrf } = await signIn(tenantAdmin);
    const page = await client.text('/admin/dealerships');
    expect(page.status).toBe(200);
    expectSafePage(page.body);
    expect(page.body).not.toContain('Other Motors');
    expect(page.body).not.toContain('action="/admin/tenants/add"');

    expect((await client.postForm('/admin/tenants/add', { csrf, name: 'Sneaky Group' })).status).toBe(403);
    expect(await t.cloud.db.one('SELECT 1 FROM tenants WHERE name = $1', ['Sneaky Group'])).toBeUndefined();

    const own = await client.postForm('/admin/dealerships/add', { csrf, tenant_id: t.tenantId, name: 'Second Lot A', timezone: 'America/Chicago' });
    expect(own.status).toBe(303);
    expect(await t.cloud.db.one('SELECT 1 FROM dealerships WHERE tenant_id = $1 AND name = $2', [t.tenantId, 'Second Lot A'])).toBeDefined();

    const foreign = await client.postForm('/admin/dealerships/add', { csrf, tenant_id: otherTenantId, name: 'Planted Lot', timezone: 'America/Chicago' });
    expect(foreign.status).toBe(404);
    expect(await t.cloud.db.one('SELECT 1 FROM dealerships WHERE name = $1', ['Planted Lot'])).toBeUndefined();
  });

  it('an operator cannot create a dealership', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId, 'operator'));
    expect((await client.postForm('/admin/dealerships/add', { csrf, tenant_id: t.tenantId, name: 'Operator Lot', timezone: 'America/Chicago' })).status).toBe(403);
    expect(await t.cloud.db.one('SELECT 1 FROM dealerships WHERE name = $1', ['Operator Lot'])).toBeUndefined();
  });
});

describe('pause and resume from the dashboard', () => {
  it('a tenant admin pauses and resumes its dealership with a reason; the state shows and both changes are audited', async () => {
    const dealer = await createDealership(t.cloud, t.tenantId, 'Pause Motors');
    const id = String(dealer['dealership_id']);
    const tenantAdmin = await staffOf(t.tenantId);
    const { client, csrf } = await signIn(tenantAdmin);
    expect((await client.text('/admin/dealerships')).body).toContain(`action="/admin/dealerships/${id}/pause"`);

    expect((await client.postForm(`/admin/dealerships/${id}/pause`, { csrf, reason: '' })).status).toBe(400);
    expect(await audits('WORK_PAUSED', id)).toEqual([]);

    expect((await client.postForm(`/admin/dealerships/${id}/pause`, { csrf, reason: `price check ${HOSTILE}` })).status).toBe(303);
    expect((await audits('WORK_PAUSED', id))[0]).toMatchObject({ actor_id: tenantAdmin.userId, tenant_id: t.tenantId });
    const paused = await client.text('/admin/dealerships');
    expectSafePage(paused.body);
    expect(paused.body).toContain(`action="/admin/dealerships/${id}/resume"`);
    expect(paused.body).toContain('price check &lt;script&gt;');
    expect(paused.body).not.toContain(HOSTILE);
    // The devices page shows the same state and buttons.
    expect((await client.text('/admin/devices')).body).toContain(`action="/admin/dealerships/${id}/resume"`);

    expect((await client.postForm(`/admin/dealerships/${id}/resume`, { csrf, reason: 'checked', back: '/admin/devices' })).status).toBe(303);
    expect((await audits('WORK_RESUMED', id))[0]).toMatchObject({ actor_id: tenantAdmin.userId });
    expect(await t.cloud.db.one('SELECT 1 FROM work_controls WHERE dealership_id = $1 AND resumed_at IS NULL', [id])).toBeUndefined();
  });

  it('an operator sees the state but gets no buttons and a 403', async () => {
    const id = String((await createDealership(t.cloud, t.tenantId, 'Operator Pause Motors'))['dealership_id']);
    const { client, csrf } = await signIn(await staffOf(t.tenantId, 'operator'));
    expect((await client.text('/admin/dealerships')).body).not.toContain(`action="/admin/dealerships/${id}/pause"`);
    expect((await client.postForm(`/admin/dealerships/${id}/pause`, { csrf, reason: 'no' })).status).toBe(403);
    expect(await audits('WORK_PAUSED', id)).toEqual([]);
  });

  it('the platform pause is offered to, and allowed for, a platform admin only', async () => {
    const tenantAdmin = await signIn(await staffOf(t.tenantId));
    expect((await tenantAdmin.client.text('/admin/dealerships')).body).not.toContain('action="/admin/controls/platform/pause"');
    expect((await tenantAdmin.client.postForm('/admin/controls/platform/pause', { csrf: tenantAdmin.csrf, reason: 'no' })).status).toBe(403);
    expect(await audits('WORK_PAUSED', 'platform')).toEqual([]);

    const admin = await staffOf(null, 'platform_admin');
    const { client, csrf } = await signIn(admin);
    expect((await client.text('/admin/dealerships')).body).toContain('action="/admin/controls/platform/pause"');
    expect((await client.postForm('/admin/controls/platform/pause', { csrf, reason: 'whole platform check' })).status).toBe(303);
    expect((await audits('WORK_PAUSED', 'platform'))[0]).toMatchObject({ actor_id: admin.userId });
    expect((await client.text('/admin/dealerships')).body).toContain('action="/admin/controls/platform/resume"');
    expect((await client.postForm('/admin/controls/platform/resume', { csrf, reason: 'done' })).status).toBe(303);
    expect((await audits('WORK_RESUMED', 'platform'))[0]).toMatchObject({ actor_id: admin.userId });
  });

  it('goes back only to a dashboard page it knows, never to an address from the form', async () => {
    const id = String((await createDealership(t.cloud, t.tenantId, 'Redirect Motors'))['dealership_id']);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm(`/admin/dealerships/${id}/pause`, { csrf, reason: 'x', back: 'https://evil.example/' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/dealerships');
  });
});

describe('salesperson accounts from the dashboard', () => {
  it('adds an account only with an "authorized by" note, stores the note in the audit, and names O06 on the page', async () => {
    const { device } = await pairTestDevice(t);
    const tenantAdmin = await staffOf(t.tenantId);
    const { client, csrf } = await signIn(tenantAdmin);
    const page = await client.text('/admin/accounts');
    expectSafePage(page.body);
    expect(page.body).toContain('action="/admin/accounts/add"');
    expect(page.body).toContain('O06');
    expect(page.body).toMatch(/profile/i);

    const fields = { csrf, device_id: device.deviceId, display_name: `Pat ${HOSTILE}`, base_url: 'http://127.0.0.1:1', handle: 'pat.dash' };
    expect((await client.postForm('/admin/accounts/add', { ...fields, authorized_by: '  ' })).status).toBe(400);
    expect(await t.cloud.db.one('SELECT 1 FROM accounts WHERE external_handle = $1', ['pat.dash'])).toBeUndefined();

    const res = await client.postForm('/admin/accounts/add', { ...fields, authorized_by: 'Dana Manager, GM, 2026-11-13' });
    expect(res.status).toBe(303);
    const account = (await t.cloud.db.one('SELECT * FROM accounts WHERE external_handle = $1', ['pat.dash']))!;
    expect(account).toMatchObject({ platform: 'testmarket', device_id: device.deviceId, dealership_id: device.dealershipId, tenant_id: t.tenantId, status: 'PENDING_ENROLLMENT' });
    expect((await audits('ACCOUNT_CREATED', account['account_id']))[0]).toMatchObject({ actor_id: tenantAdmin.userId });
    const [noted] = await audits('ACCOUNT_AUTHORIZATION_NOTED', account['account_id']);
    expect(noted).toMatchObject({ actor_id: tenantAdmin.userId, tenant_id: t.tenantId });
    expect(noted!['data']).toMatchObject({ authorized_by: 'Dana Manager, GM, 2026-11-13', dealership_id: device.dealershipId, device_id: device.deviceId });

    const after = await client.text('/admin/accounts');
    expectSafePage(after.body);
    expect(after.body).toContain('Pat &lt;script&gt;');
    expect(after.body).not.toContain(HOSTILE);
  });

  it('refuses a real platform address for a new account (testmarket only)', async () => {
    const { device } = await pairTestDevice(t);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm('/admin/accounts/add', {
      csrf, device_id: device.deviceId, display_name: 'Live Larry', base_url: 'https://www.facebook.com/marketplace', handle: 'live.larry', authorized_by: 'Dana',
    });
    expect(res.status).toBe(400);
    expect(await t.cloud.db.one('SELECT 1 FROM accounts WHERE external_handle = $1', ['live.larry'])).toBeUndefined();
  });

  it('disables, enables and moves an account to another box of the same dealership; each change is audited', async () => {
    const { device } = await pairTestDevice(t);
    const { device: replacement } = await pairTestDevice(t);
    const elsewhere = await createDealership(t.cloud, t.tenantId, 'Elsewhere Motors');
    const { device: otherLotBox } = await pairTestDevice(t, String(elsewhere['dealership_id']));
    const account = await addTestAccount(t, device);
    const id = String(account['account_id']);
    const operator = await staffOf(t.tenantId, 'operator');
    const { client, csrf } = await signIn(operator);

    const page = (await client.text('/admin/accounts')).body;
    expect(page).toContain(`action="/admin/accounts/${id}/disable"`);
    const moveForm = page.slice(page.indexOf(`action="/admin/accounts/${id}/move"`));
    expect(moveForm.slice(0, moveForm.indexOf('</form>'))).toContain(replacement.deviceId);
    expect(moveForm.slice(0, moveForm.indexOf('</form>'))).not.toContain(otherLotBox.deviceId);

    expect((await client.postForm(`/admin/accounts/${id}/disable`, { csrf })).status).toBe(303);
    expect((await accountRow(id))['status']).toBe('DISABLED');
    expect((await audits('ACCOUNT_DISABLED', id))[0]).toMatchObject({ actor_id: operator.userId });
    expect((await client.text('/admin/accounts')).body).toContain(`action="/admin/accounts/${id}/enable"`);

    expect((await client.postForm(`/admin/accounts/${id}/enable`, { csrf })).status).toBe(303);
    expect(await accountRow(id)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'REENABLED' });
    expect((await audits('ACCOUNT_ENABLED', id))[0]).toMatchObject({ actor_id: operator.userId });

    const wrongLot = await client.postForm(`/admin/accounts/${id}/move`, { csrf, device_id: otherLotBox.deviceId });
    expect(wrongLot.status).toBe(409);
    expect((await accountRow(id))['device_id']).toBe(device.deviceId);

    expect((await client.postForm(`/admin/accounts/${id}/move`, { csrf, device_id: replacement.deviceId })).status).toBe(303);
    expect((await accountRow(id))['device_id']).toBe(replacement.deviceId);
    const [moved] = await audits('ACCOUNT_MOVED', id);
    expect(moved).toMatchObject({ actor_id: operator.userId });
    expect(moved!['data']).toMatchObject({ from_device_id: device.deviceId, to_device_id: replacement.deviceId });
  });
});

describe("another tenant's dealership, account and device answer 404 and change nothing", () => {
  it('for every new form', async () => {
    const dealer = await createDealership(t.cloud, t.tenantId, 'Guarded Motors');
    const dealerId = String(dealer['dealership_id']);
    const { device } = await pairTestDevice(t, dealerId);
    const { device: spare } = await pairTestDevice(t, dealerId);
    const account = await addTestAccount(t, device);
    const id = String(account['account_id']);
    const stranger = await staffOf(otherTenantId);
    const { client, csrf } = await signIn(stranger);

    const page = (await client.text('/admin/dealerships')).body;
    expect(page).not.toContain('Guarded Motors');
    expect((await client.text('/admin/accounts')).body).not.toContain(id);

    const tries: [string, Record<string, string>][] = [
      [`/admin/dealerships/${dealerId}/pause`, { reason: 'mine now' }],
      [`/admin/dealerships/${dealerId}/resume`, { reason: 'mine now' }],
      ['/admin/accounts/add', { device_id: device.deviceId, display_name: 'Planted', base_url: 'http://127.0.0.1:1', handle: 'planted', authorized_by: 'me' }],
      [`/admin/accounts/${id}/disable`, {}],
      [`/admin/accounts/${id}/enable`, {}],
      [`/admin/accounts/${id}/move`, { device_id: spare.deviceId }],
      [`/admin/devices/${device.deviceId}/revoke`, { confirm: 'yes' }],
    ];
    for (const [path, fields] of tries) {
      const res = await client.postForm(path, { csrf, ...fields });
      expect([path, res.status]).toEqual([path, 404]);
      expectSafePage(await res.text());
    }
    // Moving one's own account onto this tenant's box is a 404 too, not a "wrong dealership" hint.
    const ownBox = await pairTestDevice(t, otherDealershipId);
    const ownAccount = await addTestAccount(t, ownBox.device);
    expect((await client.postForm(`/admin/accounts/${ownAccount['account_id']}/move`, { csrf, device_id: spare.deviceId })).status).toBe(404);

    expect(await accountRow(id)).toMatchObject({ status: 'READY', device_id: device.deviceId });
    expect((await t.cloud.db.one('SELECT status FROM devices WHERE device_id = $1', [device.deviceId]))!['status']).toBe('ACTIVE');
    expect(await t.cloud.db.one('SELECT 1 FROM work_controls WHERE dealership_id = $1', [dealerId])).toBeUndefined();
    expect(await t.cloud.db.one('SELECT 1 FROM accounts WHERE external_handle = $1', ['planted'])).toBeUndefined();
    expect(await t.cloud.db.query('SELECT 1 FROM audit_events WHERE actor_id = $1', [stranger.userId])).toEqual([]);
  });
});

describe('CSRF', () => {
  it('every new form without the CSRF value is refused with 403 and changes nothing', async () => {
    const dealerId = String((await createDealership(t.cloud, t.tenantId, 'Csrf Motors'))['dealership_id']);
    const { device } = await pairTestDevice(t, dealerId);
    const { device: spare } = await pairTestDevice(t, dealerId);
    const account = await addTestAccount(t, device);
    const id = String(account['account_id']);
    const admin = await staffOf(null, 'platform_admin');
    const { client } = await signIn(admin);
    const tries: [string, Record<string, string>][] = [
      ['/admin/tenants/add', { name: 'Csrf Group' }],
      ['/admin/dealerships/add', { tenant_id: t.tenantId, name: 'Csrf Lot', timezone: 'America/Chicago' }],
      [`/admin/dealerships/${dealerId}/pause`, { reason: 'x' }],
      [`/admin/dealerships/${dealerId}/resume`, { reason: 'x' }],
      ['/admin/controls/platform/pause', { reason: 'x' }],
      ['/admin/controls/platform/resume', { reason: 'x' }],
      ['/admin/accounts/add', { device_id: device.deviceId, display_name: 'Csrf', base_url: 'http://127.0.0.1:1', handle: 'csrf.h', authorized_by: 'x' }],
      [`/admin/accounts/${id}/disable`, {}],
      [`/admin/accounts/${id}/enable`, {}],
      [`/admin/accounts/${id}/move`, { device_id: spare.deviceId }],
    ];
    for (const [path, fields] of tries) {
      for (const csrf of [undefined, 'not-the-value']) {
        const res = await client.postForm(path, csrf === undefined ? fields : { ...fields, csrf });
        expect([path, res.status]).toEqual([path, 403]);
      }
    }
    expect(await t.cloud.db.query('SELECT 1 FROM audit_events WHERE actor_id = $1', [admin.userId])).toEqual([]);
    expect(await accountRow(id)).toMatchObject({ status: 'READY', device_id: device.deviceId });
  });
});

describe('docs/ops/DEALERSHIP_ONBOARDING.md', () => {
  it('has the 13 onboarding steps, each naming a dashboard page or an admin CLI command, and lists what is owner-open', async () => {
    const { readFileSync } = await import('node:fs');
    const doc = readFileSync(new URL('../docs/ops/DEALERSHIP_ONBOARDING.md', import.meta.url), 'utf8');
    const titles = [
      'Tenant and dealership', 'Website source', 'Test the website', 'Review the preview', 'GHL link', 'Pair the box',
      'Salesperson account', 'Sign-in', 'Session health', 'Vehicle assignment and listing policy', 'Plan approval',
      'Observe work and exceptions', 'Revoke and remove',
    ];
    const steps = doc.slice(doc.indexOf('## Steps'), doc.indexOf('## Still owner-open'));
    titles.forEach((title, i) => {
      const start = steps.indexOf(`${i + 1}. **${title}.**`);
      expect(start, title).toBeGreaterThan(-1);
      const next = i + 1 < titles.length ? steps.indexOf(`${i + 2}. **${titles[i + 1]}.**`) : steps.length;
      expect(steps.slice(start, next), title).toMatch(/Page: |`admin [a-z-]+/);
    });
    const open = doc.slice(doc.indexOf('## Still owner-open'));
    expect(open).toContain('O06');
    expect(open).toMatch(/Profile deletion on the box after a revoke/);
  });
});
