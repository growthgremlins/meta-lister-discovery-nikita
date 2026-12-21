import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, type DevicePrincipal } from '../src/cloud/context.js';
import { ONLINE_WITHIN_SECONDS } from '../src/cloud/dashboard/devices-page.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat, revokeDevice } from '../src/cloud/services/devices.js';
import {
  expireEnrollments,
  issueViewerTicket,
  SESSION_CHECK_ONLINE_WITHIN_SECONDS,
  signInStartRefusal,
  startEnrollment,
  startSessionCheck,
} from '../src/cloud/services/enrollment.js';
import {
  claimJob,
  inboxSchedulerPrincipal,
  listingPlannerPrincipal,
  requestListingCreate,
  systemRequestListingCreate,
  systemRequestScheduledInboxSync,
} from '../src/cloud/services/jobs.js';
import { setAccountEnabled } from '../src/cloud/services/onboarding.js';
import { createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { generateEd25519, type KeyPairPem } from '../src/shared/crypto.js';
import { HttpError } from '../src/shared/http.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, type EnrollmentRequest, type SessionState } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, openDevice } from './helpers/enrollment.js';

/*
 * Facebook sign-in and session check, cloud side (task sgn-1). SIMULATED: the "worker" here is a stand-in on the real
 * device stream that answers with a chosen session state. No browser, no Facebook page, nothing LIVE.
 */

const FB = 'https://www.facebook.com';
const HANDLE = 'jane.seller.42';

let t: TestCloud; // META_LISTER_FACEBOOK_SIGN_IN=enabled on this cloud
let off: TestCloud; // the setting absent, as on every cloud today
let server: CloudServer;
const tokens: Record<string, string> = {};
let outsiders = 0;

async function login(email: string, password: string): Promise<string> {
  const res = await fetch(`${server.url}/v1/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  return ((await res.json()) as { token: string }).token;
}

beforeAll(async () => {
  t = await openTestCloud({ facebookSignIn: true });
  off = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@a.test', role: 'tenant_admin', password: 'owner-pass-12' });
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'op@a.test', role: 'operator', password: 'operator-pass-1' });
  const other = await createTenant(t.cloud, 'Other Tenant');
  await createStaffUser(t.cloud, { tenantId: other.tenant_id, email: 'owner@other.test', role: 'tenant_admin', password: 'other-pass-123' });
  tokens['platform'] = await login('ops@dreidas.test', 'admin-pass-1');
  tokens['tenant'] = await login('owner@a.test', 'owner-pass-12');
  tokens['operator'] = await login('op@a.test', 'operator-pass-1');
  tokens['outsider'] = await login('owner@other.test', 'other-pass-123');
});

afterAll(async () => {
  await server?.close();
  await t?.close();
  await off?.close();
});

const beat = (cloud: TestCloud, device: DevicePrincipal) =>
  recordHeartbeat(cloud.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] });

const accountRow = async (cloud: TestCloud, id: string) => (await cloud.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [id]))!;
const sessionRow = async (id: string) => (await t.cloud.db.one('SELECT * FROM enrollment_sessions WHERE enrollment_id = $1', [id]))!;

/** A box that is online (it just sent a heartbeat), with one Facebook account on it. */
async function fbBox(cloud = t): Promise<{ device: DevicePrincipal; keys: KeyPairPem; accountId: string }> {
  const { device, keys } = await pairTestDevice(cloud);
  await beat(cloud, device);
  const account = await createAccount(cloud.cloud, cloud.admin, {
    deviceId: device.deviceId,
    displayName: 'Jane Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: FB,
    externalHandle: `https://www.facebook.com/${HANDLE}`,
  });
  return { device, keys, accountId: account['account_id'] };
}

/** The stand-in worker: picks the request up from its heartbeat, opens the stream and answers one check. */
async function answer(box: { device: DevicePrincipal; keys: KeyPairPem }, state: SessionState | null): Promise<EnrollmentRequest> {
  const [request] = (await beat(t, box.device)).enrollments;
  if (!request) throw new Error('no session check waiting for this box');
  const stream = await openDevice(server.url, request.enrollment_id, await deviceToken(t.cloud, box.device.deviceId, box.keys.privateKeyPem));
  try {
    stream.send({ type: 'check', trigger: 'finish', session_state: state });
    await stream.waitFor((m) => m['type'] === 'end', 10_000);
  } finally {
    await stream.close();
  }
  return request;
}

async function post(path: string, who: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const checkPath = (accountId: string) => `/v1/admin/accounts/${accountId}/session-check`;

/** Asks for a check over HTTP while the stand-in worker answers it. */
async function checkOverHttp(box: { device: DevicePrincipal; keys: KeyPairPem; accountId: string }, state: SessionState | null, who = 'tenant') {
  const asked = post(checkPath(box.accountId), who, { wait_seconds: 20 });
  await until(async () => (await t.cloud.db.one("SELECT 1 FROM enrollment_sessions WHERE account_id = $1 AND state = 'REQUESTED'", [box.accountId])) !== undefined);
  const request = await answer(box, state);
  return { ...(await asked), request };
}

async function until(condition: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('the cloud setting', () => {
  it('is off by default', () => {
    expect(defaultConfig(generateEd25519()).facebookSignIn).toBe(false);
  });

  it('when absent, Facebook accounts behave exactly as today: no sign-in, no session check, manual READY allowed', async () => {
    const box = await fbBox(off);
    await expect(startEnrollment(off.cloud, off.admin, box.accountId)).rejects.toMatchObject({ status: 409, code: 'EXTERNAL_GATE_NOT_PASSED' });
    await expect(startSessionCheck(off.cloud, off.admin, box.accountId)).rejects.toMatchObject({ status: 409, code: 'EXTERNAL_GATE_NOT_PASSED' });
    // Today's account rules for Facebook: any address, no handle needed, READY by hand (cloud.listing-planner relies on it).
    const { device } = await pairTestDevice(off);
    const loose = await createAccount(off.cloud, off.admin, { deviceId: device.deviceId, displayName: 'Loose', platform: 'facebook_marketplace' });
    expect(loose).toMatchObject({ platform_base_url: null, external_handle: null });
    expect(await setAccountReady(off.cloud, off.admin, loose['account_id'])).toMatchObject({ status: 'READY' });
    expect((await off.cloud.db.query("SELECT 1 FROM enrollment_sessions")).length).toBe(0);
  });
});

describe('Facebook account rules (setting on)', () => {
  it('accepts exactly https://www.facebook.com and stores the handle normalised; a full profile address is fine', async () => {
    const { device } = await pairTestDevice(t);
    const a = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'A',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com/',
      externalHandle: 'https://www.facebook.com/Jane.Seller.42/',
    });
    expect(a).toMatchObject({ platform_base_url: FB, external_handle: HANDLE, status: 'PENDING_ENROLLMENT' });
    const b = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'B',
      platform: 'facebook_marketplace',
      platformBaseUrl: FB,
      externalHandle: 'https://www.facebook.com/profile.php?id=100012345678901',
    });
    expect(b).toMatchObject({ external_handle: '100012345678901' });
  });

  it('refuses any other address with 400 before writing a row', async () => {
    const { device } = await pairTestDevice(t);
    for (const address of [null, 'http://www.facebook.com', 'https://facebook.com', 'https://m.facebook.com', 'https://www.facebook.com/marketplace',
      'https://www.facebook.com:443/x', 'https://www.facebook.com/?a=1', 'https://www.facebook.com.foreign.example', 'http://127.0.0.1:4100']) {
      const err = await createAccount(t.cloud, t.admin, {
        deviceId: device.deviceId,
        displayName: 'Refused address',
        platform: 'facebook_marketplace',
        platformBaseUrl: address,
        externalHandle: HANDLE,
      }).catch((e: unknown) => e);
      expect(err, String(address)).toBeInstanceOf(HttpError);
      expect(err, String(address)).toMatchObject({ status: 400, code: 'FACEBOOK_ADDRESS_NOT_ALLOWED' });
    }
    expect(await t.cloud.db.query("SELECT 1 FROM accounts WHERE display_name = 'Refused address'")).toEqual([]);
  });

  it('requires a handle it can compare, with 400', async () => {
    const { device } = await pairTestDevice(t);
    for (const handle of [null, '', 'me', 'abc', 'jane seller', 'https://www.facebook.com/', 'https://foreign.example/jane.seller.42', 'https://www.facebook.com/groups/1']) {
      await expect(
        createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'Refused handle', platform: 'facebook_marketplace', platformBaseUrl: FB, externalHandle: handle }),
        String(handle),
      ).rejects.toMatchObject({ status: 400, code: 'FACEBOOK_HANDLE_INVALID' });
    }
    expect(await t.cloud.db.query("SELECT 1 FROM accounts WHERE display_name = 'Refused handle'")).toEqual([]);
  });

  it('answers 400 over HTTP with the rule in the message', async () => {
    const { device } = await pairTestDevice(t);
    const r = await post('/v1/admin/accounts', 'tenant', {
      device_id: device.deviceId,
      display_name: 'Http',
      platform: 'facebook_marketplace',
      platform_base_url: 'https://m.facebook.com',
      external_handle: HANDLE,
    });
    expect(r).toMatchObject({ status: 400, body: { error: 'FACEBOOK_ADDRESS_NOT_ALLOWED' } });
    expect(String(r.body['message'])).toMatch(/exactly https:\/\/www\.facebook\.com/);
    const ok = await post('/v1/admin/accounts', 'tenant', {
      device_id: device.deviceId,
      display_name: 'Http',
      platform: 'facebook_marketplace',
      platform_base_url: FB,
      external_handle: `@${HANDLE}`,
    });
    expect(ok).toMatchObject({ status: 201, body: { platform_base_url: FB, external_handle: HANDLE } });
  });

  it('refuses a manual READY for Facebook (409 READY_NEEDS_SESSION_CHECK) and keeps it for testmarket', async () => {
    const box = await fbBox();
    await expect(setAccountReady(t.cloud, t.admin, box.accountId)).rejects.toMatchObject({ status: 409, code: 'READY_NEEDS_SESSION_CHECK' });
    expect(await post(`/v1/admin/accounts/${box.accountId}/ready`, 'tenant')).toMatchObject({ status: 409, body: { error: 'READY_NEEDS_SESSION_CHECK' } });
    expect((await accountRow(t, box.accountId))['status']).toBe('PENDING_ENROLLMENT');
    const tm = await addTestAccount(t, box.device); // createAccount + setAccountReady
    expect(tm['status']).toBe('READY');
  });
});

describe('POST /v1/admin/accounts/:id/session-check', () => {
  it('makes a new Facebook account READY on LOGGED_IN, keeps it READY on the next LOGGED_IN, and audits both', async () => {
    const box = await fbBox();
    const first = await checkOverHttp(box, 'LOGGED_IN');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ state: 'COMPLETED', reason: null, session_state: 'LOGGED_IN', account_status: 'READY' });
    expect(first.request).toMatchObject({ mode: 'session_check', idle_seconds: 60, max_seconds: 120, account: { expected_handle: HANDLE, platform_base_url: FB } });
    expect(first.request.profile_grant).toBeUndefined(); // a check never provisions a profile
    const second = await checkOverHttp(box, 'LOGGED_IN', 'platform');
    expect(second.body).toMatchObject({ state: 'COMPLETED', account_status: 'READY' });
    const audits = await t.cloud.db.query("SELECT action, data FROM audit_events WHERE target = $1 ORDER BY at", [first.body['enrollment_id']]);
    expect(audits.map((a) => a['action'])).toEqual(['SESSION_CHECK_REQUESTED', 'SESSION_CHECK_ACTIVE', 'SESSION_CHECK_COMPLETED']);
  });

  it.each<[SessionState | null, string]>([
    ['LOGGED_OUT', 'LOGGED_OUT'],
    ['CHALLENGED', 'CHALLENGED'],
    ['WRONG_ACCOUNT', 'WRONG_ACCOUNT'],
    [null, 'SESSION_CHECK_FAILED'],
  ])('takes a READY account out of READY when the check answers %s', async (state, accountReason) => {
    const box = await fbBox();
    await checkOverHttp(box, 'LOGGED_IN');
    expect((await accountRow(t, box.accountId))['status']).toBe('READY');
    const r = await checkOverHttp(box, state);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ state: 'FAILED', session_state: state, account_status: 'NEEDS_ATTENTION' });
    expect(await accountRow(t, box.accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: accountReason });
  });

  it('works for a testmarket account too, and keeps it READY', async () => {
    const { device, keys } = await pairTestDevice(t);
    await beat(t, device);
    const tm = await addTestAccount(t, device);
    const r = await checkOverHttp({ device, keys, accountId: tm['account_id'] }, 'LOGGED_IN');
    expect(r.body).toMatchObject({ state: 'COMPLETED', account_status: 'READY' });
    expect(r.request.mode).toBe('session_check');
  });

  it('answers 202 while the box has not answered yet, and a second ask returns the same check', async () => {
    const box = await fbBox();
    const r = await post(checkPath(box.accountId), 'tenant', { wait_seconds: 0 });
    expect(r).toMatchObject({ status: 202, body: { state: 'REQUESTED', session_state: null, account_status: 'ENROLLING' } });
    const again = await post(checkPath(box.accountId), 'tenant', { wait_seconds: 0 });
    expect(again.body['enrollment_id']).toBe(r.body['enrollment_id']);
    // A sign-in cannot start over an open check, and a check has no live screen.
    await expect(startEnrollment(t.cloud, t.admin, box.accountId)).rejects.toMatchObject({ status: 409, code: 'SESSION_CHECK_OPEN' });
    await expect(issueViewerTicket(t.cloud, t.admin, String(r.body['enrollment_id']))).rejects.toMatchObject({ status: 409, code: 'SESSION_CHECK_HAS_NO_VIEWER' });
    await answer(box, 'LOGGED_IN');
    expect((await sessionRow(String(r.body['enrollment_id'])))['state']).toBe('COMPLETED');
  });

  it('gives the account its status back when the box never picked the check up', async () => {
    const box = await fbBox();
    await checkOverHttp(box, 'LOGGED_IN');
    const { enrollment } = await startSessionCheck(t.cloud, t.admin, box.accountId);
    expect((await accountRow(t, box.accountId))['status']).toBe('ENROLLING'); // no jobs while the check is open
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [enrollment['enrollment_id']]);
    await expireEnrollments(t.cloud);
    expect(await sessionRow(enrollment['enrollment_id'])).toMatchObject({ state: 'EXPIRED', end_reason: 'DEVICE_DID_NOT_CONNECT' });
    expect((await accountRow(t, box.accountId))['status']).toBe('READY');
  });

  it('refuses while the box is offline, with a clear error', async () => {
    const box = await fbBox();
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '5 minutes' WHERE device_id = $1", [box.device.deviceId]);
    const r = await post(checkPath(box.accountId), 'tenant', {});
    expect(r).toMatchObject({ status: 409, body: { error: 'DEVICE_OFFLINE' } });
    expect(String(r.body['message'])).toMatch(/offline/i);
    await t.cloud.db.query('UPDATE devices SET last_seen_at = NULL WHERE device_id = $1', [box.device.deviceId]);
    expect(await post(checkPath(box.accountId), 'tenant', {})).toMatchObject({ status: 409, body: { error: 'DEVICE_OFFLINE' } });
    expect(await t.cloud.db.query('SELECT 1 FROM enrollment_sessions WHERE account_id = $1', [box.accountId])).toEqual([]);
  });

  it('returns the open check to a second ask even when the box has gone quiet since it was asked', async () => {
    const box = await fbBox();
    const first = await post(checkPath(box.accountId), 'tenant', { wait_seconds: 0 });
    expect(first).toMatchObject({ status: 202, body: { state: 'REQUESTED' } });
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '5 minutes' WHERE device_id = $1", [box.device.deviceId]);
    const again = await post(checkPath(box.accountId), 'tenant', { wait_seconds: 0 });
    expect(again).toMatchObject({ status: 202, body: { enrollment_id: first.body['enrollment_id'], state: 'REQUESTED' } });
    await expect(startSessionCheck(t.cloud, t.admin, box.accountId)).resolves.toMatchObject({
      created: false,
      enrollment: { enrollment_id: first.body['enrollment_id'] },
    });
    expect(await t.cloud.db.query('SELECT 1 FROM enrollment_sessions WHERE account_id = $1', [box.accountId])).toHaveLength(1);
    await answer(box, 'LOGGED_IN'); // the box comes back (its heartbeat) and answers
    expect((await sessionRow(String(first.body['enrollment_id'])))['state']).toBe('COMPLETED');
  });

  it('allows only signed-in admins of the tenant: 401 without a token, 403 for an operator, 404 for another tenant', async () => {
    const box = await fbBox();
    expect((await post(checkPath(box.accountId), '', {})).status).toBe(401);
    expect(await post(checkPath(box.accountId), 'operator', {})).toMatchObject({ status: 403, body: { error: 'ADMIN_ONLY' } });
    expect(await post(checkPath(box.accountId), 'outsider', {})).toMatchObject({ status: 404, body: { error: 'NOT_FOUND' } });
    expect(await post(checkPath('acc_doesnotexist'), 'tenant', {})).toMatchObject({ status: 404 });
    expect(await post(checkPath(box.accountId), 'tenant', { wait_seconds: 500 })).toMatchObject({ status: 400 });
    expect(await t.cloud.db.query('SELECT 1 FROM enrollment_sessions WHERE account_id = $1', [box.accountId])).toEqual([]);
  });

  it('keeps one open session per box', async () => {
    const box = await fbBox();
    const second = await createAccount(t.cloud, t.admin, {
      deviceId: box.device.deviceId,
      displayName: 'Second',
      platform: 'facebook_marketplace',
      platformBaseUrl: FB,
      externalHandle: 'someone.else.77',
    });
    await startEnrollment(t.cloud, t.admin, second['account_id']);
    expect(await post(checkPath(box.accountId), 'tenant', {})).toMatchObject({ status: 409, body: { error: 'DEVICE_BUSY_SIGNING_IN' } });
    await expect(startSessionCheck(t.cloud, t.admin, second['account_id'])).rejects.toMatchObject({ status: 409, code: 'ENROLLMENT_OPEN' });
  });

  it('a box that refuses the check (its own setting is off) takes the account out of READY', async () => {
    const box = await fbBox();
    await checkOverHttp(box, 'LOGGED_IN');
    await startSessionCheck(t.cloud, t.admin, box.accountId);
    const [request] = (await beat(t, box.device)).enrollments;
    const stream = await openDevice(server.url, request!.enrollment_id, await deviceToken(t.cloud, box.device.deviceId, box.keys.privateKeyPem));
    stream.send({ type: 'failed', reason: 'EXTERNAL_GATE_NOT_PASSED' });
    await stream.waitFor((m) => m['type'] === 'end', 10_000);
    await stream.close();
    expect(await sessionRow(request!.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'EXTERNAL_GATE_NOT_PASSED' });
    // The check did not run, so READY is not kept: someone should look (any result but LOGGED_IN leaves READY).
    expect((await accountRow(t, box.accountId))['status']).toBe('NEEDS_ATTENTION');
  });
});

describe('turning the cloud setting on later, on the same database', () => {
  /** Runs `step` as a cloud without the setting would (the config is read on every call), then turns it back on. */
  async function settingOff<T>(step: () => Promise<T>): Promise<T> {
    t.cloud.config.facebookSignIn = false;
    try {
      return await step();
    } finally {
      t.cloud.config.facebookSignIn = true;
    }
  }

  it('an account made READY by hand before keeps READY until a session check decides: LOGGED_IN keeps it, anything else takes it out', async () => {
    const box = await fbBox();
    expect(await settingOff(() => setAccountReady(t.cloud, t.admin, box.accountId))).toMatchObject({ status: 'READY' });
    // Turning the setting on changes no row by itself, and a READY Facebook account still gets no work (see the
    // platform gate below). From now on only a session check can make it READY again.
    expect((await accountRow(t, box.accountId))['status']).toBe('READY');
    await expect(setAccountReady(t.cloud, t.admin, box.accountId)).rejects.toMatchObject({ status: 409, code: 'READY_NEEDS_SESSION_CHECK' });
    expect((await checkOverHttp(box, 'LOGGED_IN')).body).toMatchObject({ state: 'COMPLETED', account_status: 'READY' });
    expect((await checkOverHttp(box, 'LOGGED_OUT')).body).toMatchObject({ state: 'FAILED', account_status: 'NEEDS_ATTENTION' });
    await expect(setAccountReady(t.cloud, t.admin, box.accountId)).rejects.toMatchObject({ status: 409, code: 'READY_NEEDS_SESSION_CHECK' });
  });

  it('an older account without a Facebook address or handle cannot be checked; staff disable it and add it again', async () => {
    const { device } = await pairTestDevice(t);
    await beat(t, device);
    const loose = await settingOff(async () => {
      const row = await createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'Older', platform: 'facebook_marketplace' });
      return setAccountReady(t.cloud, t.admin, row['account_id']);
    });
    expect(loose).toMatchObject({ status: 'READY', platform_base_url: null });
    await expect(startSessionCheck(t.cloud, t.admin, loose['account_id'])).rejects.toMatchObject({ status: 409, code: 'FACEBOOK_ADDRESS_NOT_ALLOWED' });
    expect(await setAccountEnabled(t.cloud, t.admin, loose['account_id'], false)).toMatchObject({ status: 'DISABLED' });
  });
});

describe('a worker from before session checks (it ignores mode and opens an ordinary sign-in)', () => {
  // SIMULATED: a stand-in sends what such a worker sends for a testmarket account whose profile exists: "ready", page
  // counts and pictures, then, after the request's own 60-second idle limit, a check with trigger "timeout". (For a
  // Facebook account such a worker refuses: see "a box that refuses the check" above.)
  it.each<[SessionState, string, string]>([
    ['LOGGED_IN', 'COMPLETED', 'READY'],
    ['LOGGED_OUT', 'EXPIRED', 'NEEDS_ATTENTION'],
  ])('ends on its idle check (%s gives %s and %s); nobody can watch or type into its screen', async (state, sessionState, accountStatus) => {
    const { device, keys } = await pairTestDevice(t);
    await beat(t, device);
    const tm = await addTestAccount(t, device);
    const asked = post(checkPath(tm['account_id']), 'tenant', { wait_seconds: 20 });
    await until(async () => (await t.cloud.db.one("SELECT 1 FROM enrollment_sessions WHERE account_id = $1 AND state = 'REQUESTED'", [tm['account_id']])) !== undefined);
    const [request] = (await beat(t, device)).enrollments;
    // What the old worker reads: its own idle limit ends the session within a minute, and it gets no profile grant.
    expect(request).toMatchObject({ mode: 'session_check', idle_seconds: 60, max_seconds: 120 });
    expect(request!.profile_grant).toBeUndefined();
    const stream = await openDevice(server.url, request!.enrollment_id, await deviceToken(t.cloud, device.deviceId, keys.privateKeyPem));
    try {
      stream.send({ type: 'ready' });
      stream.send({ type: 'page', loads: 1, blocked: 0 });
      stream.sendFrame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      await expect(issueViewerTicket(t.cloud, t.admin, request!.enrollment_id)).rejects.toMatchObject({ status: 409, code: 'SESSION_CHECK_HAS_NO_VIEWER' });
      stream.send({ type: 'check', trigger: 'timeout', session_state: state });
      await stream.waitFor((m) => m['type'] === 'end', 10_000);
    } finally {
      await stream.close();
    }
    expect((await asked).body).toMatchObject({ state: sessionState, session_state: state, account_status: accountStatus });
    // No viewer ticket was ever issued, so no picture reached anyone and no input could be sent.
    expect(await sessionRow(request!.enrollment_id)).toMatchObject({ viewer_ticket_hash: null, viewer_ticket_user_id: null });
  });
});

describe('module rules', () => {
  it('the enrollment service does not import a dashboard page (the dashboard imports the services) and uses the same online threshold', () => {
    const source = readFileSync(new URL('../src/cloud/services/enrollment.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from '\.\.\/dashboard\//);
    expect(SESSION_CHECK_ONLINE_WITHIN_SECONDS).toBe(ONLINE_WITHIN_SECONDS);
  });
});

describe('the platform gate stays shut (O01/O02)', () => {
  it('a READY Facebook account still gets no listing or inbox work', async () => {
    const box = await fbBox();
    await checkOverHttp(box, 'LOGGED_IN');
    expect((await accountRow(t, box.accountId))['status']).toBe('READY');
    const vehicle = await addTestVehicle(t);
    await expect(
      t.cloud.db.tx((tx) => systemRequestListingCreate(tx, listingPlannerPrincipal(t.tenantId, t.dealershipId), { accountId: box.accountId, vehicleId: vehicle['vehicle_id'] })),
    ).rejects.toMatchObject({ status: 409, code: 'PLATFORM_NOT_OPEN' });
    expect(
      await t.cloud.db.tx((tx) =>
        systemRequestScheduledInboxSync(tx, inboxSchedulerPrincipal(t.tenantId, t.dealershipId), {
          accountId: box.accountId,
          notRequestedSince: new Date(0).toISOString(),
          onlineWithinSeconds: 600,
        }),
      ),
    ).toEqual({ skipped: 'NOT_READY', created: false });
    expect(await t.cloud.db.query('SELECT 1 FROM jobs WHERE account_id = $1', [box.accountId])).toEqual([]);
  });
});

describe('one start rule for the dashboard pages and the service (sgn-3 dashboard)', () => {
  // SIMULATED: real cloud, real dashboard pages over HTTP, PGlite. No worker answers; nothing reaches Facebook.
  // One table drives both sides: what the enroll and accounts pages show, and what pressing Start (the service) does.
  // `page` is what the enroll page refuses up front (null = it offers Start). `service` is what startEnrollment says
  // when Start is pressed (null = a sign-in opened). A missing testmarket username, a box that is not working and a
  // busy account are found only by the press, as before, and come back as the page's notice.
  // `link` is whether the accounts page offers "Sign in this account".
  type Case = { name: string; on: boolean; make: () => Promise<string>; page: string | null; service: string | null; link: boolean };

  const ENROLL_TEXT: Readonly<Record<string, string>> = {
    ACCOUNT_DISABLED: 'This account is turned off, so it cannot be signed in.',
    EXTERNAL_GATE_NOT_PASSED: 'Remote sign-in is not available for this site yet.',
    ACCOUNT_ALREADY_SIGNED_IN: 'already signed in and working, so there is nothing to sign in.',
    ACCOUNT_HANDLE_MISSING: 'First add the username this salesperson uses on the site',
    DEVICE_NOT_ACTIVE: 'The dealership computer for this account is not connected to Meta Lister.',
    ACCOUNT_BUSY: 'Meta Lister is in the middle of a job for this account.',
    FACEBOOK_ADDRESS_NOT_ALLOWED: 'web address is not exactly https://www.facebook.com, so it cannot be signed in',
    FACEBOOK_HANDLE_INVALID: 'has no profile name or number Meta Lister can check (for example jane.doe.42), so it cannot be signed in',
  };
  const ONLY_TESTMARKET_TEXT = 'Only testmarket accounts can be used for now.';

  async function withSetting<T>(on: boolean, step: () => Promise<T>): Promise<T> {
    const before = t.cloud.config.facebookSignIn;
    t.cloud.config.facebookSignIn = on;
    try {
      return await step();
    } finally {
      t.cloud.config.facebookSignIn = before;
    }
  }

  async function freshBox(): Promise<DevicePrincipal> {
    const { device } = await pairTestDevice(t);
    await beat(t, device);
    return device;
  }

  /** A Facebook account made while the setting was off, so it may break the account rules (an older row). */
  async function olderFacebook(address: string | null, handle: string | null): Promise<string> {
    const device = await freshBox();
    const row = await withSetting(false, () =>
      createAccount(t.cloud, t.admin, {
        deviceId: device.deviceId,
        displayName: 'Older Seller',
        platform: 'facebook_marketplace',
        platformBaseUrl: address,
        externalHandle: handle,
      }),
    );
    return row['account_id'];
  }
  const goodFacebook = (): Promise<string> => olderFacebook(FB, HANDLE);
  const readyFacebook = async (): Promise<string> => {
    const id = await goodFacebook();
    await withSetting(false, () => setAccountReady(t.cloud, t.admin, id));
    return id;
  };
  const disabledFacebook = async (): Promise<string> => {
    const id = await goodFacebook();
    await setAccountEnabled(t.cloud, t.admin, id, false);
    return id;
  };
  const revokedFacebook = async (): Promise<string> => {
    const id = await goodFacebook();
    await revokeDevice(t.cloud, t.admin, (await accountRow(t, id))['device_id']);
    return id;
  };
  const signedOutTestmarket = async (): Promise<string> => {
    const row = await addTestAccount(t, await freshBox());
    await pauseAccount(t.cloud.db, row['account_id'], 'LOGGED_OUT');
    return row['account_id'];
  };
  const namelessTestmarket = async (): Promise<string> => {
    const device = await freshBox();
    const row = await createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'No Name', platform: 'testmarket', platformBaseUrl: 'http://127.0.0.1:1' });
    return row['account_id'];
  };
  const readyTestmarket = async (): Promise<string> => (await addTestAccount(t, await freshBox()))['account_id'];
  const disabledTestmarket = async (): Promise<string> => {
    const id = await readyTestmarket();
    await setAccountEnabled(t.cloud, t.admin, id, false);
    return id;
  };
  const revokedTestmarket = async (): Promise<string> => {
    const id = await readyTestmarket();
    await revokeDevice(t.cloud, t.admin, (await accountRow(t, id))['device_id']);
    return id;
  };
  const busyTestmarket = async (): Promise<string> => {
    const device = await freshBox();
    const row = await addTestAccount(t, device);
    const vehicle = await addTestVehicle(t);
    await requestListingCreate(t.cloud, t.admin, { accountId: row['account_id'], vehicleId: vehicle['vehicle_id'] });
    expect(await claimJob(t.cloud, device)).not.toBeNull();
    await pauseAccount(t.cloud.db, row['account_id'], 'LOGGED_OUT');
    return row['account_id'];
  };

  const GATE = 'EXTERNAL_GATE_NOT_PASSED';
  const CASES: Case[] = [
    // Setting off: exactly today.
    { name: 'off: Facebook account that passes the rules', on: false, make: goodFacebook, page: GATE, service: GATE, link: false },
    { name: 'off: Facebook account with no address', on: false, make: () => olderFacebook(null, HANDLE), page: GATE, service: GATE, link: false },
    { name: 'off: Facebook READY', on: false, make: readyFacebook, page: GATE, service: GATE, link: false },
    { name: 'off: Facebook DISABLED', on: false, make: disabledFacebook, page: 'ACCOUNT_DISABLED', service: 'ACCOUNT_DISABLED', link: false },
    { name: 'off: testmarket signed out', on: false, make: signedOutTestmarket, page: null, service: null, link: true },
    { name: 'off: testmarket READY', on: false, make: readyTestmarket, page: 'ACCOUNT_ALREADY_SIGNED_IN', service: 'ACCOUNT_ALREADY_SIGNED_IN', link: true },
    { name: 'off: testmarket DISABLED', on: false, make: disabledTestmarket, page: 'ACCOUNT_DISABLED', service: 'ACCOUNT_DISABLED', link: true },
    { name: 'off: testmarket without a username', on: false, make: namelessTestmarket, page: null, service: 'ACCOUNT_HANDLE_MISSING', link: true },
    { name: 'off: testmarket on a box that is not working', on: false, make: revokedTestmarket, page: null, service: 'DEVICE_NOT_ACTIVE', link: true },
    { name: 'off: testmarket with a job running', on: false, make: busyTestmarket, page: null, service: 'ACCOUNT_BUSY', link: true },
    // Setting on.
    { name: 'on: Facebook account that passes the rules', on: true, make: goodFacebook, page: null, service: null, link: true },
    { name: 'on: Facebook account with no address', on: true, make: () => olderFacebook(null, HANDLE), page: 'FACEBOOK_ADDRESS_NOT_ALLOWED', service: 'FACEBOOK_ADDRESS_NOT_ALLOWED', link: false },
    { name: 'on: Facebook account with another address', on: true, make: () => olderFacebook('https://m.facebook.com', HANDLE), page: 'FACEBOOK_ADDRESS_NOT_ALLOWED', service: 'FACEBOOK_ADDRESS_NOT_ALLOWED', link: false },
    { name: 'on: Facebook account without a handle', on: true, make: () => olderFacebook(FB, null), page: 'FACEBOOK_HANDLE_INVALID', service: 'FACEBOOK_HANDLE_INVALID', link: false },
    { name: 'on: Facebook account with a page name as handle', on: true, make: () => olderFacebook(FB, 'login'), page: 'FACEBOOK_HANDLE_INVALID', service: 'FACEBOOK_HANDLE_INVALID', link: false },
    { name: 'on: Facebook READY (owner decision 3)', on: true, make: readyFacebook, page: 'ACCOUNT_ALREADY_SIGNED_IN', service: 'ACCOUNT_ALREADY_SIGNED_IN', link: true },
    { name: 'on: Facebook DISABLED', on: true, make: disabledFacebook, page: 'ACCOUNT_DISABLED', service: 'ACCOUNT_DISABLED', link: true },
    { name: 'on: Facebook on a box that is not working', on: true, make: revokedFacebook, page: null, service: 'DEVICE_NOT_ACTIVE', link: true },
    { name: 'on: testmarket signed out', on: true, make: signedOutTestmarket, page: null, service: null, link: true },
    { name: 'on: testmarket READY', on: true, make: readyTestmarket, page: 'ACCOUNT_ALREADY_SIGNED_IN', service: 'ACCOUNT_ALREADY_SIGNED_IN', link: true },
    { name: 'on: testmarket without a username', on: true, make: namelessTestmarket, page: null, service: 'ACCOUNT_HANDLE_MISSING', link: true },
    { name: 'on: testmarket with a job running', on: true, make: busyTestmarket, page: null, service: 'ACCOUNT_BUSY', link: true },
  ];

  /** The accounts page row of one account (its id is shown under the name). */
  function accountsRow(html: string, accountId: string): string {
    const row = html.split('<tr>').find((r) => r.includes(`<small>${accountId}</small>`));
    if (!row) throw new Error(`no accounts page row for ${accountId}`);
    return row;
  }

  it.each(CASES)('$name: the pages and the service agree', async (c) => {
    const staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
    const get = async (path: string) => (await fetch(server.url + path, { headers: { cookie: staff.cookie }, redirect: 'manual' })).text();
    const accountId = await c.make();
    await withSetting(c.on, async () => {
      const account = await accountRow(t, accountId);
      // The exported rule, called as the pages call it (no press-time facts).
      expect(signInStartRefusal(account, { facebookSignIn: c.on })?.code ?? null).toBe(c.page);

      // Accounts page.
      const row = accountsRow(await get('/admin/accounts'), accountId);
      const enrollLink = `<a href="/admin/accounts/${accountId}/enroll">Sign in this account</a>`;
      expect(row.includes(enrollLink)).toBe(c.link);
      if (!c.link) {
        const pathRefusal = c.page === 'ACCOUNT_DISABLED' ? GATE : c.page; // the accounts page shows only the site's own reason
        expect(row).toContain(pathRefusal === GATE ? ONLY_TESTMARKET_TEXT : ENROLL_TEXT[pathRefusal!]);
      }
      if (c.on && account['platform'] === 'facebook_marketplace') expect(row).not.toContain(ONLY_TESTMARKET_TEXT);
      // The inbox check stays testmarket only (the Facebook inbox is inb-1, not wired).
      expect(row.includes(`/admin/accounts/${accountId}/sync-inbox`)).toBe(account['platform'] === 'testmarket');

      // Enroll page, before the press.
      const before = await get(`/admin/accounts/${accountId}/enroll`);
      if (c.page === null) {
        expect(before).toContain('data-testid="enroll-start"');
        expect(before).not.toContain('data-testid="enroll-unavailable"');
      } else {
        expect(before).not.toContain('data-testid="enroll-start"');
        expect(before).toContain(ENROLL_TEXT[c.page]);
      }

      // The press: the service decides, and the page shows its answer in the same words.
      const pressed = await fetch(`${server.url}/admin/accounts/${accountId}/enroll`, {
        method: 'POST',
        redirect: 'manual',
        headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: staff.csrf }).toString(),
      });
      expect(pressed.status).toBe(303);
      const location = pressed.headers.get('location')!;
      const opened = await t.cloud.db.query("SELECT 1 FROM enrollment_sessions WHERE account_id = $1 AND state = 'REQUESTED'", [accountId]);
      if (c.service === null) {
        expect(location).toBe(`/admin/accounts/${accountId}/enroll`);
        expect(opened.length).toBe(1);
        expect((await accountRow(t, accountId))['status']).toBe('ENROLLING');
      } else {
        expect(location).toBe(`/admin/accounts/${accountId}/enroll?notice=${c.service}`);
        expect(opened).toEqual([]);
        const after = await get(location);
        expect(after).toContain(ENROLL_TEXT[c.service]);
        expect(after).not.toContain(c.service);
      }
      // Agreement: a page refusal is exactly the service's refusal; a Start offered is refused only by press-time facts.
      if (c.page !== null) expect(c.service).toBe(c.page);
      else expect([null, 'ACCOUNT_HANDLE_MISSING', 'DEVICE_NOT_ACTIVE', 'ACCOUNT_BUSY']).toContain(c.service);
    });
  });
});
