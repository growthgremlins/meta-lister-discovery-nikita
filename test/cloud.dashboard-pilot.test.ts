import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership, resumeDealership } from '../src/cloud/services/controls.js';
import { getPilotPolicy, localTime } from '../src/cloud/services/pilot-policy.js';
import { createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * The per-person posting controls, the renames and the Alerts page of the operator dashboard (task
 * dsh-2-dashboard-pilot-controls). Every form reaches the same service as the pilot JSON routes and the pilot CLI
 * (setPilotPolicy, setPilotUnattended, assignPilotVehicle, endPilotAssignment, previewListingWork, approvePilotWork,
 * requestListingCreate, renameAccount, renameDevice, muteAlerts, unmuteAlerts); the refusals of those services show as
 * plain-words messages. SIMULATED: the Facebook accounts are rows in the test database; nothing talks to Facebook,
 * the G10 or cloudhost. The only server is the cloud on 127.0.0.1 port 0. Results are testmarket only.
 */

const PASSWORD = 'fixture-staff-password-1';
const PLATFORM_ADMIN = { email: 'ops@dreidas.test', password: 'admin-pass-1' };

let t: TestCloud;
let server: CloudServer;
let staffCounter = 0;
let handleCounter = 0;

const w = {
  device: undefined as unknown as DevicePrincipal,
  pilot: '',
  pilot2: '',
  testmarket: '',
  vehicle1: '',
  vehicle2: '',
  otherTenantAccount: '',
  jobId: '',
};

interface Signed {
  client: CookieClient;
  csrf: string;
}
let admin: Signed; // platform_admin
let owner: Signed; // tenant_admin
let operator: Signed;

/** TEST FIXTURE: a staff member with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator') {
  const who = { email: `pilot-dash${++staffCounter}@dashboard.test`, password: PASSWORD };
  const user = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, principal: principalForUser(user) };
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

async function signIn(who: { email: string; password: string }): Promise<Signed> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return { client, csrf: csrfToken(t.cloud, token) };
}

async function page(who: Signed, urlPath: string) {
  return who.client.text(urlPath);
}

async function post(who: Signed, urlPath: string, fields: Record<string, string> | URLSearchParams) {
  const body = new URLSearchParams(fields);
  if (!body.has('csrf')) body.set('csrf', who.csrf);
  const res = await who.client.request(urlPath, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  return { status: res.status, body: await res.text(), location: res.headers.get('location') };
}

const posting = (accountId: string, ...rest: string[]) => ['/admin/accounts', encodeURIComponent(accountId), 'posting', ...rest].join('/');

async function audits(action: string, target?: string): Promise<Row[]> {
  return t.cloud.db.query(`SELECT * FROM audit_events WHERE action = $1 ${target ? 'AND target = $2' : ''} ORDER BY at, audit_id`, target ? [action, target] : [action]);
}

async function addFacebookAccount(device: DevicePrincipal, displayName: string): Promise<string> {
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName,
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `pilot.dash.seller.${++handleCounter}`,
  });
  await setAccountReady(t.cloud, t.admin, created.account_id);
  return created.account_id;
}

/** The full policy form as the page sends it, with the given changes. */
function policyForm(changes: {
  kinds?: string[];
  ramp?: Partial<Record<string, string>>;
  replies?: string;
  hours?: string;
  windows?: string[];
  perHour?: string;
  gaps?: string;
  ref?: string;
}) {
  const form = new URLSearchParams();
  for (const kind of changes.kinds ?? ['CREATE_LISTING']) form.append('kinds', kind);
  for (const kind of ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY']) form.set(`ramp_${kind}`, changes.ramp?.[kind] ?? '');
  form.set('replies_per_hour', changes.replies ?? '0');
  const windows = changes.windows ?? [changes.hours ?? '00:00-24:00'];
  for (let i = 0; i < 4; i++) form.set(`window_${i}`, windows[i] ?? '');
  form.set('creates_per_hour', changes.perHour ?? '');
  form.set('gap_minutes', changes.gaps ?? '');
  if (changes.ref !== undefined) form.set('acceptance_ref', changes.ref);
  return form;
}

/** The ramp day the page should show for a policy activated at `activatedAt`, counted in the dealership's zone. */
async function expectedRampDay(activatedAt: Date): Promise<number> {
  const tz = String((await t.cloud.db.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [t.dealershipId]))!['timezone']);
  return Math.max(1, localTime(new Date(), tz).day - localTime(activatedAt, tz).day + 1);
}

const textOf = (html: string, testId: string): string => {
  const match = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html);
  if (!match) throw new Error(`no ${testId} on the page`);
  return match[1]!;
};

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  w.device = (await pairTestDevice(t)).device;
  w.pilot = await addFacebookAccount(w.device, 'Pilot Seller One');
  w.pilot2 = await addFacebookAccount((await pairTestDevice(t)).device, 'Pilot Seller Two');
  const tm = await createAccount(t.cloud, t.admin, { deviceId: (await pairTestDevice(t)).device.deviceId, displayName: 'Test Seller', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: 'tm.seller' });
  w.testmarket = tm.account_id;
  w.vehicle1 = (await addTestVehicle(t))['vehicle_id'] as string;
  w.vehicle2 = (await addTestVehicle(t))['vehicle_id'] as string;
  await setFacebookPostingList(t.cloud, [w.pilot, w.pilot2]);

  const other = await createTenant(t.cloud, 'Other Tenant');
  const otherDealer = (await t.cloud.db.one('INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ($1, $2, $3) RETURNING dealership_id', [newId('dlr'), other['tenant_id'], 'Other Motors']))!;
  const otherDevice = (await pairTestDevice(t, otherDealer['dealership_id'])).device;
  w.otherTenantAccount = (await createAccount(t.cloud, t.admin, { deviceId: otherDevice.deviceId, displayName: 'Other Seller', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: 'other.seller' })).account_id;

  admin = await signIn(PLATFORM_ADMIN);
  owner = await signIn(await staffOf(t.tenantId, 'tenant_admin'));
  operator = await signIn(await staffOf(t.tenantId, 'operator'));
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

describe('links and the page itself', () => {
  it('Accounts links every account to its posting controls and its rename page; Alerts is in the menu', async () => {
    const res = await page(owner, '/admin/accounts');
    expect(res.status).toBe(200);
    expect(res.body).toContain(`href="${posting(w.pilot)}"`);
    expect(res.body).toContain(`href="/admin/accounts/${w.pilot}/rename"`);
    expect(res.body).toContain('href="/admin/alerts"');
    const devices = await page(owner, '/admin/devices');
    expect(devices.body).toContain(`href="/admin/devices/${w.device.deviceId}/rename"`);
  });

  it('shows the policy, the ramp, today against the limit and the forms to an admin', async () => {
    const res = await page(owner, posting(w.pilot));
    expect(res.status).toBe(200);
    expect(res.body).toContain('Pilot Seller One');
    expect(textOf(res.body, 'policy-mode')).toBe('Supervised');
    expect(res.body).toContain('data-testid="ramp-day"');
    expect(res.body).toContain(`action="${posting(w.pilot, 'policy')}"`);
    expect(res.body).toContain(`action="${posting(w.pilot, 'unattended-on')}"`);
    expect(res.body).toContain(`action="${posting(w.pilot, 'unattended-off')}"`);
    expect(res.body).toContain(`action="${posting(w.pilot, 'assign')}"`);
    expect(res.body).toContain('testmarket');
  });

  it('explains that an account outside the pilot setting has no posting controls', async () => {
    const res = await page(owner, posting(w.testmarket));
    expect(res.status).toBe(409);
    expect(res.body).toContain('Posting is not turned on for this account yet');
    // The way back leads to Setup, never to this same page (it would refuse again).
    expect(res.body).toContain('data-back="setup" href="/admin/dealerships"');
    expect(res.body).not.toContain('Back to posting controls');
    expect(res.body).not.toContain(`action="${posting(w.testmarket, 'policy')}"`);
  });

  it('hides another tenant\'s account', async () => {
    const res = await page(owner, posting(w.otherTenantAccount));
    expect(res.status).toBe(404);
  });
});

describe('operators and CSRF', () => {
  it('operators see the page refused and cannot write anything', async () => {
    const view = await page(operator, posting(w.pilot));
    expect(view.status).toBe(403);
    expect(view.body).toContain('Only an admin can do this');
    expect(view.body).not.toContain(`action="${posting(w.pilot, 'policy')}"`);
    const before = (await t.cloud.db.query("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'PILOT_%'"))[0]!['n'];
    const writes: [string, Record<string, string> | URLSearchParams][] = [
      [posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '3' } })],
      [posting(w.pilot, 'unattended-on'), { acceptance_ref: 'ACC-OPERATOR' }],
      [posting(w.pilot, 'unattended-off'), { reason: 'operator tried' }],
      [posting(w.pilot, 'assign'), { vehicle_id: w.vehicle1, note: '' }],
      [posting(w.pilot, 'preview'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle1 }],
      [posting(w.pilot, 'approve'), { kind: 'CREATE_LISTING', payload_sha256: 'a'.repeat(64), vehicle_id: w.vehicle1, minutes: '30' }],
    ];
    for (const [url, fields] of writes) {
      const res = await post(operator, url, fields);
      expect(res.status, url).toBe(403);
      expect(res.body, url).toContain('Only an admin can do this');
    }
    const after = (await t.cloud.db.query("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'PILOT_%'"))[0]!['n'];
    expect(after).toBe(before);
    const mute = await post(operator, '/admin/alerts/mute', { dealership_id: t.dealershipId, minutes: '30', reason: 'operator tried' });
    expect(mute.status).toBe(403);
    expect(await audits('ALERTS_MUTED')).toHaveLength(0);
  });

  it('every form needs the CSRF value', async () => {
    const forms: [string, Record<string, string> | URLSearchParams][] = [
      [posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '3' } })],
      [posting(w.pilot, 'unattended-on'), { acceptance_ref: 'ACC-NO-CSRF' }],
      [posting(w.pilot, 'unattended-off'), { reason: 'no csrf' }],
      [posting(w.pilot, 'assign'), { vehicle_id: w.vehicle1 }],
      [posting(w.pilot, 'preview'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle1 }],
      [posting(w.pilot, 'approve'), { kind: 'CREATE_LISTING', payload_sha256: 'a'.repeat(64), vehicle_id: w.vehicle1 }],
      [posting(w.pilot, 'request'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle1 }],
      [`/admin/accounts/${w.pilot}/rename`, { display_name: 'No CSRF' }],
      [`/admin/devices/${w.device.deviceId}/rename`, { name: 'No CSRF' }],
      ['/admin/alerts/mute', { dealership_id: t.dealershipId, minutes: '30', reason: 'no csrf' }],
      ['/admin/alerts/unmute', { dealership_id: t.dealershipId, reason: 'no csrf' }],
    ];
    for (const [url, fields] of forms) {
      const body = new URLSearchParams(fields);
      body.set('csrf', 'not-the-token');
      const res = await post(admin, url, body);
      expect(res.status, url).toBe(403);
      expect(res.body, url).toContain('This form has expired');
    }
    expect(await audits('PILOT_POLICY_SET')).toHaveLength(0);
    expect(await audits('ACCOUNT_RENAMED')).toHaveLength(0);
    expect(await audits('DEVICE_RENAMED')).toHaveLength(0);
  });
});

describe('the policy and unattended', () => {
  it('saves the policy through setPilotPolicy, with the ramp typed as plain per-day numbers', async () => {
    const res = await post(owner, posting(w.pilot, 'policy'), policyForm({ kinds: ['CREATE_LISTING', 'RETIRE_LISTING'], ramp: { CREATE_LISTING: '1, 2, 3', RETIRE_LISTING: '1' }, replies: '0', hours: '00:00-24:00' }));
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${posting(w.pilot)}?done=saved`);
    const policy = await getPilotPolicy(t.cloud, t.admin, w.pilot);
    expect(policy.allowed_kinds.sort()).toEqual(['CREATE_LISTING', 'RETIRE_LISTING']);
    expect(policy.daily_ramp).toEqual([
      { CREATE_LISTING: 1, RETIRE_LISTING: 1 },
      { CREATE_LISTING: 2, RETIRE_LISTING: 1 },
      { CREATE_LISTING: 3, RETIRE_LISTING: 1 },
    ]);
    expect(policy.active_hours).toBe('00:00-24:00');
    expect(await audits('PILOT_POLICY_SET', w.pilot)).toHaveLength(1);
    const view = await page(owner, `${posting(w.pilot)}?done=saved`);
    expect(view.body).toContain('Policy saved.');
    expect(view.body).toContain('value="1, 2, 3"');
  });

  it('shows the service refusals as messages: bad hours, typed nonsense, a reference on a supervised policy', async () => {
    const hours = await post(owner, posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '1' }, hours: '18:00-09:00' }));
    expect(hours.status).toBe(400);
    expect(hours.body).toContain('must be after the start');
    const typed = await post(owner, posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '1, two' } }));
    expect(typed.status).toBe(400);
    expect(typed.body).toContain('whole numbers');
    const tooMany = await post(owner, posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '501' } }));
    expect(tooMany.status).toBe(400);
    const supervisedRef = await post(admin, posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '1' }, ref: 'ACC-EARLY' }));
    expect(supervisedRef.status).toBe(409);
    expect(supervisedRef.body).toContain('Turn unattended on first');
    expect(await audits('PILOT_POLICY_SET', w.pilot)).toHaveLength(1);
  });

  it('unattended on needs a Dreidas admin and the acceptance reference typed, as the API does', async () => {
    const byOwner = await post(owner, posting(w.pilot, 'unattended-on'), { acceptance_ref: 'ACC-OWNER' });
    expect(byOwner.status).toBe(403);
    expect(byOwner.body).toContain('Only a Dreidas admin can do this');
    const noRef = await post(admin, posting(w.pilot, 'unattended-on'), { acceptance_ref: '   ' });
    expect(noRef.status).toBe(400);
    expect(noRef.body).toContain('acceptance reference');
    expect((await getPilotPolicy(t.cloud, t.admin, w.pilot)).mode).toBe('SUPERVISED');

    const on = await post(admin, posting(w.pilot, 'unattended-on'), { acceptance_ref: 'ACC-1 accepted run 2026-11-20' });
    expect(on.status).toBe(303);
    expect(on.location).toBe(`${posting(w.pilot)}?done=unattended-on`);
    const policy = await getPilotPolicy(t.cloud, t.admin, w.pilot);
    expect(policy.mode).toBe('UNATTENDED');
    expect(policy.acceptance_ref).toBe('ACC-1 accepted run 2026-11-20');
    expect(await audits('PILOT_UNATTENDED_ON', w.pilot)).toHaveLength(1);
    const view = await page(owner, posting(w.pilot));
    expect(textOf(view.body, 'policy-mode')).toBe('Unattended');
    expect(textOf(view.body, 'ramp-day')).toBe('1');
  });

  it('shows the ramp day counted from the activation, and today\'s count against the day\'s limit', async () => {
    const activatedAt = new Date(Date.now() - 2 * 86_400_000);
    await t.cloud.db.query('UPDATE pilot_policies SET activated_at = $2::timestamptz WHERE account_id = $1', [w.pilot, activatedAt.toISOString()]);
    const day = await expectedRampDay(activatedAt);
    const view = await page(owner, posting(w.pilot));
    expect(textOf(view.body, 'ramp-day')).toBe(String(day));
    expect(textOf(view.body, 'today-CREATE_LISTING')).toBe(`0 of ${Math.min(day, 3)}`);
    expect(textOf(view.body, 'today-RETIRE_LISTING')).toBe('0 of 1');
    expect(textOf(view.body, 'today-SEND_REPLY')).toBe('Not allowed');
  });

  it('names the two Phase 1 kinds in plain words, never by code (dsh-phase1-groups)', async () => {
    const view = await page(owner, posting(w.pilot));
    expect(view.body).toContain('Save a listing');
    expect(view.body).toContain('Join a group');
    expect(view.body).not.toContain('>SAVE_LISTING<');
    expect(view.body).not.toContain('>JOIN_GROUP<');
    expect(textOf(view.body, 'today-SAVE_LISTING')).toBe('Not allowed');
    expect(textOf(view.body, 'today-JOIN_GROUP')).toBe('Not allowed');
  });

  it('a raised ramp without a new reference returns the account to supervised', async () => {
    const res = await post(owner, posting(w.pilot, 'policy'), policyForm({ kinds: ['CREATE_LISTING', 'RETIRE_LISTING'], ramp: { CREATE_LISTING: '1, 2, 5', RETIRE_LISTING: '1' } }));
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${posting(w.pilot)}?done=supervised`);
    expect((await getPilotPolicy(t.cloud, t.admin, w.pilot)).mode).toBe('SUPERVISED');
    const off = await audits('PILOT_UNATTENDED_OFF', w.pilot);
    expect(off).toHaveLength(1);
    expect(JSON.stringify(off[0]!['data'])).toContain('LIMITS_WIDENED');
    const view = await page(owner, `${posting(w.pilot)}?done=supervised`);
    expect(view.body).toContain('unattended is now off');
  });

  it('a raised ramp with a new reference keeps unattended on and restarts day 1 as today', async () => {
    expect((await post(admin, posting(w.pilot, 'unattended-on'), { acceptance_ref: 'ACC-2' })).status).toBe(303);
    await t.cloud.db.query("UPDATE pilot_policies SET activated_at = now() - interval '3 days' WHERE account_id = $1", [w.pilot]);
    const res = await post(admin, posting(w.pilot, 'policy'), policyForm({ kinds: ['CREATE_LISTING', 'RETIRE_LISTING'], ramp: { CREATE_LISTING: '1, 2, 9', RETIRE_LISTING: '1' }, ref: 'ACC-3 wider limits' }));
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${posting(w.pilot)}?done=restarted`);
    const policy = await getPilotPolicy(t.cloud, t.admin, w.pilot);
    expect(policy.mode).toBe('UNATTENDED');
    expect(policy.acceptance_ref).toBe('ACC-3 wider limits');
    expect(await expectedRampDay(new Date(policy.activated_at!))).toBe(1);
    const view = await page(owner, `${posting(w.pilot)}?done=restarted`);
    expect(view.body).toContain('restarted at day 1 today');
    expect(textOf(view.body, 'ramp-day')).toBe('1');
    expect(textOf(view.body, 'today-CREATE_LISTING')).toBe('0 of 1');

    const same = await post(admin, posting(w.pilot, 'policy'), policyForm({ kinds: ['CREATE_LISTING', 'RETIRE_LISTING'], ramp: { CREATE_LISTING: '2, 2, 9', RETIRE_LISTING: '1' }, ref: 'ACC-3 wider limits' }));
    expect(same.status).toBe(409);
    expect(same.body).toContain('already recorded');
    const byOwner = await post(owner, posting(w.pilot, 'policy'), policyForm({ ramp: { CREATE_LISTING: '1' }, ref: 'ACC-4' }));
    expect(byOwner.status).toBe(403);
    expect(byOwner.body).toContain('Only a Dreidas admin can do this');
  });
});

describe('assigned cars, preview, approve and request', () => {
  it('assigns and ends cars through the assignment service, with its refusals', async () => {
    const assign = await post(owner, posting(w.pilot, 'assign'), { vehicle_id: w.vehicle1, note: 'first car' });
    expect(assign.status).toBe(303);
    expect(assign.location).toBe(`${posting(w.pilot)}?done=assigned`);
    expect(await audits('PILOT_VEHICLE_ASSIGNED')).toHaveLength(1);
    const elsewhere = await post(owner, posting(w.pilot2, 'assign'), { vehicle_id: w.vehicle1, note: '' });
    expect(elsewhere.status).toBe(409);
    expect(elsewhere.body).toContain('already assigned to another person');
    const duplicateByOwner = await post(owner, posting(w.pilot2, 'assign'), { vehicle_id: w.vehicle1, note: 'both', allow_duplicate: 'yes' });
    expect(duplicateByOwner.status).toBe(403);

    const policy = await getPilotPolicy(t.cloud, t.admin, w.pilot);
    expect(policy.assignments.map((a) => a.vehicle_id)).toEqual([w.vehicle1]);
    const assignmentId = policy.assignments[0]!.assignment_id;
    const view = await page(owner, posting(w.pilot));
    expect(view.body).toContain(`action="${posting(w.pilot, 'assignments', assignmentId, 'end')}"`);

    const end = await post(owner, posting(w.pilot, 'assignments', assignmentId, 'end'), { note: 'done with it' });
    expect(end.status).toBe(303);
    expect(end.location).toBe(`${posting(w.pilot)}?done=ended`);
    expect((await getPilotPolicy(t.cloud, t.admin, w.pilot)).assignments).toHaveLength(0);
    const again = await post(owner, posting(w.pilot, 'assignments', assignmentId, 'end'), { note: '' });
    expect(again.status).toBe(409);
    expect(again.body).toContain('no longer active');
    expect(await audits('PILOT_VEHICLE_UNASSIGNED')).toHaveLength(1);
  });

  it('previews one listing with its exact payload fields and sha256, then approve and request make the job', async () => {
    const unassigned = await post(owner, posting(w.pilot, 'preview'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle2 });
    expect(unassigned.status).toBe(409);
    expect(unassigned.body).toContain('not assigned to this person');
    expect((await post(owner, posting(w.pilot, 'assign'), { vehicle_id: w.vehicle2, note: '' })).status).toBe(303);

    const preview = await post(owner, posting(w.pilot, 'preview'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle2 });
    expect(preview.status).toBe(200);
    const sha = textOf(preview.body, 'payload-sha256');
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const canonical = /data-testid="canonical-payload">([^<]*)</.exec(preview.body)![1]!
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(sha256Hex(canonical)).toBe(sha);
    expect(preview.body).toContain('listing.vehicle');
    expect(preview.body).toContain(`action="${posting(w.pilot, 'approve')}"`);
    expect(await audits('PILOT_PREVIEWED', w.pilot)).toHaveLength(1);

    const early = await post(owner, posting(w.pilot, 'request'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle2 });
    expect(early.status).toBe(409);
    expect(early.body).toContain('needs an approval');

    const badMinutes = await post(owner, posting(w.pilot, 'approve'), { kind: 'CREATE_LISTING', payload_sha256: sha, vehicle_id: w.vehicle2, minutes: '61' });
    expect(badMinutes.status).toBe(400);
    const approve = await post(owner, posting(w.pilot, 'approve'), { kind: 'CREATE_LISTING', payload_sha256: sha, vehicle_id: w.vehicle2, minutes: '15' });
    expect(approve.status).toBe(200);
    expect(approve.body).toContain(sha);
    expect(approve.body).toContain(`action="${posting(w.pilot, 'request')}"`);
    const approvals = await audits('PILOT_APPROVAL_RECORDED');
    expect(approvals).toHaveLength(1);
    expect(JSON.stringify(approvals[0]!['data'])).toContain(sha);

    const request = await post(owner, posting(w.pilot, 'request'), { kind: 'CREATE_LISTING', vehicle_id: w.vehicle2 });
    expect(request.status).toBe(303);
    const jobId = /^\/admin\/jobs\/(.+)$/.exec(request.location ?? '')?.[1];
    expect(jobId).toBeTruthy();
    w.jobId = decodeURIComponent(jobId!);
    const job = (await t.cloud.db.one('SELECT kind, account_id, payload_hash FROM jobs WHERE job_id = $1', [w.jobId]))!;
    expect(job['kind']).toBe('CREATE_LISTING');
    expect(job['account_id']).toBe(w.pilot);
  });

  it('counts unattended work of today against the day\'s limit', async () => {
    await t.cloud.db.query(
      `INSERT INTO pilot_usage (usage_id, tenant_id, dealership_id, account_id, kind, job_id, used_at) VALUES ($1, $2, $3, $4, 'CREATE_LISTING', $5, now())`,
      [newId('pus'), t.tenantId, t.dealershipId, w.pilot, w.jobId],
    );
    const view = await page(owner, posting(w.pilot));
    expect(textOf(view.body, 'today-CREATE_LISTING')).toBe('1 of 1');
  });

  it('unattended off needs a reason and any admin may do it', async () => {
    const noReason = await post(owner, posting(w.pilot, 'unattended-off'), { reason: '' });
    expect(noReason.status).toBe(400);
    expect(noReason.body).toContain('reason');
    const off = await post(owner, posting(w.pilot, 'unattended-off'), { reason: 'stopping for the weekend' });
    expect(off.status).toBe(303);
    expect(off.location).toBe(`${posting(w.pilot)}?done=unattended-off`);
    expect((await getPilotPolicy(t.cloud, t.admin, w.pilot)).mode).toBe('SUPERVISED');
  });
});

describe('renames', () => {
  it('renames an account through renameAccount, audited', async () => {
    const form = await page(owner, `/admin/accounts/${w.testmarket}/rename`);
    expect(form.status).toBe(200);
    expect(form.body).toContain('value="Test Seller"');
    const empty = await post(owner, `/admin/accounts/${w.testmarket}/rename`, { display_name: '', handle: 'tm.seller' });
    expect(empty.status).toBe(400);
    const res = await post(operator, `/admin/accounts/${w.testmarket}/rename`, { display_name: 'Jane <Front Desk>', handle: 'tm.jane' });
    expect(res.status).toBe(303);
    expect(res.location).toBe('/admin/accounts');
    const row = (await t.cloud.db.one('SELECT display_name, external_handle FROM accounts WHERE account_id = $1', [w.testmarket]))!;
    expect(row['display_name']).toBe('Jane <Front Desk>');
    expect(row['external_handle']).toBe('tm.jane');
    expect(await audits('ACCOUNT_RENAMED', w.testmarket)).toHaveLength(1);
    const list = await page(owner, '/admin/accounts');
    expect(list.body).toContain('Jane &lt;Front Desk&gt;');
    const foreign = await post(owner, `/admin/accounts/${w.otherTenantAccount}/rename`, { display_name: 'Taken over' });
    expect(foreign.status).toBe(404);
  });

  it('renames a device through renameDevice, audited', async () => {
    const form = await page(owner, `/admin/devices/${w.device.deviceId}/rename`);
    expect(form.status).toBe(200);
    const tooLong = await post(owner, `/admin/devices/${w.device.deviceId}/rename`, { name: 'x'.repeat(81) });
    expect(tooLong.status).toBe(400);
    const res = await post(owner, `/admin/devices/${w.device.deviceId}/rename`, { name: 'Front office box' });
    expect(res.status).toBe(303);
    expect(res.location).toBe('/admin/devices');
    expect((await t.cloud.db.one('SELECT name FROM devices WHERE device_id = $1', [w.device.deviceId]))!['name']).toBe('Front office box');
    expect(await audits('DEVICE_RENAMED', w.device.deviceId)).toHaveLength(1);
  });
});

describe('alerts', () => {
  it('lists open alerts and mutes and unmutes a dealership through the alert service', async () => {
    await t.cloud.db.query(
      `INSERT INTO alert_state (alert_id, tenant_id, dealership_id, signal_code, subject_id, since) VALUES ($1, $2, $3, 'DEVICE_OFFLINE', $4, now())`,
      [newId('alr'), t.tenantId, t.dealershipId, w.device.deviceId],
    );
    const view = await page(operator, '/admin/alerts');
    expect(view.status).toBe(200);
    expect(view.body).toContain('Box offline');
    expect(view.body).not.toContain('action="/admin/alerts/mute"');

    const adminView = await page(owner, '/admin/alerts');
    expect(adminView.body).toContain('action="/admin/alerts/mute"');
    const zero = await post(owner, '/admin/alerts/mute', { dealership_id: t.dealershipId, minutes: '0', reason: 'box moving' });
    expect(zero.status).toBe(400);
    const noReason = await post(owner, '/admin/alerts/mute', { dealership_id: t.dealershipId, minutes: '30', reason: '' });
    expect(noReason.status).toBe(400);
    const mute = await post(owner, '/admin/alerts/mute', { dealership_id: t.dealershipId, minutes: '30', reason: 'box moving to the back office' });
    expect(mute.status).toBe(303);
    expect(mute.location).toBe('/admin/alerts?done=muted');
    expect(await audits('ALERTS_MUTED', t.dealershipId)).toHaveLength(1);
    const muted = await page(owner, '/admin/alerts?done=muted');
    expect(muted.body).toContain('box moving to the back office');
    expect(muted.body).toContain('action="/admin/alerts/unmute"');

    const unmute = await post(owner, '/admin/alerts/unmute', { dealership_id: t.dealershipId, reason: 'box is back' });
    expect(unmute.status).toBe(303);
    expect(unmute.location).toBe('/admin/alerts?done=unmuted');
    expect(await audits('ALERTS_UNMUTED', t.dealershipId)).toHaveLength(1);
    expect(await t.cloud.db.query('SELECT 1 FROM alert_mutes WHERE ended_at IS NULL')).toHaveLength(0);
  });
});

/*
 * dsh-4: truthful status wording, an obvious Manage posting, and why a Ready account gets no job. Presentation only:
 * the indicators read the same pauses, holds, pilot list and policies the services use; nothing here changes a rule.
 */
describe('dsh-4 status wording, Manage posting and why a Ready account gets no job', () => {
  const statusLine = (html: string): string => {
    const match = /data-testid="platform-status"[^>]*>([\s\S]*?)<\/p>/.exec(html);
    if (!match) throw new Error('no platform status line on the page');
    return match[1]!;
  };
  const noJobs = (html: string, accountId: string): string => {
    const match = new RegExp(`data-no-jobs="${accountId}"[^>]*>([^<]*)<`).exec(html);
    if (!match) throw new Error(`no "no new jobs" reason for ${accountId}`);
    return match[1]!;
  };

  it('computes the status line from the settings, with no hardcoded "not connected" claim', async () => {
    const saved = { ...t.cloud.config };
    const savedPosting = await facebookPostingList(t.cloud);
    try {
      t.cloud.config.facebookSignIn = false;
      t.cloud.config.pilotAutoAssign = false;
      await setFacebookPostingList(t.cloud, []);
      t.cloud.config.pilotUnattended = false;
      const off = await page(owner, '/admin/listings');
      expect(off.body).not.toContain('not connected');
      expect(statusLine(off.body)).toBe('No one is posting on Facebook yet. Test accounts run on testmarket, our test app. Facebook: sign-in off, automatic posting off, automatic replies off.');
      expect(statusLine(off.body)).not.toMatch(/verified|tested live/i);

      t.cloud.config.facebookSignIn = true;
      await setFacebookPostingList(t.cloud, [w.pilot, w.pilot2]);
      const on = await page(owner, '/admin/accounts');
      expect(on.body).not.toContain('not connected');
      const line = statusLine(on.body);
      expect(line).toBe('Live on Facebook Marketplace: 2 people posting. Facebook: sign-in on, automatic posting off, automatic replies off.');
      expect(line).not.toContain('testmarket');
      expect(line).not.toMatch(/verified|tested live/i);

      t.cloud.config.pilotUnattended = true;
      const replies = statusLine((await page(owner, '/admin/overview')).body);
      expect(replies).toContain('automatic posting off, automatic replies on');
      t.cloud.config.pilotAutoAssign = true;
      const all = statusLine((await page(owner, '/admin/overview')).body);
      expect(all).toContain('automatic posting on, automatic replies on');
    } finally {
      Object.assign(t.cloud.config, saved);
      await setFacebookPostingList(t.cloud, savedPosting);
    }
  });

  it('says one person (singular), counts warm-up accounts only while inside their ramp, and scopes to the tenant', async () => {
    const savedPosting = await facebookPostingList(t.cloud);
    const savedPolicies = await t.cloud.db.query('SELECT account_id FROM pilot_policies');
    try {
      // One person, no policy: singular, no warm-up part.
      await setFacebookPostingList(t.cloud, [w.pilot]);
      expect(statusLine((await page(owner, '/admin/overview')).body)).toMatch(/^Live on Facebook Marketplace: 1 person posting\. Facebook:/);

      // pilot2 on and UNATTENDED, activated today with a 3-day ramp: in warm-up. pilot: UNATTENDED, activated 10 days ago: past it.
      await setFacebookPostingList(t.cloud, [w.pilot, w.pilot2]);
      const policy = (accountId: string, daysAgo: number) =>
        t.cloud.db.query(
          `INSERT INTO pilot_policies (account_id, tenant_id, dealership_id, mode, daily_ramp, activated_by, activated_at, acceptance_ref, updated_by)
           SELECT account_id, tenant_id, dealership_id, 'UNATTENDED', '[{"CREATE_LISTING":1},{"CREATE_LISTING":2},{"CREATE_LISTING":3}]'::jsonb, 'fixture', now() - make_interval(days => $2::int), 'fixture ref', 'fixture'
             FROM accounts WHERE account_id = $1
           ON CONFLICT (account_id) DO UPDATE SET mode = 'UNATTENDED', daily_ramp = EXCLUDED.daily_ramp, activated_at = EXCLUDED.activated_at, acceptance_ref = 'fixture ref'`,
          [accountId, daysAgo],
        );
      await policy(w.pilot2, 0);
      await policy(w.pilot, 10);
      expect(statusLine((await page(owner, '/admin/overview')).body)).toContain('Live on Facebook Marketplace: 2 people posting, 1 in warm-up. Facebook:');
      await t.cloud.db.query("UPDATE pilot_policies SET mode = 'SUPERVISED' WHERE account_id = $1", [w.pilot2]);
      expect(statusLine((await page(owner, '/admin/overview')).body)).toContain('2 people posting. Facebook:');

      // Another tenant's account on: the other tenant's admin sees one person, this tenant still two, the platform admin three.
      const other = (await t.cloud.db.one("SELECT tenant_id, dealership_id FROM accounts WHERE account_id = $1", [w.otherTenantAccount]))!;
      const otherFb = (
        await createAccount(t.cloud, t.admin, {
          deviceId: (await pairTestDevice(t, other['dealership_id'])).device.deviceId,
          displayName: 'Other Facebook',
          platform: 'facebook_marketplace',
          platformBaseUrl: 'https://www.facebook.com',
          externalHandle: `pilot.dash.other.${++handleCounter}`,
        })
      ).account_id;
      await setFacebookPostingList(t.cloud, [w.pilot, w.pilot2, otherFb]);
      const otherAdmin = await signIn(await staffOf(other['tenant_id'], 'tenant_admin'));
      expect(statusLine((await page(otherAdmin, '/admin/overview')).body)).toContain('1 person posting. Facebook:');
      expect(statusLine((await page(owner, '/admin/overview')).body)).toContain('2 people posting. Facebook:');
      expect(statusLine((await page(admin, '/admin/overview')).body)).toContain('3 people posting. Facebook:');
      // The other tenant has nobody once its own account is off, though this tenant has two.
      await setFacebookPostingList(t.cloud, [w.pilot, w.pilot2]);
      expect(statusLine((await page(otherAdmin, '/admin/overview')).body)).toContain('No one is posting on Facebook yet.');
    } finally {
      await t.cloud.db.query('DELETE FROM pilot_policies WHERE account_id <> ALL($1::text[])', [savedPolicies.map((r) => r['account_id'] as string)]);
      await t.cloud.db.query("UPDATE pilot_policies SET mode = 'SUPERVISED' WHERE account_id = ANY($1::text[])", [[w.pilot, w.pilot2]]);
      await setFacebookPostingList(t.cloud, savedPosting);
    }
  });

  it('gives an eligible account an obvious Manage posting, and says why the others have none', async () => {
    const outside = await addFacebookAccount((await pairTestDevice(t)).device, 'Outside Seller');
    const res = await page(owner, '/admin/accounts');
    expect(res.body).toContain('<th>Posting</th>');
    expect(res.body).toContain(`<a data-testid="manage-posting" href="${posting(w.pilot)}">Manage posting</a>`);
    expect(res.body).not.toContain('Posting controls</a>');
    // D47: the 'Not in the Facebook pilot list' text became the account's posting switch; a tenant admin sees its state.
    expect(res.body).toContain(`<small data-facebook-posting="${outside}">Facebook posting: Off</small>`);
    expect(res.body).not.toContain(`data-posting-why="${outside}"`);
    expect(res.body).toContain(`<small data-facebook-posting="${w.pilot}">Facebook posting: On</small>`);
    expect(res.body).toContain(`data-posting-why="${w.testmarket}">Testmarket account`);
    const op = await page(operator, '/admin/accounts');
    expect(op.body).toContain(`data-posting-why="${w.pilot}">Admins only`);
    expect(op.body).not.toContain(`href="${posting(w.pilot)}"`);
    // The account outside the list is Ready but gets no job, and both pages say why.
    expect(noJobs(res.body, outside)).toContain('not in the Facebook pilot list');
    expect(noJobs((await page(owner, '/admin/browsers')).body, outside)).toContain('not in the Facebook pilot list');
  });

  it('shows a dealership pause on Accounts, Browsers and the posting page, and a take-control hold per account', async () => {
    await pauseDealership(t.cloud, t.admin, t.dealershipId, 'dsh-4 test pause');
    try {
      const accounts = await page(owner, '/admin/accounts');
      expect(accounts.body).toMatch(/data-testid="pause-summary"[^>]*>[^<]*Work is paused/);
      expect(noJobs(accounts.body, w.pilot)).toContain('dealership paused');
      const browsers = await page(owner, '/admin/browsers');
      expect(browsers.body).toMatch(/data-testid="pause-summary"[^>]*>[^<]*Work is paused/);
      expect(noJobs(browsers.body, w.pilot)).toContain('dealership paused');
      expect(textOf((await page(owner, posting(w.pilot))).body, 'posting-status')).toMatch(/^Off or held: .*dealership is paused/);
    } finally {
      await resumeDealership(t.cloud, t.admin, t.dealershipId, 'dsh-4 test resume');
    }
    expect((await page(owner, '/admin/accounts')).body).not.toContain('data-testid="pause-summary"');

    const staffId = (await t.cloud.db.one("SELECT user_id FROM staff_users WHERE role = 'platform_admin' LIMIT 1"))!['user_id'];
    const acct = (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [w.pilot2]))!;
    await t.cloud.db.query(
      `INSERT INTO account_control_holds (hold_id, tenant_id, dealership_id, account_id, device_id, staff_user_id, expires_at, idle_seconds)
       VALUES ($1, $2, $3, $4, $5, $6, now() + interval '20 minutes', 600)`,
      [newId('hold'), acct['tenant_id'], acct['dealership_id'], acct['account_id'], acct['device_id'], staffId],
    );
    try {
      expect(noJobs((await page(owner, '/admin/accounts')).body, w.pilot2)).toContain('an admin has control of the browser');
      expect(noJobs((await page(owner, '/admin/browsers')).body, w.pilot2)).toContain('an admin has control of the browser');
      expect(textOf((await page(owner, posting(w.pilot2))).body, 'posting-status')).toMatch(/^Off or held: .*an admin has control of the browser/);
    } finally {
      await t.cloud.db.query("UPDATE account_control_holds SET ended_at = now(), end_reason = 'GIVE_BACK' WHERE account_id = $1", [w.pilot2]);
    }
  });

  it('orders the posting page and says the posting status in one plain sentence', async () => {
    const res = await page(owner, posting(w.pilot));
    expect(res.status).toBe(200);
    const order = ['Posting status', 'Supervised or unattended', 'Today&#39;s counts', 'Daily limits and warm-up', 'Allowed hours', 'Assigned vehicles', 'City rotation', 'Approval requirements'];
    const at = order.map((h) => res.body.indexOf(`<h2>${h}</h2>`));
    for (const [i, pos] of at.entries()) expect(pos, order[i]).toBeGreaterThan(-1);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(textOf(res.body, 'posting-status')).toMatch(/^(Supervised|Unattended|Off or held)/);
  });

  it('keeps operators away from pictures, take control and posting writes; another tenant\'s browser is 404', async () => {
    const browsers = await page(operator, '/admin/browsers');
    expect(browsers.status).toBe(200);
    expect(browsers.body).not.toContain('data-live-account');
    expect(browsers.body).not.toContain('data-take-control');
    expect((await page(operator, `/admin/browsers/${w.pilot}`)).status).toBe(403);
    expect((await post(operator, posting(w.pilot, 'unattended-off'), { reason: 'operator try' })).status).toBe(403);
    expect((await page(owner, `/admin/browsers/${w.otherTenantAccount}`)).status).toBe(404);
  });

  it('never says everything is fine when there are no accounts or boxes', async () => {
    const empty = await createTenant(t.cloud, 'Empty Tenant');
    const signed = await signIn(await staffOf(String(empty['tenant_id']), 'tenant_admin'));
    const res = await page(signed, '/admin/exceptions');
    expect(res.status).toBe(200);
    expect(res.body).not.toContain('Every account is fine');
    expect(res.body).not.toContain('Every box is online');
    expect(res.body).toContain('No accounts yet');
    expect(res.body).toContain('No boxes yet');
  });

  it('a refusal links back to the section it came from, not always to exceptions', async () => {
    const res = await post(operator, `/admin/devices/${w.device.deviceId}/revoke`, { confirm: 'yes' });
    expect(res.status).toBe(403);
    expect(res.body).not.toContain('Back to exceptions');
    expect(res.body).toContain('<a href="/admin/devices">Back to Devices</a>');
  });
});

describe('dsh-warmup-phases: posting windows, new listings per hour and spacing on the Posting page', () => {
  const tzOf = async () => String((await t.cloud.db.one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [t.dealershipId]))!['timezone']);
  const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  const statusOf = async () => textOf((await page(owner, posting(w.pilot2))).body, 'posting-status');
  const made: { jobs: string[]; operations: string[] } = { jobs: [], operations: [] };

  /**
   * A copy of the request test's job with its own id, so a pilot_usage row (job_id is unique) can point at it: sent
   * (VERIFIED) by default, or stopped before anything was sent (FAILED FORM_CHANGED), which uses up no limit (owner
   * decision D58, 2026-12-03).
   */
  async function usedAt(at: Date, sent = true): Promise<void> {
    const jobId = newId('job');
    const operationId = newId('op');
    await t.cloud.db.query(
      `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
       SELECT $2, tenant_id, dealership_id, account_id, kind, $3, $4, '{}'::jsonb, payload_hash, $5
       FROM business_operations WHERE operation_id = (SELECT operation_id FROM jobs WHERE job_id = $1)`,
      [w.jobId, operationId, `dsh-warmup:${operationId}`, `target:${operationId}`, sent ? 'DONE' : 'FAILED'],
    );
    await t.cloud.db.query(
      `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state, failure_reason, finished_at)
       SELECT $2, tenant_id, dealership_id, device_id, account_id, $3, kind, $4, true, '{}'::jsonb, payload_hash, $5, $6, now()
       FROM jobs WHERE job_id = $1`,
      [w.jobId, jobId, operationId, `target:${operationId}`, sent ? 'VERIFIED' : 'FAILED', sent ? null : 'FORM_CHANGED'],
    );
    made.jobs.push(jobId);
    made.operations.push(operationId);
    await t.cloud.db.query(
      `INSERT INTO pilot_usage (usage_id, tenant_id, dealership_id, account_id, kind, job_id, used_at) VALUES ($1, $2, $3, $4, 'CREATE_LISTING', $5, $6::timestamptz)`,
      [newId('pus'), t.tenantId, t.dealershipId, w.pilot2, jobId, at.toISOString()],
    );
  }

  afterAll(async () => {
    await t.cloud.db.query('DELETE FROM pilot_usage WHERE job_id = ANY($1::text[])', [made.jobs]);
    await t.cloud.db.query('DELETE FROM jobs WHERE job_id = ANY($1::text[])', [made.jobs]);
    await t.cloud.db.query('DELETE FROM business_operations WHERE operation_id = ANY($1::text[])', [made.operations]);
  });

  it('shows the posting windows, the hourly cap and the spacing, saves them, and shows the spacing next to the ramp', async () => {
    const res = await post(
      owner,
      posting(w.pilot2, 'policy'),
      policyForm({ ramp: { CREATE_LISTING: '1, 2, 3' }, windows: ['07:00-10:00', '12:00-13:00', '17:00-19:00', ''], perHour: '5', gaps: '1440, 120, 0' }),
    );
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${posting(w.pilot2)}?done=saved`);
    const policy = await getPilotPolicy(t.cloud, t.admin, w.pilot2);
    expect(policy.active_windows).toEqual(['07:00-10:00', '12:00-13:00', '17:00-19:00']);
    expect(policy.creates_per_hour).toBe(5);
    expect(policy.create_gap_minutes).toEqual([1440, 120, 0]);

    const view = await page(owner, posting(w.pilot2));
    expect(view.body).toContain('name="window_0" value="07:00-10:00"');
    expect(view.body).toContain('name="window_1" value="12:00-13:00"');
    expect(view.body).toContain('name="window_2" value="17:00-19:00"');
    expect(view.body).toContain('name="window_3" value=""');
    expect(view.body).not.toContain('name="window_4"');
    expect(view.body).toContain('name="creates_per_hour" value="5"');
    expect(view.body).toContain('name="gap_minutes" value="1440, 120, 0"');
    expect(textOf(view.body, 'posting-windows')).toBe(`07:00-10:00, 12:00-13:00, 17:00-19:00 (${await tzOf()})`);
    expect(textOf(view.body, 'creates-per-hour')).toBe('At most 5');
    expect(textOf(view.body, 'ramp-spacing-1')).toBe('at least 24 hours apart');
    expect(textOf(view.body, 'ramp-spacing-2')).toBe('at least 2 hours apart');
    expect(textOf(view.body, 'ramp-spacing-3')).toBe('no spacing');
    expect(view.body).not.toContain('<script');

    // An empty cap is no cap; a gap list longer than the ramp gets its own rows; odd minutes read as hours and minutes.
    const noCap = await post(owner, posting(w.pilot2, 'policy'), policyForm({ ramp: { CREATE_LISTING: '1' }, windows: ['07:00-10:00'], perHour: '', gaps: '90, 150' }));
    expect(noCap.status).toBe(303);
    const after = await getPilotPolicy(t.cloud, t.admin, w.pilot2);
    expect(after.creates_per_hour).toBeNull();
    expect(after.create_gap_minutes).toEqual([90, 150]);
    const second = await page(owner, posting(w.pilot2));
    expect(textOf(second.body, 'creates-per-hour')).toBe('No limit');
    expect(second.body).toContain('name="creates_per_hour" value=""');
    expect(textOf(second.body, 'ramp-spacing-1')).toBe('at least 1 hour 30 minutes apart');
    expect(textOf(second.body, 'ramp-spacing-2')).toBe('at least 2 hours 30 minutes apart');
  });

  it('refuses bad windows, caps and spacing in plain words, and saves nothing', async () => {
    const before = (await audits('PILOT_POLICY_SET', w.pilot2)).length;
    const cases: [Parameters<typeof policyForm>[0], string][] = [
      [{ windows: ['seven to ten'] }, 'Posting window 1: type it like 07:00-10:00.'],
      [{ windows: ['07:00-10:00', '25:00-26:00'] }, 'Posting window 2: type it like 07:00-10:00.'],
      [{ windows: ['', '', '', ''] }, 'Give at least one posting window, for example 07:00-10:00.'],
      [{ windows: ['07:00-10:00', '09:00-11:00'] }, 'may not overlap'],
      [{ windows: ['18:00-09:00'] }, 'must be after the start'],
      [{ perHour: 'five' }, 'New listings per hour must be a whole number.'],
      [{ perHour: '501' }, 'New listings per hour must be 500 or less.'],
      [{ gaps: '1440, soon' }, 'Spacing: type whole numbers of minutes separated by commas, for example 1440, 120, 0.'],
      [{ gaps: '20000' }, 'Spacing: at most 10080 minutes (7 days) between two new listings.'],
      [{ windows: ['<script>alert(1)</script>'] }, 'Posting window 1: type it like 07:00-10:00.'],
    ];
    for (const [changes, words] of cases) {
      const res = await post(owner, posting(w.pilot2, 'policy'), policyForm({ ramp: { CREATE_LISTING: '1' }, ...changes }));
      expect(res.status, words).toBe(400);
      expect(res.body, words).toContain(words);
      expect(res.body).not.toContain('<script>alert');
    }
    expect(await audits('PILOT_POLICY_SET', w.pilot2)).toHaveLength(before);
  });

  it('a shorter spacing, a removed cap or a new window returns an unattended account to supervised; narrower limits do not', async () => {
    const base = { ramp: { CREATE_LISTING: '1' }, windows: ['07:00-10:00'], perHour: '5', gaps: '1440' };
    expect((await post(owner, posting(w.pilot2, 'policy'), policyForm(base))).status).toBe(303);
    const widen: Parameters<typeof policyForm>[0][] = [{ ...base, gaps: '60' }, { ...base, perHour: '' }, { ...base, windows: ['07:00-10:00', '12:00-13:00'] }];
    for (const [i, changes] of widen.entries()) {
      expect((await post(admin, posting(w.pilot2, 'unattended-on'), { acceptance_ref: `ACC-W${i}` })).status).toBe(303);
      const res = await post(owner, posting(w.pilot2, 'policy'), policyForm(changes));
      expect(res.status).toBe(303);
      expect(res.location, JSON.stringify(changes)).toBe(`${posting(w.pilot2)}?done=supervised`);
      expect((await getPilotPolicy(t.cloud, t.admin, w.pilot2)).mode).toBe('SUPERVISED');
      expect((await page(owner, `${posting(w.pilot2)}?done=supervised`)).body).toContain('unattended is now off');
      expect((await post(owner, posting(w.pilot2, 'policy'), policyForm(base))).status).toBe(303);
    }
    expect((await post(admin, posting(w.pilot2, 'unattended-on'), { acceptance_ref: 'ACC-W-narrow' })).status).toBe(303);
    const narrow = await post(owner, posting(w.pilot2, 'policy'), policyForm({ ...base, windows: ['08:00-09:00'], perHour: '3', gaps: '2880' }));
    expect(narrow.location).toBe(`${posting(w.pilot2)}?done=saved`);
    expect((await getPilotPolicy(t.cloud, t.admin, w.pilot2)).mode).toBe('UNATTENDED');
  });

  it('says why unattended work waits: the next posting window, the listings of the last hour, the spacing', async () => {
    const saved = { ...t.cloud.config };
    try {
      t.cloud.config.pilotUnattended = true;
      const tz = await tzOf();
      const now = new Date();
      const minute = localTime(now, tz).minute;

      let refs = 0;
      const limits = async (changes: Parameters<typeof policyForm>[0]) => {
        expect((await post(owner, posting(w.pilot2, 'policy'), policyForm(changes))).status).toBe(303);
        expect((await post(admin, posting(w.pilot2, 'unattended-on'), { acceptance_ref: `ACC-WAIT-${++refs}` })).status).toBe(303);
        expect((await getPilotPolicy(t.cloud, t.admin, w.pilot2)).unattended_effective).toBe(true);
      };

      // Next window: later today when there is room, else the first window tomorrow.
      if (minute < 1380) {
        const from = minute + 30;
        await limits({ ramp: { CREATE_LISTING: '9' }, windows: [`${hhmm(from)}-${hhmm(from + 20)}`], perHour: '3' });
        expect(await statusOf()).toBe(`Unattended, waiting: next posting window starts at ${hhmm(from)} (${tz}).`);
      } else {
        await limits({ ramp: { CREATE_LISTING: '9' }, windows: ['00:00-00:30'], perHour: '3' });
        expect(await statusOf()).toBe(`Unattended, waiting: next posting window starts at 00:00 tomorrow (${tz}).`);
      }
      const custom = await page(owner, posting(w.pilot2));
      expect(textOf(custom.body, 'warm-up-phase')).toBe('Custom limits, day 1');
      expect(custom.body).not.toContain('data-testid="phase-1-box"');

      // Within the windows all day, the cap of 2 reached by two listings of the last hour.
      await limits({ ramp: { CREATE_LISTING: '9' }, windows: ['00:00-24:00'], perHour: '2' });
      // A create stopped before anything was sent, half an hour ago, is not a listing: it is not counted (D58).
      await usedAt(new Date(now.getTime() - 30 * 60_000), false);
      const oldest = new Date(now.getTime() - 20 * 60_000);
      await usedAt(oldest);
      await usedAt(new Date(now.getTime() - 10 * 60_000));
      const free = localTime(new Date(oldest.getTime() + 3_600_000), tz).minute;
      expect(await statusOf()).toBe(`Unattended, waiting: 2 listings in the last hour (at most 2 an hour); the next can start after ${hhmm(free)}.`);

      // A higher cap and a spacing of 90 minutes since the last listing (10 minutes ago).
      await limits({ ramp: { CREATE_LISTING: '9' }, windows: ['00:00-24:00'], perHour: '10', gaps: '90' });
      const next = new Date(now.getTime() - 10 * 60_000 + 90 * 60_000);
      const tomorrow = localTime(next, tz).day !== localTime(now, tz).day ? ' tomorrow' : '';
      expect(await statusOf()).toBe(`Unattended, waiting: spacing, next listing after ${hhmm(localTime(next, tz).minute)}${tomorrow}.`);
    } finally {
      Object.assign(t.cloud.config, saved);
    }
  });
});

// Owner report 2026-12-03: raising one daily number silently stopped posting. Runs last: it leaves the account unattended.
describe('a Dreidas admin raises a limit (dsh-limits-keep-posting)', () => {
  it('keeps posting on under a reference written for them and says the count restarted', async () => {
    expect((await post(admin, posting(w.pilot, 'unattended-on'), { acceptance_ref: `ACC-keep-${Date.now()}` })).status).toBe(303);
    const before = await getPilotPolicy(t.cloud, t.admin, w.pilot);
    const res = await post(admin, posting(w.pilot, 'policy'), policyForm({ kinds: before.allowed_kinds, ramp: { CREATE_LISTING: '9, 9, 9' } }));
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${posting(w.pilot)}?done=kept`);
    const after = await getPilotPolicy(t.cloud, t.admin, w.pilot);
    expect(after.mode).toBe('UNATTENDED');
    expect(after.acceptance_ref).toMatch(/^Limits raised by .+@.+ at \d{4}-/);
    const view = await page(admin, `${posting(w.pilot)}?done=kept`);
    expect(view.body).toContain('Posting stays on with the new limits');
    expect(view.body).toContain('Raising a limit keeps posting on');
    // A dealership admin is told plainly what raising a limit does for them.
    expect((await page(owner, posting(w.pilot))).body).toContain('Raising any limit here turns automatic posting off');
  });
});
