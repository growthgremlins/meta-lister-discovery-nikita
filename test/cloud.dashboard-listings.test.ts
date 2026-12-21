import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { ACCOUNT_PROBLEMS, NO_ELIGIBLE_ACCOUNT, planListings, setListingPolicy, VEHICLE_HOLD_REASONS, WAITING_RECONCILIATION } from '../src/cloud/services/listing-planner/index.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { setAccountRemoved } from '../src/cloud/services/onboarding.js';
import { esc } from '../src/cloud/dashboard/layout.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { beginSend, claimJob, completeJob, requestInboxSync } from '../src/cloud/services/jobs.js';
import { setAccountEnabled } from '../src/cloud/services/onboarding.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import {
  ACCOUNT_REASON_WORDS,
  HOLD_REASON_WORDS,
  OPS_STATUS_REASON_WORDS,
  PLAN_INTENT_WORDS,
  PLAN_INTENTS,
  PLAN_STATE_WORDS,
  PLAN_STATES,
  STRATEGY_WORDS,
  WAIT_REASON_WORDS,
} from '../src/cloud/dashboard/listing-words.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * The listing, plan, exception, account, device and policy pages of the operator dashboard (task
 * dsh-2-listing-exception-pages). Everything on the pages comes from the real listing planner and real job state:
 * planListings, claimJob/beginSend/completeJob as a box would call them, revokeDevice through the dashboard.
 * Testmarket only: nothing here talks to Facebook; the only server is the cloud on 127.0.0.1 port 0.
 */

const PASSWORD = 'fixture-staff-password-1';
const HOSTILE = '<script>alert(1)</script><img src=x onerror=alert(2)>';
const ESCAPED = '&lt;script&gt;alert(1)&lt;/script&gt;';

let t: TestCloud;
let server: CloudServer;
let tenantB: string;
let dealershipA: string;
let dealershipB: string;
let staffCounter = 0;

/** What the steps in beforeAll left behind, for the checks. */
const w = {
  device1: undefined as unknown as DevicePrincipal,
  offlineDevice: undefined as unknown as DevicePrincipal,
  doomedDevice: undefined as unknown as DevicePrincipal,
  account1: '',
  disabledAccount: '',
  offlineAccount: '',
  doomedAccount: '',
  liveListing: '',
  liveVehicle: '',
  unknownJob: '',
  unknownListing: '',
  failedJob: '',
  heldVehicle: '',
  staleSource: '',
  failingSource: '',
  candidate: '',
  deviceB: '',
  accountB: '',
  vehicleB: '',
};

const db = () => t.cloud.db;

/** TEST FIXTURE: a staff member with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator' = 'tenant_admin') {
  const who = { email: `lst-staff${++staffCounter}@dashboard.test`, password: PASSWORD };
  const user = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, principal: principalForUser(user) };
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
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return { client, csrf: csrfToken(t.cloud, token) };
}

async function page(client: CookieClient, urlPath: string) {
  const res = await client.request(urlPath);
  return { status: res.status, body: await res.text(), csp: res.headers.get('content-security-policy') ?? '' };
}

async function addAccount(device: DevicePrincipal, displayName: string, handle: string): Promise<string> {
  const account = await createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName, platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: handle });
  await setAccountReady(t.cloud, t.admin, account['account_id']);
  return account['account_id'] as string;
}

/** What a box does with a create job that works: claim, begin the send, report it verified. */
async function verifyNext(device: DevicePrincipal): Promise<string> {
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope).not.toBeNull();
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: newId('ext') } });
  return envelope.job_id;
}

/** A send whose answer never came back: the job ends UNKNOWN. */
async function unknownNext(device: DevicePrincipal): Promise<string> {
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope).not.toBeNull();
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
  return envelope.job_id;
}

async function heartbeat(device: DevicePrincipal, accountIds: string[]): Promise<void> {
  await recordHeartbeat(t.cloud, device, {
    agent_version: '0.9.0',
    protocol_version: PROTOCOL_VERSION,
    accounts: accountIds.map((id) => ({ account_id: id, session_state: 'LOGGED_IN', browser: 'RUNNING' })),
    release: { name: `dreidas-worker ${HOSTILE}`, version: '1.4.2' },
  });
}

async function addSource(dealershipId: string, tenantId: string, name: string, fields: { lastSuccess: boolean; errorCode: string | null }): Promise<string> {
  const sourceId = newId('src');
  await db().query(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
       refresh_interval_minutes, last_success_at, last_error_code)
     VALUES ($1, $2, $3, 'website_structured', $4, $5, 'Recorded in the dashboard listings test', $6, 360,
       CASE WHEN $7::boolean THEN now() - interval '30 days' ELSE NULL END, $8)`,
    [sourceId, tenantId, dealershipId, name, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId, fields.lastSuccess, fields.errorCode],
  );
  return sourceId;
}

async function addCandidate(sourceId: string, tenantId: string, dealershipId: string, vin: string): Promise<string> {
  const runId = newId('run');
  await db().query(
    `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, started_at, heartbeat_at, finished_at)
     VALUES ($1, $2, $3, $4, 'SCHEDULED', 'SUCCEEDED', true, now(), now(), now())`,
    [runId, tenantId, dealershipId, sourceId],
  );
  const candidateId = newId('cand');
  await db().query(
    `INSERT INTO inventory_candidates (candidate_id, tenant_id, dealership_id, source_id, source_key, last_run_id, vin, stock_number, issues)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'RM-9', '[{"code":"INVALID_VIN","field":"vin"}]'::jsonb)`,
    [candidateId, tenantId, dealershipId, sourceId, `key-${candidateId}`, runId, vin],
  );
  return candidateId;
}

let ownerA: { client: CookieClient; csrf: string };
let ownerB: { client: CookieClient; csrf: string };
let operatorA: { client: CookieClient; csrf: string };
let platformAdmin: { client: CookieClient; csrf: string };

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  tenantB = (await createTenant(t.cloud, 'Tenant B'))['tenant_id'] as string;
  dealershipA = (await createDealership(t.cloud, t.tenantId, `Ridgeline ${HOSTILE}`))['dealership_id'] as string;
  dealershipB = (await createDealership(t.cloud, tenantB, 'Bravo Motors'))['dealership_id'] as string;
  const a = await staffOf(t.tenantId);
  const b = await staffOf(tenantB);
  const op = await staffOf(t.tenantId, 'operator');
  const root = await staffOf(null, 'platform_admin');

  // Dealership A: one box with one account that may hold two listings, three vehicles. No ramp, so the cap is 50.
  await setListingPolicy(t.cloud, t.admin, dealershipA, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 2 });
  w.device1 = (await pairTestDevice(t, dealershipA)).device;
  w.account1 = await addAccount(w.device1, `Sam ${HOSTILE}`, 'sam-a');
  const vehicles = [await addTestVehicle(t, dealershipA), await addTestVehicle(t, dealershipA), await addTestVehicle(t, dealershipA)];
  const first = await planListings(t.cloud, dealershipA);
  expect(first.queued).toHaveLength(2);

  // The box publishes one listing and loses the answer for the other.
  const verified = await verifyNext(w.device1);
  w.unknownJob = await unknownNext(w.device1);
  const verifiedJob = (await db().one('SELECT target_key FROM jobs WHERE job_id = $1', [verified]))!;
  w.liveListing = String(verifiedJob['target_key']).slice('listing:'.length);
  w.unknownListing = String((await db().one('SELECT target_key FROM jobs WHERE job_id = $1', [w.unknownJob]))!['target_key']).slice('listing:'.length);
  w.liveVehicle = (await db().one('SELECT vehicle_id FROM listings WHERE listing_id = $1', [w.liveListing]))!['vehicle_id'] as string;
  const listed = new Set([w.liveVehicle, (await db().one('SELECT vehicle_id FROM listings WHERE listing_id = $1', [w.unknownListing]))!['vehicle_id']]);
  w.heldVehicle = vehicles.map((v) => v['vehicle_id'] as string).find((id) => !listed.has(id))!;

  // An inbox check the box refuses for good: FAILED, nothing sent.
  const sync = await requestInboxSync(t.cloud, t.admin, w.account1);
  const syncClaim = (await claimJob(t.cloud, w.device1))!;
  expect(syncClaim.job_id).toBe(sync.job['job_id']);
  await completeJob(t.cloud, w.device1, syncClaim.job_id, { attempt_no: syncClaim.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
  w.failedJob = syncClaim.job_id;

  // The live car's price changes: the planner wants an update.
  await updateVehicle(t.cloud, t.admin, w.liveVehicle, { priceCents: 2_199_500 });
  await planListings(t.cloud, dealershipA);

  // A second account on the same box, turned off by staff.
  w.disabledAccount = await addAccount(w.device1, 'Dana Disabled', 'dana-a');
  await setAccountEnabled(t.cloud, t.admin, w.disabledAccount, false);

  // A box that went quiet ten minutes ago, with an account whose inbox check waits for it.
  w.offlineDevice = (await pairTestDevice(t, dealershipA)).device;
  w.offlineAccount = await addAccount(w.offlineDevice, 'Olly Offline', 'olly-a');
  await heartbeat(w.offlineDevice, [w.offlineAccount]);
  await db().query("UPDATE devices SET last_seen_at = now() - interval '10 minutes' WHERE device_id = $1", [w.offlineDevice.deviceId]);
  await requestInboxSync(t.cloud, t.admin, w.offlineAccount);

  // A box that never connected; the test revokes it through the dashboard.
  w.doomedDevice = (await pairTestDevice(t, dealershipA)).device;
  w.doomedAccount = await addAccount(w.doomedDevice, 'Riley Revoked', 'riley-a');

  // The first box is online and reports its release; a waiting inbox check is ready to be picked up.
  await heartbeat(w.device1, [w.account1]);
  await requestInboxSync(t.cloud, t.admin, w.account1);

  // Inventory: one source never read, one whose last read failed, one open data issue.
  w.staleSource = await addSource(dealershipA, t.tenantId, `Stale site ${HOSTILE}`, { lastSuccess: false, errorCode: null });
  w.failingSource = await addSource(dealershipA, t.tenantId, 'Failing site', { lastSuccess: true, errorCode: 'BLOCKED_BY_SITE' });
  w.candidate = await addCandidate(w.staleSource, t.tenantId, dealershipA, 'BADVIN-A-0001');

  // Tenant B has its own box, account, held plan, failing source and data issue; tenant A must never see them.
  const bDevice = (await pairTestDevice(t, dealershipB)).device;
  w.deviceB = bDevice.deviceId;
  const bAccount = await createAccount(t.cloud, t.admin, { deviceId: bDevice.deviceId, displayName: 'Bravo Bob', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: 'bob-b' });
  w.accountB = bAccount['account_id'] as string; // left PENDING_ENROLLMENT, so the planner holds its vehicle
  w.vehicleB = (await addTestVehicle(t, dealershipB))['vehicle_id'] as string;
  await planListings(t.cloud, dealershipB);
  const bSource = await addSource(dealershipB, tenantB, 'Bravo feed', { lastSuccess: true, errorCode: 'BLOCKED_BY_SITE' });
  await addCandidate(bSource, tenantB, dealershipB, 'BADVIN-B-0001');

  ownerA = await signIn(a);
  ownerB = await signIn(b);
  operatorA = await signIn(op);
  platformAdmin = await signIn(root);
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const NEW_PAGES = ['/admin/plans', '/admin/exceptions', '/admin/policies', '/admin/listings', '/admin/accounts', '/admin/devices'];

/** The pages of one listing and of one dealership's policy. Their ids exist only after beforeAll, hence the functions. */
const DETAIL_PAGES: [string, () => string][] = [
  ['the listing page', () => `/admin/listings/${w.liveListing}`],
  ['the policy page', () => `/admin/policies/${dealershipA}`],
];

/** Strict CSP, no script, testmarket note and the computed platform status line, 390px-friendly. */
function expectSafePage(res: { status: number; body: string; csp: string }): void {
  expect(res.status).toBe(200);
  expect(res.csp).toContain("default-src 'none'");
  expect(res.body).not.toMatch(/<script/i);
  // An event handler attribute inside a tag; the escaped hostile text ("&lt;img ... onerror=") is fine.
  expect(res.body).not.toMatch(/<[^>]*\son\w+=/i);
  expect(res.body).toContain('data-testid="platform-status"');
  expect(res.body).not.toContain('not connected');
  expect(res.body.toLowerCase()).toContain('testmarket');
  expect(res.body).toContain('name="viewport" content="width=device-width');
}

describe('plain words', () => {
  it('names every plan state, intent and hold reason the planner can write', () => {
    for (const s of PLAN_STATES) expect(PLAN_STATE_WORDS[s]).toBeTruthy();
    for (const i of PLAN_INTENTS) expect(PLAN_INTENT_WORDS[i]).toBeTruthy();
    for (const r of [...VEHICLE_HOLD_REASONS, ...ACCOUNT_PROBLEMS, NO_ELIGIBLE_ACCOUNT, WAITING_RECONCILIATION]) expect(HOLD_REASON_WORDS[r], r).toBeTruthy();
    for (const s of ['LEAST_LOADED', 'ROUND_ROBIN', 'PINNED']) expect(STRATEGY_WORDS[s]).toBeTruthy();
  });

  it('names the ops-1 account reasons and every diagnostics wait reason', () => {
    for (const r of ['DEVICE_REVOKED', 'MOVED_TO_NEW_DEVICE', 'REENABLED', 'DISABLED_BY_STAFF']) {
      expect(OPS_STATUS_REASON_WORDS[r], r).toBeTruthy();
      expect(ACCOUNT_REASON_WORDS[r], r).toBe(OPS_STATUS_REASON_WORDS[r]);
    }
    for (const r of ['DEVICE_REVOKED', 'DEVICE_OFFLINE', 'ACCOUNT_NOT_READY', 'ACCOUNT_BUSY', 'TARGET_UNKNOWN', 'READY_TO_CLAIM']) expect(WAIT_REASON_WORDS[r], r).toBeTruthy();
  });
});

describe('every new page is safe to render', () => {
  it.each(NEW_PAGES)('%s: strict CSP, no script, testmarket note and the computed platform status line, 390px-friendly', async (path) => {
    expectSafePage(await page(ownerA.client, path));
  });

  it.each(DETAIL_PAGES)('%s: strict CSP, no script, testmarket note and the computed platform status line, 390px-friendly', async (_name, path) => {
    expectSafePage(await page(ownerA.client, path()));
  });

  it('links the new pages from the navigation', async () => {
    const res = await page(ownerA.client, '/admin/devices');
    for (const href of ['/admin/plans', '/admin/exceptions', '/admin/policies']) expect(res.body).toContain(`href="${href}"`);
  });

  it('escapes names that came from staff or the box', async () => {
    for (const path of ['/admin/plans', '/admin/exceptions', '/admin/policies', '/admin/accounts', '/admin/devices', `/admin/listings/${w.liveListing}`]) {
      const res = await page(ownerA.client, path);
      expect(res.body, path).toContain(ESCAPED);
      expect(res.body, path).not.toContain(HOSTILE);
    }
  });

  it('wraps every table in a scroll box so a 390px phone can pan it', async () => {
    for (const path of [...NEW_PAGES, ...DETAIL_PAGES.map(([, detail]) => detail())]) {
      const res = await page(ownerA.client, path);
      const tables = res.body.match(/<table/g)?.length ?? 0;
      const wrapped = res.body.match(/<div class="scroll"><table/g)?.length ?? 0;
      expect(wrapped, path).toBe(tables);
    }
  });
});

describe('plans page', () => {
  it('shows what the planner wants, with state, intent, vehicle, account, hold reason and job', async () => {
    const res = await page(ownerA.client, '/admin/plans');
    expect(res.body).toContain(PLAN_STATE_WORDS['DONE']!);
    expect(res.body).toContain(PLAN_STATE_WORDS['HELD']!);
    expect(res.body).toContain(PLAN_INTENT_WORDS['CREATE']!);
    expect(res.body).toContain(PLAN_INTENT_WORDS['UPDATE']!);
    expect(res.body).toContain(HOLD_REASON_WORDS['NO_ELIGIBLE_ACCOUNT']!);
    expect(res.body).toContain(HOLD_REASON_WORDS['ACCOUNT_AT_OPEN_LIMIT']!);
    expect(res.body).toContain('Toyota Camry');
    expect(res.body).toContain(`href="/admin/jobs/${w.unknownJob}"`);
    expect(res.body).toContain(`href="/admin/vehicles/${w.heldVehicle}"`);
    expect(res.body).not.toContain('Bravo');
  });

  it('filters by state and by intent, and refuses a filter it does not know', async () => {
    const held = await page(ownerA.client, '/admin/plans?state=HELD');
    expect(held.body).toContain(HOLD_REASON_WORDS['NO_ELIGIBLE_ACCOUNT']!);
    expect(held.body).not.toContain(`href="/admin/jobs/${w.unknownJob}"`);
    const creates = await page(ownerA.client, '/admin/plans?intent=CREATE&state=QUEUED');
    expect(creates.body).toContain(`href="/admin/jobs/${w.unknownJob}"`);
    expect(creates.body).not.toContain(PLAN_INTENT_WORDS['UPDATE']! + '</td>');
    const bad = await page(ownerA.client, '/admin/plans?state=%3Cscript%3E');
    expect(bad.status).toBe(400);
    expect(bad.body).not.toMatch(/<script/i);
  });

  it('a dealership filter of another tenant answers 404 and shows nothing of it', async () => {
    const res = await page(ownerA.client, `/admin/plans?dealership=${dealershipB}`);
    expect(res.status).toBe(404);
    expect(res.body).not.toContain(w.vehicleB);
    const own = await page(ownerB.client, '/admin/plans');
    expect(own.body).toContain(w.vehicleB);
    expect(own.body).not.toContain(w.heldVehicle);
  });
});

describe('listings page', () => {
  it('shows verified version against the current one, the pending update and the unknown listing', async () => {
    const res = await page(ownerA.client, '/admin/listings');
    expect(res.body).toContain('Version 1 of 2');
    expect(res.body).toContain('Update waiting');
    expect(res.body).toContain(`href="/admin/listings/${w.liveListing}"`);
    expect(res.body).toContain(`href="/admin/listings/${w.unknownListing}"`);
    expect(res.body).toContain('Testmarket');
    expect(res.body).not.toContain('Bravo');
  });

  it('a listing page shows its job history and retire status', async () => {
    const res = await page(ownerA.client, `/admin/listings/${w.liveListing}`);
    expect(res.status).toBe(200);
    expect(res.body).toContain('Job history');
    expect(res.body).toMatch(/Publish listing|CREATE_LISTING/);
    expect(res.body).toContain('Not taken down');
    const unknown = await page(ownerA.client, `/admin/listings/${w.unknownListing}`);
    expect(unknown.body).toContain(`href="/admin/jobs/${w.unknownJob}"`);
  });

  it("another tenant's listing answers 404", async () => {
    const res = await page(ownerB.client, `/admin/listings/${w.liveListing}`);
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('Toyota');
  });

  it("tenant B's listings page shows none of tenant A's listings, which a platform admin does see", async () => {
    const res = await page(ownerB.client, '/admin/listings');
    expect(res.status).toBe(200);
    expect(res.body).not.toContain(w.liveListing);
    expect(res.body).not.toContain(w.unknownListing);
    expect(res.body).not.toContain('Sam &lt;script&gt;');
    const all = await page(platformAdmin.client, '/admin/listings');
    expect(all.body).toContain(`href="/admin/listings/${w.liveListing}"`);
  });
});

describe('exceptions page', () => {
  it('collects everything that needs a person, each with what to do next', async () => {
    const res = await page(ownerA.client, '/admin/exceptions');
    const body = res.body;
    // Unknown job, with the existing "Check what happened" button.
    expect(body).toContain(`href="/admin/jobs/${w.unknownJob}"`);
    expect(body).toContain(`action="/admin/jobs/${w.unknownJob}/reconcile"`);
    expect(body).toContain('Check what happened');
    // Failed job.
    expect(body).toContain(`href="/admin/jobs/${w.failedJob}"`);
    // Held plan.
    expect(body).toContain(HOLD_REASON_WORDS['ACCOUNT_AT_OPEN_LIMIT']!);
    // Disabled account in plain words.
    expect(body).toContain('Dana Disabled');
    expect(body).toContain(OPS_STATUS_REASON_WORDS['DISABLED_BY_STAFF']!);
    // Offline and never connected boxes.
    expect(body).toMatch(/Offline, last seen \d+ min ago/);
    expect(body).toContain('Never connected');
    // Sources and data issues.
    expect(body).toContain('Stale site &lt;script&gt;');
    expect(body).toContain('Failing site');
    expect(body).toContain('BADVIN-A-0001');
    expect(body).toContain('What to do next');
    expect(body).toContain('Do not redo it by hand');
    // Nothing from tenant B.
    expect(body).not.toContain('Bravo');
    expect(body).not.toContain('BADVIN-B-0001');
  });

  it('tenant B sees only its own exceptions', async () => {
    const res = await page(ownerB.client, '/admin/exceptions');
    expect(res.body).toContain('Bravo feed');
    expect(res.body).toContain('BADVIN-B-0001');
    expect(res.body).not.toContain('BADVIN-A-0001');
    expect(res.body).not.toContain(w.unknownJob);
  });

  it('a platform admin sees both tenants', async () => {
    const res = await page(platformAdmin.client, '/admin/exceptions');
    expect(res.body).toContain('BADVIN-A-0001');
    expect(res.body).toContain('BADVIN-B-0001');
  });
});

describe('accounts page', () => {
  it('shows open listings against the policy caps, the last session state and the box', async () => {
    const res = await page(ownerA.client, '/admin/accounts');
    expect(res.body).toContain('2 of 2');
    expect(res.body).toContain('2 of 50 today');
    expect(res.body).toContain('signed in');
    expect(res.body).toContain(OPS_STATUS_REASON_WORDS['DISABLED_BY_STAFF']!);
    expect(res.body).not.toContain('Bravo Bob');
  });
});

describe("tenant B's exceptions, accounts and devices pages show nothing of tenant A's", () => {
  beforeAll(async () => {
    // A removed account of tenant A, so the accounts page's list of removed accounts has a row it must not show.
    const gone = await createAccount(t.cloud, t.admin, { deviceId: w.doomedDevice.deviceId, displayName: 'Ridgeline Rita', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1', externalHandle: 'rita-removed' });
    await db().query("UPDATE accounts SET status = 'DISABLED' WHERE account_id = $1", [gone['account_id']]); // only an account that is off can be removed
    await setAccountRemoved(t.cloud, t.admin, String(gone['account_id']), true);
  });

  /** Every id of tenant A these pages could print, and its account and dealership names as the pages escape them. */
  const marksOfTenantA = async (): Promise<string[]> =>
    (
      await db().query(
        `SELECT account_id AS mark FROM accounts WHERE tenant_id = $1
         UNION SELECT display_name FROM accounts WHERE tenant_id = $1
         UNION SELECT device_id FROM devices WHERE tenant_id = $1
         UNION SELECT dealership_id FROM dealerships WHERE tenant_id = $1
         UNION SELECT name FROM dealerships WHERE tenant_id = $1
         UNION SELECT vehicle_id FROM vehicles WHERE tenant_id = $1
         UNION SELECT job_id FROM jobs WHERE tenant_id = $1`,
        [t.tenantId],
      )
    ).map((r) => esc(r['mark']));

  it.each(['/admin/exceptions', '/admin/accounts', '/admin/devices'])('%s', async (path) => {
    const marks = await marksOfTenantA();
    const shownIn = (body: string) => marks.filter((m) => body.includes(m));
    // The positive control: without a tenant scope the page does print them.
    expect(shownIn((await page(platformAdmin.client, path)).body)).not.toEqual([]);
    const res = await page(ownerB.client, path);
    expect(res.status).toBe(200);
    expect(shownIn(res.body)).toEqual([]);
  });
});

describe('devices page', () => {
  it('shows online and offline boxes, last heartbeat, release versions and why jobs wait', async () => {
    const res = await page(ownerA.client, '/admin/devices');
    expect(res.body).toContain('Online');
    expect(res.body).toMatch(/Offline, last seen \d+ min ago/);
    expect(res.body).toContain('Never connected');
    expect(res.body).toContain('1.4.2');
    expect(res.body).toContain(WAIT_REASON_WORDS['DEVICE_OFFLINE']!);
    expect(res.body).toContain(WAIT_REASON_WORDS['READY_TO_CLAIM']!);
    expect(res.body).toContain(`action="/admin/devices/${w.doomedDevice.deviceId}/revoke"`);
    expect(res.body).not.toContain(w.deviceB);
  });

  it('refuses a revoke without the CSRF field or with a wrong one, and changes nothing', async () => {
    const path = `/admin/devices/${w.doomedDevice.deviceId}/revoke`;
    expect((await ownerA.client.postForm(path, { confirm: 'yes' })).status).toBe(403);
    expect((await ownerA.client.postForm(path, { confirm: 'yes', csrf: 'not-the-token' })).status).toBe(403);
    expect((await db().one('SELECT status FROM devices WHERE device_id = $1', [w.doomedDevice.deviceId]))!['status']).toBe('ACTIVE');
  });

  it("refuses another user's genuine CSRF value in this session, on every action of these pages, and changes nothing", async () => {
    // Each of these would change something for ownerA with ownerA's own value. The values below are real ones, but
    // they belong to other sessions: tenant B's owner and an operator of the same tenant.
    const actions: [string, Record<string, string>][] = [
      [`/admin/devices/${w.doomedDevice.deviceId}/revoke`, { confirm: 'yes' }],
      [`/admin/policies/${dealershipA}`, { assignment_strategy: 'ROUND_ROBIN', pinned_account_id: '', listings_per_vehicle: '1', max_open_listings_per_account: '3', daily_create_cap_per_account: '40', ramp_initial_daily_cap: '', ramp_step: '1', ramp_step_days: '7' }],
      [`/admin/listings/${w.liveListing}/update`, {}],
      [`/admin/listings/${w.liveListing}/retire`, {}],
      [`/admin/plans/dealership/${dealershipA}/plan-now`, {}],
      [`/admin/plans/dealership/${dealershipA}/approve-all`, {}],
    ];
    const snapshot = async () => ({
      device: (await db().one('SELECT status FROM devices WHERE device_id = $1', [w.doomedDevice.deviceId]))!['status'],
      policy: await db().one('SELECT * FROM listing_policies WHERE dealership_id = $1', [dealershipA]),
      listing: (await db().one('SELECT status, updated_at FROM listings WHERE listing_id = $1', [w.liveListing]))!,
      jobs: (await db().one('SELECT count(*)::int AS n FROM jobs'))!['n'],
      plans: await db().query('SELECT plan_id, state, updated_at FROM listing_plans ORDER BY plan_id'),
      audit: (await db().one('SELECT count(*)::int AS n FROM audit_events'))!['n'],
    });
    const before = await snapshot();
    expect(ownerB.csrf).not.toBe(ownerA.csrf);
    expect(operatorA.csrf).not.toBe(ownerA.csrf);
    for (const [path, fields] of actions) {
      for (const foreign of [ownerB.csrf, operatorA.csrf]) {
        const res = await ownerA.client.postForm(path, { ...fields, csrf: foreign });
        expect(res.status, path).toBe(403);
      }
    }
    expect(await snapshot()).toEqual(before);
    expect(before.device).toBe('ACTIVE');
  });

  it("refuses another tenant's revoke with 404 and the box stays active", async () => {
    const res = await ownerB.client.postForm(`/admin/devices/${w.doomedDevice.deviceId}/revoke`, { confirm: 'yes', csrf: ownerB.csrf });
    expect(res.status).toBe(404);
    expect((await db().one('SELECT status FROM devices WHERE device_id = $1', [w.doomedDevice.deviceId]))!['status']).toBe('ACTIVE');
  });

  it('refuses an operator and a revoke without the confirmation tick', async () => {
    const path = `/admin/devices/${w.doomedDevice.deviceId}/revoke`;
    expect((await operatorA.client.postForm(path, { confirm: 'yes', csrf: operatorA.csrf })).status).toBe(403);
    expect((await ownerA.client.postForm(path, { csrf: ownerA.csrf })).status).toBe(400);
    expect((await db().one('SELECT status FROM devices WHERE device_id = $1', [w.doomedDevice.deviceId]))!['status']).toBe('ACTIVE');
  });

  it('revokes a box: it shows as turned off and its account says why in plain words', async () => {
    const res = await ownerA.client.postForm(`/admin/devices/${w.doomedDevice.deviceId}/revoke`, { confirm: 'yes', csrf: ownerA.csrf });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/devices');
    const device = (await db().one('SELECT status FROM devices WHERE device_id = $1', [w.doomedDevice.deviceId]))!;
    expect(device['status']).toBe('REVOKED');
    const audit = await db().one("SELECT actor_id FROM audit_events WHERE action = 'DEVICE_REVOKED' AND target = $1", [w.doomedDevice.deviceId]);
    expect(audit).not.toBeNull();
    const devices = await page(ownerA.client, '/admin/devices');
    expect(devices.body).toContain('Turned off (revoked)');
    expect(devices.body).not.toContain(`action="/admin/devices/${w.doomedDevice.deviceId}/revoke"`);
    const accounts = await page(ownerA.client, '/admin/accounts');
    expect(accounts.body).toContain(OPS_STATUS_REASON_WORDS['DEVICE_REVOKED']!);
    const exceptions = await page(ownerA.client, '/admin/exceptions');
    expect(exceptions.body).toContain('Riley Revoked');
    expect(exceptions.body).toContain(OPS_STATUS_REASON_WORDS['DEVICE_REVOKED']!);
    // A second revoke of a box that is already off is refused.
    expect((await ownerA.client.postForm(`/admin/devices/${w.doomedDevice.deviceId}/revoke`, { confirm: 'yes', csrf: ownerA.csrf })).status).toBe(409);
  });
});

describe('listing policy page', () => {
  const policyOf = async (dealershipId: string) => db().one('SELECT * FROM listing_policies WHERE dealership_id = $1', [dealershipId]);
  const validForm = (csrf: string) => ({
    csrf,
    assignment_strategy: 'ROUND_ROBIN',
    pinned_account_id: '',
    listings_per_vehicle: '1',
    max_open_listings_per_account: '3',
    daily_create_cap_per_account: '40',
    ramp_initial_daily_cap: '',
    ramp_step: '1',
    ramp_step_days: '7',
  });

  it('lists the policies of the own dealerships only', async () => {
    const res = await page(ownerA.client, '/admin/policies');
    expect(res.body).toContain('Ridgeline &lt;script&gt;');
    expect(res.body).toContain(`href="/admin/policies/${dealershipA}"`);
    expect(res.body).not.toContain('Bravo');
    const form = await page(ownerA.client, `/admin/policies/${dealershipA}`);
    expect(form.status).toBe(200);
    expect(form.body).toContain('name="max_open_listings_per_account" value="2"');
    expect(form.body).toContain(STRATEGY_WORDS['LEAST_LOADED']!);
  });

  it("another tenant's policy answers 404 on read and on change, and stays as it was", async () => {
    expect((await page(ownerB.client, `/admin/policies/${dealershipA}`)).status).toBe(404);
    const before = await policyOf(dealershipA);
    const res = await ownerB.client.postForm(`/admin/policies/${dealershipA}`, validForm(ownerB.csrf));
    expect(res.status).toBe(404);
    expect(await policyOf(dealershipA)).toEqual(before);
  });

  it("another tenant's change that the form would refuse also answers 404, without the form's own checks", async () => {
    // The page checks the tenant before it reads the form, so tenant B learns nothing about tenant A's dealership.
    const before = await policyOf(dealershipA);
    const path = `/admin/policies/${dealershipA}`;
    const tooMany = await ownerB.client.postForm(path, { ...validForm(ownerB.csrf), daily_create_cap_per_account: '101' });
    expect(tooMany.status).toBe(404);
    expect(await tooMany.text()).not.toContain('between 0 and 100');
    const pinnedNone = await ownerB.client.postForm(path, { ...validForm(ownerB.csrf), assignment_strategy: 'PINNED' });
    expect(pinnedNone.status).toBe(404);
    const badStrategy = await ownerB.client.postForm(path, { ...validForm(ownerB.csrf), assignment_strategy: 'NOT_A_STRATEGY' });
    expect(badStrategy.status).toBe(404);
    expect(await policyOf(dealershipA)).toEqual(before);
  });

  it('refuses a change without CSRF, from an operator, or with numbers out of range, and changes nothing', async () => {
    const before = await policyOf(dealershipA);
    const path = `/admin/policies/${dealershipA}`;
    const { csrf: _drop, ...noCsrf } = validForm(ownerA.csrf);
    expect((await ownerA.client.postForm(path, noCsrf)).status).toBe(403);
    expect((await ownerA.client.postForm(path, validForm('wrong'))).status).toBe(403);
    expect((await operatorA.client.postForm(path, validForm(operatorA.csrf))).status).toBe(403);
    const tooMany = await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), daily_create_cap_per_account: '101' });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toContain('between 0 and 100');
    const pinnedNone = await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), assignment_strategy: 'PINNED' });
    expect(pinnedNone.status).toBe(400);
    const badStrategy = await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), assignment_strategy: HOSTILE });
    expect(badStrategy.status).toBe(400);
    expect(await badStrategy.text()).not.toMatch(/<script/i);
    const foreignPin = await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), assignment_strategy: 'PINNED', pinned_account_id: w.accountB });
    expect([400, 404]).toContain(foreignPin.status);
    expect(await policyOf(dealershipA)).toEqual(before);
  });

  it('saves a valid change, audits it, and the page shows the new numbers', async () => {
    const res = await ownerA.client.postForm(`/admin/policies/${dealershipA}`, validForm(ownerA.csrf));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/admin/policies/${dealershipA}`);
    const saved = (await policyOf(dealershipA))!;
    expect(saved).toMatchObject({ assignment_strategy: 'ROUND_ROBIN', max_open_listings_per_account: 3, daily_create_cap_per_account: 40, ramp_initial_daily_cap: null });
    expect(await db().one("SELECT 1 FROM audit_events WHERE action = 'LISTING_POLICY_UPDATED' AND target = $1", [dealershipA])).not.toBeNull();
    const form = await page(ownerA.client, `/admin/policies/${dealershipA}`);
    expect(form.body).toContain('name="max_open_listings_per_account" value="3"');
    const accounts = await page(ownerA.client, '/admin/accounts');
    expect(accounts.body).toContain('2 of 3');
  });

  it('D92: saves used cars only, lowest price first; an older form without the fields keeps them; a value off the list is refused', async () => {
    const path = `/admin/policies/${dealershipA}`;
    const res = await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), vehicle_condition: 'USED', vehicle_order: 'LOWEST_PRICE', default_background: 'curb', shared_photos: 'LEAVE_OUT' });
    expect(res.status).toBe(303);
    expect((await policyOf(dealershipA))!).toMatchObject({ vehicle_condition: 'USED', vehicle_order: 'LOWEST_PRICE', default_background: 'curb', leave_out_shared_photos: true, max_open_listings_per_account: 3 });
    const form = await page(ownerA.client, path);
    expect(form.body).toContain('<option value="USED" selected>');
    expect(form.body).toContain('<option value="LOWEST_PRICE" selected>');
    expect(form.body).toContain('<option value="curb" selected>');
    expect(form.body).toContain('<option value="LEAVE_OUT" selected>');
    expect((await ownerA.client.postForm(path, validForm(ownerA.csrf))).status).toBe(303);
    expect((await policyOf(dealershipA))!).toMatchObject({ vehicle_condition: 'USED', vehicle_order: 'LOWEST_PRICE', default_background: 'curb', leave_out_shared_photos: true });
    const bad = await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), vehicle_order: HOSTILE });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toMatch(/<script/i);
    expect((await ownerA.client.postForm(path, { ...validForm(ownerA.csrf), vehicle_condition: 'ANY', vehicle_order: 'NEWEST_YEAR', default_background: 'NONE', shared_photos: 'KEEP' })).status).toBe(303);
    expect((await policyOf(dealershipA))!).toMatchObject({ vehicle_condition: 'ANY', vehicle_order: 'NEWEST_YEAR' });
  });

  it('pins one account of the own dealership', async () => {
    const res = await ownerA.client.postForm(`/admin/policies/${dealershipA}`, { ...validForm(ownerA.csrf), assignment_strategy: 'PINNED', pinned_account_id: w.account1 });
    expect(res.status).toBe(303);
    expect((await policyOf(dealershipA))!).toMatchObject({ assignment_strategy: 'PINNED', pinned_account_id: w.account1 });
  });
});

describe('existing pages keep working', () => {
  it('jobs, leads and vehicles still render', async () => {
    for (const path of ['/admin/jobs', '/admin/leads', '/admin/vehicles', `/admin/jobs/${w.unknownJob}`]) {
      const res = await page(ownerA.client, path);
      expect(res.status, path).toBe(200);
    }
  });
});
