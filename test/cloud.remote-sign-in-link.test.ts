import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { esc } from '../src/cloud/dashboard/layout.js';
import { DASHBOARD_COOKIE } from '../src/cloud/dashboard/session.js';
import { SIGNED_IN_SCREEN } from '../src/cloud/dashboard/words.js';
import { MIGRATIONS } from '../src/cloud/db/migrate.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { pauseAccount } from '../src/cloud/services/accounts.js';
import { cancelEnrollment, issueViewerTicket, startEnrollment } from '../src/cloud/services/enrollment.js';
import { OPEN_PLATFORMS } from '../src/cloud/services/jobs.js';
import {
  createSignInLink,
  LINK_MINUTES_DEFAULT,
  LINK_MINUTES_MAX,
  linkMinutesProblem,
  remoteSignInFor,
  remoteSignInOriginProblem,
  remoteSignInSettings,
} from '../src/cloud/services/sign-in-links.js';
import { createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { createLogger, silentLogger } from '../src/shared/log.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, handshakeStatus, openDevice, openViewer, SocketPeer, wsUrl, type DashboardSession } from './helpers/enrollment.js';
import { scanForSecrets } from './helpers/secret-scan.js';

// Task sgn-2: the one-time remote sign-in link. Every result here is TESTMARKET / SIMULATED: a stand-in worker on a
// local socket, no browser, no real site. Nothing contacts facebook.com or any Meta host.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** The public origin the salesperson opens. The tests send it as the Origin header themselves. */
const ORIGIN = 'https://signin.example.test';
const AUTHORIZED = 'Pilot Dealer, dealer principal (phone call 2026-11-15)';
const TYPED = 'typed-secret-remote-9';

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: Json;
}

/** A plain HTTP call that can set any header (fetch would refuse to set Origin by hand in some runtimes). */
function call(base: string, method: string, pathname: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(base + pathname, { method, headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: Json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const accountRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [id]))!;
const sessionRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM enrollment_sessions WHERE enrollment_id = $1', [id]))!;
const linkRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM sign_in_links WHERE link_id = $1', [id]))!;

let outsiders = 0;
async function otherTenantAdmin(t: TestCloud): Promise<{ principal: StaffPrincipal; email: string; password: string }> {
  const n = ++outsiders;
  const tenant = await createTenant(t.cloud, `Other Tenant ${n}`);
  const email = `outsider${n}@other.test`;
  const password = 'outsider-pass-1';
  const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email, role: 'tenant_admin', password });
  return { principal: principalForUser(user), email, password };
}

/**
 * Lets one test hold a staff viewer after the relay's first link check and before its socket attaches, so the race
 * with a link page is not left to chance. Every other test passes straight through to the real function.
 */
const staffTicketGate = vi.hoisted(() => ({ hold: null as Promise<void> | null, reached: null as (() => void) | null }));
vi.mock('../src/cloud/services/enrollment.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/cloud/services/enrollment.js')>();
  return {
    ...real,
    redeemViewerTicket: async (...args: Parameters<typeof real.redeemViewerTicket>) => {
      const hold = staffTicketGate.hold;
      if (hold) {
        staffTicketGate.reached?.();
        await hold;
      }
      return real.redeemViewerTicket(...args);
    },
  };
});

const STAFF_SCRIPT_PATH = '/admin/assets/enrollment-viewer.js';
const STAFF_ENDED = 'This sign-in has ended. Reload the page to see what happened.';

interface FakeElement {
  textContent: string;
  disabled: boolean;
  style: Record<string, string>;
  width: number;
  height: number;
  attributes: Record<string, string>;
  /** Pictures drawn on this canvas, and wipes of it (#493). */
  drawn: number;
  cleared: number;
  addEventListener(type: string, fn: unknown): void;
  getAttribute(name: string): string | null;
  getContext(): { drawImage(): void; clearRect(): void };
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  focus(): void;
  hidden?: boolean;
}

interface FakeSocket {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

/**
 * Runs a viewer page's script, as served, against stand-in page parts. Timers are collected, not run, so a test sees
 * every wait the script asks for and runs the next try itself. Sockets are stand-ins too; fetch is the test's own.
 */
function runViewerScript(
  script: string,
  opts: { fetch: (url: string, init: Json) => Promise<Response>; attributes?: Record<string, string>; hash?: string },
) {
  const elements = new Map<string, FakeElement>();
  const element = (id: string): FakeElement => {
    let found = elements.get(id);
    if (!found) {
      found = {
        textContent: '',
        disabled: false,
        style: {},
        width: 1280,
        height: 900,
        attributes: id === 'enroll' ? (opts.attributes ?? {}) : {},
        drawn: 0,
        cleared: 0,
        addEventListener: () => undefined,
        getAttribute(name) {
          return this.attributes[name] ?? null;
        },
        getContext() {
          const canvas = this as FakeElement;
          return { drawImage: () => void canvas.drawn++, clearRect: () => void canvas.cleared++ };
        },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 900 }),
        focus: () => undefined,
      };
      elements.set(id, found);
    }
    return found;
  };
  const timers: { delay: number; run: () => void }[] = [];
  const sockets: FakeSocket[] = [];
  class StandInSocket implements FakeSocket {
    readyState = 0;
    binaryType = '';
    onopen: (() => void) | null = null;
    onclose: ((event: { code: number }) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(readonly url: string) {
      sockets.push(this);
    }
    send(): void {}
    close(): void {}
  }
  const store = new Map<string, string>();
  // sgn-6: localStorage is for the standing invite's binding only; every touch is counted so a test can see none.
  const localStore = new Map<string, string>();
  let localTouches = 0;
  const page = {
    document: { getElementById: (id: string) => element(id), addEventListener: () => undefined, activeElement: null },
    window: { addEventListener: () => undefined },
    location: { protocol: 'http:', host: 'cloud.test', hash: opts.hash ?? '', pathname: '/remote-sign-in/' },
    history: { replaceState: () => undefined },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
    localStorage: {
      getItem: (k: string) => (localTouches++, localStore.get(k) ?? null),
      setItem: (k: string, v: string) => (localTouches++, localStore.set(k, v)),
      removeItem: (k: string) => (localTouches++, localStore.delete(k)),
    },
    setTimeout: (run: () => void, delay: number) => timers.push({ delay, run }),
  };
  const names = ['document', 'window', 'location', 'history', 'sessionStorage', 'localStorage', 'fetch', 'WebSocket', 'setTimeout', 'clearTimeout', 'createImageBitmap'];
  new Function(...names, script)(
    page.document,
    page.window,
    page.location,
    page.history,
    page.sessionStorage,
    page.localStorage,
    opts.fetch,
    StandInSocket,
    page.setTimeout,
    () => undefined,
    async () => ({ width: 1, height: 1, close: () => undefined }),
  );
  return { element, timers, sockets, store, localStore, localTouches: () => localTouches };
}

/** Waits (in real time) until the check holds. */
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * #493, on a viewer page's stand-in parts (prefix "enroll" for staff, "link" for the link page): the worker's hidden
 * screen wipes the last picture and puts the cover in the picture's place, pictures that still arrive are not drawn,
 * "I'm signed in" stays, and the extension buttons wait. Shown again, it is the picture as before. A new connection
 * starts shown: the cloud tells it at once when the screen is still hidden.
 */
async function expectCoverWhileHidden(page: ReturnType<typeof runViewerScript>, prefix: 'enroll' | 'link'): Promise<void> {
  await until(() => page.sockets.length === 1);
  const socket = page.sockets[0]!;
  socket.onopen!();
  const say = (message: Json) => socket.onmessage!({ data: JSON.stringify(message) });
  const picture = () => socket.onmessage!({ data: { size: 3 } }); // anything but text is a picture
  const canvas = page.element(`${prefix}-screen`);
  const cover = page.element(`${prefix}-cover`);
  const extension = page.element(`${prefix}-extension`);
  say({ type: 'status', code: 'BROWSER_READY', extension_activation: true });
  expect(extension.hidden).toBe(false);
  picture();
  await until(() => canvas.drawn === 1);
  expect(cover.hidden).not.toBe(false);

  picture(); // still being read when the screen is hidden: never drawn
  say({ type: 'screen', shown: false });
  expect(canvas.hidden).toBe(true);
  expect(cover.hidden).toBe(false);
  expect(canvas.cleared).toBe(1); // the last picture is wiped, not just covered
  expect(extension.hidden).toBe(true);
  expect(page.element(`${prefix}-finish`).disabled).toBe(false); // "I'm signed in" stays
  picture();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(canvas.drawn).toBe(1);

  say({ type: 'status', code: 'NOT_SIGNED_IN_YET', session_state: 'WRONG_ACCOUNT' });
  say({ type: 'screen', shown: true });
  expect(canvas.hidden).toBe(false);
  expect(cover.hidden).toBe(true);
  expect(extension.hidden).toBe(false);
  picture();
  await until(() => canvas.drawn === 2);

  say({ type: 'screen', shown: false });
  socket.onclose!({ code: 1006 });
  page.timers.at(-1)!.run();
  await until(() => page.sockets.length === 2);
  page.sockets[1]!.onopen!();
  expect(canvas.hidden).toBe(false);
  expect(cover.hidden).toBe(true);
}

/** The staff page's fetch, sent to the real cloud with the staff cookie. */
const staffFetch = (base: string, session: DashboardSession) => (url: string, init: Json) =>
  fetch(base + url, { method: init.method, headers: { ...init.headers, cookie: session.cookie }, body: init.body });

describe('remote sign-in settings', () => {
  it('accepts only an https origin with no path, query or user name', () => {
    expect(remoteSignInOriginProblem('https://name.example.ts.net')).toBeNull();
    expect(remoteSignInOriginProblem('https://name.example.ts.net/')).toBeNull();
    expect(remoteSignInOriginProblem('https://name.example.ts.net:8443')).toBeNull();
    expect(remoteSignInOriginProblem('http://name.example.ts.net')).toMatch(/https/);
    expect(remoteSignInOriginProblem('http://127.0.0.1:9000')).toMatch(/https/);
    expect(remoteSignInOriginProblem('https://name.example.ts.net/remote-sign-in/')).toMatch(/no path/);
    expect(remoteSignInOriginProblem('https://name.example.ts.net/?a=1')).toMatch(/query/);
    expect(remoteSignInOriginProblem('https://name.example.ts.net/#x')).toMatch(/fragment/);
    expect(remoteSignInOriginProblem('https://user:pw@name.example.ts.net')).toMatch(/user name/);
    expect(remoteSignInOriginProblem('not a url')).toMatch(/https/);
    // Plain http only to loopback, and only when a test asks for it.
    expect(remoteSignInOriginProblem('http://127.0.0.1:9000', { allowLoopbackHttp: true })).toBeNull();
    expect(remoteSignInOriginProblem('http://name.example.ts.net', { allowLoopbackHttp: true })).toMatch(/https/);
  });

  it('accepts a link lifetime of 1 to 60 minutes, 30 by default', () => {
    expect(LINK_MINUTES_DEFAULT).toBe(30);
    expect(LINK_MINUTES_MAX).toBe(60);
    for (const ok of ['1', '30', '60']) expect(linkMinutesProblem(ok)).toBeNull();
    for (const bad of ['0', '61', '-5', '1.5', 'abc', '030', '']) expect(linkMinutesProblem(bad), bad).toMatch(/1 to 60/);
    expect(remoteSignInSettings({ origin: `${ORIGIN}/` })).toEqual({ origin: ORIGIN, linkMinutes: 30, inviteDays: 7 });
    expect(() => remoteSignInSettings({ origin: ORIGIN, linkMinutes: 61 })).toThrow(/1 to 60/);
    expect(() => remoteSignInSettings({ origin: 'http://signin.example.test' })).toThrow(/https/);
  });

  it('stops startCloudServer on a bad origin before it serves anything', async () => {
    const t = await openTestCloud();
    try {
      await expect(startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, remoteSignIn: { origin: 'http://x.example.test' } })).rejects.toThrow(
        /https/,
      );
      expect(remoteSignInFor(t.cloud)).toBeUndefined();
    } finally {
      await t.close();
    }
  });

  it('registers migration 0017 and leaves listing and inbox closed (sign-in only)', () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(ids.indexOf('0017_sign_in_links')).toBe(ids.indexOf('0016_alert_state') + 1);
    expect([...OPEN_PLATFORMS]).toEqual(['testmarket']);
  });
});

describe('remote sign-in links: setting absent', () => {
  let t: TestCloud;
  let server: CloudServer;
  let staff: DashboardSession;

  beforeAll(async () => {
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });

  afterAll(async () => {
    await server.close();
    await t.close();
  });

  it('answers 404 for everything under /remote-sign-in/ and for the link routes', async () => {
    expect(remoteSignInFor(t.cloud)).toBeUndefined();
    for (const p of ['/remote-sign-in', '/remote-sign-in/', '/remote-sign-in/anything']) {
      const res = await call(server.url, 'GET', p);
      expect(res.status, p).toBe(404);
      expect(res.json).toMatchObject({ error: 'NOT_FOUND' });
    }
    const redeem = await call(server.url, 'POST', '/remote-sign-in/redeem', {
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(43) }),
    });
    expect(redeem.status).toBe(404);
    expect(await handshakeStatus(wsUrl(server.url, '/remote-sign-in/ws?ticket=abc'), { origin: ORIGIN })).toBe(404);

    const { token } = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!;
    const json = await call(server.url, 'POST', '/v1/admin/accounts/acc_x/remote-sign-in-links', {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ authorized_by: AUTHORIZED }),
    });
    expect(json.status).toBe(404);
    const form = await call(server.url, 'POST', '/admin/accounts/acc_x/remote-sign-in-link', {
      headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: staff.csrf, authorized_by: AUTHORIZED }).toString(),
    });
    expect(form.status).toBe(404);
  });

  it('leaves the accounts page as it was, even for an account that is signing in', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
    await startEnrollment(t.cloud, t.admin, account.account_id);
    const page = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(page.status).toBe(200);
    expect(page.text.toLowerCase()).not.toContain('remote sign-in');
    expect(page.text).not.toContain('remote-sign-in');
    expect(page.text).not.toContain('Turn off the link');
    const enroll = await call(server.url, 'GET', `/admin/accounts/${account.account_id}/enroll`, { headers: { cookie: staff.cookie } });
    expect(enroll.status).toBe(200);
    expect(enroll.text.toLowerCase()).not.toContain('remote');
  });

  /** A sign-in that staff have started, each on its own new box; the staff page script, as served, running on it. */
  async function staffPage(opts: { cancelled?: boolean } = {}) {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
    const id = (await startEnrollment(t.cloud, t.admin, account.account_id)).enrollment.enrollment_id as string;
    if (opts.cancelled) await cancelEnrollment(t.cloud, t.admin, id);
    const script = (await call(server.url, 'GET', STAFF_SCRIPT_PATH)).text;
    const attributes = { 'data-enrollment-id': id, 'data-csrf': staff.csrf };
    return { id, ...runViewerScript(script, { fetch: staffFetch(server.url, staff), attributes }) };
  }

  it('covers the staff page\'s picture while the worker hides the screen, and keeps "I\'m signed in" (#493)', async () => {
    await expectCoverWhileHidden(await staffPage(), 'enroll');
  });

  it('keeps the staff page as it was when a ticket is refused: it stops with "ended", no waiting and no link words', async () => {
    const page = await staffPage({ cancelled: true });
    const refused = await call(server.url, 'POST', `/admin/enrollments/${page.id}/ticket`, {
      headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: staff.csrf }).toString(),
    });
    expect({ status: refused.status, error: refused.json?.error }).toEqual({ status: 409, error: 'ENROLLMENT_OVER' }); // a 409 too
    await until(() => page.element('enroll-status').textContent !== '');
    await new Promise((resolve) => setTimeout(resolve, 100)); // the answer is read in full before the page decides
    expect(page.element('enroll-status').textContent).toBe(STAFF_ENDED);
    expect(page.element('enroll-finish').disabled).toBe(true);
    expect(page.timers).toEqual([]);
    expect(page.sockets).toEqual([]);
  });

  it('keeps the staff page reconnecting as it was: every 2 seconds, and "open in another window" leaves Finish alone', async () => {
    const page = await staffPage();
    const delays: number[] = [];
    for (let round = 1; round <= 4; round++) {
      await until(() => page.sockets.length === round);
      if (round === 2) page.sockets[1]!.onopen?.();
      page.sockets[round - 1]!.onclose!({ code: 1006 });
      expect(page.element('enroll-status').textContent).toBe('Connection lost. Trying again...');
      const timer = page.timers.at(-1)!;
      delays.push(timer.delay);
      timer.run();
    }
    expect(delays).toEqual([2000, 2000, 2000, 2000]);
    await until(() => page.sockets.length === 5);
    const waits = page.timers.length;
    page.sockets[4]!.onclose!({ code: 4001 });
    expect(page.element('enroll-status').textContent).toBe('This sign-in is now open in another window.');
    expect(page.element('enroll-finish').disabled).toBe(false);
    expect(page.timers.length).toBe(waits); // and it does not try again
    page.sockets[4]!.onclose!({ code: 1006 });
    expect(page.timers.length).toBe(waits);
  });
});

describe('remote sign-in links: setting on', () => {
  let t: TestCloud;
  let server: CloudServer;
  let staff: DashboardSession;
  let bearer: string;
  const logLines: string[] = [];
  /** Every secret the tests saw: none may appear in a log line or a table. */
  const secrets: string[] = [TYPED];

  beforeAll(async () => {
    t = await openTestCloud();
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
    bearer = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
    secrets.push(staff.sessionToken, bearer);
  });

  afterAll(async () => {
    await t.close();
  });

  const startServer = (reaperIntervalMs: number) =>
    startCloudServer({
      cloud: t.cloud,
      reaperIntervalMs,
      enrollmentPingMs: 300,
      logger: createLogger({ svc: 'cloud' }, (line) => logLines.push(line)),
      remoteSignIn: { origin: ORIGIN },
    });

  // A fresh server for each test: the redeem limit (about 10 a minute, also for everyone together) is per process.
  beforeEach(async () => {
    server = await startServer(200);
  });

  afterEach(async () => {
    await server.close();
  });

  const redeem = async (body: Json, opts: { origin?: string | null; xff?: string; type?: string } = {}): Promise<Reply> => {
    const headers: Record<string, string> = { 'content-type': opts.type ?? 'application/json' };
    if (opts.origin !== null) headers['origin'] = opts.origin ?? ORIGIN;
    if (opts.xff) headers['x-forwarded-for'] = opts.xff;
    const res = await call(server.url, 'POST', '/remote-sign-in/redeem', { headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
    if (res.json?.ticket) secrets.push(res.json.ticket);
    if (res.json?.binding) secrets.push(res.json.binding);
    return res;
  };

  const linkSocket = (ticket: string, origin: string | undefined = ORIGIN, extra = ''): Promise<SocketPeer> =>
    new SocketPeer(new WebSocket(wsUrl(server.url, `/remote-sign-in/ws?ticket=${encodeURIComponent(ticket)}${extra}`), origin ? { origin } : {})).opened();

  const dashPost = (p: string, fields: Record<string, string>, session: DashboardSession = staff) =>
    call(server.url, 'POST', p, {
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: session.csrf, ...fields }).toString(),
    });

  const jsonPost = (p: string, token: string | null, body: Json = {}) =>
    call(server.url, 'POST', p, {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  /** A signed-out account on its own new box, without a sign-in yet. */
  async function signedOut() {
    const { device, keys } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
    return { device, keys, accountId: account.account_id as string };
  }

  /** An open sign-in with a stand-in worker connected and ready. */
  async function openSignIn() {
    const { device, keys, accountId } = await signedOut();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    const id = enrollment.enrollment_id as string;
    const token = await deviceToken(t.cloud, device.deviceId, keys.privateKeyPem);
    const worker = await openDevice(server.url, id, token);
    worker.send({ type: 'ready' });
    await worker.waitFor((m) => m.type === 'viewer');
    return { accountId, id, worker, deviceToken: token };
  }

  async function makeLink(accountId: string, by: StaffPrincipal = t.admin) {
    const created = await createSignInLink(t.cloud, by, accountId, AUTHORIZED);
    const token = created.url.split('#')[1]!;
    secrets.push(token);
    return { ...created, token };
  }

  /** Link made, redeemed once, and its page connected and watching. */
  async function linkViewing() {
    const s = await openSignIn();
    const link = await makeLink(s.accountId);
    const first = await redeem({ token: link.token });
    expect(first.status).toBe(200);
    const mark = s.worker.messages.length;
    const viewer = await linkSocket(first.json.ticket);
    await s.worker.waitFor((m) => m.type === 'viewer' && m.connected === true, 5_000, mark);
    return { ...s, link, binding: first.json.binding as string, viewer };
  }

  it('makes a link only while the account is signing in, and only for an admin with an authorized-by note', async () => {
    const { accountId } = await signedOut();
    const path0 = `/v1/admin/accounts/${accountId}/remote-sign-in-links`;
    expect((await jsonPost(path0, null, { authorized_by: AUTHORIZED })).status).toBe(401);
    expect((await jsonPost(path0, bearer, { authorized_by: AUTHORIZED })).json).toMatchObject({ error: 'SIGN_IN_NOT_OPEN' }); // signed out, no sign-in yet

    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    expect((await jsonPost(path0, bearer, {})).status).toBe(400);
    expect((await jsonPost(path0, bearer, { authorized_by: '   ' })).json).toMatchObject({ error: 'LINK_AUTHORIZED_BY_REQUIRED' });
    expect((await jsonPost(path0, bearer, { authorized_by: 'x'.repeat(301) })).status).toBe(400);

    const operatorUser = await createStaffUser(t.cloud, { tenantId: t.tenantId, email: `op${Date.now()}@dreidas.test`, role: 'operator', password: 'operator-pass-1' });
    const operatorToken = (await staffLogin(t.cloud, operatorUser.email, 'operator-pass-1'))!.token;
    secrets.push(operatorToken);
    expect((await jsonPost(path0, operatorToken, { authorized_by: AUTHORIZED })).status).toBe(403);

    const made = await jsonPost(path0, bearer, { authorized_by: AUTHORIZED });
    expect(made.status).toBe(201);
    expect(Object.keys(made.json).sort()).toEqual(['account_id', 'enrollment_id', 'expires_at', 'link_id', 'url']);
    expect(made.json.enrollment_id).toBe(enrollment.enrollment_id);
    const match = /^https:\/\/signin\.example\.test\/remote-sign-in\/#([A-Za-z0-9_-]{43})$/.exec(made.json.url);
    expect(match).not.toBeNull();
    const token = match![1]!;
    secrets.push(token);
    const minutes = (Date.parse(made.json.expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30.1);

    const row = await linkRow(t, made.json.link_id);
    expect(row).toMatchObject({ tenant_id: t.tenantId, account_id: accountId, enrollment_id: enrollment.enrollment_id, token_hash: sha256Hex(token), authorized_by: AUTHORIZED });
    expect(row['dealership_id']).toBeTruthy();
    const audits = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'REMOTE_SIGN_IN_LINK_CREATED' AND target = $1", [made.json.link_id]);
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).toContain(AUTHORIZED);
    expect(JSON.stringify(audits[0])).not.toContain(token);

    // A READY account, and a sign-in that was cancelled, get the same refusal.
    const ready = await addTestAccount(t, (await pairTestDevice(t)).device);
    expect((await jsonPost(`/v1/admin/accounts/${ready.account_id}/remote-sign-in-links`, bearer, { authorized_by: AUTHORIZED })).status).toBe(409);
    expect((await dashPost(`/admin/enrollments/${enrollment.enrollment_id}/cancel`, {})).status).toBe(303);
    expect((await jsonPost(path0, bearer, { authorized_by: AUTHORIZED })).json).toMatchObject({ error: 'SIGN_IN_NOT_OPEN' });
  });

  it('keeps other tenants out: their admin gets 404 to make or turn off a link', async () => {
    const { accountId } = await openSignIn();
    const link = await makeLink(accountId);
    const outsider = await otherTenantAdmin(t);
    const outsiderToken = (await staffLogin(t.cloud, outsider.email, outsider.password))!.token;
    secrets.push(outsiderToken);
    expect((await jsonPost(`/v1/admin/accounts/${accountId}/remote-sign-in-links`, outsiderToken, { authorized_by: AUTHORIZED })).status).toBe(404);
    expect((await jsonPost(`/v1/admin/remote-sign-in-links/${link.link_id}/revoke`, outsiderToken)).status).toBe(404);
    expect((await linkRow(t, link.link_id)).revoked_at).toBeNull();
    expect((await jsonPost('/v1/admin/accounts/acc_nothere/remote-sign-in-links', bearer, { authorized_by: AUTHORIZED })).status).toBe(404);
  });

  it('redeems once: the first browser is bound, a second browser is refused, and the bound one can come back', async () => {
    const s = await openSignIn();
    const link = await makeLink(s.accountId);
    const first = await redeem({ token: link.token });
    expect(first.status).toBe(200);
    expect(Object.keys(first.json).sort()).toEqual(['binding', 'label', 'ticket']);
    expect(first.json.label).toBe('Sam Seller');
    expect(first.json.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const refusal = { status: 404, json: { error: 'LINK_NOT_VALID' } };
    const second = await redeem({ token: link.token }); // another browser: no binding
    expect({ status: second.status, json: second.json }).toEqual(refusal);
    const wrong = await redeem({ token: link.token, binding: 'b'.repeat(43) });
    expect({ status: wrong.status, json: wrong.json }).toEqual(refusal);
    const unknown = await redeem({ token: 'u'.repeat(43) });
    expect({ status: unknown.status, json: unknown.json }).toEqual(refusal);
    const junk = await redeem({ token: 12 });
    expect({ status: junk.status, json: junk.json }).toEqual(refusal);

    const again = await redeem({ token: link.token, binding: first.json.binding });
    expect(again.status).toBe(200);
    expect(again.json.binding).toBeUndefined(); // the binding is handed out once
    expect(again.json.ticket).not.toBe(first.json.ticket);

    const row = await linkRow(t, link.link_id);
    expect(row['binding_hash']).toBe(sha256Hex(first.json.binding));
    expect(row['viewer_ticket_hash']).toBe(sha256Hex(again.json.ticket)); // only the newest ticket, and only its hash
    expect(row['redeemed_at']).not.toBeNull();
    const used = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'REMOTE_SIGN_IN_LINK_USED' AND actor_id = $1", [link.link_id]);
    expect(used).toHaveLength(2);

    // The ticket opens the screen once. The binding page reconnects with a fresh ticket.
    const viewer = await linkSocket(again.json.ticket);
    expect(await viewer.waitFor((m) => m.type === 'status')).toEqual({ type: 'status', code: 'BROWSER_READY' });
    expect(await handshakeStatus(wsUrl(server.url, `/remote-sign-in/ws?ticket=${again.json.ticket}`), { origin: ORIGIN })).toBe(401);
    await viewer.close();
  });

  it('refuses a missing or wrong Origin, a non-JSON body, and an old ticket', async () => {
    const s = await openSignIn();
    const link = await makeLink(s.accountId);
    expect((await redeem({ token: link.token }, { origin: null })).status).toBe(403);
    expect((await redeem({ token: link.token }, { origin: 'https://evil.example.test' })).status).toBe(403);
    expect((await redeem({ token: link.token }, { origin: `${ORIGIN}/` })).status).toBe(403);
    expect((await redeem(`token=${link.token}`, { type: 'application/x-www-form-urlencoded' })).status).toBe(415);
    expect((await redeem('{not json')).status).toBe(400);
    expect((await linkRow(t, link.link_id)).binding_hash).toBeNull(); // none of these used the link up

    const first = await redeem({ token: link.token });
    const ticket = first.json.ticket as string;
    const ws = (o?: string) => handshakeStatus(wsUrl(server.url, `/remote-sign-in/ws?ticket=${ticket}`), o ? { origin: o } : {});
    expect(await ws()).toBe(403);
    expect(await ws('https://evil.example.test')).toBe(403);
    expect(await ws(server.url)).toBe(403); // the cloud's own address is not the public origin
    await t.cloud.db.query("UPDATE sign_in_links SET viewer_ticket_expires_at = now() - interval '1 second' WHERE link_id = $1", [link.link_id]);
    expect(await ws(ORIGIN)).toBe(401); // past its 60 seconds
    const next = await redeem({ token: link.token, binding: first.json.binding });
    expect(await handshakeStatus(wsUrl(server.url, `/remote-sign-in/ws?ticket=${next.json.ticket}`), { origin: ORIGIN })).toBe(101);
  });

  it('limits redeem tries to about ten a minute per address and for everyone, and logs only a count', async () => {
    const before = logLines.length;
    const answers: number[] = [];
    for (let i = 0; i < 10; i++) answers.push((await redeem({ token: 'z'.repeat(43) }, { xff: '203.0.113.7' })).status);
    expect(answers.every((s) => s === 404)).toBe(true);
    expect((await redeem({ token: 'z'.repeat(43) }, { xff: '203.0.113.7' })).status).toBe(429);
    expect((await redeem({ token: 'z'.repeat(43) }, { xff: '198.51.100.9' })).status).toBe(429); // everyone's budget is spent too
    // Even a good link waits: the limit comes before the link is looked at.
    const s = await openSignIn();
    const link = await makeLink(s.accountId);
    expect((await redeem({ token: link.token }, { xff: '192.0.2.1' })).status).toBe(429);
    expect((await linkRow(t, link.link_id)).binding_hash).toBeNull();

    const refusals = logLines.slice(before).map((l) => JSON.parse(l)).filter((r) => r.msg === 'remote sign-in refusals');
    expect(refusals.length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(refusals[0]).sort()).toEqual(['level', 'link_not_valid', 'msg', 'part', 'svc', 'ts']);
  });

  it('passes the link page input to its own session only, and completes on the session check', async () => {
    const a = await linkViewing();
    const b = await openSignIn();
    // The ticket names the session; anything else in the address is ignored.
    a.viewer.type(TYPED);
    expect(await a.worker.waitFor((m) => m.type === 'text')).toEqual({ type: 'text', text: TYPED });
    expect(b.worker.messages.filter((m) => m.type === 'text')).toEqual([]);
    a.viewer.send({ type: 'key', key: 'F12' }); // not an allowed key: dropped, as for staff
    a.viewer.send({ type: 'finish' });
    await a.worker.waitFor((m) => m.type === 'finish');
    expect(a.worker.messages.filter((m) => m.type === 'key')).toEqual([]);
    a.worker.send({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' });
    expect(await a.viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    expect(await a.viewer.closed).toBe(1000);
    expect((await accountRow(t, a.accountId)).status).toBe('READY');
    // The sign-in is over, so the link is too.
    expect((await redeem({ token: a.link.token, binding: a.binding })).status).toBe(404);

    // Link A's binding is no key to link B: once B is bound to its own browser, A's binding is refused there.
    const bLink = await makeLink(b.accountId);
    const bFirst = await redeem({ token: bLink.token });
    expect(bFirst.status).toBe(200);
    expect((await redeem({ token: bLink.token, binding: a.binding })).status).toBe(404);
    expect((await linkRow(t, bLink.link_id)).binding_hash).toBe(sha256Hex(bFirst.json.binding));
  });

  it('turns the link off when it expires: the page loses the screen and the sign-in stays open for staff', async () => {
    const s = await linkViewing();
    await t.cloud.db.query("UPDATE sign_in_links SET expires_at = now() - interval '1 second' WHERE link_id = $1", [s.link.link_id]);
    expect(await s.viewer.closed).toBe(4004);
    expect((await sessionRow(t, s.id)).state).toBe('ACTIVE');
    expect((await redeem({ token: s.link.token, binding: s.binding })).status).toBe(404);
    const staffViewer = await openViewer(server.url, s.id, staff, (await issueViewerTicket(t.cloud, t.admin, s.id)).ticket);
    expect(await staffViewer.waitFor((m) => m.type === 'status')).toEqual({ type: 'status', code: 'BROWSER_READY' });
    await staffViewer.close();
  });

  it('turns the link off when staff revoke it, or make a new one', async () => {
    const s = await linkViewing();
    const revoked = await jsonPost(`/v1/admin/remote-sign-in-links/${s.link.link_id}/revoke`, bearer);
    expect(revoked.json).toEqual({ link_id: s.link.link_id, account_id: s.accountId, revoked: true });
    expect(await s.viewer.closed).toBe(4004);
    expect((await redeem({ token: s.link.token, binding: s.binding })).status).toBe(404);
    expect((await jsonPost(`/v1/admin/remote-sign-in-links/${s.link.link_id}/revoke`, bearer)).json.revoked).toBe(false);
    expect((await sessionRow(t, s.id)).state).toBe('ACTIVE');

    const second = await makeLink(s.accountId);
    const opened = await redeem({ token: second.token });
    const viewer = await linkSocket(opened.json.ticket);
    const third = await makeLink(s.accountId); // replaces the second
    expect(await viewer.closed).toBe(4004);
    expect((await redeem({ token: second.token, binding: opened.json.binding })).status).toBe(404);
    expect((await redeem({ token: third.token })).status).toBe(200);
    const revokes = await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'REMOTE_SIGN_IN_LINK_REVOKED' AND target = $1", [second.link_id]);
    expect(JSON.stringify(revokes)).toContain('REPLACED');
  });

  it('ends the link with the sign-in: staff cancel closes the link page, and so does the page\'s own cancel', async () => {
    const s = await linkViewing();
    expect((await dashPost(`/admin/enrollments/${s.id}/cancel`, {})).status).toBe(303);
    expect(await s.viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'CANCELLED', reason: null });
    expect(await s.viewer.closed).toBe(1000);
    expect((await redeem({ token: s.link.token, binding: s.binding })).status).toBe(404);

    const own = await linkViewing();
    own.viewer.send({ type: 'cancel' });
    expect(await own.viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'CANCELLED', reason: null });
    expect(await own.worker.waitFor((m) => m.type === 'end')).toMatchObject({ state: 'CANCELLED' });
    expect((await sessionRow(t, own.id)).state).toBe('CANCELLED');
    const byLink = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'REMOTE_SIGN_IN_CANCELLED_BY_LINK' AND actor_id = $1", [own.link.link_id]);
    expect(byLink).toHaveLength(1);
  });

  it('lets no staff viewer take over while the link page is connected, and gives the screen back after', async () => {
    const s = await openSignIn();
    const staffViewer = await openViewer(server.url, s.id, staff, (await issueViewerTicket(t.cloud, t.admin, s.id)).ticket);
    await staffViewer.waitFor((m) => m.type === 'status');
    const link = await makeLink(s.accountId);
    const first = await redeem({ token: link.token });
    const viewer = await linkSocket(first.json.ticket);
    expect(await staffViewer.closed).toBe(4005); // the salesperson's link pushes the staff screen out

    const ticketRoute = await dashPost(`/admin/enrollments/${s.id}/ticket`, {});
    expect(ticketRoute.status).toBe(409);
    const direct = (await issueViewerTicket(t.cloud, t.admin, s.id)).ticket;
    secrets.push(direct);
    expect(await handshakeStatus(wsUrl(server.url, `/admin/enrollments/${s.id}/view?ticket=${direct}`), { headers: { cookie: staff.cookie } })).toBe(409);
    viewer.type(TYPED);
    await s.worker.waitFor((m) => m.type === 'text');

    // The bound browser reconnecting replaces its own older socket.
    const back = await redeem({ token: link.token, binding: first.json.binding });
    const newer = await linkSocket(back.json.ticket);
    expect(await viewer.closed).toBe(4001);
    await newer.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await dashPost(`/admin/enrollments/${s.id}/ticket`, {})).status).toBe(200);
  });

  it('refuses the staff ticket while the link page is connected without writing a ticket, and the staff page waits', async () => {
    const s = await linkViewing();
    const pending = (await issueViewerTicket(t.cloud, t.admin, s.id)).ticket; // a staff screen opening in another window
    secrets.push(pending);
    const refused = await dashPost(`/admin/enrollments/${s.id}/ticket`, {});
    expect({ status: refused.status, error: refused.json?.error }).toEqual({ status: 409, error: 'LINK_VIEWER_CONNECTED' });
    expect((await sessionRow(t, s.id))['viewer_ticket_hash']).toBe(sha256Hex(pending)); // left as it was
    const outsider = await otherTenantAdmin(t);
    const theirs = await dashboardSession(t.cloud, outsider.email, outsider.password);
    secrets.push(theirs.sessionToken);
    expect((await dashPost(`/admin/enrollments/${s.id}/ticket`, {}, theirs)).status).toBe(404); // no hint the sign-in exists

    const script = (await call(server.url, 'GET', STAFF_SCRIPT_PATH)).text;
    const attributes = { 'data-enrollment-id': s.id, 'data-csrf': staff.csrf };
    const page = runViewerScript(script, { fetch: staffFetch(server.url, staff), attributes });
    await until(() => page.timers.length > 0);
    expect(page.element('enroll-status').textContent).toBe(
      'The salesperson is using a remote sign-in link now, so this screen is closed while they sign in. It comes back when they close the link page.',
    );
    expect(page.timers.map((timer) => timer.delay)).toEqual([10_000]);
    expect(page.sockets).toEqual([]);
    expect(page.element('enroll-finish').disabled).toBe(false);
    expect((await sessionRow(t, s.id))['viewer_ticket_hash']).toBe(sha256Hex(pending));
    await s.viewer.close();
  });

  it('keeps a session link in its tab only (no localStorage), and shows no empty screen or dangling colon without a usable link (sgn-6)', async () => {
    const html = (await call(server.url, 'GET', '/remote-sign-in/')).text;
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
    const answer = (status: number, json: Json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    const linkSecret = 'k'.repeat(43);

    // A working link: kept in sessionStorage exactly as before, nothing in localStorage, and the label with its colon.
    const good = runViewerScript(script, { fetch: async () => answer(200, { ticket: 't'.repeat(43), label: 'Sam Seller', binding: 'b'.repeat(43) }), hash: `#${linkSecret}` });
    await until(() => good.sockets.length === 1);
    expect(good.store.get('dreidas-remote-sign-in-link')).toBe(linkSecret);
    expect(good.store.get('dreidas-remote-sign-in-binding')).toBe('b'.repeat(43));
    expect(good.localTouches()).toBe(0);
    expect(good.localStore.size).toBe(0);
    expect(good.element('link-live').hidden).toBe(false);
    expect(good.element('link-account').textContent).toBe('Sam Seller');
    expect(good.element('link-account-sep').hidden).toBe(false);

    // The bare address: the live-screen area stays hidden, nothing is asked of the cloud.
    let asked = 0;
    const bare = runViewerScript(script, { fetch: async () => (asked++, answer(500, {})) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bare.element('link-status').textContent).toBe('Open the full link you were sent. This page does not work without it.');
    expect(bare.element('link-live').hidden).not.toBe(false);
    expect(bare.element('link-account-sep').hidden).not.toBe(false);
    expect(bare.sockets).toEqual([]);
    expect(asked).toBe(0);
    expect(bare.localTouches()).toBe(0);

    // A link that does not work: the same answer as before, and the live-screen area hidden again.
    const dead = runViewerScript(script, { fetch: async () => answer(404, { error: 'LINK_NOT_VALID' }), hash: `#${linkSecret}` });
    await until(() => dead.element('link-status').textContent.startsWith('This link does not work.'));
    expect(dead.element('link-live').hidden).toBe(true);
    expect(dead.element('link-account-sep').hidden).not.toBe(false);
    expect(dead.store.size).toBe(0);
    expect(dead.localTouches()).toBe(0);
  });

  it('covers the link page\'s picture while the worker hides the screen, and keeps "I\'m signed in" (#493)', async () => {
    const html = (await call(server.url, 'GET', '/remote-sign-in/')).text;
    expect(html).toContain(`<p id="link-cover" class="cover" data-testid="link-cover" hidden>${esc(SIGNED_IN_SCREEN)}</p>`);
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
    const fakeRedeem = async () =>
      new Response(JSON.stringify({ ticket: 't'.repeat(43), label: 'Sam Seller' }), { status: 200, headers: { 'content-type': 'application/json' } });
    await expectCoverWhileHidden(runViewerScript(script, { fetch: fakeRedeem, hash: `#${'k'.repeat(43)}` }), 'link');
  });

  it('keeps the link page backing off when its connection drops: doubling to 30 seconds, and back to 2 once connected', async () => {
    const html = (await call(server.url, 'GET', '/remote-sign-in/')).text;
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!;
    const fakeRedeem = async () =>
      new Response(JSON.stringify({ ticket: 't'.repeat(43), label: 'Sam Seller' }), { status: 200, headers: { 'content-type': 'application/json' } });
    const page = runViewerScript(script, { fetch: fakeRedeem, hash: `#${'k'.repeat(43)}` });
    const delays: number[] = [];
    for (let round = 1; round <= 6; round++) {
      await until(() => page.sockets.length === round);
      page.sockets[round - 1]!.onclose!({ code: 1006 });
      delays.push(page.timers.at(-1)!.delay);
      page.timers.at(-1)!.run();
    }
    expect(delays).toEqual([2000, 4000, 8000, 16_000, 30_000, 30_000]);
    await until(() => page.sockets.length === 7);
    page.sockets[6]!.onopen!();
    page.sockets[6]!.onclose!({ code: 1006 });
    expect(page.timers.at(-1)!.delay).toBe(2000);
  });

  it('treats a sign-in past its own end time as over for the link, even before the reaper ends it', async () => {
    await server.close();
    server = await startServer(0); // no reaper: the session row stays open
    const s = await openSignIn();
    const link = await makeLink(s.accountId);
    const first = await redeem({ token: link.token });
    expect(first.status).toBe(200);
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [s.id]);
    expect((await sessionRow(t, s.id)).state).toBe('ACTIVE');
    expect(await handshakeStatus(wsUrl(server.url, `/remote-sign-in/ws?ticket=${first.json.ticket}`), { origin: ORIGIN })).toBe(401);
    expect((await redeem({ token: link.token, binding: first.json.binding })).status).toBe(404);
    expect((await linkRow(t, link.link_id)).viewer_ticket_hash).toBe(sha256Hex(first.json.ticket)); // nothing was handed out
  });

  it('closes a staff screen that passed the first link check just as the link page connected', async () => {
    const s = await openSignIn();
    const link = await makeLink(s.accountId);
    const first = await redeem({ token: link.token });
    const staffTicket = (await issueViewerTicket(t.cloud, t.admin, s.id)).ticket;
    secrets.push(staffTicket);
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (staffTicketGate.reached = resolve));
    staffTicketGate.hold = new Promise<void>((resolve) => (release = resolve));
    try {
      const url = wsUrl(server.url, `/admin/enrollments/${s.id}/view?ticket=${encodeURIComponent(staffTicket)}`);
      const staffSocket = new SocketPeer(new WebSocket(url, { headers: { cookie: staff.cookie } }));
      await reached; // the staff socket is past the first check, waiting on its ticket
      staffTicketGate.hold = null;
      const viewer = await linkSocket(first.json.ticket);
      await viewer.waitFor((m) => m.type === 'status');
      release();
      expect(await Promise.race([staffSocket.closed, viewer.closed.then((code) => `link page closed with ${code}`)])).toBe(4005);
      viewer.type(TYPED);
      expect(await s.worker.waitFor((m) => m.type === 'text')).toEqual({ type: 'text', text: TYPED });
      await viewer.close();
    } finally {
      staffTicketGate.hold = null;
      staffTicketGate.reached = null;
      release();
    }
  });

  it('accepts a link credential nowhere else: no staff route, staff socket or device stream', async () => {
    const s = await linkViewing();
    const again = await redeem({ token: s.link.token, binding: s.binding });
    const ticket = again.json.ticket as string;
    for (const credential of [s.link.token, s.binding, ticket]) {
      const page = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: `${DASHBOARD_COOKIE}=${encodeURIComponent(credential)}` } });
      expect(page.status).toBeGreaterThanOrEqual(300);
      expect(page.status).toBeLessThan(400); // sent to the sign-in page
      expect((await call(server.url, 'GET', '/v1/admin/accounts', { headers: { authorization: `Bearer ${credential}` } })).status).toBe(401);
      expect((await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-links`, credential, { authorized_by: AUTHORIZED })).status).toBe(401);
      expect((await jsonPost(`/v1/admin/remote-sign-in-links/${s.link.link_id}/revoke`, credential)).status).toBe(401);
      expect(
        await handshakeStatus(wsUrl(server.url, `/v1/device/enrollments/${s.id}/stream`), {
          headers: { authorization: `Bearer ${credential}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
        }),
      ).toBe(401);
    }
    // The link ticket is not a staff viewer ticket, even with a staff cookie; a staff ticket is not a link ticket.
    expect(await handshakeStatus(wsUrl(server.url, `/admin/enrollments/${s.id}/view?ticket=${ticket}`))).toBe(401);
    expect(await handshakeStatus(wsUrl(server.url, `/admin/enrollments/${s.id}/view?ticket=${ticket}`), { headers: { cookie: staff.cookie } })).not.toBe(101);
    await s.viewer.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const staffTicket = (await issueViewerTicket(t.cloud, t.admin, s.id)).ticket;
    secrets.push(staffTicket);
    expect(await handshakeStatus(wsUrl(server.url, `/remote-sign-in/ws?ticket=${staffTicket}`), { origin: ORIGIN })).toBe(401);
    expect((await redeem({ token: staff.sessionToken })).status).toBe(404);
    expect((await linkRow(t, s.link.link_id)).revoked_at).toBeNull();
  });

  it('serves the page with no-store, no-referrer, DENY framing and a strict nonce policy, and nothing else under the prefix', async () => {
    const page = await call(server.url, 'GET', '/remote-sign-in/');
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    const csp = String(page.headers['content-security-policy']);
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(`connect-src ${ORIGIN}/remote-sign-in/redeem wss://signin.example.test/remote-sign-in/ws`);
    expect(csp).not.toContain('unsafe');
    expect(page.text).toContain(`<script nonce="${nonce}">`);
    expect(page.text).toContain(`<style nonce="${nonce}">`);
    expect(page.text).not.toMatch(/<script[^>]+src=/);
    expect(page.text).not.toMatch(/<a /); // no menu, no links
    expect(page.text).toContain('data-testid="link-explain"');
    expect(page.text).toContain('Dreidas staff do not watch the screen while you use this link');
    // A fresh nonce for each response.
    const other = await call(server.url, 'GET', '/remote-sign-in/');
    expect(other.headers['content-security-policy']).not.toBe(csp);
    // The script is valid JavaScript.
    const script = page.text.slice(page.text.indexOf(`<script nonce="${nonce}">`) + `<script nonce="${nonce}">`.length, page.text.lastIndexOf('</script>'));
    expect(() => new Function(script)).not.toThrow();

    expect((await call(server.url, 'GET', '/remote-sign-in')).status).toBe(302);
    for (const [method, p] of [
      ['GET', '/remote-sign-in/redeem'],
      ['GET', '/remote-sign-in/ws'],
      ['GET', '/remote-sign-in/admin'],
      ['POST', '/remote-sign-in/'],
    ] as const) {
      const res = await call(server.url, method, p);
      expect(res.status, `${method} ${p}`).toBe(404);
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['cache-control']).toBe('no-store');
    }
    const refused = await redeem({ token: 'q'.repeat(43) });
    expect(refused.headers['referrer-policy']).toBe('no-referrer');
    expect(refused.headers['cache-control']).toBe('no-store');
  });

  it('shows admins the link form on the accounts page, shows the link once, and lets staff turn it off', async () => {
    const s = await openSignIn();
    const accounts = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(accounts.text).toContain('<h2>Remote sign-in links</h2>');
    expect(accounts.text).toContain('O06');
    expect(accounts.text).toContain(`action="/admin/accounts/${s.accountId}/remote-sign-in-link"`);

    const missing = await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-link`, { authorized_by: '' });
    expect(missing.status).toBe(400);
    expect(missing.text).toContain('Say who authorized this link');

    const made = await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-link`, { authorized_by: AUTHORIZED });
    expect(made.status).toBe(200);
    const url = /data-testid="remote-link-url" readonly size="80" value="([^"]+)"/.exec(made.text)?.[1];
    expect(url).toMatch(/^https:\/\/signin\.example\.test\/remote-sign-in\/#[A-Za-z0-9_-]{43}$/);
    const token = url!.split('#')[1]!;
    secrets.push(token);

    const after = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(after.text).toContain('data-testid="remote-link-live"');
    expect(after.text).not.toContain(token); // shown once
    const live = await t.cloud.db.one('SELECT link_id FROM sign_in_links WHERE account_id = $1 AND revoked_at IS NULL', [s.accountId]);
    expect(after.text).toContain(`/admin/remote-sign-in-links/${live!['link_id']}/revoke`);

    // An operator sees the live link and can turn it off, but gets no form to make one.
    const operatorUser = await createStaffUser(t.cloud, { tenantId: t.tenantId, email: `op2${Date.now()}@dreidas.test`, role: 'operator', password: 'operator-pass-1' });
    const operator = await dashboardSession(t.cloud, operatorUser.email, 'operator-pass-1');
    secrets.push(operator.sessionToken);
    const opPage = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: operator.cookie } });
    expect(opPage.text).toContain('data-testid="remote-link-live"');
    expect(opPage.text).not.toContain(`action="/admin/accounts/${s.accountId}/remote-sign-in-link"`);
    expect((await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-link`, { authorized_by: AUTHORIZED }, operator)).status).toBe(403);
    const off = await dashPost(`/admin/remote-sign-in-links/${live!['link_id']}/revoke`, {}, operator);
    expect(off.status).toBe(303);
    expect((await linkRow(t, String(live!['link_id']))).revoked_by).toBe(operatorUser.user_id);
    const gone = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(gone.text).not.toContain(`/admin/remote-sign-in-links/${live!['link_id']}/revoke`);

    // Another tenant's admin sees none of it.
    const outsider = await otherTenantAdmin(t);
    const outsiderSession = await dashboardSession(t.cloud, outsider.email, outsider.password);
    secrets.push(outsiderSession.sessionToken);
    expect((await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-link`, { authorized_by: AUTHORIZED }, outsiderSession)).status).toBe(404);
  });

  it('writes no link, binding, ticket, session token or typed text to any log line or table', async () => {
    const s = await linkViewing();
    s.viewer.type(TYPED);
    await s.worker.waitFor((m) => m.type === 'text');
    await s.viewer.close();

    const known = [...new Set(secrets)].filter((x) => x.length >= 8);
    expect(known.length).toBeGreaterThan(10);
    const dir = mkdtempSync(path.join(tmpdir(), 'sgn2-scan-'));
    try {
      writeFileSync(path.join(dir, 'cloud.log'), logLines.join(''));
      expect(scanForSecrets(dir, { knownSecrets: known })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const tables = await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    for (const { table_name } of tables) {
      const dump = JSON.stringify(await t.cloud.db.query(`SELECT * FROM ${table_name}`));
      for (const secret of known) expect(dump.includes(secret), `${table_name} holds a secret`).toBe(false);
    }
  });
});
