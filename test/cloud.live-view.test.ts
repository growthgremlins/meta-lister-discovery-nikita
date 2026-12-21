import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Db } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { LIVE_VIEW_LIMITS } from '../src/cloud/services/live-view.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { createLogger } from '../src/shared/log.js';
import { LIVE_VIEW_CAPABILITY, LIVE_VIEW_MAX_SECONDS, LIVE_VIEW_SCREEN_CAPABILITY, liveViewStreamPath, PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, handshakeStatus, SocketPeer, wsUrl, type DashboardSession } from './helpers/enrollment.js';

/*
 * D44 cloud side (liv-2): the Browsers page, the live-view relay and its audit. A stand-in worker plays the device
 * stream (liv-1's protocol); the dashboard viewer is a plain WebSocket with the staff cookie and a single-use ticket.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const SECRET_PIXELS = 'SECRETPIXELS-not-for-logs';
const jpeg = (size = 64): Buffer => {
  const body = Buffer.alloc(Math.max(size, 40), 0x20);
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]).copy(body, 0);
  Buffer.from(SECRET_PIXELS).copy(body, 4);
  return body;
};

let staffCounter = 0;
async function newStaff(t: TestCloud, role: 'tenant_admin' | 'operator'): Promise<{ session: DashboardSession; principal: StaffPrincipal }> {
  const email = `liv${++staffCounter}@a.test`;
  const password = 'live-view-pass-1';
  const user = await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role, password });
  return { session: await dashboardSession(t.cloud, email, password), principal: principalForUser(user) };
}

function harness(liveView?: { maxSeconds?: number }) {
  const h = {
    t: null as unknown as TestCloud,
    server: null as unknown as CloudServer,
    admin: null as unknown as DashboardSession,
    lines: [] as string[],
  };
  beforeAll(async () => {
    h.t = await openTestCloud();
    h.server = await startCloudServer({
      cloud: h.t.cloud,
      reaperIntervalMs: 0,
      enrollmentPingMs: 300,
      logger: createLogger({ svc: 'cloud' }, (line) => h.lines.push(line)),
      ...(liveView ? { liveView } : {}),
    });
    h.admin = await dashboardSession(h.t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });
  afterAll(async () => {
    await h.server?.close();
    await h.t?.close();
  });
  return h;
}

type H = ReturnType<typeof harness>;

async function heartbeat(h: H, token: string, accountId: string, browser: 'RUNNING' | 'STOPPED', capable: boolean, screen = false): Promise<Json> {
  const res = await fetch(`${h.server.url}/v1/device/heartbeat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_version: 'test',
      protocol_version: PROTOCOL_VERSION,
      accounts: [{ account_id: accountId, session_state: 'LOGGED_IN', browser }],
      ...(capable ? { capabilities: [LIVE_VIEW_CAPABILITY, ...(screen ? [LIVE_VIEW_SCREEN_CAPABILITY] : [])] } : {}),
    }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function box(h: H, opts: { browser?: 'RUNNING' | 'STOPPED'; capable?: boolean; screen?: boolean } = {}) {
  const { device, keys } = await pairTestDevice(h.t);
  const account = await addTestAccount(h.t, device);
  const accountId = String(account.account_id);
  const token = await deviceToken(h.t.cloud, device.deviceId, keys.privateKeyPem);
  const beat = (browser = opts.browser ?? 'RUNNING') => heartbeat(h, token, accountId, browser, opts.capable ?? true, opts.screen ?? false);
  await beat();
  return { device, accountId, token, beat };
}

async function requestView(h: H, session: DashboardSession, accountId: string, quality: 'thumbnail' | 'full' = 'thumbnail'): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${h.server.url}/admin/browsers/${encodeURIComponent(accountId)}/live-view`, {
    method: 'POST',
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: session.csrf, quality }).toString(),
  });
  return { status: res.status, body: await res.json() };
}

const watchUrl = (h: H, viewId: string, ticket: string) => wsUrl(h.server.url, `/admin/live-views/${viewId}/watch?ticket=${encodeURIComponent(ticket)}`);
const openWatcher = (h: H, session: DashboardSession, viewId: string, ticket: string) =>
  new SocketPeer(new WebSocket(watchUrl(h, viewId, ticket), { headers: { cookie: session.cookie } })).opened();
const deviceHeaders = (token: string) => ({ authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) });
const openStream = (h: H, token: string, viewId: string) =>
  new SocketPeer(new WebSocket(wsUrl(h.server.url, liveViewStreamPath(viewId)), { headers: deviceHeaders(token) })).opened();

async function auditRows(db: Db, viewId: string): Promise<Json[]> {
  return db.query("SELECT actor_type, actor_id, action, target, data FROM audit_events WHERE data->>'view_id' = $1 ORDER BY at, action DESC", [viewId]);
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const listed = (beat: Json, viewId: string) => ((beat.live_views ?? []) as Json[]).find((v) => v.view_id === viewId);

describe('live view relay and Browsers page (D44, liv-2)', () => {
  const h = harness();

  it('relays a full view to an admin, audits start and end, and writes nothing per frame', async () => {
    const b = await box(h);
    const { status, body } = await requestView(h, h.admin, b.accountId, 'full');
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: 'ready', quality: 'full' });
    expect(body.view_id).toMatch(/^lv_[A-Za-z0-9]+$/);
    // The worker is only asked once a viewer is really there.
    expect(listed(await b.beat(), body.view_id)).toBeUndefined();

    const viewer = await openWatcher(h, h.admin, body.view_id, body.ticket);
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'WAITING_FOR_BROWSER');
    expect(listed(await b.beat(), body.view_id)).toEqual({
      view_id: body.view_id,
      account_id: b.accountId,
      quality: 'full',
      live_view_version: 1,
      max_seconds: LIVE_VIEW_MAX_SECONDS,
    });

    const device = await openStream(h, b.token, body.view_id);
    device.send({ type: 'ready', quality: 'full' });
    await device.waitFor((m) => m.type === 'viewer' && m.connected === true);
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'WATCHING');

    // Nothing touches the database while pictures pass through.
    const db = h.t.cloud.db as Db & Record<string, unknown>;
    let calls = 0;
    const original = { query: db.query, one: db.one, exec: db.exec, tx: db.tx };
    for (const name of Object.keys(original) as (keyof typeof original)[]) {
      const fn = original[name] as (...args: unknown[]) => unknown;
      (db as Record<string, unknown>)[name] = (...args: unknown[]) => {
        calls++;
        return fn.apply(db, args);
      };
    }
    try {
      for (let i = 0; i < 20; i++) device.sendFrame(jpeg());
      device.sendFrame(Buffer.from('not a picture'));
      await viewer.waitForFrames(20);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      Object.assign(db, original);
    }
    expect(calls).toBe(0);
    expect(viewer.frames).toHaveLength(20);

    // Input of any kind from the viewer goes nowhere.
    viewer.send({ type: 'mouse', action: 'down', x: 0.5, y: 0.5, button: 'left', click_count: 1 });
    viewer.send({ type: 'text', text: 'hello' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await viewer.close();
    await device.waitFor((m) => m.type === 'viewer' && m.connected === false);
    await device.closed;
    expect(device.messages.map((m) => m.type).every((type) => ['viewer', 'quality', 'end'].includes(type))).toBe(true);

    const rows = await until(() => auditRows(h.t.cloud.db, body.view_id), (r) => r.some((x) => x.action === 'LIVE_VIEW_ENDED'));
    expect(rows.map((r) => r.action)).toEqual(['LIVE_VIEW_STARTED', 'LIVE_VIEW_ENDED']);
    for (const row of rows) {
      expect(row).toMatchObject({ actor_type: 'staff', actor_id: h.t.admin.userId, target: b.accountId });
      expect(row.data).toMatchObject({ view_id: body.view_id, staff_user_id: h.t.admin.userId, account_id: b.accountId, device_id: b.device.deviceId, quality: 'full' });
    }
    expect(rows[1].data.reason).toBe('VIEWER_LEFT');
    expect(typeof rows[1].data.duration_s).toBe('number');
    expect(rows[1].data.duration_s).toBeGreaterThanOrEqual(0);
    // Exactly two rows for the whole view, however many pictures went through.
    expect(await auditRows(h.t.cloud.db, body.view_id)).toHaveLength(2);
    expect(listed(await b.beat(), body.view_id)).toBeUndefined();

    // Pictures never reach the log.
    const log = h.lines.join('\n');
    expect(log).not.toContain(SECRET_PIXELS);
    expect(log).not.toContain(jpeg().toString('base64').slice(0, 24));
    expect(log).not.toContain(body.ticket);
  });

  it('uses a ticket once, only for the staff member it was issued to', async () => {
    const b = await box(h);
    const other = await newStaff(h.t, 'tenant_admin');
    const first = await requestView(h, h.admin, b.accountId);
    expect(first.status).toBe(200);
    // Someone else's ticket is refused, and it does not burn the ticket.
    expect(await handshakeStatus(watchUrl(h, first.body.view_id, first.body.ticket), { headers: { cookie: other.session.cookie } })).toBe(401);
    expect(await handshakeStatus(watchUrl(h, first.body.view_id, 'wrong-ticket'), { headers: { cookie: h.admin.cookie } })).toBe(401);
    expect(await handshakeStatus(watchUrl(h, first.body.view_id, first.body.ticket))).toBe(401); // no session cookie
    const viewer = await openWatcher(h, h.admin, first.body.view_id, first.body.ticket);
    // Used once: a second connection with the same ticket is refused.
    expect(await handshakeStatus(watchUrl(h, first.body.view_id, first.body.ticket), { headers: { cookie: h.admin.cookie } })).toBe(401);
    await viewer.close();
    // A view that ended cannot be reopened with its ticket either.
    expect(await handshakeStatus(watchUrl(h, first.body.view_id, first.body.ticket), { headers: { cookie: h.admin.cookie } })).toBe(401);
  });

  it('refuses operators every picture, and shows them the page without any', async () => {
    const b = await box(h);
    const operator = await newStaff(h.t, 'operator');
    const refused = await requestView(h, operator.session, b.accountId);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('LIVE_VIEW_ADMINS_ONLY');
    // An admin's ticket in an operator's browser does not open the picture either.
    const issued = await requestView(h, h.admin, b.accountId);
    expect(await handshakeStatus(watchUrl(h, issued.body.view_id, issued.body.ticket), { headers: { cookie: operator.session.cookie } })).toBe(403);

    const page = await fetch(`${h.server.url}/admin/browsers`, { headers: { cookie: operator.session.cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Sam Seller');
    expect(html).toContain('Live pictures are for admins only');
    expect(html).not.toContain('data-live-account');
    const full = await fetch(`${h.server.url}/admin/browsers/${b.accountId}`, { headers: { cookie: operator.session.cookie } });
    expect(full.status).toBe(403);
  });

  it('shows admins a live tile per running browser and "browser closed" for a stopped one, never a launch', async () => {
    const running = await box(h);
    const stopped = await box(h, { browser: 'STOPPED' });
    const page = await fetch(`${h.server.url}/admin/browsers`, { headers: { cookie: h.admin.cookie } });
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await page.text();
    expect(html).toContain(`data-live-account="${running.accountId}"`);
    expect(html).not.toContain(`data-live-account="${stopped.accountId}"`);
    expect(html).toMatch(new RegExp(`data-account-row="${stopped.accountId}"[\\s\\S]*?Browser closed`));
    expect(html).toContain('href="/admin/browsers"'); // in the nav

    // The cloud answers "closed" itself for a stopped browser: no view, nothing asked of the worker.
    const closed = await requestView(h, h.admin, stopped.accountId);
    expect(closed).toEqual({ status: 200, body: { state: 'closed' } });
    expect((await stopped.beat()).live_views).toBeUndefined();

    const full = await fetch(`${h.server.url}/admin/browsers/${running.accountId}`, { headers: { cookie: h.admin.cookie } });
    expect(full.status).toBe(200);
    expect(await full.text()).toContain(`data-live-account="${running.accountId}" data-quality="full"`);
  });

  it('ends the view as "browser closed" when the worker finds the browser stopped', async () => {
    const b = await box(h);
    const { body } = await requestView(h, h.admin, b.accountId);
    const viewer = await openWatcher(h, h.admin, body.view_id, body.ticket);
    const device = await openStream(h, b.token, body.view_id);
    device.send({ type: 'stopped' });
    await viewer.waitFor((m) => m.type === 'ended' && m.reason === 'BROWSER_CLOSED');
    await viewer.closed;
    const rows = await until(() => auditRows(h.t.cloud.db, body.view_id), (r) => r.some((x) => x.action === 'LIVE_VIEW_ENDED'));
    expect(rows.find((r) => r.action === 'LIVE_VIEW_ENDED').data.reason).toBe('BROWSER_CLOSED');
  });

  it('asks a box that can show the whole screen for it on a full view only; other boxes get the page as before', async () => {
    const admin = (await newStaff(h.t, 'tenant_admin')).session;
    const opened = async (b: Awaited<ReturnType<typeof box>>, quality: 'thumbnail' | 'full') => {
      const { body } = await requestView(h, admin, b.accountId, quality);
      const viewer = await openWatcher(h, admin, body.view_id, body.ticket);
      const entry = listed(await b.beat(), body.view_id);
      await viewer.close();
      return entry;
    };
    const able = await box(h, { screen: true });
    expect((await opened(able, 'full'))?.surface).toBe('screen');
    const small = await opened(able, 'thumbnail');
    expect(small).toBeDefined();
    expect(small?.surface).toBeUndefined();
    const page = await fetch(`${h.server.url}/admin/browsers/${encodeURIComponent(able.accountId)}`, { headers: { cookie: admin.cookie } });
    expect(await page.text()).toContain('data-testid="whole-screen-note"');
    const older = await box(h);
    const plain = await opened(older, 'full');
    expect(plain).toBeDefined();
    expect(plain?.surface).toBeUndefined();
  });

  it('answers "unsupported" for a worker without the live view capability', async () => {
    const b = await box(h, { capable: false });
    expect(await requestView(h, h.admin, b.accountId)).toEqual({ status: 200, body: { state: 'unsupported' } });
  });

  it('lets only the box of the account open the device stream', async () => {
    const b = await box(h);
    const stranger = await box(h);
    const { body } = await requestView(h, h.admin, b.accountId);
    const viewer = await openWatcher(h, h.admin, body.view_id, body.ticket);
    const url = wsUrl(h.server.url, liveViewStreamPath(body.view_id));
    expect(await handshakeStatus(url, { headers: deviceHeaders(stranger.token) })).toBe(404);
    expect(await handshakeStatus(url, { headers: { authorization: `Bearer ${b.token}` } })).toBe(426);
    expect(await handshakeStatus(url, { headers: deviceHeaders('not-a-token') })).toBe(401);
    await viewer.close();
  });

  it('enforces the per-box and per-user limits', async () => {
    expect(LIVE_VIEW_LIMITS).toMatchObject({ boxThumbnails: 8, boxFull: 2, userFull: 2 });
    const a = await newStaff(h.t, 'tenant_admin');
    const c = await newStaff(h.t, 'tenant_admin');
    const box1 = await box(h);
    for (let i = 0; i < LIVE_VIEW_LIMITS.boxThumbnails; i++) expect((await requestView(h, a.session, box1.accountId)).status).toBe(200);
    const overThumbs = await requestView(h, c.session, box1.accountId);
    expect(overThumbs.status).toBe(429);
    expect(overThumbs.body.error).toBe('LIVE_VIEW_BOX_LIMIT');

    const box2 = await box(h);
    const box3 = await box(h);
    expect((await requestView(h, a.session, box2.accountId, 'full')).status).toBe(200);
    expect((await requestView(h, c.session, box2.accountId, 'full')).status).toBe(200);
    const overBoxFull = await requestView(h, a.session, box2.accountId, 'full');
    expect(overBoxFull.status).toBe(429);
    expect(overBoxFull.body.error).toBe('LIVE_VIEW_BOX_LIMIT');
    const second = await requestView(h, a.session, box3.accountId, 'full');
    expect(second.status).toBe(200);
    const box4 = await box(h);
    const overUser = await requestView(h, a.session, box4.accountId, 'full');
    expect(overUser.status).toBe(429);
    expect(overUser.body.error).toBe('LIVE_VIEW_USER_LIMIT');

    // A view that ends frees its place at once.
    const viewer = await openWatcher(h, a.session, second.body.view_id, second.body.ticket);
    await viewer.close();
    await until(() => requestView(h, a.session, box4.accountId, 'full'), (r) => r.status === 200);
  });

  it('drops pictures over the bandwidth cap instead of queueing them', async () => {
    const b = await box(h);
    const { body } = await requestView(h, h.admin, b.accountId, 'thumbnail');
    const viewer = await openWatcher(h, h.admin, body.view_id, body.ticket);
    const device = await openStream(h, b.token, body.view_id);
    device.send({ type: 'ready', quality: 'thumbnail' });
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'WATCHING');
    const big = jpeg(Math.ceil(LIVE_VIEW_LIMITS.bandwidth.thumbnail.burstBytes / 2) + 1);
    for (let i = 0; i < 10; i++) device.sendFrame(big);
    await viewer.waitForFrames(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(viewer.frames.length).toBeGreaterThanOrEqual(1);
    expect(viewer.frames.length).toBeLessThan(10);
    await viewer.close();
  });
});

describe('live view 30 minute cap (short cap for the test)', () => {
  const h = harness({ maxSeconds: 1 });

  it('ends the view at the cap and records why', async () => {
    const b = await box(h);
    const { body } = await requestView(h, h.admin, b.accountId, 'full');
    const viewer = await openWatcher(h, h.admin, body.view_id, body.ticket);
    expect(listed(await b.beat(), body.view_id).max_seconds).toBe(1);
    const device = await openStream(h, b.token, body.view_id);
    device.send({ type: 'ready', quality: 'full' });
    await viewer.waitFor((m) => m.type === 'ended' && m.reason === 'MAX_DURATION', 5_000);
    await device.waitFor((m) => m.type === 'end');
    const rows = await until(() => auditRows(h.t.cloud.db, body.view_id), (r) => r.some((x) => x.action === 'LIVE_VIEW_ENDED'));
    expect(rows.find((r) => r.action === 'LIVE_VIEW_ENDED').data.reason).toBe('MAX_DURATION');
  });
});

describe('live view through the public listener (acc-1)', () => {
  let t: TestCloud;
  let server: CloudServer;
  beforeAll(async () => {
    t = await openTestCloud({ staffTwoFactor: 'required' });
    server = await startCloudServer({
      cloud: t.cloud,
      reaperIntervalMs: 0,
      logger: createLogger({ svc: 'cloud' }, () => undefined),
      publicListener: { host: '127.0.0.1', port: 0 },
    });
  });
  afterAll(async () => {
    await server?.close();
    await t?.close();
  });

  it('passes the viewer socket to the relay there and refuses the device stream', async () => {
    const base = wsUrl(server.publicUrl!, '');
    // Reaches the live-view relay (no session: 401), not the listener's 404 for paths it does not serve.
    expect(await handshakeStatus(`${base}/admin/live-views/lv_abc123/watch?ticket=x`)).toBe(401);
    // The device side never goes through the public listener.
    expect(await handshakeStatus(`${base}${liveViewStreamPath('lv_abc123')}`, { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } })).toBe(404);
  });
});
