import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { setAccountCities } from '../src/cloud/services/account-locations.js';
import { setStoreReady } from '../src/cloud/services/store-ready.js';
import { addFacebookGroup } from '../src/cloud/services/facebook-groups.js';
import { localDate } from '../src/cloud/services/jobs.js';
import { PHASE1_HOLDS, PHASE1_KIND_HOLDS } from '../src/cloud/services/listing-planner/phase1.js';
import { JOB_KIND_WORDS, PHASE1_HOLD_WORDS, warmUpLabel } from '../src/cloud/dashboard/words.js';
import { createAccount } from '../src/cloud/services/accounts.js';
import { setFacebookPosting } from '../src/cloud/services/facebook-posting.js';
import { getPilotPolicy, localTime, setPilotPolicy } from '../src/cloud/services/pilot-policy.js';
import { createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { DashboardViewer } from './helpers/dashboard.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

// The dealership setup page (task dsh-dealership-setup-page, owner decision D47): one checklist per dealership, from
// adding it to Start warm-up. Testmarket only: nothing here touches Facebook; the Facebook accounts are rows, their
// "signed in" state is set in the database, and no worker runs.

const PASSWORD = 'fixture-staff-password-1';
const PLATFORM_ADMIN = { email: 'ops@dreidas.test', password: 'admin-pass-1' };
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';
// D48 (2026-11-22): days 1-2 no posting, days 3-7 one, days 8-14 two, then 3 rising by one a day to 15 on day 27.
// D49: the two Phase 1 days save 2 listings a day; every later day saves and joins nothing. D90: no group joins by
// default (JOIN_GROUP 0), until the box's join reader matches live group pages.
const D48_RAMP = [
  ...Array.from({ length: 2 }, () => ({ CREATE_LISTING: 0, SAVE_LISTING: 2, JOIN_GROUP: 0 })),
  ...Array.from({ length: 5 }, () => ({ CREATE_LISTING: 1, SAVE_LISTING: 0, JOIN_GROUP: 0 })),
  ...Array.from({ length: 7 }, () => ({ CREATE_LISTING: 2, SAVE_LISTING: 0, JOIN_GROUP: 0 })),
  ...Array.from({ length: 13 }, (_, i) => ({ CREATE_LISTING: 3 + i, SAVE_LISTING: 0, JOIN_GROUP: 0 })),
];
const D48_GAPS = [0, 0, 1440, 1440, 1440, 1440, 1440, ...Array.from({ length: 7 }, () => 120), ...Array.from({ length: 13 }, () => 0)];

let t: TestCloud;
let server: CloudServer;
let staffCounter = 0;
let handleCounter = 0;
let shotsDir = '';

type Who = { client: CookieClient; csrf: string };
const w = {} as {
  admin: Who;
  tenantAdmin: Who;
  operator: Who;
  tenantAdminLogin: { email: string; password: string };
  box: string;
  probeBox: string;
  ready: string;
  saved: string;
  probe: string;
  sourceId: string;
  otherDealership: string;
  otherAccount: string;
};

const db = () => t.cloud.db;

async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator') {
  const who = { email: `setup-dash${++staffCounter}@dashboard.test`, password: PASSWORD };
  const user = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, principal: principalForUser(user) };
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

async function signIn(who: { email: string; password: string }): Promise<Who> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff')!;
  return { client, csrf: csrfToken(t.cloud, token) };
}

async function page(who: Who, urlPath: string) {
  const res = await who.client.request(urlPath);
  return { status: res.status, body: await res.text(), csp: res.headers.get('content-security-policy') ?? '' };
}

async function post(who: Who, urlPath: string, fields: Record<string, string> = {}) {
  const body = new URLSearchParams(fields);
  if (!body.has('csrf')) body.set('csrf', who.csrf);
  const res = await who.client.request(urlPath, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() });
  return { status: res.status, body: await res.text(), location: res.headers.get('location') };
}

async function audits(action: string, target?: string): Promise<Row[]> {
  return db().query(`SELECT * FROM audit_events WHERE action = $1 ${target ? 'AND target = $2' : ''} ORDER BY at, audit_id`, target ? [action, target] : [action]);
}

const setupPath = (dealershipId: string) => `/admin/dealerships/${dealershipId}/setup`;
const startPath = (dealershipId: string, accountId: string) => `${setupPath(dealershipId)}/accounts/${accountId}/start-warm-up`;

/** The status word of one checklist step. */
function stepStatus(body: string, step: string): string | undefined {
  return new RegExp(`data-step-status="${step}"[^>]*>([^<]*)<`).exec(body)?.[1];
}

/** The codes listed as missing for one account. */
function missing(body: string, accountId: string): string[] {
  return [...body.matchAll(new RegExp(`data-missing="${accountId}:([A-Z_]+)"`, 'g'))].map((m) => m[1]!);
}

/** The Start warm-up button of one account, or undefined when the page offers none. */
function startButton(body: string, accountId: string): string | undefined {
  return new RegExp(`<button[^>]*data-start-warm-up="${accountId}"[^>]*>`).exec(body)?.[0];
}

async function boxOnline(deviceId: string, accounts: string[]) {
  const heartbeat = { accounts: accounts.map((id) => ({ account_id: id, browser: 'RUNNING', session_state: 'LOGGED_IN' })), stats: {} };
  await db().query('UPDATE devices SET last_seen_at = now(), last_heartbeat = $2::jsonb WHERE device_id = $1', [deviceId, JSON.stringify(heartbeat)]);
}

async function facebookAccount(deviceId: string, name: string): Promise<string> {
  const account = await createAccount(t.cloud, t.admin, {
    deviceId,
    displayName: name,
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `setup.seller.${++handleCounter}`,
  });
  return account['account_id'] as string;
}

/** Signed in, as a session check would leave it (the Facebook sign-in path refuses setAccountReady). */
const signedIn = (accountId: string) => db().query("UPDATE accounts SET status = 'READY', status_reason = NULL WHERE account_id = $1", [accountId]);

async function addSource(dealershipId: string, tenantId: string): Promise<string> {
  const sourceId = newId('src');
  await db().query(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id, refresh_interval_minutes, last_success_at)
     VALUES ($1, $2, $3, 'website_structured', 'Main website', $4, 'Recorded in the setup page test', $5, 360, now())`,
    [sourceId, tenantId, dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId],
  );
  await db().query(
    `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, started_at, heartbeat_at, finished_at)
     VALUES ($1, $2, $3, $4, 'SCHEDULED', 'SUCCEEDED', true, now(), now(), now())`,
    [newId('run'), tenantId, dealershipId, sourceId],
  );
  return sourceId;
}

const policyRow = async (accountId: string) => (await db().one('SELECT * FROM pilot_policies WHERE account_id = $1', [accountId])) ?? null;

/** The skip-Phase-1 checkbox inside one account's Start warm-up form, or undefined. */
function skipBox(body: string, accountId: string): string | undefined {
  const form = new RegExp(`<form[^>]*/accounts/${accountId}/start-warm-up"[^]*?</form>`).exec(body)?.[0];
  return form ? /<input[^>]*name="skip_phase_1"[^>]*>/.exec(form)?.[0] : undefined;
}

/** The Store tick form of one account (#424, D96), or undefined when the page offers none. */
function storeForm(body: string, accountId: string): string | undefined {
  return new RegExp(`<form[^>]*data-store-form="${accountId}"[^]*?</form>`).exec(body)?.[0];
}

/** The posting-mode text of one salesperson row. */
function modeText(body: string, accountId: string): string | undefined {
  const row = new RegExp(`data-account="${accountId}"[^]*?</tr>`).exec(body)?.[0];
  return row ? /data-posting-mode="[^"]*">([^<]*)</.exec(row)?.[1] : undefined;
}

/** The Phase 1 boxes on a page: '' for the general one next to Start warm-up, else the account it belongs to. */
const phaseOneBoxes = (body: string): string[] => [...body.matchAll(/data-testid="phase-1-box" data-phase-1-account="([^"]*)"/g)].map((m) => m[1]!);

/** Moves an account's warm-up start so that today is ramp day `day`, counted in the dealership's zone. */
async function moveToRampDay(accountId: string, day: number): Promise<void> {
  const zone = String((await db().one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [t.dealershipId]))!['timezone'] ?? 'UTC');
  const now = new Date();
  const dayOf = (at: Date) => localTime(now, zone).day - localTime(at, zone).day + 1;
  let at = new Date(now.getTime() - (day - 1) * 86_400_000);
  // A daylight-saving change on the way can shift the local day by one hour's worth.
  for (let i = 0; i < 3 && dayOf(at) !== day; i++) at = new Date(at.getTime() + (dayOf(at) - day) * 3_600_000);
  if (dayOf(at) !== day) throw new Error(`could not place ramp day ${day}`);
  await db().query('UPDATE pilot_policies SET activated_at = $2::timestamptz WHERE account_id = $1', [accountId, at.toISOString()]);
}

beforeAll(async () => {
  t = await openTestCloud({ pilotUnattended: true, pilotAutoAssign: true, facebookSignIn: true });
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, remoteSignIn: { origin: 'https://signin.example.test' } });
  shotsDir = mkdtempSync(path.join(tmpdir(), 'dsh-setup-shots-'));

  w.box = (await pairTestDevice(t)).device.deviceId;
  w.probeBox = (await pairTestDevice(t)).device.deviceId;
  w.ready = await facebookAccount(w.box, 'Ready Seller');
  w.saved = await facebookAccount(w.box, 'Saved Limits Seller');
  w.probe = await facebookAccount(w.probeBox, 'Probe Seller');
  for (const id of [w.ready, w.saved, w.probe]) {
    await signedIn(id);
    await setAccountCities(t.cloud, t.admin, id, { cities: [{ label: 'Austin' }, { label: 'Round Rock' }] });
    await setStoreReady(t.cloud, t.admin, id, true); // #424, D96: the Store tick
  }
  await boxOnline(w.box, [w.ready, w.saved]);
  await boxOnline(w.probeBox, [w.probe]);
  w.sourceId = await addSource(t.dealershipId, t.tenantId);
  await addTestVehicle(t);
  // Limits saved on the Posting page before the start: they are kept.
  await setFacebookPosting(t.cloud, t.admin, w.saved, true);
  await setPilotPolicy(t.cloud, t.admin, w.saved, {
    allowed_kinds: ['CREATE_LISTING'],
    daily_ramp: [{ CREATE_LISTING: 1 }, { CREATE_LISTING: 1 }, { CREATE_LISTING: 3 }],
    active_hours: '10:00-16:00',
  });

  const tenantAdmin = await staffOf(t.tenantId, 'tenant_admin');
  w.tenantAdminLogin = tenantAdmin;
  w.admin = await signIn(PLATFORM_ADMIN);
  w.tenantAdmin = await signIn(tenantAdmin);
  w.operator = await signIn(await staffOf(t.tenantId, 'operator'));

  const other = await createTenant(t.cloud, 'Other Group');
  w.otherDealership = newId('dlr');
  await db().query('INSERT INTO dealerships (dealership_id, tenant_id, name) VALUES ($1, $2, $3)', [w.otherDealership, other.tenant_id, 'Other Motors']);
  const otherBox = (await pairTestDevice(t, w.otherDealership)).device.deviceId;
  w.otherAccount = await facebookAccount(otherBox, 'Other Seller');
}, 60_000);

afterAll(async () => {
  await server?.close();
  await t?.close();
  if (shotsDir) rmSync(shotsDir, { recursive: true, force: true });
});

describe('dealership setup page: the checklist', () => {
  it('shows every step done for a dealership with an online box, inventory and signed-in salespeople, and the warm-up still to do', async () => {
    const res = await page(w.admin, setupPath(t.dealershipId));
    expect(res.status).toBe(200);
    expect(res.csp).toContain("default-src 'none'");
    expect(res.body).not.toMatch(/<script/i);
    expect(res.body).toContain('Test Motors A');
    expect(stepStatus(res.body, 'dealership')).toBe('Done');
    expect(stepStatus(res.body, 'box')).toBe('Done');
    expect(stepStatus(res.body, 'inventory')).toBe('Done');
    expect(stepStatus(res.body, 'salespeople')).toBe('Done');
    expect(stepStatus(res.body, 'warm-up')).toBe('To do');
    // Box: online with its last check-in; no pairing form while a box is paired.
    expect(res.body).toMatch(new RegExp(`data-box="${w.box}"[^]*?Online`));
    expect(res.body).toContain('Last check-in');
    expect(res.body).not.toContain('data-testid="make-pairing-code"');
    // Inventory: the source, its last run and the vehicle count.
    expect(res.body).toContain('Main website');
    expect(res.body).toContain('Finished');
    expect(res.body).toMatch(/data-testid="vehicle-count">1</);
    // Changed on purpose 2026-12-01 (inventory sprint): the link carries the dealership, so the add form preselects it.
    expect(res.body).toContain(`href="/admin/inventory/sources/new?dealership_id=${t.dealershipId}"`);
    // Salespeople: signed in, posting state and mode, cities.
    const row = new RegExp(`data-account="${w.ready}"[^]*?</tr>`).exec(res.body)![0];
    expect(row).toContain('Ready Seller');
    expect(row).toContain('Facebook Marketplace');
    expect(row).toMatch(/data-signed-in="yes"/);
    expect(row).toMatch(/data-posting-mode="[^"]*">Off</);
    expect(row).toContain('2 cities');
    // Posting is off for this account, so the posting page would refuse: no link to it (it was a dead end).
    expect(row).not.toContain(`href="/admin/accounts/${w.ready}/posting"`);
    const saved = new RegExp(`data-account="${w.saved}"[^]*?</tr>`).exec(res.body)![0];
    expect(saved).toMatch(/data-posting-mode="[^"]*">Supervised</);
    // Every ready account has an enabled Start warm-up button.
    for (const id of [w.ready, w.saved, w.probe]) {
      expect(startButton(res.body, id)).toBeDefined();
      expect(startButton(res.body, id)).not.toContain('disabled');
      expect(missing(res.body, id)).toEqual([]);
      // D48: the skip-Phase-1 checkbox in every start form, unticked.
      expect(skipBox(res.body, id)).toBeDefined();
      expect(skipBox(res.body, id)).toContain('value="yes"');
      expect(skipBox(res.body, id)).toContain('type="checkbox"');
      expect(skipBox(res.body, id)).not.toContain('checked');
    }
    expect(res.body).toContain('Already buys or sells on Marketplace: skip Phase 1 (2 days of saving listings)');
    // The Phase 1 box once, next to Start warm-up, and for no account (none is in Phase 1).
    expect(phaseOneBoxes(res.body)).toEqual(['']);
    expect(res.body).toContain('Phase 1 (2 days): nothing is posted. Each day the box saves 2 car listings near the salesperson&#39;s city. Joining the dealership&#39;s groups is skipped for now.');
    expect(res.body).toContain('The salesperson may also browse Marketplace themselves if they like.');
    expect(res.body).not.toContain('Message 1 or 2 sellers');
  });

  it('lists what is missing, one condition at a time, and the server refuses the start the same way', async () => {
    const check = async (code: string, words: string) => {
      const res = await page(w.admin, setupPath(t.dealershipId));
      expect(missing(res.body, w.probe)).toEqual([code]);
      expect(startButton(res.body, w.probe)).toContain('disabled');
      expect(res.body).toContain(words);
      // The city is typed right there; no other missing item shows the city form.
      expect(res.body.includes(`data-city-form="${w.probe}"`)).toBe(code === 'NO_CITY');
      const refused = await post(w.admin, startPath(t.dealershipId, w.probe));
      expect(refused.status).toBe(409);
      expect(refused.body).toContain('not ready for a warm-up');
      expect(await audits('WARM_UP_STARTED', w.probe)).toHaveLength(0);
    };

    await db().query("UPDATE accounts SET status = 'PENDING_ENROLLMENT' WHERE account_id = $1", [w.probe]);
    await check('NOT_SIGNED_IN', 'The salesperson has not signed in yet');
    await db().query("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED' WHERE account_id = $1", [w.probe]);
    await check('IDENTITY_HOLD', 'Facebook asks the salesperson to confirm who they are');
    await signedIn(w.probe);

    await db().query("UPDATE devices SET last_seen_at = now() - interval '5 minutes' WHERE device_id = $1", [w.probeBox]);
    await check('BOX_OFFLINE', 'The box is offline');
    await boxOnline(w.probeBox, [w.probe]);

    await setAccountCities(t.cloud, t.admin, w.probe, { cities: [] });
    await check('NO_CITY', 'No city is set');
    // The city form of the step: a bad name is refused in plain words, a good one is saved and comes back to the step.
    const cityPath = `${setupPath(t.dealershipId)}/accounts/${w.probe}/city`;
    const bad = await post(w.admin, cityPath, { city: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('for example Fairview, TX');
    const savedCity = await post(w.admin, cityPath, { city: 'Fairview, TX' });
    expect(savedCity.status).toBe(303);
    expect(savedCity.location).toBe(`${setupPath(t.dealershipId)}?done=city&open=warm-up#step-warm-up`);
    expect(missing((await page(w.admin, setupPath(t.dealershipId))).body, w.probe)).toEqual([]);
    await setAccountCities(t.cloud, t.admin, w.probe, { cities: [{ label: 'Austin' }] });

    // #424, D96: the Store tick. Without it the start is refused; the tick-box is right in the step.
    await setStoreReady(t.cloud, t.admin, w.probe, false);
    await check('STORE_NOT_CONFIRMED', 'Store not confirmed: tick the box below once the Store licence key is entered and “Choose photos before filling” is off');
    const storePath = `${setupPath(t.dealershipId)}/accounts/${w.probe}/store-ready`;
    expect(storeForm((await page(w.admin, setupPath(t.dealershipId))).body, w.probe)).not.toContain('checked');
    expect((await post(w.operator, storePath, { store_ready: 'yes' })).status).toBe(403);
    const ticked = await post(w.admin, storePath, { store_ready: 'yes' });
    expect(ticked.status).toBe(303);
    expect(ticked.location).toBe(`${setupPath(t.dealershipId)}?done=store&open=warm-up#step-warm-up`);
    const afterTick = await page(w.admin, `${setupPath(t.dealershipId)}?done=store`);
    expect(missing(afterTick.body, w.probe)).toEqual([]);
    expect(storeForm(afterTick.body, w.probe)).toMatch(/name="store_ready" value="yes" checked/);
    expect(storeForm(afterTick.body, w.probe)).toContain('Ticked by ops@dreidas.test');
    expect(afterTick.body).toContain('Store check saved.');
    // Saved without the tick: cleared again, audited.
    expect((await post(w.admin, storePath, {})).status).toBe(303);
    expect(missing((await page(w.admin, setupPath(t.dealershipId))).body, w.probe)).toEqual(['STORE_NOT_CONFIRMED']);
    expect(await audits('STORE_READY_CLEARED', w.probe)).toHaveLength(2);
    expect((await post(w.admin, storePath, { store_ready: 'yes' })).status).toBe(303);
    expect(await audits('STORE_READY_CONFIRMED', w.probe)).toHaveLength(3);
    // Another tenant's account is a 404.
    expect((await post(w.admin, `${setupPath(t.dealershipId)}/accounts/${w.otherAccount}/store-ready`, { store_ready: 'yes' })).status).toBe(404);

    await db().query("UPDATE inventory_sources SET status = 'PAUSED' WHERE source_id = $1", [w.sourceId]);
    await check('NO_INVENTORY', 'The dealership has no inventory feed with vehicles');
    await db().query("UPDATE inventory_sources SET status = 'ACTIVE' WHERE source_id = $1", [w.sourceId]);

    t.cloud.config.pilotUnattended = false;
    await check('SERVER_OFF', 'Automatic posting is switched off on the server');
    t.cloud.config.pilotUnattended = true;
    t.cloud.config.pilotAutoAssign = false;
    await check('SERVER_OFF', 'Automatic posting is switched off on the server');
    t.cloud.config.pilotAutoAssign = true;

    const res = await page(w.admin, setupPath(t.dealershipId));
    expect(missing(res.body, w.probe)).toEqual([]);
    expect(await policyRow(w.probe)).toBeNull();
  });

  it('refuses Start warm-up to a tenant admin and an operator, who see the state and why', async () => {
    for (const who of [w.tenantAdmin, w.operator]) {
      const res = await page(who, setupPath(t.dealershipId));
      expect(res.status).toBe(200);
      expect(startButton(res.body, w.ready)).toBeUndefined();
      expect(res.body).toContain('Only a Dreidas admin can start a warm-up');
      const refused = await post(who, startPath(t.dealershipId, w.ready));
      expect(refused.status).toBe(403);
    }
    expect(await audits('WARM_UP_STARTED')).toHaveLength(0);
    expect(await policyRow(w.ready)).toBeNull();
  });

  it('shows the Store tick-box to admins before the start, not to an operator', async () => {
    const tenantAdminPage = await page(w.tenantAdmin, setupPath(t.dealershipId));
    expect(storeForm(tenantAdminPage.body, w.ready)).toContain('The Store licence key is entered');
    expect(storeForm((await page(w.operator, setupPath(t.dealershipId))).body, w.ready)).toBeUndefined();
  });

  it('refuses a start without a valid form token', async () => {
    const res = await post(w.admin, startPath(t.dealershipId, w.ready), { csrf: 'not-the-token' });
    expect(res.status).toBe(403);
    expect(res.body).toContain('This form has expired');
    expect(await audits('WARM_UP_STARTED')).toHaveLength(0);
    expect(await audits('FACEBOOK_POSTING_ENABLED', w.ready)).toHaveLength(0);
  });

  it('starts the warm-up for a platform admin: posting on, unattended with the D48 defaults, audited', async () => {
    const res = await post(w.admin, startPath(t.dealershipId, w.ready));
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${setupPath(t.dealershipId)}?done=warm-up`);

    expect(await db().one('SELECT enabled FROM facebook_posting WHERE account_id = $1', [w.ready])).toMatchObject({ enabled: true });
    const policy = await getPilotPolicy(t.cloud, t.admin, w.ready);
    expect(policy.mode).toBe('UNATTENDED');
    expect(policy.unattended_effective).toBe(true);
    expect(policy.allowed_kinds).toEqual(['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP']);
    expect(policy.daily_ramp).toEqual(D48_RAMP);
    expect(policy.daily_ramp).toHaveLength(27);
    expect(policy.create_gap_minutes).toEqual(D48_GAPS);
    expect(policy.creates_per_hour).toBe(5);
    expect(policy.replies_per_hour).toBe(0);
    expect(policy.active_windows).toEqual(['07:00-10:00', '12:00-13:00', '17:00-19:00']);
    expect(policy.active_hours).toBe('07:00-10:00,12:00-13:00,17:00-19:00');
    expect(policy.acceptance_ref).toMatch(/^D47 warm-up start by ops@dreidas\.test at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(policy.activated_by).toBe(t.admin.userId);

    expect(await audits('FACEBOOK_POSTING_ENABLED', w.ready)).toHaveLength(1);
    expect(await audits('PILOT_POLICY_SET', w.ready)).toHaveLength(1);
    const on = await audits('PILOT_UNATTENDED_ON', w.ready);
    expect(on).toHaveLength(1);
    expect(on[0]!['data']).toMatchObject({ acceptance_ref: policy.acceptance_ref, global_setting: true });
    const started = await audits('WARM_UP_STARTED', w.ready);
    expect(started).toHaveLength(1);
    // Started: the Store tick-box is gone; clearing the tick later would not stop it (test/cloud.store-ready.test.ts).
    expect(storeForm((await page(w.admin, setupPath(t.dealershipId))).body, w.ready)).toBeUndefined();
    expect(started[0]!['actor_id']).toBe(t.admin.userId);
    expect(started[0]!['data']).toMatchObject({ dealership_id: t.dealershipId, acceptance_ref: policy.acceptance_ref, defaults_applied: true, skip_phase_1: false });

    const after = await page(w.admin, `${setupPath(t.dealershipId)}?done=warm-up`);
    expect(after.body).toContain('Warm-up started');
    const row = new RegExp(`data-account="${w.ready}"[^]*?</tr>`).exec(after.body)![0];
    expect(row).toMatch(/data-posting-mode="WARM_UP">Warm-up Phase 1 of 4: saving listings, day 1 of 2</);
    expect(after.body).not.toContain('Warm-up day');
    // In Phase 1 the account has its own Phase 1 box, besides the general one next to Start warm-up.
    expect(phaseOneBoxes(after.body)).toEqual(expect.arrayContaining([w.ready, '']));
    // No restart; "Back to supervised" and the account pause instead.
    expect(startButton(after.body, w.ready)).toBeUndefined();
    expect(after.body).toContain(`action="/admin/accounts/${w.ready}/posting/unattended-off"`);
    expect(after.body).toMatch(new RegExp(`action="/admin/accounts/${w.ready}/posting/unattended-off"[^]*?name="reason"`));
    expect(after.body).toContain(`action="/admin/accounts/${w.ready}/disable"`);
    const again = await post(w.admin, startPath(t.dealershipId, w.ready));
    expect(again.status).toBe(409);
    expect(await audits('WARM_UP_STARTED', w.ready)).toHaveLength(1);
  });

  it('keeps the limits and hours saved on the Posting page', async () => {
    const res = await post(w.admin, startPath(t.dealershipId, w.saved));
    expect(res.status).toBe(303);
    const policy = await getPilotPolicy(t.cloud, t.admin, w.saved);
    expect(policy.mode).toBe('UNATTENDED');
    expect(policy.daily_ramp).toEqual([{ CREATE_LISTING: 1 }, { CREATE_LISTING: 1 }, { CREATE_LISTING: 3 }]);
    expect(policy.active_hours).toBe('10:00-16:00');
    expect(policy.allowed_kinds).toEqual(['CREATE_LISTING']);
    // Nothing saved for the minimum gaps stays none (no gap with a saved ramp); only the D48 hourly cap, never saved
    // before D48, is filled in.
    expect(policy.create_gap_minutes).toEqual([]);
    expect(policy.creates_per_hour).toBe(5);
    // The switch was already on: no second switch audit.
    expect(await audits('FACEBOOK_POSTING_ENABLED', w.saved)).toHaveLength(1);
    const started = await audits('WARM_UP_STARTED', w.saved);
    expect(started[0]!['data']).toMatchObject({ defaults_applied: true, limits: expect.objectContaining({ creates_per_hour: 5 }) });
    // Its own saved ramp is no D48 phase: the row says custom limits, and it gets no Phase 1 box.
    const view = await page(w.admin, setupPath(t.dealershipId));
    expect(modeText(view.body, w.saved)).toBe('Custom limits, day 1');
    expect(phaseOneBoxes(view.body)).not.toContain(w.saved);
    const posting = await page(w.admin, `/admin/accounts/${w.saved}/posting`);
    expect(posting.body).toContain('data-testid="warm-up-phase">Custom limits, day 1<');
    expect(phaseOneBoxes(posting.body)).toEqual([]);
  });

  it('passes the skip-Phase-1 checkbox to startWarmUp: ticked starts at Phase 2 without the 2 days of shopping', async () => {
    const res = await post(w.admin, startPath(t.dealershipId, w.probe), { skip_phase_1: 'yes' });
    expect(res.status).toBe(303);
    const policy = await getPilotPolicy(t.cloud, t.admin, w.probe);
    expect(policy.mode).toBe('UNATTENDED');
    expect(policy.daily_ramp).toEqual(D48_RAMP.slice(2));
    expect(policy.create_gap_minutes).toEqual(D48_GAPS.slice(2));
    // D49: without Phase 1 there is nothing to save or join; new listings only.
    expect(policy.allowed_kinds).toEqual(['CREATE_LISTING']);
    const started = await audits('WARM_UP_STARTED', w.probe);
    expect(started).toHaveLength(1);
    expect(started[0]!['data']).toMatchObject({ skip_phase_1: true });
    // The unticked start of w.ready above sent no skip_phase_1 and recorded false.
    expect((await audits('WARM_UP_STARTED', w.ready))[0]!['data']).toMatchObject({ skip_phase_1: false });
    const view = await page(w.admin, setupPath(t.dealershipId));
    expect(modeText(view.body, w.probe)).toBe('Warm-up Phase 2 of 4: first listings, 1 a day, day 1 of 5');
    expect(phaseOneBoxes(view.body)).not.toContain(w.probe);
    // Every Facebook account has started: no start form, so no general Phase 1 box any more.
    expect(phaseOneBoxes(view.body)).not.toContain('');
  });

  it('names the phase and the day of it on each day, for the full warm-up and the one without Phase 1', async () => {
    const full: [number, string][] = [
      [1, 'Warm-up Phase 1 of 4: saving listings, day 1 of 2'],
      [2, 'Warm-up Phase 1 of 4: saving listings, day 2 of 2'],
      [3, 'Warm-up Phase 2 of 4: first listings, 1 a day, day 1 of 5'],
      [4, 'Warm-up Phase 2 of 4: first listings, 1 a day, day 2 of 5'],
      [7, 'Warm-up Phase 2 of 4: first listings, 1 a day, day 5 of 5'],
      [8, 'Warm-up Phase 3 of 4: two a day, 2 hours apart, day 1 of 7'],
      [11, 'Warm-up Phase 3 of 4: two a day, 2 hours apart, day 4 of 7'],
      [14, 'Warm-up Phase 3 of 4: two a day, 2 hours apart, day 7 of 7'],
      [15, 'Warm-up Phase 4 of 4: building up, 3 today (day 1 of 13)'],
      [17, 'Warm-up Phase 4 of 4: building up, 5 today (day 3 of 13)'],
      [27, 'Warm-up Phase 4 of 4: building up, 15 today (day 13 of 13)'],
      [28, 'Warm-up done: up to 15 a day'],
      [40, 'Warm-up done: up to 15 a day'],
    ];
    const skip: [number, string][] = [
      [1, 'Warm-up Phase 2 of 4: first listings, 1 a day, day 1 of 5'],
      [5, 'Warm-up Phase 2 of 4: first listings, 1 a day, day 5 of 5'],
      [6, 'Warm-up Phase 3 of 4: two a day, 2 hours apart, day 1 of 7'],
      [12, 'Warm-up Phase 3 of 4: two a day, 2 hours apart, day 7 of 7'],
      [13, 'Warm-up Phase 4 of 4: building up, 3 today (day 1 of 13)'],
      [25, 'Warm-up Phase 4 of 4: building up, 15 today (day 13 of 13)'],
      [26, 'Warm-up done: up to 15 a day'],
    ];
    try {
      for (const [accountId, days] of [[w.ready, full], [w.probe, skip]] as const) {
        for (const [day, label] of days) {
          await moveToRampDay(accountId, day);
          const setup = await page(w.admin, setupPath(t.dealershipId));
          expect(modeText(setup.body, accountId), `${accountId} day ${day}`).toBe(label);
          const posting = await page(w.admin, `/admin/accounts/${accountId}/posting`);
          expect(posting.body, `${accountId} day ${day}`).toContain(`data-testid="warm-up-phase">${label}<`);
          // The Phase 1 box only while the account is in Phase 1, on both pages.
          const inPhaseOne = label.startsWith('Warm-up Phase 1 ');
          expect(phaseOneBoxes(setup.body).includes(accountId), `${accountId} day ${day}`).toBe(inPhaseOne);
          expect(phaseOneBoxes(posting.body).includes(accountId), `${accountId} day ${day}`).toBe(inPhaseOne);
        }
      }
    } finally {
      await moveToRampDay(w.ready, 1);
      await moveToRampDay(w.probe, 1);
    }
  });

  it('answers 404 for another tenant\'s dealership and account, and for an account of another dealership', async () => {
    expect((await page(w.tenantAdmin, setupPath(w.otherDealership))).status).toBe(404);
    expect((await page(w.tenantAdmin, setupPath('dlr_missing'))).status).toBe(404);
    expect((await post(w.tenantAdmin, startPath(w.otherDealership, w.otherAccount))).status).toBe(404);
    // A platform admin may not start an account through another dealership's page.
    expect((await post(w.admin, startPath(t.dealershipId, w.otherAccount))).status).toBe(404);
    expect(await audits('WARM_UP_STARTED', w.otherAccount)).toHaveLength(0);
    // The platform admin sees every tenant's setup page.
    expect((await page(w.admin, setupPath(w.otherDealership))).status).toBe(200);
  });
});

describe('dealership setup page: from Add dealership to the first salesperson', () => {
  let fresh = '';

  it('opens right after Add dealership, safe to render, with the pairing form and the inventory link', async () => {
    const before = await page(w.admin, '/admin/dealerships');
    const res = await post(w.admin, '/admin/dealerships/add', { csrf: csrfFrom(before.body), tenant_id: t.tenantId, name: HOSTILE, timezone: 'America/New_York' });
    expect(res.status).toBe(303);
    const match = /^\/admin\/dealerships\/([^/]+)\/setup$/.exec(res.location ?? '');
    expect(match).not.toBeNull();
    fresh = decodeURIComponent(match![1]!);

    const setup = await page(w.admin, res.location!);
    expect(setup.status).toBe(200);
    expect(setup.body).not.toMatch(/<script/i);
    expect(setup.body).not.toMatch(/<[^>]*\son\w+=/i);
    expect(setup.body).not.toContain(HOSTILE);
    expect(setup.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(setup.body).toContain('America/New_York');
    expect(stepStatus(setup.body, 'dealership')).toBe('Done');
    for (const step of ['box', 'inventory', 'salespeople', 'warm-up']) expect(stepStatus(setup.body, step)).toBe('To do');
    expect(setup.body).toContain('data-testid="make-pairing-code"');
    expect(setup.body).toMatch(/action="\/admin\/devices\/pairing-code"[^]*?name="dealership_id" value="[^"]+"[^]*?name="device_name" maxlength="80"/);
    expect(setup.body).toContain('entered on the box during box prep');
    // Changed on purpose 2026-12-01 (inventory sprint): the link carries the dealership, so the add form preselects it.
    expect(setup.body).toContain(`href="/admin/inventory/sources/new?dealership_id=${fresh}"`);
  });

  it('is linked from the dealerships list and, while unfinished, from the Overview', async () => {
    const list = await page(w.tenantAdmin, '/admin/dealerships');
    expect(list.body).toContain(`href="${setupPath(t.dealershipId)}"`);
    expect(list.body).toContain(`href="${setupPath(fresh)}"`);
    // The Overview lists the tenant's dealerships; the unfinished one's own Overview leads to its next setup step.
    const overview = await page(w.tenantAdmin, '/admin/overview');
    expect(overview.body).toContain(`data-dealership="${fresh}"`);
    expect(overview.body).not.toContain(`data-dealership="${w.otherDealership}"`);
    const one = await page(w.tenantAdmin, `/admin/overview?dealership=${fresh}`);
    expect(one.body).toContain('data-need="SETUP"');
    expect(one.body).toContain(`href="${setupPath(fresh)}?open=`);
    expect((await page(w.tenantAdmin, `/admin/overview?dealership=${w.otherDealership}`)).status).toBe(404);
    expect(overview.body).not.toMatch(/<script/i);
  });

  it('adds a salesperson with Facebook Marketplace preselected; testmarket only for a platform admin', async () => {
    const box = (await pairTestDevice(t, fresh)).device.deviceId;
    const tenantView = await page(w.tenantAdmin, setupPath(fresh));
    expect(tenantView.body).toMatch(/<option value="facebook_marketplace" selected>/);
    expect(tenantView.body).not.toContain('value="testmarket"');
    expect(tenantView.body).toContain(`<option value="${box}"`);
    const adminView = await page(w.admin, setupPath(fresh));
    expect(adminView.body).toContain('<option value="testmarket">');

    const refused = await post(w.tenantAdmin, `${setupPath(fresh)}/add-salesperson`, {
      device_id: box,
      display_name: 'Test Market Seller',
      platform: 'testmarket',
      base_url: 'http://127.0.0.1:1',
      authorized_by: 'Store manager',
    });
    expect(refused.status).toBe(403);

    const added = await post(w.tenantAdmin, `${setupPath(fresh)}/add-salesperson`, {
      device_id: box,
      display_name: `New ${HOSTILE}`,
      handle: 'new.seller.77',
      authorized_by: 'Store manager, by phone',
    });
    expect(added.status).toBe(303);
    expect(added.location).toBe(setupPath(fresh));
    const account = (await db().one('SELECT * FROM accounts WHERE dealership_id = $1', [fresh]))!;
    expect(account).toMatchObject({ platform: 'facebook_marketplace', platform_base_url: 'https://www.facebook.com', external_handle: 'new.seller.77', status: 'PENDING_ENROLLMENT' });
    expect(await audits('ACCOUNT_AUTHORIZATION_NOTED', account['account_id'])).toHaveLength(1);

    // While its sign-in is open, an admin can make the remote sign-in link from here.
    await db().query("UPDATE accounts SET status = 'ENROLLING' WHERE account_id = $1", [account['account_id']]);
    const view = await page(w.tenantAdmin, setupPath(fresh));
    expect(view.body).not.toContain(HOSTILE);
    const row = new RegExp(`data-account="${account['account_id']}"[^]*?</tr>`).exec(view.body)![0];
    expect(row).toMatch(/data-signed-in="no"/);
    expect(row).toMatch(new RegExp(`action="/admin/accounts/${account['account_id']}/remote-sign-in-link"[^]*?name="authorized_by"`));
    expect(row).toContain('Copy sign-in link');
    expect(missing(view.body, account['account_id'])).toEqual(expect.arrayContaining(['NOT_SIGNED_IN', 'NO_CITY', 'NO_INVENTORY']));
  });

  it('renders at 1280 and 390 px in a real browser', async () => {
    const viewer = await DashboardViewer.open(server.url, PLATFORM_ADMIN, shotsDir);
    try {
      const full = await viewer.visit(`${setupPath(t.dealershipId)}?open=all`, 'setup-ready');
      expect(full.status).toBe(200);
      expect(full.text).toContain('Start warm-up');
      expect(full.text).toContain('Warm-up Phase 1 of 4: saving listings, day 1 of 2');
      expect(full.text).toContain('Phase 1 (2 days): nothing is posted.');
      expect(full.text).toContain('Facebook groups');
      const empty = await viewer.visit(setupPath(fresh), 'setup-new');
      expect(empty.status).toBe(200);
      for (const file of [...full.shots, ...empty.shots]) expect(existsSync(file)).toBe(true);
      expect(full.shots.map((f) => path.basename(f))).toEqual(['setup-ready-1280.jpg', 'setup-ready-390.jpg']);
    } finally {
      await viewer.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// D49 (task dsh-phase1-groups): the dealership's Facebook groups, and Phase 1 saves and group joins per salesperson.

const groupsPath = (dealershipId: string) => `${setupPath(dealershipId)}/groups`;
const removeGroupPath = (dealershipId: string, groupId: string) => `${groupsPath(dealershipId)}/${groupId}/remove`;
const groupsSection = (body: string): string => /<section data-step="groups">[^]*?<\/section>/.exec(body)?.[0] ?? '';
const groupRow = (body: string, groupId: string): string => new RegExp(`data-group="${groupId}"[^]*?</tr>`).exec(body)?.[0] ?? '';
/** The Phase 1 progress block of one salesperson (saves today and the group states). */
const progress = (body: string, accountId: string): string | undefined => new RegExp(`data-phase-1-progress="${accountId}"[^]*?</div>`).exec(body)?.[0];

describe('D90: the Phase 1 label follows the group joins of the day', () => {
  it('says joining groups only on a Phase 1 day whose ramp joins (a ramp saved with the D49 joins)', () => {
    const day1 = { phase: 1 as const, day_in_phase: 1, phase_days: 2, ramp_day: 1, ramp_days: 27 };
    expect(warmUpLabel(day1, D48_RAMP).text).toBe('Warm-up Phase 1 of 4: saving listings, day 1 of 2');
    const d49 = D48_RAMP.map((d, i) => (i < 2 ? { ...d, JOIN_GROUP: 3 } : d));
    expect(warmUpLabel(day1, d49).text).toBe('Warm-up Phase 1 of 4: saving listings and joining groups, day 1 of 2');
  });
});

describe('dsh-phase1-groups: the Facebook groups step', () => {
  it('is a step after the inventory feed: To do with no group, Done with one, and never blocks Start warm-up', async () => {
    const empty = await page(w.admin, setupPath(t.dealershipId));
    expect(empty.body.indexOf('data-step="inventory"')).toBeLessThan(empty.body.indexOf('data-step="groups"'));
    expect(empty.body.indexOf('data-step="groups"')).toBeLessThan(empty.body.indexOf('data-step="salespeople"'));
    expect(stepStatus(empty.body, 'groups')).toBe('To do');
    expect(groupsSection(empty.body)).toContain('No group is listed yet.');
    expect(groupsSection(empty.body)).toContain(
      "Joining these groups in Phase 1 is skipped for now. Cars will be posted in them in a later update.",
    );
    // Without a group, nothing is missing for any account: the step is not a warm-up requirement.
    expect(empty.body).not.toMatch(/data-missing="[^"]*:[A-Z_]*GROUP/);
    const stepsBefore = stepStatus(empty.body, 'warm-up');

    const added = await post(w.admin, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/austin.cars', name: 'Austin Cars' });
    expect(added.status).toBe(303);
    expect(added.location).toBe(setupPath(t.dealershipId));
    const after = await page(w.admin, setupPath(t.dealershipId));
    expect(stepStatus(after.body, 'groups')).toBe('Done');
    expect(stepStatus(after.body, 'warm-up')).toBe(stepsBefore);
    expect(groupsSection(after.body)).toContain('Austin Cars');
    expect(groupsSection(after.body)).toContain('href="https://www.facebook.com/groups/austin.cars"');
    expect(after.body).not.toMatch(/<script/i);
  });

  it('adds with the address and an optional name; plain words for a bad address, a duplicate and a bad name', async () => {
    expect((await post(w.tenantAdmin, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/1234567890', name: '' })).status).toBe(303);
    expect((await post(w.admin, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/hostile.group', name: HOSTILE })).status).toBe(303);
    const list = groupsSection((await page(w.admin, setupPath(t.dealershipId))).body);
    expect(list).toContain('https://www.facebook.com/groups/1234567890');
    expect(list).not.toContain(HOSTILE);
    expect(list).toContain('&lt;script&gt;');

    const bad = await post(w.admin, groupsPath(t.dealershipId), { url: 'https://example.com/groups/x', name: '' });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('Paste the address of a Facebook group');
    expect(bad.body).not.toContain('BAD_GROUP_URL');
    const dup = await post(w.admin, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/AUSTIN.cars', name: '' });
    expect(dup.status).toBe(409);
    expect(dup.body).toContain('already in this dealership&#39;s list');
    expect((await post(w.admin, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/blank.name', name: '   ' })).status).toBe(303); // a blank name field is no name
    const ctrl = await post(w.admin, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/ctrl.name', name: 'a\u0007b' });
    expect(ctrl.status).toBe(400);
    expect(ctrl.body).toContain('group name');
    const long = await post(w.admin, groupsPath(t.dealershipId), { url: `https://www.facebook.com/groups/${'x'.repeat(500)}`, name: '' });
    expect(long.status).toBe(400);
    expect(long.body).toContain('Paste the address of a Facebook group');
    const none = await post(w.admin, groupsPath(t.dealershipId), { name: 'No address' });
    expect(none.status).toBe(400);
    expect(await audits('FACEBOOK_GROUP_ADDED')).toHaveLength(4);
  });

  it("is for a Dreidas admin or the tenant's admin: an operator sees the list but no form, and every write needs the form token", async () => {
    const view = await page(w.operator, setupPath(t.dealershipId));
    expect(groupsSection(view.body)).toContain('Austin Cars');
    expect(groupsSection(view.body)).not.toContain('<form');
    const asAdmin = groupsSection((await page(w.tenantAdmin, setupPath(t.dealershipId))).body);
    expect(asAdmin).toContain(`action="${groupsPath(t.dealershipId)}"`);
    expect(asAdmin).toContain('name="csrf"');
    const ids = (await db().query('SELECT group_id FROM facebook_groups WHERE dealership_id = $1 ORDER BY added_at', [t.dealershipId])).map((r) => r['group_id'] as string);
    expect(ids.length).toBeGreaterThanOrEqual(4);

    const denied = await post(w.operator, groupsPath(t.dealershipId), { url: 'https://www.facebook.com/groups/by.operator', name: '' });
    expect(denied.status).toBe(403);
    expect(denied.body).toContain('Only an admin');
    expect((await post(w.operator, removeGroupPath(t.dealershipId, ids[0]!))).status).toBe(403);
    const noToken = await w.admin.client.request(groupsPath(t.dealershipId), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ url: 'https://www.facebook.com/groups/no.token', name: '' }).toString(),
    });
    expect(noToken.status).toBe(403);
    expect((await post(w.admin, removeGroupPath(t.dealershipId, ids[0]!), { csrf: 'not-the-token' })).status).toBe(403);
    expect(await db().query('SELECT 1 FROM facebook_groups WHERE dealership_id = $1', [t.dealershipId])).toHaveLength(ids.length);
    expect((await db().one('SELECT active FROM facebook_groups WHERE group_id = $1', [ids[0]!]))!['active']).toBe(true);
  });

  it("removes a group: it leaves the list, the row stays, audited; another tenant's dealership and groups are 404", async () => {
    const victim = (await db().one("SELECT group_id FROM facebook_groups WHERE dealership_id = $1 AND group_key = 'hostile.group'", [t.dealershipId]))!;
    const id = victim['group_id'] as string;
    const removed = await post(w.tenantAdmin, removeGroupPath(t.dealershipId, id));
    expect(removed.status).toBe(303);
    expect(removed.location).toBe(setupPath(t.dealershipId));
    expect((await db().one('SELECT active FROM facebook_groups WHERE group_id = $1', [id]))!['active']).toBe(false);
    expect(groupRow((await page(w.admin, setupPath(t.dealershipId))).body, id)).toBe('');
    expect(await audits('FACEBOOK_GROUP_REMOVED', id)).toHaveLength(1);

    // Cross tenant: the other tenant's dealership page and writes, and its group through this dealership's path.
    const other = await addFacebookGroup(t.cloud, t.admin, w.otherDealership, { url: 'https://www.facebook.com/groups/other.motors', name: 'Other group' });
    expect((await post(w.tenantAdmin, groupsPath(w.otherDealership), { url: 'https://www.facebook.com/groups/sneaky', name: '' })).status).toBe(404);
    expect((await post(w.tenantAdmin, removeGroupPath(w.otherDealership, other.group_id))).status).toBe(404);
    expect((await post(w.tenantAdmin, removeGroupPath(t.dealershipId, other.group_id))).status).toBe(404);
    expect((await post(w.admin, removeGroupPath(t.dealershipId, other.group_id))).status).toBe(404); // not this dealership's group
    expect((await db().one('SELECT active FROM facebook_groups WHERE group_id = $1', [other.group_id]))!['active']).toBe(true);
    expect(await db().query("SELECT 1 FROM facebook_groups WHERE dealership_id = $1 AND group_key = 'sneaky'", [w.otherDealership])).toHaveLength(0);
    expect(groupsSection((await page(w.admin, setupPath(w.otherDealership))).body)).toContain('Other group');
    expect(groupsSection((await page(w.admin, setupPath(t.dealershipId))).body)).not.toContain('Other group');
  });
});

describe('dsh-phase1-groups: Phase 1 saves and group joins per salesperson', () => {
  let p1 = '';
  let p2 = '';
  const groups: Record<string, string> = {};

  const joinRow = (accountId: string, groupKey: string, state: string) =>
    db().query('INSERT INTO account_group_joins (account_id, group_id, tenant_id, dealership_id, state) VALUES ($1, $2, $3, $4, $5)', [
      accountId,
      groups[groupKey]!,
      t.tenantId,
      t.dealershipId,
      state,
    ]);
  const saveOp = async (accountId: string, n: number, state: string, date?: string) => {
    const zone = String((await db().one('SELECT timezone FROM dealerships WHERE dealership_id = $1', [t.dealershipId]))!['timezone'] ?? 'UTC');
    const key = `save_listing:${accountId}:${date ?? localDate(new Date(), zone)}:${n}`;
    await db().query(
      `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
       VALUES ($1, $2, $3, $4, 'SAVE_LISTING', $5, $5, '{}'::jsonb, 'x', $6)`,
      [newId('op'), t.tenantId, t.dealershipId, accountId, key, state],
    );
  };
  const rowOf = (body: string, accountId: string) => new RegExp(`data-account="${accountId}"[^]*?</tr>`).exec(body)![0];

  beforeAll(async () => {
    for (const key of ['a.one', 'b.two', 'c.three', 'd.four']) {
      groups[key] = (await addFacebookGroup(t.cloud, t.admin, t.dealershipId, { url: `https://www.facebook.com/groups/p1.${key}`, name: key === 'c.three' ? 'Dan\'s "Cars" <b>' : `Group ${key}` })).group_id;
    }
    p1 = await facebookAccount(w.box, 'Phase One Seller');
    p2 = await facebookAccount(w.box, 'Second Phase One Seller');
    for (const id of [p1, p2]) {
      await signedIn(id);
      await setAccountCities(t.cloud, t.admin, id, { cities: [{ label: 'Austin' }] });
      await setStoreReady(t.cloud, t.admin, id, true);
    }
    await boxOnline(w.box, [w.ready, w.saved, p1, p2]);
    for (const id of [p1, p2]) expect((await post(w.admin, startPath(t.dealershipId, id))).status).toBe(303);
  });

  it('shows the saves of today against the limit, and the group states, on the salesperson row', async () => {
    const fresh = await page(w.admin, setupPath(t.dealershipId));
    expect(progress(fresh.body, p1)).toContain('Saved today: 0 of 2');
    expect(progress(fresh.body, p1)).toContain('Groups: none joined yet');

    await saveOp(p1, 1, 'DONE');
    await saveOp(p1, 2, 'PENDING'); // asked for, not saved yet: not counted
    await saveOp(p1, 1, 'DONE', '2020-01-01'); // another day: not counted
    await joinRow(p1, 'a.one', 'JOINED');
    await joinRow(p1, 'b.two', 'JOINED');
    await joinRow(p1, 'c.three', 'REQUESTED');
    await joinRow(p1, 'd.four', 'NEEDS_PERSON');
    await joinRow(p2, 'a.one', 'NEEDS_PERSON');
    await joinRow(p2, 'b.two', 'NOT_AVAILABLE');
    const res = await page(w.admin, setupPath(t.dealershipId));
    const one = progress(res.body, p1)!;
    expect(one).toContain('Saved today: 1 of 2');
    expect(one).toContain('Groups: 2 joined, 1 waiting for the group&#39;s approval, 1 needs a person');
    expect(rowOf(res.body, p1)).toContain('Saved today: 1 of 2');
    const two = progress(res.body, p2)!;
    expect(two).toContain('Saved today: 0 of 2');
    expect(two).toContain('Groups: 1 needs a person, 1 not available');
    // An account that is not in Phase 1 (supervised) has none of it.
    expect(progress(res.body, w.saved)).toBeUndefined();
  });

  it("lists a group that needs a person with its link, the plain instruction and the salesperson's browser", async () => {
    const res = await page(w.admin, setupPath(t.dealershipId));
    const one = progress(res.body, p1)!;
    expect(one).toContain('href="https://www.facebook.com/groups/p1.d.four"');
    expect(one).toContain('Group d.four');
    expect(one).toContain('This group asks questions before letting someone in: open the salesperson&#39;s browser and join by hand, or remove the group');
    expect(one).toContain(`href="/admin/browsers/${p1}"`);
    expect(one).not.toContain('p1.a.one'); // a joined group is not listed
    expect(progress(res.body, p2)).toContain('href="https://www.facebook.com/groups/p1.a.one"');
    // A removed group no longer counts or shows.
    expect((await post(w.admin, removeGroupPath(t.dealershipId, groups['d.four']!))).status).toBe(303);
    const after = await page(w.admin, setupPath(t.dealershipId));
    expect(progress(after.body, p1)).toContain('Groups: 2 joined, 1 waiting for the group&#39;s approval');
    expect(progress(after.body, p1)).not.toContain('needs a person');
    expect(progress(after.body, p1)).not.toContain('p1.d.four');
    // A hostile group name is escaped.
    await joinRow(p2, 'c.three', 'NEEDS_PERSON');
    const hostile = progress((await page(w.admin, setupPath(t.dealershipId))).body, p2)!;
    expect(hostile).toContain('Dan&#39;s &quot;Cars&quot; &lt;b&gt;');
    expect(hostile).not.toContain('<b>');
  });

  it('counts the salespeople who joined each group in the group list', async () => {
    const body = (await page(w.admin, setupPath(t.dealershipId))).body;
    expect(groupRow(body, groups['a.one']!)).toMatch(/1 of \d+ salespeople joined/);
    expect(groupRow(body, groups['b.two']!)).toMatch(/1 of \d+ salespeople joined/);
    expect(groupRow(body, groups['c.three']!)).toMatch(/0 of \d+ salespeople joined/);
  });

  it('shows the same progress and the Phase 1 box on the Posting page, with the new job kinds in words', async () => {
    const res = await page(w.admin, `/admin/accounts/${p1}/posting`);
    expect(res.status).toBe(200);
    expect(progress(res.body, p1)).toContain('Saved today: 1 of 2');
    expect(progress(res.body, p1)).toContain('Groups: 2 joined, 1 waiting for the group&#39;s approval');
    expect(res.body).toContain('Phase 1 (2 days): nothing is posted.');
    expect(res.body).toContain('Save a listing');
    expect(res.body).toContain('Join a group');
    const visible = res.body.replace(/<[^>]*>/g, ' '); // what a person reads: no raw kind codes (they stay in attributes)
    expect(visible).not.toContain('SAVE_LISTING');
    expect(visible).not.toContain('JOIN_GROUP');
    // A group that needs a person is on the Posting page as well, with the link to the browser.
    const two = progress((await page(w.admin, `/admin/accounts/${p2}/posting`)).body, p2)!;
    expect(two).toContain('href="https://www.facebook.com/groups/p1.a.one"');
    expect(two).toContain(`href="/admin/browsers/${p2}"`);
    // Another tenant's account stays out of reach.
    expect((await page(w.tenantAdmin, `/admin/accounts/${w.otherAccount}/posting`)).status).toBe(404);
  });

  it("keeps another dealership's page free of these groups and salespeople", async () => {
    const otherBody = (await page(w.admin, setupPath(w.otherDealership))).body;
    expect(progress(otherBody, p1)).toBeUndefined();
    expect(otherBody).not.toContain('Group a.one');
  });

  it('names the new job kinds and every Phase 1 hold reason in words', () => {
    expect(JOB_KIND_WORDS['SAVE_LISTING']).toBe('Save a listing');
    expect(JOB_KIND_WORDS['JOIN_GROUP']).toBe('Join a group');
    const codes = [...PHASE1_HOLDS, ...PHASE1_KIND_HOLDS];
    for (const code of codes) expect(PHASE1_HOLD_WORDS[code], code).toBeTruthy();
    expect(Object.keys(PHASE1_HOLD_WORDS).sort()).toEqual([...codes].sort());
  });

  it('renders at 1280 and 390 px in a real browser', async () => {
    const viewer = await DashboardViewer.open(server.url, PLATFORM_ADMIN, shotsDir);
    try {
      const setup = await viewer.visit(`${setupPath(t.dealershipId)}?open=all`, 'setup-groups');
      expect(setup.status).toBe(200);
      expect(setup.text).toContain('Facebook groups');
      expect(setup.text).toContain('Saved today: 1 of 2');
      expect(setup.text).toContain('This group asks questions before letting someone in');
      const posting = await viewer.visit(`/admin/accounts/${p2}/posting`, 'posting-phase1');
      expect(posting.status).toBe(200);
      expect(posting.text).toContain('Phase 1 (2 days): nothing is posted.');
      for (const file of [...setup.shots, ...posting.shots]) expect(existsSync(file)).toBe(true);
      expect(setup.shots.map((f) => path.basename(f))).toEqual(['setup-groups-1280.jpg', 'setup-groups-390.jpg']);
    } finally {
      await viewer.close();
    }
  }, 60_000);
});

describe('dsh-redesign-shell: the steps row, the next step and the Replies step', () => {
  it('shows the steps in a row, names the next thing to do and opens only that step', async () => {
    const res = await page(w.admin, setupPath(w.otherDealership));
    expect(res.status).toBe(200);
    expect(res.body).toContain('<ol class="steps"');
    for (const step of ['dealership', 'box', 'inventory', 'groups', 'salespeople', 'warm-up', 'replies']) expect(res.body).toContain(`data-go="${step}"`);
    const next = /data-testid="setup-next" data-next="([^"]*)"/.exec(res.body)?.[1];
    expect(next).toBeTruthy();
    expect(stepStatus(res.body, next!)).toBe('To do');
    expect(res.body.match(/<details class="step" open/g)?.length).toBe(1);
    expect(res.body).toContain(`<details class="step" open data-step-box="${next}">`);
    // A link can ask for one more step, or for all of them.
    const asked = await page(w.admin, `${setupPath(w.otherDealership)}?open=warm-up`);
    expect(asked.body).toContain('<details class="step" open data-step-box="warm-up">');
    expect((await page(w.admin, `${setupPath(w.otherDealership)}?open=all`)).body.match(/<details class="step" open/g)?.length).toBe(7);
    expect(res.body).not.toMatch(/<script/i);
  });

  it('sets how replies work for a salesperson from the setup page and comes back to it; operators only see it', async () => {
    const before = await page(w.admin, setupPath(t.dealershipId));
    expect(stepStatus(before.body, 'replies')).toBe('To do');
    expect(before.body).toContain(`data-reply-account="${w.ready}"`);
    const res = await post(w.tenantAdmin, `/admin/accounts/${w.ready}/reply-mode`, { mode: 'REVIEW', back: setupPath(t.dealershipId) });
    expect(res.status).toBe(303);
    expect(res.location).toBe(`${setupPath(t.dealershipId)}?done=replies`);
    const after = await page(w.admin, `${setupPath(t.dealershipId)}?done=replies`);
    expect(after.body).toContain('Saved. Replies now work that way for this salesperson.');
    expect(stepStatus(after.body, 'replies')).toBe('Done');
    expect(after.body).toMatch(new RegExp(`data-reply-account="${w.ready}"[^]*?<option value="REVIEW" selected>`));
    expect((await audits('ACCOUNT_REPLY_MODE_SET', w.ready)).length).toBeGreaterThan(0);
    // An address that is not a setup page is not followed.
    const away = await post(w.tenantAdmin, `/admin/accounts/${w.ready}/reply-mode`, { mode: 'OFF', back: 'https://example.test/admin/dealerships/x/setup' });
    expect(away.location).toBe('/admin/accounts');
    const operator = await page(w.operator, setupPath(t.dealershipId));
    expect(operator.body).toContain(`data-reply-account="${w.ready}"`);
    expect(operator.body).not.toContain(`/admin/accounts/${w.ready}/reply-mode`);
  });
});
