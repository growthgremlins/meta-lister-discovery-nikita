import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { facebookPostingAccountIds, facebookPostingOn, getFacebookPosting, setFacebookPosting } from '../src/cloud/services/facebook-posting.js';
import { beginSend, claimJob, completeJob, previewListingWork, requestInboxSync, requestListingCreate } from '../src/cloud/services/jobs.js';
import { approvePilotWork } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { HttpError } from '../src/shared/http.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * The Facebook posting switch per account (task pil-db-facebook-posting-switch, owner decision D47). It replaced the
 * cloud settings META_LISTER_PILOT_FACEBOOK_ACCOUNT(S): a Dreidas admin switches each Facebook account on or off in the
 * database, audited; the pilot gate, the hand-out and the envelope read it. SIMULATED: every Facebook account is a row
 * in a PGlite test database; nothing talks to Facebook, the G10 or cloudhost. The only server is the cloud on
 * 127.0.0.1 port 0. Results are testmarket only.
 */

const PASSWORD = 'fixture-staff-password-1';

let t: TestCloud;
let server: CloudServer;
let tenantAdmin: StaffPrincipal;
let operator: StaffPrincipal;
let otherTenantAdmin: StaffPrincipal;
let counter = 0;
const logins = { tenantAdmin: '', operator: '', otherTenantAdmin: '' };

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const staff = async (tenantId: string, role: 'tenant_admin' | 'operator') => {
    const email = `posting${++counter}@posting.test`;
    return { email, principal: principalForUser(await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD })) };
  };
  const a = await staff(t.tenantId, 'tenant_admin');
  const o = await staff(t.tenantId, 'operator');
  const other = await createTenant(t.cloud, 'Other Tenant B');
  await createDealership(t.cloud, other['tenant_id'], 'Other Motors B');
  const b = await staff(other['tenant_id'], 'tenant_admin');
  [tenantAdmin, operator, otherTenantAdmin] = [a.principal, o.principal, b.principal];
  [logins.tenantAdmin, logins.operator, logins.otherTenantAdmin] = [a.email, o.email, b.email];
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

/** A READY Facebook account on its own box (META_LISTER_FACEBOOK_SIGN_IN is off here, so READY is set by hand). */
async function addFacebookAccount(): Promise<{ device: DevicePrincipal; account: Row; id: string }> {
  const { device } = await pairTestDevice(t);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Posting Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `posting.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  return { device, account, id: String(account['account_id']) };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (err) {
    if (err instanceof HttpError) return `${err.status} ${err.code}`;
    throw err;
  }
  return 'no error';
}

const switchRow = (accountId: string) => t.cloud.db.one('SELECT * FROM facebook_posting WHERE account_id = $1', [accountId]);
const auditsOf = async (accountId: string) =>
  (await t.cloud.db.query("SELECT * FROM audit_events WHERE target = $1 AND action LIKE 'FACEBOOK_POSTING_%' ORDER BY at, audit_id", [accountId])) as Row[];
const jobState = async (jobId: string) => (await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [jobId]))!['state'];

/** The approved, assigned create of one vehicle on an account whose switch is on: what a staff create needs (D47). */
async function approvedCreate(id: string) {
  const vehicle = await addTestVehicle(t);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id, vehicleId: vehicle.vehicle_id });
  const input = { kind: 'CREATE_LISTING' as const, accountId: id, vehicleId: vehicle.vehicle_id };
  const preview = await previewListingWork(t.cloud, tenantAdmin, input);
  await approvePilotWork(t.cloud, tenantAdmin, { accountId: id, kind: 'CREATE_LISTING', payloadSha256: preview.payload_sha256 });
  return requestListingCreate(t.cloud, t.admin, { accountId: id, vehicleId: vehicle.vehicle_id });
}

describe('setFacebookPosting', () => {
  it('a platform_admin switches an account on and off; each change is audited with who, which account and when', async () => {
    const { account, id } = await addFacebookAccount();
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(false); // no row: off
    expect(await getFacebookPosting(t.cloud, t.admin, id)).toMatchObject({ account_id: id, enabled: false, changed_at: null, changed_by: null });

    const on = await setFacebookPosting(t.cloud, t.admin, id, true);
    expect(on).toMatchObject({ account_id: id, tenant_id: t.tenantId, dealership_id: account['dealership_id'], enabled: true, changed_by: t.admin.userId });
    expect(on.changed_at).toEqual(expect.any(String));
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(true);
    expect(await switchRow(id)).toMatchObject({ tenant_id: t.tenantId, dealership_id: account['dealership_id'], enabled: true, changed_by: t.admin.userId });
    // Setting the state it already has changes nothing and audits nothing.
    await setFacebookPosting(t.cloud, t.admin, id, true);

    const off = await setFacebookPosting(t.cloud, t.admin, id, false);
    expect(off).toMatchObject({ enabled: false, changed_by: t.admin.userId });
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(false);
    expect(await getFacebookPosting(t.cloud, t.admin, id)).toMatchObject({ enabled: false, changed_by: t.admin.userId });

    const audits = await auditsOf(id);
    expect(audits.map((a) => a['action'])).toEqual(['FACEBOOK_POSTING_ENABLED', 'FACEBOOK_POSTING_DISABLED']);
    for (const a of audits) {
      expect(a).toMatchObject({ tenant_id: t.tenantId, actor_type: 'staff', actor_id: t.admin.userId, target: id });
      expect(a['data']).toMatchObject({ account_id: id, dealership_id: account['dealership_id'], changed_at: expect.any(String) });
    }
  });

  it('a tenant_admin and an operator are refused (403 PLATFORM_ADMIN_ONLY), on and off, read too, and nothing changes', async () => {
    const { id } = await addFacebookAccount();
    for (const staff of [tenantAdmin, operator]) {
      expect(await codeOf(setFacebookPosting(t.cloud, staff, id, true))).toBe('403 PLATFORM_ADMIN_ONLY');
      expect(await codeOf(getFacebookPosting(t.cloud, staff, id))).toBe('403 PLATFORM_ADMIN_ONLY');
    }
    expect(await switchRow(id)).toBeUndefined(); // no row: never switched
    await setFacebookPosting(t.cloud, t.admin, id, true);
    for (const staff of [tenantAdmin, operator]) expect(await codeOf(setFacebookPosting(t.cloud, staff, id, false))).toBe('403 PLATFORM_ADMIN_ONLY');
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(true);
    expect((await auditsOf(id)).map((a) => a['action'])).toEqual(['FACEBOOK_POSTING_ENABLED']);
  });

  it('a testmarket account is refused (409 NOT_A_FACEBOOK_ACCOUNT): it has no Facebook posting switch', async () => {
    const tm = await addTestAccount(t, (await pairTestDevice(t)).device);
    const id = String(tm['account_id']);
    expect(await codeOf(setFacebookPosting(t.cloud, t.admin, id, true))).toBe('409 NOT_A_FACEBOOK_ACCOUNT');
    expect(await codeOf(setFacebookPosting(t.cloud, t.admin, id, false))).toBe('409 NOT_A_FACEBOOK_ACCOUNT');
    expect(await codeOf(getFacebookPosting(t.cloud, t.admin, id))).toBe('409 NOT_A_FACEBOOK_ACCOUNT');
    expect(await switchRow(id)).toBeUndefined(); // no row: never switched
    expect(await auditsOf(id)).toEqual([]);
  });

  it('an account failing the Facebook account rules is refused on (the rule code); off is always allowed', async () => {
    const badAddress = await addFacebookAccount();
    await t.cloud.db.query("UPDATE accounts SET platform_base_url = 'https://facebook.example.test' WHERE account_id = $1", [badAddress.id]);
    expect(await codeOf(setFacebookPosting(t.cloud, t.admin, badAddress.id, true))).toBe('409 FACEBOOK_ADDRESS_NOT_ALLOWED');
    const noHandle = await addFacebookAccount();
    await t.cloud.db.query('UPDATE accounts SET external_handle = NULL WHERE account_id = $1', [noHandle.id]);
    expect(await codeOf(setFacebookPosting(t.cloud, t.admin, noHandle.id, true))).toBe('409 FACEBOOK_HANDLE_INVALID');
    for (const id of [badAddress.id, noHandle.id]) {
      expect(await switchRow(id)).toBeUndefined(); // no row: never switched
      expect(await auditsOf(id)).toEqual([]);
    }
    // An account switched on before its row went bad can still be stopped.
    const later = await addFacebookAccount();
    await setFacebookPosting(t.cloud, t.admin, later.id, true);
    await t.cloud.db.query('UPDATE accounts SET external_handle = NULL WHERE account_id = $1', [later.id]);
    expect((await setFacebookPosting(t.cloud, t.admin, later.id, false)).enabled).toBe(false);
  });

  it("another tenant's account is NOT_FOUND (404 before any other refusal), for read and set", async () => {
    const { id } = await addFacebookAccount();
    expect(await codeOf(setFacebookPosting(t.cloud, otherTenantAdmin, id, true))).toBe('404 NOT_FOUND');
    expect(await codeOf(getFacebookPosting(t.cloud, otherTenantAdmin, id))).toBe('404 NOT_FOUND');
    expect(await codeOf(setFacebookPosting(t.cloud, t.admin, 'acc_no_such_account', true))).toBe('404 NO_SUCH_ACCOUNT');
    expect(await switchRow(id)).toBeUndefined(); // no row: never switched
  });
});

describe('the gate reads the switch', () => {
  it('allows an enabled account and refuses a disabled one (409 PLATFORM_NOT_OPEN)', async () => {
    const enabled = await addFacebookAccount();
    const disabled = await addFacebookAccount();
    await setFacebookPosting(t.cloud, t.admin, enabled.id, true);

    const created = await approvedCreate(enabled.id);
    expect(created.created).toBe(true);
    expect(created.job['state']).toBe('QUEUED');
    expect((await requestInboxSync(t.cloud, t.admin, enabled.id)).created).toBe(true);

    const vehicle = await addTestVehicle(t);
    const input = { kind: 'CREATE_LISTING' as const, accountId: disabled.id, vehicleId: vehicle.vehicle_id };
    expect(await codeOf(previewListingWork(t.cloud, tenantAdmin, input))).toBe('409 PLATFORM_NOT_OPEN');
    expect(await codeOf(requestListingCreate(t.cloud, t.admin, { accountId: disabled.id, vehicleId: vehicle.vehicle_id }))).toBe('409 PLATFORM_NOT_OPEN');
    expect(await codeOf(requestInboxSync(t.cloud, t.admin, disabled.id))).toBe('409 PLATFORM_NOT_OPEN');
    // Switched on and then off again, it is refused the same way.
    await setFacebookPosting(t.cloud, t.admin, disabled.id, true);
    await setFacebookPosting(t.cloud, t.admin, disabled.id, false);
    expect(await codeOf(requestInboxSync(t.cloud, t.admin, disabled.id))).toBe('409 PLATFORM_NOT_OPEN');
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [disabled.id])).toEqual({ n: 0 });
  });

  it('a Facebook create always needs the vehicle assigned to that account, even with one account switched on', async () => {
    const { id } = await addFacebookAccount();
    await setFacebookPosting(t.cloud, t.admin, id, true);
    const vehicle = await addTestVehicle(t);
    const input = { kind: 'CREATE_LISTING' as const, accountId: id, vehicleId: vehicle.vehicle_id };
    expect(await codeOf(previewListingWork(t.cloud, tenantAdmin, input))).toBe('409 VEHICLE_NOT_ASSIGNED');
    expect(await codeOf(requestListingCreate(t.cloud, t.admin, { accountId: id, vehicleId: vehicle.vehicle_id }))).toBe('409 VEHICLE_NOT_ASSIGNED');
  });

  it('5 enabled accounts all work: no cap (D47 supersedes the 1 to 4 of the old list)', async () => {
    const { device } = await pairTestDevice(t);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const created = await createAccount(t.cloud, t.admin, {
        deviceId: device.deviceId,
        displayName: `Five Seller ${i}`,
        platform: 'facebook_marketplace',
        platformBaseUrl: 'https://www.facebook.com',
        externalHandle: `five.seller.${++counter}`,
      });
      await setAccountReady(t.cloud, t.admin, created.account_id);
      await setFacebookPosting(t.cloud, t.admin, created.account_id, true);
      ids.push(created.account_id);
    }
    expect(await facebookPostingAccountIds(t.cloud.db, t.tenantId)).toEqual(expect.arrayContaining(ids));
    const jobs: string[] = [];
    for (const id of ids) {
      const created = await approvedCreate(id);
      expect(created.created, id).toBe(true);
      jobs.push(String(created.job['job_id']));
    }
    // One box, five accounts: each account's job is handed out (one executor per account), each with the flag.
    const claimed: string[] = [];
    for (let i = 0; i < 5; i++) {
      const envelope = await claimJob(t.cloud, device);
      expect(envelope, `claim ${i}`).not.toBeNull();
      expect(envelope!.facebook_posting).toBe(true);
      claimed.push(envelope!.job_id);
    }
    expect(claimed.sort()).toEqual([...jobs].sort());
    expect(await claimJob(t.cloud, device)).toBeNull();
  });
});

describe('switching off', () => {
  it('holds new work at once; CLAIMED and SENDING jobs are never interrupted and UNKNOWN stays UNKNOWN', async () => {
    const claimedAcc = await addFacebookAccount();
    const sendingAcc = await addFacebookAccount();
    const unknownAcc = await addFacebookAccount();
    const queuedAcc = await addFacebookAccount();
    const all = [claimedAcc, sendingAcc, unknownAcc, queuedAcc];
    for (const a of all) await setFacebookPosting(t.cloud, t.admin, a.id, true);
    const job = async (a: { id: string }) => String((await approvedCreate(a.id)).job['job_id']);
    const [claimedJob, sendingJob, unknownJob, queuedJob] = [await job(claimedAcc), await job(sendingAcc), await job(unknownAcc), await job(queuedAcc)];

    const claimedEnv = (await claimJob(t.cloud, claimedAcc.device))!;
    expect(claimedEnv.job_id).toBe(claimedJob);
    const sendingEnv = (await claimJob(t.cloud, sendingAcc.device))!;
    await beginSend(t.cloud, sendingAcc.device, sendingEnv.job_id, sendingEnv.attempt_no);
    const unknownEnv = (await claimJob(t.cloud, unknownAcc.device))!;
    await beginSend(t.cloud, unknownAcc.device, unknownEnv.job_id, unknownEnv.attempt_no);
    await completeJob(t.cloud, unknownAcc.device, unknownJob, { attempt_no: unknownEnv.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
    const before = [await jobState(claimedJob), await jobState(sendingJob), await jobState(unknownJob), await jobState(queuedJob)];
    expect(before).toEqual(['CLAIMED', 'SENDING', 'UNKNOWN', 'QUEUED']);
    const leaseOf = async (jobId: string) => (await t.cloud.db.one('SELECT attempt_no, lease_expires_at FROM jobs WHERE job_id = $1', [jobId]))!;
    const leasesBefore = [await leaseOf(claimedJob), await leaseOf(sendingJob)];

    for (const a of all) await setFacebookPosting(t.cloud, t.admin, a.id, false);

    // Nothing in flight is touched by the switch itself.
    expect([await jobState(claimedJob), await jobState(sendingJob), await jobState(unknownJob), await jobState(queuedJob)]).toEqual(before);
    expect([await leaseOf(claimedJob), await leaseOf(sendingJob)]).toEqual(leasesBefore);
    // New work is held at once: the queued job is not handed out, and new requests are refused.
    expect(await claimJob(t.cloud, queuedAcc.device)).toBeNull();
    expect(await jobState(queuedJob)).toBe('QUEUED');
    for (const a of all) expect(await codeOf(requestInboxSync(t.cloud, t.admin, a.id)), a.id).toBe('409 PLATFORM_NOT_OPEN');
    // The CLAIMED job goes on to its send and the SENDING job to its result: never interrupted.
    await beginSend(t.cloud, claimedAcc.device, claimedJob, claimedEnv.attempt_no);
    expect(await jobState(claimedJob)).toBe('SENDING');
    await completeJob(t.cloud, sendingAcc.device, sendingJob, {
      attempt_no: sendingEnv.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: `fb_${++counter}`, external_url: `https://www.facebook.com/marketplace/item/${counter}` },
    });
    expect(await jobState(sendingJob)).toBe('VERIFIED');
    expect(await jobState(unknownJob)).toBe('UNKNOWN');
    expect(await claimJob(t.cloud, unknownAcc.device)).toBeNull();

    // Switched back on, the held job is handed out: it was held, not cancelled.
    await setFacebookPosting(t.cloud, t.admin, queuedAcc.id, true);
    const resumed = await claimJob(t.cloud, queuedAcc.device);
    expect(resumed?.job_id).toBe(queuedJob);
    expect(resumed?.facebook_posting).toBe(true);
  });
});

describe('the claimed envelope', () => {
  it('carries facebook_posting: true for a Facebook account, and no such field for a testmarket account', async () => {
    const fb = await addFacebookAccount();
    await setFacebookPosting(t.cloud, t.admin, fb.id, true);
    const created = await approvedCreate(fb.id);
    const envelope = await claimJob(t.cloud, fb.device);
    expect(envelope?.job_id).toBe(created.job['job_id']);
    expect(envelope!.envelope_version).toBe(1);
    expect(envelope!.facebook_posting).toBe(true);

    const { device } = await pairTestDevice(t);
    const tm = await addTestAccount(t, device);
    const sync = await requestInboxSync(t.cloud, t.admin, String(tm['account_id']));
    const tmEnvelope = await claimJob(t.cloud, device);
    expect(tmEnvelope?.job_id).toBe(sync.job['job_id']);
    expect(tmEnvelope!.envelope_version).toBe(1);
    expect('facebook_posting' in tmEnvelope!).toBe(false);
  });
});

describe('the cloud start', () => {
  it('refuses to start (exit 2) while META_LISTER_PILOT_FACEBOOK_ACCOUNTS is set, naming the setting and never the value', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'posting-main-'));
    const err = (await runEntry(
      'src/cloud/main.ts',
      cleanEnv({ CLOUD_DATA_DIR: path.join(dir, 'data'), CLOUD_PORT: '0', META_LISTER_PILOT_FACEBOOK_ACCOUNTS: 'acc_SECRET-ONE-58,acc_SECRET-TWO-58' }),
    ).then(() => null, (e: unknown) => e)) as { code: number; stderr: string; stdout: string } | null;
    expect(err).not.toBeNull();
    expect(err!.code).toBe(2);
    expect(err!.stderr).toContain(
      'Not starting: META_LISTER_PILOT_FACEBOOK_ACCOUNTS: Facebook posting is now switched on per account in the dashboard (D47); remove the setting from cloud.env.',
    );
    expect(`${err!.stderr}${err!.stdout}`).not.toContain('SECRET-ONE-58');
    expect(`${err!.stderr}${err!.stdout}`).not.toContain('SECRET-TWO-58');
  }, 60_000);
});

describe('the admin JSON API', () => {
  const login = async (email: string, password = PASSWORD) => {
    const res = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    expect(res.status).toBe(200);
    return String(((await res.json()) as { token: string }).token);
  };
  const call = (token: string, accountId: string, method: 'GET' | 'POST', body?: unknown) =>
    fetch(`${server.url}/v1/admin/accounts/${encodeURIComponent(accountId)}/facebook-posting`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('platform_admin reads and sets; tenant_admin and operator 403; another tenant 404; testmarket 409; a bad body 400', async () => {
    const { id } = await addFacebookAccount();
    const admin = await login('ops@dreidas.test', 'admin-pass-1');
    const read = await call(admin, id, 'GET');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ account_id: id, enabled: false });
    const set = await call(admin, id, 'POST', { enabled: true });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ account_id: id, enabled: true, changed_by: t.admin.userId });
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(true);

    for (const email of [logins.tenantAdmin, logins.operator]) {
      const token = await login(email);
      expect((await call(token, id, 'GET')).status, email).toBe(403);
      const refused = await call(token, id, 'POST', { enabled: false });
      expect(refused.status, email).toBe(403);
      expect(await refused.json()).toMatchObject({ error: 'PLATFORM_ADMIN_ONLY' });
    }
    const other = await login(logins.otherTenantAdmin);
    expect((await call(other, id, 'POST', { enabled: false })).status).toBe(404);
    expect((await call(other, id, 'GET')).status).toBe(404);
    const tm = String((await addTestAccount(t, (await pairTestDevice(t)).device))['account_id']);
    expect((await call(admin, tm, 'POST', { enabled: true })).status).toBe(409);
    expect((await call(admin, id, 'POST', { enabled: 'yes' })).status).toBe(400);
    expect((await call(admin, id, 'POST', { enabled: false, extra: 1 })).status).toBe(400);
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(true);

    const off = await call(admin, id, 'POST', { enabled: false });
    expect(off.status).toBe(200);
    expect((await auditsOf(id)).map((a) => a['action'])).toEqual(['FACEBOOK_POSTING_ENABLED', 'FACEBOOK_POSTING_DISABLED']);
  });
});

describe('the Accounts page', () => {
  type Signed = { client: CookieClient; csrf: string };
  const csrfFrom = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  async function signIn(email: string, password = PASSWORD): Promise<Signed> {
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const res = await client.postForm('/admin/login', { email, password, csrf: csrfFrom(form.body), next: '' });
    expect(res.status).toBe(303);
    return { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!) };
  }
  const toggle = async (who: Signed, accountId: string, enabled: 'on' | 'off', csrf = who.csrf) => {
    const res = await who.client.postForm(`/admin/accounts/${encodeURIComponent(accountId)}/facebook-posting`, { enabled, csrf });
    return { status: res.status, location: res.headers.get('location'), body: await res.text() };
  };

  it('a platform_admin gets the On/Off button (POST with CSRF); others see the state only and are refused', async () => {
    const { id } = await addFacebookAccount();
    const admin = await signIn('ops@dreidas.test', 'admin-pass-1');
    const owner = await signIn(logins.tenantAdmin);
    const op = await signIn(logins.operator);

    const offPage = (await admin.client.text('/admin/accounts')).body;
    expect(offPage).toContain(`action="/admin/accounts/${id}/facebook-posting"`);
    expect(offPage).toContain(`<input type="hidden" name="enabled" value="on"><button type="submit" data-facebook-posting="${id}"`);
    expect(offPage).toMatch(new RegExp(`data-facebook-posting="${id}"[^>]*>Facebook posting: Off</button>`));
    expect(offPage).not.toContain('Not in the Facebook pilot list');
    for (const who of [owner, op]) {
      const body = (await who.client.text('/admin/accounts')).body;
      expect(body).toContain(`<small data-facebook-posting="${id}">Facebook posting: Off</small>`);
      expect(body).not.toContain(`action="/admin/accounts/${id}/facebook-posting"`);
    }

    // Without the right CSRF token nothing changes.
    const forged = await toggle(admin, id, 'on', 'not-the-token');
    expect(forged.status).toBe(403);
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(false);
    // A tenant admin and an operator are refused even with their own valid token.
    for (const who of [owner, op]) {
      expect((await toggle(who, id, 'on')).status).toBe(403);
      expect(await facebookPostingOn(t.cloud.db, id)).toBe(false);
    }

    const on = await toggle(admin, id, 'on');
    expect(on.status).toBe(303);
    expect(on.location).toBe('/admin/accounts');
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(true);
    const onPage = (await admin.client.text('/admin/accounts')).body;
    expect(onPage).toContain(`<input type="hidden" name="enabled" value="off"><button type="submit" data-facebook-posting="${id}"`);
    expect(onPage).toMatch(new RegExp(`data-facebook-posting="${id}"[^>]*>Facebook posting: On</button>`));
    expect((await owner.client.text('/admin/accounts')).body).toContain(`<small data-facebook-posting="${id}">Facebook posting: On</small>`);

    expect((await toggle(admin, id, 'off')).status).toBe(303);
    expect(await facebookPostingOn(t.cloud.db, id)).toBe(false);
    expect((await auditsOf(id)).map((a) => a['action'])).toEqual(['FACEBOOK_POSTING_ENABLED', 'FACEBOOK_POSTING_DISABLED']);
  });
});
