import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Db } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { beginSend, claimJob, reapExpiredLeases, requestListingCreate } from '../src/cloud/services/jobs.js';
import { liveViewHub, TAKE_CONTROL_LIMITS } from '../src/cloud/services/live-view.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { createLogger } from '../src/shared/log.js';
import {
  ENROLLMENT_INPUT_RATE,
  LIVE_VIEW_CAPABILITY,
  liveViewStreamPath,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  TAKE_CONTROL_CAPABILITY,
} from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, SocketPeer, wsUrl, type DashboardSession } from './helpers/enrollment.js';

/*
 * D44 part 2 (liv-3): take control on the full live view, cloud side. An admin's hold keeps the cloud from handing the
 * account a job; it is refused while a job runs, ends on Give back, after the idle time or at the cap, is audited and
 * survives a restart. A stand-in worker plays the device stream; the viewer is a plain WebSocket with the staff cookie.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const INPUT_TYPES = ['mouse', 'wheel', 'key', 'text'];
const BOTH = [LIVE_VIEW_CAPABILITY, TAKE_CONTROL_CAPABILITY];

let staffCounter = 0;
async function newStaff(t: TestCloud, role: 'tenant_admin' | 'operator'): Promise<{ session: DashboardSession; principal: StaffPrincipal }> {
  const email = `tc${++staffCounter}@a.test`;
  const password = 'take-control-pass-1';
  const user = await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role, password });
  return { session: await dashboardSession(t.cloud, email, password), principal: principalForUser(user) };
}

type LiveViewOptions = { controlIdleSeconds?: number; controlMaxSeconds?: number };

async function startServer(t: TestCloud, lines: string[], liveView?: LiveViewOptions): Promise<CloudServer> {
  return startCloudServer({
    cloud: t.cloud,
    reaperIntervalMs: 0,
    enrollmentPingMs: 300,
    logger: createLogger({ svc: 'cloud' }, (line) => lines.push(line)),
    ...(liveView ? { liveView } : {}),
  });
}

function harness(liveView?: LiveViewOptions) {
  const h = {
    t: null as unknown as TestCloud,
    server: null as unknown as CloudServer,
    admin: null as unknown as DashboardSession,
    lines: [] as string[],
  };
  beforeAll(async () => {
    h.t = await openTestCloud();
    h.server = await startServer(h.t, h.lines, liveView);
    h.admin = await dashboardSession(h.t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });
  afterAll(async () => {
    await h.server?.close();
    await h.t?.close();
  });
  return h;
}

type H = ReturnType<typeof harness>;

async function heartbeat(h: H, token: string, accountId: string, capabilities: string[]): Promise<Json> {
  const res = await fetch(`${h.server.url}/v1/device/heartbeat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_version: 'test',
      protocol_version: PROTOCOL_VERSION,
      accounts: [{ account_id: accountId, session_state: 'LOGGED_IN', browser: 'RUNNING' }],
      capabilities,
    }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function box(h: H, capabilities = BOTH) {
  const { device, keys } = await pairTestDevice(h.t);
  const account = await addTestAccount(h.t, device);
  const accountId = String(account.account_id);
  const token = await deviceToken(h.t.cloud, device.deviceId, keys.privateKeyPem);
  await heartbeat(h, token, accountId, capabilities);
  return { device, accountId, token };
}

async function form(h: H, session: DashboardSession, path: string, fields: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${h.server.url}${path}`, {
    method: 'POST',
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: session.csrf, ...fields }).toString(),
  });
  return { status: res.status, body: await res.json() };
}

const requestView = (h: H, session: DashboardSession, accountId: string, quality: 'thumbnail' | 'full' = 'full') =>
  form(h, session, `/admin/browsers/${encodeURIComponent(accountId)}/live-view`, { quality });
const takeControl = (h: H, session: DashboardSession, accountId: string, viewId: string) =>
  form(h, session, `/admin/browsers/${encodeURIComponent(accountId)}/take-control`, { view_id: viewId });
const giveBack = (h: H, session: DashboardSession, accountId: string) => form(h, session, `/admin/browsers/${encodeURIComponent(accountId)}/give-back`);

const deviceHeaders = (token: string) => ({ authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) });

/** An open full view of the account: the viewer socket and the stand-in worker's stream, both connected. */
async function watch(h: H, session: DashboardSession, b: { accountId: string; token: string }, quality: 'thumbnail' | 'full' = 'full') {
  const { status, body } = await requestView(h, session, b.accountId, quality);
  expect(status).toBe(200);
  const url = wsUrl(h.server.url, `/admin/live-views/${body.view_id}/watch?ticket=${encodeURIComponent(body.ticket)}`);
  const viewer = await new SocketPeer(new WebSocket(url, { headers: { cookie: session.cookie } })).opened();
  const device = await new SocketPeer(new WebSocket(wsUrl(h.server.url, liveViewStreamPath(body.view_id)), { headers: deviceHeaders(b.token) })).opened();
  device.send({ type: 'ready', quality });
  await viewer.waitFor((m) => m.type === 'status' && m.code === 'WATCHING');
  return { viewId: String(body.view_id), viewer, device };
}

async function queueJob(h: H, accountId: string) {
  const vehicle = await addTestVehicle(h.t);
  const created = await requestListingCreate(h.t.cloud, h.t.admin, { accountId, vehicleId: vehicle.vehicle_id });
  expect(created.job.state).toBe('QUEUED');
  return String(created.job.job_id);
}

const holdRows = (db: Db, accountId: string): Promise<Json[]> =>
  db.query('SELECT * FROM account_control_holds WHERE account_id = $1 ORDER BY started_at', [accountId]);
const controlAudit = (db: Db, holdId: string): Promise<Json[]> =>
  db.query(
    "SELECT actor_type, actor_id, action, target, data FROM audit_events WHERE action LIKE 'TAKE_CONTROL_%' AND data->>'hold_id' = $1 ORDER BY at, action DESC",
    [holdId],
  );
const jobRow = (db: Db, jobId: string): Promise<Json> => db.one('SELECT job_id, state, attempt_no, updated_at FROM jobs WHERE job_id = $1', [jobId]);
const inputsAt = (peer: SocketPeer): Json[] => peer.messages.filter((m) => INPUT_TYPES.includes(m.type));
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

describe('take control (D44 part 2, liv-3)', () => {
  const h = harness();

  it('is refused while a job is CLAIMED or SENDING, and the page says it waits for the job', async () => {
    const b = await box(h);
    const jobId = await queueJob(h, b.accountId);
    const w = await watch(h, h.admin, b);
    const claimed = await claimJob(h.t.cloud, b.device);
    expect(claimed?.job_id).toBe(jobId);

    const whileClaimed = await takeControl(h, h.admin, b.accountId, w.viewId);
    expect(whileClaimed.status).toBe(409);
    expect(whileClaimed.body.error).toBe('TAKE_CONTROL_JOB_RUNNING');
    const page = await (await fetch(`${h.server.url}/admin/browsers/${b.accountId}`, { headers: { cookie: h.admin.cookie } })).text();
    expect(page).toContain('Take control: waits for the job to finish');
    expect(page).toMatch(/data-take-control disabled/);

    await beginSend(h.t.cloud, b.device, claimed!.job_id, claimed!.attempt_no);
    const whileSending = await takeControl(h, h.admin, b.accountId, w.viewId);
    expect(whileSending.status).toBe(409);
    expect(whileSending.body.error).toBe('TAKE_CONTROL_JOB_RUNNING');

    expect(await holdRows(h.t.cloud.db, b.accountId)).toEqual([]);
    expect(w.device.messages.some((m) => m.type === 'control')).toBe(false);
    expect(await jobRow(h.t.cloud.db, jobId)).toMatchObject({ state: 'SENDING', attempt_no: 1 });
    await w.viewer.close();
  });

  it('refuses operators on both routes and shows them no control', async () => {
    const b = await box(h);
    const operator = await newStaff(h.t, 'operator');
    const w = await watch(h, h.admin, b);
    const take = await takeControl(h, operator.session, b.accountId, w.viewId);
    expect(take.status).toBe(403);
    expect(take.body.error).toBe('TAKE_CONTROL_ADMINS_ONLY');
    const give = await giveBack(h, operator.session, b.accountId);
    expect(give.status).toBe(403);
    expect(give.body.error).toBe('TAKE_CONTROL_ADMINS_ONLY');
    const hub = liveViewHub(h.t.cloud)!;
    await expect(hub.takeControl(operator.principal, b.accountId, w.viewId)).rejects.toMatchObject({ status: 403 });
    const list = await (await fetch(`${h.server.url}/admin/browsers`, { headers: { cookie: operator.session.cookie } })).text();
    expect(list).not.toContain('data-take-control');
    expect(await holdRows(h.t.cloud.db, b.accountId)).toEqual([]);
    await w.viewer.close();
  });

  it('needs the admin\'s own open full view of that account, and a worker that can take control', async () => {
    const b = await box(h);
    const other = await box(h);
    const second = await newStaff(h.t, 'tenant_admin');
    const thumb = await watch(h, h.admin, b, 'thumbnail');
    expect((await takeControl(h, h.admin, b.accountId, thumb.viewId)).body.error).toBe('TAKE_CONTROL_NEEDS_FULL_VIEW');
    const full = await watch(h, h.admin, b);
    // Another admin cannot use this admin's view, and the view of another account does not count.
    expect((await takeControl(h, second.session, b.accountId, full.viewId)).body.error).toBe('TAKE_CONTROL_NEEDS_FULL_VIEW');
    expect((await takeControl(h, h.admin, other.accountId, full.viewId)).body.error).toBe('TAKE_CONTROL_NEEDS_FULL_VIEW');
    expect((await takeControl(h, h.admin, b.accountId, 'lv_doesnotexist')).status).toBe(409);
    expect((await takeControl(h, h.admin, b.accountId, 'not a view')).status).toBe(400);

    // A worker that only streams pictures (liv-1) is never given control, and its page has no button.
    const old = await box(h, [LIVE_VIEW_CAPABILITY]);
    const oldView = await watch(h, h.admin, old);
    const unsupported = await takeControl(h, h.admin, old.accountId, oldView.viewId);
    expect(unsupported.status).toBe(409);
    expect(unsupported.body.error).toBe('TAKE_CONTROL_UNSUPPORTED');
    const page = await (await fetch(`${h.server.url}/admin/browsers/${old.accountId}`, { headers: { cookie: h.admin.cookie } })).text();
    expect(page).not.toContain('data-take-control');
    for (const id of [b.accountId, other.accountId, old.accountId]) expect(await holdRows(h.t.cloud.db, id)).toEqual([]);
    for (const w of [thumb, full, oldView]) await w.viewer.close();
  });

  it('holds the account: no job is handed out, input is forwarded, Give back ends it and the job then runs once', async () => {
    const b = await box(h);
    const jobId = await queueJob(h, b.accountId);
    const w = await watch(h, h.admin, b);
    const page = await (await fetch(`${h.server.url}/admin/browsers/${b.accountId}`, { headers: { cookie: h.admin.cookie } })).text();
    expect(page).toContain(`data-control-account="${b.accountId}"`);
    expect(page).toContain('>Take control</button>');
    // The page script parses, and sends input only through its take-control wiring.
    const script = await (await fetch(`${h.server.url}/admin/assets/live-view.js`, { headers: { cookie: h.admin.cookie } })).text();
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain('/take-control');
    expect(script).toContain('"PageDown"');

    const taken = await takeControl(h, h.admin, b.accountId, w.viewId);
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ state: 'held', idle_seconds: TAKE_CONTROL_LIMITS.idleSeconds });
    expect(taken.body.hold_id).toMatch(/^hold_[0-9a-f]+$/);
    const holdId = String(taken.body.hold_id);
    const startedMs = Date.now();
    expect(Date.parse(taken.body.expires_at) - startedMs).toBeGreaterThan((TAKE_CONTROL_LIMITS.maxSeconds - 60) * 1000);
    expect(Date.parse(taken.body.expires_at) - startedMs).toBeLessThanOrEqual(TAKE_CONTROL_LIMITS.maxSeconds * 1000 + 5000);
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'ON');
    await w.device.waitFor((m) => m.type === 'control' && m.active === true);

    // The hold keeps the queued job where it is.
    expect(await claimJob(h.t.cloud, b.device)).toBeNull();
    expect(await jobRow(h.t.cloud.db, jobId)).toMatchObject({ state: 'QUEUED', attempt_no: 0 });

    // Exactly the sign-in viewer's input reaches the worker; anything else is dropped.
    w.viewer.send({ type: 'mouse', action: 'down', x: 0.25, y: 0.5, button: 'left', click_count: 1 });
    w.viewer.send({ type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120 });
    w.viewer.send({ type: 'key', key: 'Enter', modifiers: 0 });
    w.viewer.send({ type: 'text', text: 'hello' });
    w.viewer.send({ type: 'mouse', action: 'down', x: 4, y: 0.5 });
    w.viewer.send({ type: 'key', key: 'F12', modifiers: 0 });
    w.viewer.send({ type: 'text', text: 'line\nbreak' });
    w.viewer.send({ type: 'finish' });
    w.viewer.send({ type: 'navigate', url: 'https://example.com' });
    w.viewer.socket.send('not json');
    await w.device.waitFor((m) => m.type === 'text');
    await settle();
    expect(inputsAt(w.device)).toEqual([
      { type: 'mouse', action: 'down', x: 0.25, y: 0.5, button: 'left', click_count: 1 },
      { type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 120 },
      { type: 'key', key: 'Enter', modifiers: 0 },
      { type: 'text', text: 'hello' },
    ]);
    expect(w.device.messages.every((m) => ['viewer', 'quality', 'control', ...INPUT_TYPES].includes(m.type))).toBe(true);

    // What the worker says about control reaches the viewer.
    w.device.send({ type: 'control', active: true, blank: true });
    await w.viewer.waitFor((m) => m.type === 'control_browser' && m.active === true && m.blank === true);

    // Another admin sees the hold and cannot take it.
    const second = await newStaff(h.t, 'tenant_admin');
    const theirs = await watch(h, second.session, b);
    await theirs.viewer.waitFor((m) => m.type === 'control' && m.state === 'HELD_BY_OTHER');
    const refused = await takeControl(h, second.session, b.accountId, theirs.viewId);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('TAKE_CONTROL_HELD');
    theirs.viewer.send({ type: 'text', text: 'not mine' });
    await settle();
    expect(inputsAt(theirs.device)).toEqual([]);
    const secondPage = await (await fetch(`${h.server.url}/admin/browsers/${b.accountId}`, { headers: { cookie: second.session.cookie } })).text();
    expect(secondPage).toContain('Another admin has control of this browser.');

    // Give back: the hold ends, the worker is told, input stops, and the job is handed out as its first attempt.
    const given = await giveBack(h, h.admin, b.accountId);
    expect(given).toEqual({ status: 200, body: { state: 'released' } });
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'OFF' && m.reason === 'GIVE_BACK');
    await w.device.waitFor((m) => m.type === 'control' && m.active === false);
    const before = inputsAt(w.device).length;
    w.viewer.send({ type: 'text', text: 'after give back' });
    await settle();
    expect(inputsAt(w.device)).toHaveLength(before);
    expect(await giveBack(h, h.admin, b.accountId)).toEqual({ status: 200, body: { state: 'none' } });

    const envelope = await claimJob(h.t.cloud, b.device);
    expect(envelope?.job_id).toBe(jobId);
    expect(envelope?.attempt_no).toBe(1);

    const holds = await holdRows(h.t.cloud.db, b.accountId);
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ hold_id: holdId, staff_user_id: h.t.admin.userId, end_reason: 'GIVE_BACK', ended_by: h.t.admin.userId });
    const rows = await controlAudit(h.t.cloud.db, holdId);
    expect(rows.map((r) => r.action)).toEqual(['TAKE_CONTROL_STARTED', 'TAKE_CONTROL_ENDED']);
    for (const row of rows) {
      expect(row).toMatchObject({ actor_type: 'staff', actor_id: h.t.admin.userId, target: b.accountId });
      expect(row.data).toMatchObject({ hold_id: holdId, staff_user_id: h.t.admin.userId, account_id: b.accountId, device_id: b.device.deviceId, view_id: w.viewId });
    }
    expect(rows[0].data.idle_seconds).toBe(TAKE_CONTROL_LIMITS.idleSeconds);
    expect(rows[1].data).toMatchObject({ reason: 'GIVE_BACK', ended_by: h.t.admin.userId });
    expect(typeof rows[1].data.duration_s).toBe('number');

    // Input never reaches the log.
    expect(h.lines.join('\n')).not.toContain('hello');
    for (const v of [w, theirs]) await v.viewer.close();
  });

  it('forwards input within the sign-in viewer\'s limits (40 a second, burst 80)', async () => {
    expect(ENROLLMENT_INPUT_RATE).toEqual({ perSecond: 40, burst: 80 });
    const b = await box(h);
    const w = await watch(h, h.admin, b);
    expect((await takeControl(h, h.admin, b.accountId, w.viewId)).status).toBe(200);
    await w.device.waitFor((m) => m.type === 'control' && m.active === true);
    for (let i = 0; i < 200; i++) w.viewer.send({ type: 'mouse', action: 'move', x: (i % 100) / 100, y: 0.5, button: 'none', click_count: 0 });
    await w.device.waitFor((m) => m.type === 'mouse');
    await settle(300);
    const forwarded = inputsAt(w.device).length;
    expect(forwarded).toBeGreaterThanOrEqual(ENROLLMENT_INPUT_RATE.burst);
    expect(forwarded).toBeLessThan(100);
    expect((await giveBack(h, h.admin, b.accountId)).body.state).toBe('released');
    await w.viewer.close();
  });

  it('ends a hold idle for 10 minutes or past 30 minutes as the system, with the reason', async () => {
    const hub = liveViewHub(h.t.cloud)!;
    const b = await box(h);
    const jobId = await queueJob(h, b.accountId);
    const w = await watch(h, h.admin, b);
    const idle = await takeControl(h, h.admin, b.accountId, w.viewId);
    expect(idle.status).toBe(200);
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'ON');
    await h.t.cloud.db.query("UPDATE account_control_holds SET last_input_at = now() - interval '601 seconds' WHERE hold_id = $1", [idle.body.hold_id]);
    expect(await hub.activeHold(b.accountId)).toBeNull();
    expect(await hub.endLapsedHolds()).toBe(1);
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'OFF' && m.reason === 'IDLE');
    await w.device.waitFor((m) => m.type === 'control' && m.active === false);
    expect((await holdRows(h.t.cloud.db, b.accountId))[0]).toMatchObject({ end_reason: 'IDLE', ended_by: 'system' });
    const idleRows = await controlAudit(h.t.cloud.db, idle.body.hold_id);
    expect(idleRows.map((r) => r.action)).toEqual(['TAKE_CONTROL_STARTED', 'TAKE_CONTROL_ENDED']);
    expect(idleRows[1]).toMatchObject({ actor_type: 'system', target: b.accountId });
    expect(idleRows[1].data).toMatchObject({ reason: 'IDLE', ended_by: 'system', staff_user_id: h.t.admin.userId, hold_id: idle.body.hold_id });

    // A second hold, past its cap.
    const capped = await takeControl(h, h.admin, b.accountId, w.viewId);
    expect(capped.status).toBe(200);
    expect(capped.body.hold_id).not.toBe(idle.body.hold_id);
    await h.t.cloud.db.query("UPDATE account_control_holds SET expires_at = now() - interval '1 second' WHERE hold_id = $1", [capped.body.hold_id]);
    // Even before anything closes it, a lapsed hold no longer holds the account.
    const envelope = await claimJob(h.t.cloud, b.device);
    expect(envelope?.job_id).toBe(jobId);
    expect(envelope?.attempt_no).toBe(1);
    expect(await hub.endLapsedHolds()).toBe(1);
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'OFF' && m.reason === 'MAX_DURATION');
    expect((await holdRows(h.t.cloud.db, b.accountId))[1]).toMatchObject({ end_reason: 'MAX_DURATION', ended_by: 'system' });
    const capRows = await controlAudit(h.t.cloud.db, capped.body.hold_id);
    expect(capRows[1].data).toMatchObject({ reason: 'MAX_DURATION', ended_by: 'system' });
    expect(await hub.endLapsedHolds()).toBe(0);
    await w.viewer.close();
  });

  it('retries and resends nothing: an UNKNOWN job stays UNKNOWN through take control and Give back', async () => {
    const b = await box(h);
    const jobId = await queueJob(h, b.accountId);
    const claimed = await claimJob(h.t.cloud, b.device);
    await beginSend(h.t.cloud, b.device, claimed!.job_id, claimed!.attempt_no);
    await h.t.cloud.db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1", [jobId]);
    await reapExpiredLeases(h.t.cloud);
    const unknown = await jobRow(h.t.cloud.db, jobId);
    expect(unknown).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
    const jobsBefore = await h.t.cloud.db.query('SELECT job_id, state, attempt_no FROM jobs WHERE account_id = $1 ORDER BY job_id', [b.accountId]);

    const w = await watch(h, h.admin, b);
    expect((await takeControl(h, h.admin, b.accountId, w.viewId)).status).toBe(200);
    await w.device.waitFor((m) => m.type === 'control' && m.active === true);
    expect((await giveBack(h, h.admin, b.accountId)).body.state).toBe('released');
    await w.device.waitFor((m) => m.type === 'control' && m.active === false);

    expect(await jobRow(h.t.cloud.db, jobId)).toEqual(unknown);
    expect(await h.t.cloud.db.query('SELECT job_id, state, attempt_no FROM jobs WHERE account_id = $1 ORDER BY job_id', [b.accountId])).toEqual(jobsBefore);
    expect(await claimJob(h.t.cloud, b.device)).toBeNull();
    await w.viewer.close();
  });
});

describe('take control timers (short idle time and cap for the test)', () => {
  const idle = harness({ controlIdleSeconds: 1 });

  it('ends the hold after the idle time without input', async () => {
    const b = await box(idle);
    const w = await watch(idle, idle.admin, b);
    const taken = await takeControl(idle, idle.admin, b.accountId, w.viewId);
    expect(taken.body).toMatchObject({ state: 'held', idle_seconds: 1 });
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'OFF' && m.reason === 'IDLE', 6_000);
    await w.device.waitFor((m) => m.type === 'control' && m.active === false);
    const rows = await controlAudit(idle.t.cloud.db, taken.body.hold_id);
    expect(rows.map((r) => r.data.reason ?? null)).toEqual([null, 'IDLE']);
    await w.viewer.close();
  });
});

describe('take control 30 minute cap (short cap for the test)', () => {
  const capped = harness({ controlMaxSeconds: 2 });

  it('ends the hold at the cap even while input keeps coming', async () => {
    const b = await box(capped);
    const w = await watch(capped, capped.admin, b);
    const taken = await takeControl(capped, capped.admin, b.accountId, w.viewId);
    expect(taken.status).toBe(200);
    await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'ON');
    const typing = setInterval(() => w.viewer.send({ type: 'mouse', action: 'move', x: 0.5, y: 0.5, button: 'none', click_count: 0 }), 200);
    try {
      await w.viewer.waitFor((m) => m.type === 'control' && m.state === 'OFF' && m.reason === 'MAX_DURATION', 8_000);
    } finally {
      clearInterval(typing);
    }
    const rows = await controlAudit(capped.t.cloud.db, taken.body.hold_id);
    expect(rows[1].data).toMatchObject({ reason: 'MAX_DURATION', ended_by: 'system' });
    await w.viewer.close();
  });
});

describe('take control across a cloud restart', () => {
  let t: TestCloud;
  const lines: string[] = [];
  beforeAll(async () => {
    t = await openTestCloud();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('keeps the hold, and the account held, when the cloud restarts', async () => {
    const h = { t, server: await startServer(t, lines), admin: await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1'), lines } as H;
    const b = await box(h);
    const jobId = await queueJob(h, b.accountId);
    const w = await watch(h, h.admin, b);
    const taken = await takeControl(h, h.admin, b.accountId, w.viewId);
    expect(taken.status).toBe(200);
    await h.server.close();
    await w.viewer.closed;

    // No cloud running: the hold is in the database, and it still keeps the job.
    expect(await claimJob(t.cloud, b.device)).toBeNull();
    expect((await holdRows(t.cloud.db, b.accountId))[0]).toMatchObject({ hold_id: taken.body.hold_id, ended_at: null });

    h.server = await startServer(t, lines);
    try {
      const hub = liveViewHub(t.cloud)!;
      expect((await hub.activeHold(b.accountId))?.holdId).toBe(taken.body.hold_id);
      expect(await claimJob(t.cloud, b.device)).toBeNull();
      // The admin's reopened full view takes the hold over.
      const again = await watch(h, h.admin, b);
      await again.viewer.waitFor((m) => m.type === 'control' && m.state === 'ON');
      await again.device.waitFor((m) => m.type === 'control' && m.active === true);
      expect((await giveBack(h, h.admin, b.accountId)).body.state).toBe('released');
      const envelope = await claimJob(t.cloud, b.device);
      expect(envelope?.job_id).toBe(jobId);
      expect(envelope?.attempt_no).toBe(1);
      const rows = await controlAudit(t.cloud.db, taken.body.hold_id);
      expect(rows.map((r) => r.action)).toEqual(['TAKE_CONTROL_STARTED', 'TAKE_CONTROL_ENDED']);
      await again.viewer.close();
    } finally {
      await h.server.close();
    }
  });
});
