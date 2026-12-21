import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { MIGRATIONS } from '../src/cloud/db/migrate.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { pauseAccount } from '../src/cloud/services/accounts.js';
import { cancelEnrollment, startEnrollment } from '../src/cloud/services/enrollment.js';
import { setAccountEnabled } from '../src/cloud/services/onboarding.js';
import {
  createSignInInvite,
  INVITE_STARTS_PER_DAY,
  openSignInInvite,
  revokeSignInInvite,
  startFromInvite,
} from '../src/cloud/services/sign-in-invites.js';
import { INVITE_DAYS_DEFAULT, INVITE_DAYS_MAX, inviteDaysProblem, remoteSignInSettings } from '../src/cloud/services/sign-in-links.js';
import { createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { createLogger, silentLogger } from '../src/shared/log.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dashboardSession, deviceToken, handshakeStatus, openDevice, SocketPeer, wsUrl, type DashboardSession } from './helpers/enrollment.js';
import { scanForSecrets } from './helpers/secret-scan.js';

// Task sgn-4: the standing remote sign-in invite. Every result here is TESTMARKET / SIMULATED: a stand-in worker on a
// local socket, no browser, no real site. Nothing contacts facebook.com, any Meta host, the G10 or cloudhost.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const ORIGIN = 'https://signin.example.test';
const AUTHORIZED = 'Pilot Dealer, dealer principal (phone call 2026-11-27)';
const TYPED = 'typed-secret-invite-4';
const NOT_VALID = { status: 404, json: { error: 'LINK_NOT_VALID' } };

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: Json;
}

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

async function until(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const inviteRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM sign_in_invites WHERE invite_id = $1', [id]))!;
const sessionRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM enrollment_sessions WHERE enrollment_id = $1', [id]))!;
const accountRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [id]))!;
const auditOf = (t: TestCloud, action: string, target: string) =>
  t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND target = $2 ORDER BY at', [action, target]);

let outsiders = 0;
async function otherTenantAdmin(t: TestCloud): Promise<{ principal: StaffPrincipal; email: string; password: string }> {
  const n = ++outsiders;
  const tenant = await createTenant(t.cloud, `Invite Other Tenant ${n}`);
  const email = `invite-outsider${n}@other.test`;
  const password = 'outsider-pass-1';
  const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email, role: 'tenant_admin', password });
  return { principal: principalForUser(user), email, password };
}

let operators = 0;
async function operatorOf(t: TestCloud): Promise<{ principal: StaffPrincipal; email: string; password: string; userId: string }> {
  const email = `invite-op${++operators}@dreidas.test`;
  const password = 'operator-pass-1';
  const user = await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role: 'operator', password });
  return { principal: principalForUser(user), email, password, userId: user.user_id };
}

// sgn-6: the page's own storage keys. The invite and its binding per tab (sessionStorage, as in sgn-4), and the
// binding per browser profile (localStorage), keyed by a fingerprint of the invite, never the invite itself.
const KEY_INVITE = 'dreidas-remote-sign-in-invite';
const KEY_INVITE_BINDING = 'dreidas-remote-sign-in-invite-binding';
const KEY_SHELF = 'dreidas-remote-sign-in-invite-bindings';
const fingerprintOf = (invite: string) => sha256Hex(invite).slice(0, 16);
const PAGE_NOT_VALID = 'This link does not work. It may have expired or been turned off. Ask the dealership for a new link.';

/** One browser profile: its localStorage is shared by every tab, or missing (a private window that refuses it). */
interface StandInBrowser {
  local: Map<string, string> | null;
}

interface PageElement {
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  style: Record<string, string>;
  width: number;
  height: number;
  addEventListener(type: string, fn: () => void): void;
  click(): void;
  getContext(): { drawImage(): void };
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  focus(): void;
}

interface PageSocket {
  url: string;
  readyState: number;
  onmessage: ((event: { data: string }) => void) | null;
}

/**
 * Runs the remote sign-in page's script, as served, in one stand-in tab of a stand-in browser: its own sessionStorage,
 * the browser's localStorage, the real WebCrypto. Timers are collected, not run; sockets are stand-ins.
 */
function openPageTab(
  script: string,
  opts: { browser: StandInBrowser; hash?: string; session?: Map<string, string>; fetch: (url: string, init: Json) => Promise<Response> },
) {
  const HIDDEN_AT_FIRST = ['invite-start', 'link-live', 'link-account-sep', 'link-extension', 'link-sign-in-start'];
  const elements = new Map<string, PageElement>();
  const element = (id: string): PageElement => {
    let found = elements.get(id);
    if (!found) {
      const listeners: (() => void)[] = [];
      found = {
        textContent: '',
        hidden: HIDDEN_AT_FIRST.includes(id),
        disabled: false,
        style: {},
        width: 1280,
        height: 900,
        addEventListener: (type, fn) => {
          if (type === 'click') listeners.push(fn);
        },
        click: () => listeners.forEach((fn) => fn()),
        getContext: () => ({ drawImage: () => undefined }),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 900 }),
        focus: () => undefined,
      };
      elements.set(id, found);
    }
    return found;
  };
  const session = opts.session ?? new Map<string, string>();
  const storage = (store: Map<string, string> | null) => ({
    getItem: (k: string) => {
      if (!store) throw new Error('SecurityError');
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (!store) throw new Error('SecurityError');
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      if (!store) throw new Error('SecurityError');
      store.delete(k);
    },
  });
  const sockets: PageSocket[] = [];
  class StandInSocket implements PageSocket {
    readyState = 0;
    binaryType = '';
    onopen: unknown = null;
    onclose: unknown = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    constructor(readonly url: string) {
      sockets.push(this);
    }
    send(): void {}
    close(): void {}
  }
  const location = { protocol: 'https:', host: 'signin.example.test', hash: opts.hash ?? '', pathname: '/remote-sign-in/' };
  const tab = { address: `/remote-sign-in/${location.hash}` };
  const names = ['document', 'window', 'location', 'history', 'sessionStorage', 'localStorage', 'crypto', 'fetch', 'WebSocket', 'setTimeout', 'clearTimeout', 'createImageBitmap'];
  new Function(...names, script)(
    { getElementById: (id: string) => element(id), addEventListener: () => undefined, activeElement: null },
    { addEventListener: () => undefined },
    location,
    { replaceState: (_s: unknown, _t: string, url: string) => (tab.address = url) },
    storage(session),
    storage(opts.browser.local),
    globalThis.crypto,
    opts.fetch,
    StandInSocket,
    () => 0,
    () => undefined,
    async () => ({ width: 1, height: 1, close: () => undefined }),
  );
  return { element, session, sockets, tab, status: () => element('link-status').textContent };
}

/** Polls a plain check (the page tab's state) until it holds. */
const eventually = (check: () => boolean) => until(async () => check());

describe('remote sign-in invite settings', () => {
  it('accepts 1 to 30 days, 7 by default, and registers migration 0034', () => {
    expect(INVITE_DAYS_DEFAULT).toBe(7);
    expect(INVITE_DAYS_MAX).toBe(30);
    expect(remoteSignInSettings({ origin: ORIGIN }).inviteDays).toBe(7);
    expect(remoteSignInSettings({ origin: ORIGIN, inviteDays: 30 }).inviteDays).toBe(30);
    expect(() => remoteSignInSettings({ origin: ORIGIN, inviteDays: 31 })).toThrow();
    expect(() => remoteSignInSettings({ origin: ORIGIN, inviteDays: 0 })).toThrow();
    expect(inviteDaysProblem('14')).toBeNull();
    for (const bad of ['0', '31', '7.5', 'abc', '-1']) expect(inviteDaysProblem(bad), bad).not.toBeNull();
    expect(MIGRATIONS.map((m) => m.id)).toContain('0034_sign_in_invites');
  });
});

describe('remote sign-in invites: setting absent', () => {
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

  it('answers 404 for the invite page calls and the invite routes, and the accounts page has no invite form', async () => {
    for (const p of ['/remote-sign-in/invite/open', '/remote-sign-in/invite/start']) {
      const res = await call(server.url, 'POST', p, {
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ invite: 'x'.repeat(43), binding: 'y'.repeat(43) }),
      });
      expect(res.status, p).toBe(404);
    }
    const { token } = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!;
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
    const json = await call(server.url, 'POST', `/v1/admin/accounts/${account.account_id}/remote-sign-in-invites`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ authorized_by: AUTHORIZED }),
    });
    expect(json.status).toBe(404);
    expect((await call(server.url, 'POST', '/v1/admin/remote-sign-in-invites/rsi_x/revoke', { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    const form = await call(server.url, 'POST', `/admin/accounts/${account.account_id}/remote-sign-in-invite`, {
      headers: { cookie: staff.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: staff.csrf, authorized_by: AUTHORIZED }).toString(),
    });
    expect(form.status).toBe(404);
    await expect(createSignInInvite(t.cloud, t.admin, account.account_id, AUTHORIZED)).rejects.toMatchObject({ status: 404 });
    const page = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('remote-sign-in-invite');
    expect(page.text).not.toContain('Remote sign-in invite');
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invites')).toEqual([]);
  });
});

describe('remote sign-in invites: setting on', () => {
  let t: TestCloud;
  let server: CloudServer;
  let staff: DashboardSession;
  let bearer: string;
  const logLines: string[] = [];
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

  // A fresh server for each test: the page's try limit (about 10 a minute, also for everyone together) is per process.
  beforeEach(async () => {
    server = await startServer(200);
  });

  afterEach(async () => {
    await server.close();
  });

  const pagePost = async (p: string, body: Json, opts: { origin?: string | null; xff?: string } = {}): Promise<Reply> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.origin !== null) headers['origin'] = opts.origin ?? ORIGIN;
    if (opts.xff) headers['x-forwarded-for'] = opts.xff;
    const res = await call(server.url, 'POST', p, { headers, body: JSON.stringify(body) });
    for (const key of ['binding', 'link', 'ticket']) if (typeof res.json?.[key] === 'string') secrets.push(res.json[key]);
    return res;
  };
  const openPage = (body: Json, opts?: { origin?: string | null; xff?: string }) => pagePost('/remote-sign-in/invite/open', body, opts);
  const startPage = (body: Json, opts?: { origin?: string | null; xff?: string }) => pagePost('/remote-sign-in/invite/start', body, opts);
  const redeemPage = (body: Json) => pagePost('/remote-sign-in/redeem', body);

  const jsonPost = (p: string, token: string | null, body: Json = {}) =>
    call(server.url, 'POST', p, {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const dashPost = (p: string, fields: Record<string, string>, session: DashboardSession = staff) =>
    call(server.url, 'POST', p, {
      headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: session.csrf, ...fields }).toString(),
    });

  const linkSocket = (ticket: string): Promise<SocketPeer> =>
    new SocketPeer(new WebSocket(wsUrl(server.url, `/remote-sign-in/ws?ticket=${encodeURIComponent(ticket)}`), { origin: ORIGIN })).opened();

  /** The box was heard from just now (as its heartbeat does), or long ago. */
  const setOnline = (deviceId: string, online: boolean) =>
    t.cloud.db.query(`UPDATE devices SET last_seen_at = ${online ? 'now()' : "now() - interval '1 hour'"} WHERE device_id = $1`, [deviceId]);

  /** A signed-out account (NEEDS_ATTENTION) on its own new box, no sign-in open, the box online. */
  async function signedOut(online = true) {
    const { device, keys } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
    await setOnline(device.deviceId, online);
    return { deviceId: device.deviceId, keys, accountId: account.account_id as string };
  }

  async function makeInvite(accountId: string, by: StaffPrincipal = t.admin) {
    const created = await createSignInInvite(t.cloud, by, accountId, AUTHORIZED);
    const token = created.url.split('#invite.')[1]!;
    secrets.push(token);
    return { ...created, token };
  }

  /** An invite opened (bound) by its first browser. */
  async function openedInvite(online = true) {
    const s = await signedOut(online);
    const invite = await makeInvite(s.accountId);
    const opened = await openSignInInvite(t.cloud, invite.token, undefined);
    expect(opened?.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    secrets.push(opened!.binding!);
    return { ...s, invite, binding: opened!.binding! };
  }

  /** Start through the service (the page calls are rate limited per process). */
  async function startDirect(token: string, binding: string) {
    const started = await startFromInvite(t.cloud, token, binding);
    if (started.ok) secrets.push(started.link);
    return started;
  }

  /** Start pressed, the stand-in worker connected and ready, and the page's live screen connected through the link. */
  async function inviteViewing() {
    const s = await openedInvite();
    const started = await startPage({ invite: s.invite.token, binding: s.binding });
    expect(started.status).toBe(200);
    const enrollmentId = String((await inviteRow(t, s.invite.invite_id))['enrollment_id']);
    const token = await deviceToken(t.cloud, s.deviceId, s.keys.privateKeyPem);
    secrets.push(token);
    const worker = await openDevice(server.url, enrollmentId, token);
    worker.send({ type: 'ready' });
    await worker.waitFor((m) => m.type === 'viewer');
    const redeemed = await redeemPage({ token: started.json.link, binding: s.binding });
    expect(redeemed.status).toBe(200);
    const mark = worker.messages.length;
    const viewer = await linkSocket(redeemed.json.ticket);
    await worker.waitFor((m) => m.type === 'viewer' && m.connected === true, 5_000, mark);
    return { ...s, enrollmentId, link: started.json.link as string, worker, viewer };
  }

  it('makes an invite only for an admin, with the note, for an account that can start a sign-in, with no sign-in open', async () => {
    const s = await signedOut();
    expect(await t.cloud.db.query('SELECT * FROM enrollment_sessions WHERE account_id = $1', [s.accountId])).toEqual([]);

    const missing = await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-invites`, bearer, { authorized_by: '   ' });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toBe('LINK_AUTHORIZED_BY_REQUIRED');
    const tooLong = await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-invites`, bearer, { authorized_by: 'x'.repeat(301) });
    expect(tooLong.status).toBe(400);
    expect(await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-invites`, null, { authorized_by: AUTHORIZED })).toMatchObject({ status: 401 });

    const op = await operatorOf(t);
    const opToken = (await staffLogin(t.cloud, op.email, op.password))!.token;
    secrets.push(opToken);
    const byOperator = await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-invites`, opToken, { authorized_by: AUTHORIZED });
    expect(byOperator.status).toBe(403);
    expect(byOperator.json.error).toBe('ADMIN_ONLY');

    const outsider = await otherTenantAdmin(t);
    const outsiderToken = (await staffLogin(t.cloud, outsider.email, outsider.password))!.token;
    secrets.push(outsiderToken);
    expect((await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-invites`, outsiderToken, { authorized_by: AUTHORIZED })).status).toBe(404);
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invites WHERE account_id = $1', [s.accountId])).toEqual([]);

    const made = await jsonPost(`/v1/admin/accounts/${s.accountId}/remote-sign-in-invites`, bearer, { authorized_by: AUTHORIZED });
    expect(made.status).toBe(201);
    expect(Object.keys(made.json).sort()).toEqual(['account_id', 'expires_at', 'invite_id', 'url']);
    expect(made.json.url).toMatch(/^https:\/\/signin\.example\.test\/remote-sign-in\/#invite\.[A-Za-z0-9_-]{43}$/);
    const token = made.json.url.split('#invite.')[1];
    secrets.push(token);
    const row = await inviteRow(t, made.json.invite_id);
    expect(row['token_hash']).toBe(sha256Hex(token)); // only the hash is kept
    expect(row['authorized_by']).toBe(AUTHORIZED);
    expect(row['binding_hash']).toBeNull();
    const days = (new Date(row['expires_at']).getTime() - new Date(row['created_at']).getTime()) / 86_400_000;
    expect(days).toBeCloseTo(7, 3);
    const audits = await auditOf(t, 'REMOTE_SIGN_IN_INVITE_CREATED', made.json.invite_id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['data']).toMatchObject({ account_id: s.accountId, authorized_by: AUTHORIZED });
    expect(await t.cloud.db.query('SELECT * FROM enrollment_sessions WHERE account_id = $1', [s.accountId])).toEqual([]); // nothing opened

    // A signed-in account has nothing to sign in: refused, and a disabled one too.
    const { device } = await pairTestDevice(t);
    const ready = await addTestAccount(t, device);
    expect((await jsonPost(`/v1/admin/accounts/${ready.account_id}/remote-sign-in-invites`, bearer, { authorized_by: AUTHORIZED })).status).toBe(409);
    await setAccountEnabled(t.cloud, t.admin, ready.account_id, false);
    expect((await jsonPost(`/v1/admin/accounts/${ready.account_id}/remote-sign-in-invites`, bearer, { authorized_by: AUTHORIZED })).status).toBe(409);
  });

  it('opens in any browser (sgn-8): a second browser gets a new binding and the same label, and the older binding must open again', async () => {
    const s = await signedOut();
    const invite = await makeInvite(s.accountId);
    const first = await openPage({ invite: invite.token });
    expect(first.status).toBe(200);
    expect(Object.keys(first.json).sort()).toEqual(['binding', 'label', 'open']);
    expect(first.json).toMatchObject({ label: 'Sam Seller', open: false });
    const binding = first.json.binding as string;
    const redeemedAt = (await inviteRow(t, invite.invite_id))['redeemed_at'];
    expect(redeemedAt).not.toBeNull();

    // The same browser presenting its binding: as before, no new binding.
    const same = await openPage({ invite: invite.token, binding });
    expect(same.status).toBe(200);
    expect(same.json.binding).toBeUndefined();
    expect((await inviteRow(t, invite.invite_id))['binding_hash']).toBe(sha256Hex(binding));

    // Another browser (no binding): opens, with a new binding and the same label.
    const second = await openPage({ invite: invite.token });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ label: 'Sam Seller', open: false });
    const secondBinding = second.json.binding as string;
    expect(secondBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secondBinding).not.toBe(binding);
    let row = await inviteRow(t, invite.invite_id);
    expect(row['binding_hash']).toBe(sha256Hex(secondBinding));
    expect(new Date(row['redeemed_at']).getTime()).toBe(new Date(redeemedAt).getTime()); // the first open's time stays

    // The first browser's old binding cannot Start now: the latest browser holds the invite.
    expect(await startDirect(invite.token, binding)).toEqual({ ok: false, code: 'NOT_VALID' });
    const oldStart = await startPage({ invite: invite.token, binding });
    expect({ status: oldStart.status, json: oldStart.json }).toEqual(NOT_VALID);
    const noBinding = await startPage({ invite: invite.token });
    expect({ status: noBinding.status, json: noBinding.json }).toEqual(NOT_VALID);

    // A binding that does not match, or a malformed one, is treated as missing: a new binding.
    const wrong = await openPage({ invite: invite.token, binding: 'b'.repeat(43) });
    expect(wrong.status).toBe(200);
    expect(wrong.json.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const malformed = await openPage({ invite: invite.token, binding: 'not a secret' });
    expect(malformed.status).toBe(200);
    expect(malformed.json.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const odd = await openSignInInvite(t.cloud, invite.token, 12345);
    expect(odd?.binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    secrets.push(odd!.binding!);

    // The first browser opens again with its old binding: it takes the invite back, with a new binding, and can Start.
    const back = await openPage({ invite: invite.token, binding });
    expect(back.status).toBe(200);
    const backBinding = back.json.binding as string;
    expect(backBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set([binding, secondBinding, wrong.json.binding, malformed.json.binding, odd!.binding, backBinding]).size).toBe(6);
    row = await inviteRow(t, invite.invite_id);
    expect(row['binding_hash']).toBe(sha256Hex(backBinding));
    expect(await startDirect(invite.token, secondBinding)).toEqual({ ok: false, code: 'NOT_VALID' });

    // An unknown invite still gets the single refusal, with or without a binding.
    const unknown = await openPage({ invite: 'u'.repeat(43) });
    expect({ status: unknown.status, json: unknown.json }).toEqual(NOT_VALID);
    const unknownBound = await openPage({ invite: 'u'.repeat(43), binding: backBinding });
    expect({ status: unknownBound.status, json: unknownBound.json }).toEqual(NOT_VALID);

    // The audit: the first open, then one rebind per new binding, with no secret in any of them.
    const opened = await auditOf(t, 'REMOTE_SIGN_IN_INVITE_OPENED', invite.invite_id);
    expect(opened).toHaveLength(6);
    expect(opened[0]!['data']).toEqual({ account_id: s.accountId });
    for (const entry of opened.slice(1)) {
      expect(entry['data']).toEqual({ account_id: s.accountId, rebind: true });
      expect(entry['actor_type']).toBe('sign_in_invite');
      expect(entry['actor_id']).toBe(invite.invite_id);
    }
    const dump = JSON.stringify(opened);
    for (const secret of [invite.token, binding, secondBinding, wrong.json.binding, malformed.json.binding, odd!.binding, backBinding]) {
      expect(dump.includes(secret)).toBe(false);
    }
    expect(await startDirect(invite.token, backBinding)).toMatchObject({ ok: true, resumed: false });
  });

  it('lets the latest browser take an open sign-in over (sgn-8): browser B opens and continues, browser A loses its screen', async () => {
    const a = await inviteViewing(); // browser A: opened, started, live screen connected
    const aLink = String((await inviteRow(t, a.invite.invite_id))['link_id']);

    const opened = await openPage({ invite: a.invite.token }); // browser B: no binding
    expect(opened.status).toBe(200);
    expect(opened.json).toMatchObject({ label: 'Sam Seller', open: true });
    const bBinding = opened.json.binding as string;
    expect(bBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Opening alone takes nothing over: A's screen stays until B presses Continue.
    expect((await t.cloud.db.one('SELECT revoked_at FROM sign_in_links WHERE link_id = $1', [aLink]))!['revoked_at']).toBeNull();

    const continued = await startPage({ invite: a.invite.token, binding: bBinding });
    expect(continued.status).toBe(200);
    expect(continued.json.resumed).toBe(true);
    expect(await a.viewer.closed).toBe(4004); // A's link is replaced and its screen closed
    const aRow = (await t.cloud.db.one('SELECT revoked_at FROM sign_in_links WHERE link_id = $1', [aLink]))!;
    expect(aRow['revoked_at']).not.toBeNull();
    expect((await redeemPage({ token: a.link, binding: a.binding })).status).toBe(404);
    expect(await auditOf(t, 'REMOTE_SIGN_IN_LINK_REVOKED', aLink)).toEqual([expect.objectContaining({ data: expect.objectContaining({ reason: 'REPLACED' }) })]);

    // B's link is bound to B's binding: A's old binding does not redeem it, B's does, onto the same sign-in.
    const invite = await inviteRow(t, a.invite.invite_id);
    expect(invite['enrollment_id']).toBe(a.enrollmentId);
    expect(invite['link_id']).not.toBe(aLink);
    expect((await redeemPage({ token: continued.json.link, binding: a.binding })).status).toBe(404);
    const redeemed = await redeemPage({ token: continued.json.link, binding: bBinding });
    expect(redeemed.status).toBe(200);
    const mark = a.worker.messages.length;
    const bViewer = await linkSocket(redeemed.json.ticket);
    await a.worker.waitFor((m) => m.type === 'viewer' && m.connected === true, 5_000, mark);
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invite_starts WHERE invite_id = $1', [a.invite.invite_id])).toHaveLength(1); // not a new start
    expect((await sessionRow(t, a.enrollmentId)).state).toBe('ACTIVE');

    // A's old binding can no longer Continue until A opens the invite again.
    expect(await startDirect(a.invite.token, a.binding)).toEqual({ ok: false, code: 'NOT_VALID' });
    await bViewer.close();
    await a.worker.close();
  });

  it('still gives the single refusal to expired, turned-off, used-up and unknown invites, with or without a binding (sgn-8)', async () => {
    const expired = await openedInvite();
    await t.cloud.db.query("UPDATE sign_in_invites SET expires_at = now() - interval '1 second' WHERE invite_id = $1", [expired.invite.invite_id]);
    const revoked = await openedInvite();
    await revokeSignInInvite(t.cloud, t.admin, revoked.invite.invite_id);
    const used = await openedInvite();
    await t.cloud.db.query('UPDATE sign_in_invites SET consumed_at = now() WHERE invite_id = $1', [used.invite.invite_id]);
    for (const s of [expired, revoked, used]) {
      for (const binding of [undefined, s.binding, 'b'.repeat(43)]) {
        expect(await openSignInInvite(t.cloud, s.invite.token, binding)).toBeNull();
      }
      const page = await openPage({ invite: s.invite.token });
      expect({ status: page.status, json: page.json }).toEqual(NOT_VALID);
      expect((await inviteRow(t, s.invite.invite_id))['binding_hash']).toBe(sha256Hex(s.binding)); // no rebind
      expect(await auditOf(t, 'REMOTE_SIGN_IN_INVITE_OPENED', s.invite.invite_id)).toHaveLength(1);
    }
    expect(await openSignInInvite(t.cloud, 'w'.repeat(43), undefined)).toBeNull();
    expect(await openSignInInvite(t.cloud, 'not a secret', undefined)).toBeNull();
  });

  it('starts a fresh sign-in through the staff path, and the live screen comes through the link viewer', async () => {
    const s = await inviteViewing();
    const session = await sessionRow(t, s.enrollmentId);
    expect(session['requested_by']).toBe(t.admin.userId); // in the name of the admin who made the invite
    expect(session['account_id']).toBe(s.accountId);
    expect((await accountRow(t, s.accountId)).status).toBe('ENROLLING');
    expect(await s.viewer.waitFor((m) => m.type === 'status' && m.code === 'BROWSER_READY')).toBeTruthy();
    s.viewer.type(TYPED);
    expect(await s.worker.waitFor((m) => m.type === 'text')).toEqual({ type: 'text', text: TYPED });

    const used = await auditOf(t, 'REMOTE_SIGN_IN_INVITE_USED', s.enrollmentId);
    expect(used).toHaveLength(1);
    expect(used[0]!['actor_id']).toBe(s.invite.invite_id);
    expect(used[0]!['data']).toMatchObject({ account_id: s.accountId, starts_in_24h: 1 });
    // The session link is bound to the invite's browser: without its binding it is refused.
    expect((await redeemPage({ token: s.link })).status).toBe(404);

    // The page reloads and presses Continue: the same sign-in, a fresh link, not a new start.
    expect((await openSignInInvite(t.cloud, s.invite.token, s.binding))?.open).toBe(true);
    const resumed = await startDirect(s.invite.token, s.binding);
    expect(resumed).toMatchObject({ ok: true, resumed: true });
    expect(await s.viewer.closed).toBe(4004); // the old link's screen closes
    expect((await inviteRow(t, s.invite.invite_id))['enrollment_id']).toBe(s.enrollmentId);
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invite_starts WHERE invite_id = $1', [s.invite.invite_id])).toHaveLength(1);
    await s.worker.close();
  });

  it('keeps the invite usable when the box is offline, and starts once it is back', async () => {
    const s = await openedInvite(false);
    const before = logLines.length;
    const offline = await startPage({ invite: s.invite.token, binding: s.binding });
    expect({ status: offline.status, json: offline.json }).toEqual({ status: 409, json: { error: 'DEVICE_OFFLINE' } });
    expect(await t.cloud.db.query('SELECT * FROM enrollment_sessions WHERE account_id = $1', [s.accountId])).toEqual([]);
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invite_starts WHERE invite_id = $1', [s.invite.invite_id])).toEqual([]); // not counted
    expect((await accountRow(t, s.accountId)).status).toBe('NEEDS_ATTENTION');
    const row = await inviteRow(t, s.invite.invite_id);
    expect(row['revoked_at']).toBeNull();
    expect(row['consumed_at']).toBeNull();
    // A refused Start is an answer, not a refused try: no refusal is logged for it.
    expect(logLines.slice(before).some((l) => l.includes('remote sign-in refusals'))).toBe(false);

    // The box comes back: the same invite, the same browser, starts now.
    await setOnline(s.deviceId, true);
    const back = await startPage({ invite: s.invite.token, binding: s.binding });
    expect(back.status).toBe(200);
    expect(back.json.resumed).toBe(false);
    expect((await accountRow(t, s.accountId)).status).toBe('ENROLLING');
  });

  it('never shows a sign-in staff started, and Start says one is open', async () => {
    const s = await openedInvite();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, s.accountId);
    expect((await openSignInInvite(t.cloud, s.invite.token, s.binding))?.open).toBe(false);
    expect(await startDirect(s.invite.token, s.binding)).toEqual({ ok: false, code: 'SIGN_IN_OPEN' });
    expect(await t.cloud.db.query('SELECT * FROM sign_in_links WHERE enrollment_id = $1', [enrollment.enrollment_id])).toEqual([]);
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invite_starts WHERE invite_id = $1', [s.invite.invite_id])).toEqual([]);
    await cancelEnrollment(t.cloud, t.admin, String(enrollment.enrollment_id));
    expect(await startDirect(s.invite.token, s.binding)).toMatchObject({ ok: true, resumed: false });
  });

  it('starts again after a timeout or a cancel, up to 6 starts in 24 hours', async () => {
    const s = await openedInvite();
    const first = await startDirect(s.invite.token, s.binding);
    expect(first).toMatchObject({ ok: true, resumed: false });
    const firstId = String((await inviteRow(t, s.invite.invite_id))['enrollment_id']);
    // The sign-in times out; the cloud's timer ends it.
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [firstId]);
    await until(async () => (await sessionRow(t, firstId)).state === 'EXPIRED');
    expect((await accountRow(t, s.accountId)).status).not.toBe('READY');
    expect((await openSignInInvite(t.cloud, s.invite.token, s.binding))?.open).toBe(false);
    const ended = await t.cloud.db.one('SELECT link_id FROM sign_in_invites WHERE invite_id = $1', [s.invite.invite_id]);

    const second = await startDirect(s.invite.token, s.binding);
    expect(second).toMatchObject({ ok: true, resumed: false });
    const secondId = String((await inviteRow(t, s.invite.invite_id))['enrollment_id']);
    expect(secondId).not.toBe(firstId);
    expect((await t.cloud.db.one('SELECT link_id FROM sign_in_invites WHERE invite_id = $1', [s.invite.invite_id]))!['link_id']).not.toBe(ended!['link_id']);

    // Cancel and start again until the day's limit.
    let last = secondId;
    for (let n = 3; n <= INVITE_STARTS_PER_DAY; n++) {
      await cancelEnrollment(t.cloud, t.admin, last);
      expect(await startDirect(s.invite.token, s.binding), `start ${n}`).toMatchObject({ ok: true, resumed: false });
      last = String((await inviteRow(t, s.invite.invite_id))['enrollment_id']);
    }
    await cancelEnrollment(t.cloud, t.admin, last);
    const limited = await startPage({ invite: s.invite.token, binding: s.binding });
    expect({ status: limited.status, json: limited.json }).toEqual({ status: 409, json: { error: 'START_LIMIT' } });
    expect(await t.cloud.db.query('SELECT * FROM sign_in_invite_starts WHERE invite_id = $1', [s.invite.invite_id])).toHaveLength(INVITE_STARTS_PER_DAY);
    expect((await openPage({ invite: s.invite.token, binding: s.binding })).status).toBe(200); // still the invite's

    // A day later the starts have aged out.
    await t.cloud.db.query("UPDATE sign_in_invite_starts SET started_at = started_at - interval '25 hours' WHERE invite_id = $1", [s.invite.invite_id]);
    expect(await startDirect(s.invite.token, s.binding)).toMatchObject({ ok: true, resumed: false });
    const audits = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'REMOTE_SIGN_IN_INVITE_USED' AND actor_id = $1", [s.invite.invite_id]);
    expect(audits).toHaveLength(INVITE_STARTS_PER_DAY + 1);
  });

  it('ends at its expiry: the same answer as an unknown invite', async () => {
    const s = await openedInvite();
    await t.cloud.db.query("UPDATE sign_in_invites SET expires_at = now() - interval '1 second' WHERE invite_id = $1", [s.invite.invite_id]);
    const opened = await openPage({ invite: s.invite.token, binding: s.binding });
    expect({ status: opened.status, json: opened.json }).toEqual(NOT_VALID);
    const started = await startPage({ invite: s.invite.token, binding: s.binding });
    expect({ status: started.status, json: started.json }).toEqual(NOT_VALID);
    expect(await t.cloud.db.query('SELECT * FROM enrollment_sessions WHERE account_id = $1', [s.accountId])).toEqual([]);
  });

  it('ends when any staff member turns it off: the live screen closes and the sign-in stays for staff', async () => {
    const s = await inviteViewing();
    const op = await operatorOf(t);
    const opToken = (await staffLogin(t.cloud, op.email, op.password))!.token;
    secrets.push(opToken);
    const outsider = await otherTenantAdmin(t);
    const outsiderToken = (await staffLogin(t.cloud, outsider.email, outsider.password))!.token;
    secrets.push(outsiderToken);
    expect((await jsonPost(`/v1/admin/remote-sign-in-invites/${s.invite.invite_id}/revoke`, outsiderToken)).status).toBe(404);

    const off = await jsonPost(`/v1/admin/remote-sign-in-invites/${s.invite.invite_id}/revoke`, opToken);
    expect(off.json).toEqual({ invite_id: s.invite.invite_id, account_id: s.accountId, revoked: true });
    expect(await s.viewer.closed).toBe(4004);
    const row = await inviteRow(t, s.invite.invite_id);
    expect(row['revoke_reason']).toBe('STAFF');
    expect(row['revoked_by']).toBe(op.userId);
    expect((await sessionRow(t, s.enrollmentId)).state).toBe('ACTIVE'); // staff may still watch or cancel it
    expect((await redeemPage({ token: s.link, binding: s.binding })).status).toBe(404);
    expect({ ...(await openPage({ invite: s.invite.token, binding: s.binding })) }).toMatchObject(NOT_VALID);
    expect((await jsonPost(`/v1/admin/remote-sign-in-invites/${s.invite.invite_id}/revoke`, opToken)).json.revoked).toBe(false);
    const audits = await auditOf(t, 'REMOTE_SIGN_IN_INVITE_REVOKED', s.invite.invite_id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['data']).toMatchObject({ reason: 'STAFF' });
    await cancelEnrollment(t.cloud, op.principal, s.enrollmentId); // any staff can cancel the sign-in
    expect((await sessionRow(t, s.enrollmentId)).state).toBe('CANCELLED');
    await s.worker.close();
  });

  it('ends when a newer invite replaces it', async () => {
    const s = await openedInvite();
    const newer = await makeInvite(s.accountId);
    expect(await openSignInInvite(t.cloud, s.invite.token, s.binding)).toBeNull();
    expect(await startDirect(s.invite.token, s.binding)).toEqual({ ok: false, code: 'NOT_VALID' });
    expect((await inviteRow(t, s.invite.invite_id))['revoke_reason']).toBe('REPLACED');
    expect((await auditOf(t, 'REMOTE_SIGN_IN_INVITE_REVOKED', s.invite.invite_id))[0]!['data']).toMatchObject({ reason: 'REPLACED' });
    expect((await openSignInInvite(t.cloud, newer.token, undefined))?.binding).toBeTruthy();
    const live = await t.cloud.db.query('SELECT invite_id FROM sign_in_invites WHERE account_id = $1 AND revoked_at IS NULL AND consumed_at IS NULL', [s.accountId]);
    expect(live).toEqual([{ invite_id: newer.invite_id }]);
  });

  it('is used up for good when a sign-in it started finishes and the account is READY', async () => {
    const s = await inviteViewing();
    s.viewer.send({ type: 'finish' });
    await s.worker.waitFor((m) => m.type === 'finish');
    s.worker.send({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' });
    expect(await s.viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    expect((await accountRow(t, s.accountId)).status).toBe('READY');
    const row = await inviteRow(t, s.invite.invite_id);
    expect(row['consumed_at']).not.toBeNull();
    expect(row['revoked_at']).toBeNull();
    expect(await auditOf(t, 'REMOTE_SIGN_IN_INVITE_CONSUMED', s.invite.invite_id)).toHaveLength(1);
    const opened = await openPage({ invite: s.invite.token, binding: s.binding });
    expect({ status: opened.status, json: opened.json }).toEqual(NOT_VALID);
    // Even if the account needs a sign-in again later, the used invite stays used.
    await pauseAccount(t.cloud.db, s.accountId, 'LOGGED_OUT');
    expect(await startDirect(s.invite.token, s.binding)).toEqual({ ok: false, code: 'NOT_VALID' });
    await s.worker.close();
  });

  it('ends when its account is turned off', async () => {
    const s = await openedInvite();
    await setAccountEnabled(t.cloud, t.admin, s.accountId, false);
    await until(async () => (await inviteRow(t, s.invite.invite_id))['revoked_at'] !== null);
    const row = await inviteRow(t, s.invite.invite_id);
    expect(row['revoke_reason']).toBe('ACCOUNT_STATE');
    expect((await auditOf(t, 'REMOTE_SIGN_IN_INVITE_REVOKED', s.invite.invite_id))[0]!['data']).toMatchObject({ reason: 'ACCOUNT_STATE', account_status: 'DISABLED' });
    await setAccountEnabled(t.cloud, t.admin, s.accountId, true);
    expect(await startDirect(s.invite.token, s.binding)).toEqual({ ok: false, code: 'NOT_VALID' });
  });

  it('guards the invite calls like redeem: Origin, the shared try limit, and only refusals logged as a count', async () => {
    const s = await openedInvite();
    // The first refusal on a fresh server is logged at once (as a count), later ones at most every ten seconds.
    const before = logLines.length;
    expect((await openPage({ invite: s.invite.token, binding: s.binding }, { origin: null })).status).toBe(403);
    expect((await startPage({ invite: s.invite.token, binding: s.binding }, { origin: 'https://evil.example' })).status).toBe(403);
    const answers: number[] = [];
    for (let i = 0; i < 10; i++) answers.push((await openPage({ invite: 'z'.repeat(43) }, { xff: '203.0.113.7' })).status);
    expect(answers.every((x) => x === 404)).toBe(true);
    // The limit is shared with redeem and comes before the invite is looked at: even the good invite waits.
    expect((await startPage({ invite: s.invite.token, binding: s.binding }, { xff: '203.0.113.7' })).status).toBe(429);
    expect((await call(server.url, 'POST', '/remote-sign-in/redeem', { headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: '{}' })).status).toBe(429);
    expect(await t.cloud.db.query('SELECT * FROM enrollment_sessions WHERE account_id = $1', [s.accountId])).toEqual([]);
    const refusals = logLines.slice(before).map((l) => JSON.parse(l)).filter((r) => r.msg === 'remote sign-in refusals');
    expect(refusals.length).toBeGreaterThanOrEqual(1);
    for (const r of refusals) expect(Object.keys(r).every((k) => ['level', 'msg', 'part', 'svc', 'ts', 'link_not_valid', 'too_many_tries', 'bad_origin', 'bad_request'].includes(k))).toBe(true);
  });

  /** The page's script, as served. */
  const pageScript = async () => {
    const page = await call(server.url, 'GET', '/remote-sign-in/');
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(String(page.headers['content-security-policy']))![1];
    return page.text.slice(page.text.indexOf(`<script nonce="${nonce}">`) + `<script nonce="${nonce}">`.length, page.text.lastIndexOf('</script>'));
  };
  interface PageCall {
    path: string;
    body: Json;
    status: number;
    json: Json;
  }
  /** The page's fetch, sent to the real cloud from the page's origin; every call is recorded. */
  const pageFetch = (calls: PageCall[]) => async (url: string, init: Json) => {
    const body = JSON.parse(init.body);
    const reply = await pagePost(url, body);
    calls.push({ path: url, body, status: reply.status, json: reply.json });
    return new Response(reply.text, { status: reply.status, headers: { 'content-type': 'application/json' } });
  };

  it('opens an invite again in a new tab of the same browser (binding from localStorage), and in another browser, which takes it over (sgn-6, sgn-8)', async () => {
    const script = await pageScript();
    const s = await signedOut();
    const invite = await makeInvite(s.accountId);
    const hash = `#invite.${invite.token}`;
    const browser: StandInBrowser = { local: new Map() };
    const calls: PageCall[] = [];

    const first = openPageTab(script, { browser, hash, fetch: pageFetch(calls) });
    await eventually(() => first.element('invite-start').hidden === false);
    expect(calls.map((c) => [c.path, c.status])).toEqual([['/remote-sign-in/invite/open', 200]]);
    expect(calls[0]!.body).toEqual({ invite: invite.token });
    const binding = calls[0]!.json.binding as string;
    expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.tab.address).toBe('/remote-sign-in/'); // the invite is cleared from the address bar, as before
    expect(first.session.get(KEY_INVITE)).toBe(invite.token); // the invite itself stays per tab
    expect(first.element('link-account').textContent).toBe('Sam Seller');
    expect(first.element('link-account-sep').hidden).toBe(false);
    expect(first.element('link-live').hidden).toBe(true);
    // The browser keeps the binding under a fingerprint of the invite; the invite itself is never in localStorage.
    const shelf = JSON.parse(browser.local!.get(KEY_SHELF)!);
    expect(Object.keys(shelf)).toEqual([fingerprintOf(invite.token)]);
    expect(JSON.stringify(shelf)).toContain(binding);
    expect([...browser.local!.keys(), ...browser.local!.values()].join(' ')).not.toContain(invite.token);

    // The tab is closed; the full invite address is opened again in a new tab of the same browser.
    const second = openPageTab(script, { browser, hash, fetch: pageFetch(calls) });
    await eventually(() => second.element('invite-start').hidden === false);
    expect(calls[1]).toMatchObject({ path: '/remote-sign-in/invite/open', status: 200, body: { invite: invite.token, binding } });
    expect(second.status()).toBe('Press Start when you are ready to sign in.');
    second.element('invite-start-button').click();
    await eventually(() => calls.length >= 4);
    expect(calls[2]).toMatchObject({ path: '/remote-sign-in/invite/start', status: 200, body: { invite: invite.token, binding } });
    expect(calls[3]).toMatchObject({ path: '/remote-sign-in/redeem', body: { token: calls[2]!.json.link, binding } });
    expect(second.element('link-live').hidden).toBe(false);

    // Another browser (its own localStorage, sgn-8) opens it too, with a new binding, and offers to continue the open sign-in.
    const otherBrowser: StandInBrowser = { local: new Map() };
    const other = openPageTab(script, { browser: otherBrowser, hash, fetch: pageFetch(calls) });
    await eventually(() => other.element('invite-start').hidden === false);
    const opened = calls.at(-1)!;
    expect(opened).toMatchObject({ path: '/remote-sign-in/invite/open', status: 200, body: { invite: invite.token }, json: { label: 'Sam Seller', open: true } });
    expect(opened.body.binding).toBeUndefined();
    const otherBinding = opened.json.binding as string;
    expect(otherBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(otherBinding).not.toBe(binding);
    expect(other.session.get(KEY_INVITE_BINDING)).toBe(otherBinding);
    expect(JSON.stringify(JSON.parse(otherBrowser.local!.get(KEY_SHELF)!)[fingerprintOf(invite.token)])).toContain(otherBinding);
    expect(other.element('invite-start-button').textContent).toBe('Continue sign-in');
    expect(other.element('link-account').textContent).toBe('Sam Seller');
    const beforeContinue = calls.length;
    other.element('invite-start-button').click();
    await eventually(() => calls.length >= beforeContinue + 2);
    expect(calls[beforeContinue]).toMatchObject({ path: '/remote-sign-in/invite/start', status: 200, body: { invite: invite.token, binding: otherBinding }, json: { resumed: true } });
    expect(calls[beforeContinue + 1]).toMatchObject({ path: '/remote-sign-in/redeem', status: 200, body: { token: calls[beforeContinue]!.json.link, binding: otherBinding } });
    expect(other.element('link-live').hidden).toBe(false);

    // The first browser opens it again in a new tab: its stored binding is stale, so the cloud gives it a new one, and the
    // page keeps the new one (tab and shelf) in place of the old.
    const back = openPageTab(script, { browser, hash, fetch: pageFetch(calls) });
    await eventually(() => back.element('invite-start').hidden === false);
    expect(calls.at(-1)).toMatchObject({ path: '/remote-sign-in/invite/open', status: 200, body: { invite: invite.token, binding } });
    const newer = calls.at(-1)!.json.binding as string;
    expect(newer).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newer).not.toBe(binding);
    expect(back.session.get(KEY_INVITE_BINDING)).toBe(newer);
    const backShelf = JSON.stringify(JSON.parse(browser.local!.get(KEY_SHELF)!)[fingerprintOf(invite.token)]);
    expect(backShelf).toContain(newer);
    expect(backShelf).not.toContain(binding);
    const beforeBack = calls.length;
    back.element('invite-start-button').click();
    await eventually(() => calls.length >= beforeBack + 2);
    expect(calls[beforeBack]).toMatchObject({ path: '/remote-sign-in/invite/start', status: 200, body: { invite: invite.token, binding: newer } });
    expect(calls[beforeBack + 1]).toMatchObject({ path: '/remote-sign-in/redeem', status: 200, body: { token: calls[beforeBack]!.json.link, binding: newer } });
  });

  it('a tab whose binding another browser replaced is told to reload, and the reload opens it with a new binding (sgn-8)', async () => {
    const script = await pageScript();
    const s = await signedOut();
    const invite = await makeInvite(s.accountId);
    const browser: StandInBrowser = { local: new Map() };
    const calls: PageCall[] = [];
    const tab = openPageTab(script, { browser, hash: `#invite.${invite.token}`, fetch: pageFetch(calls) });
    await eventually(() => tab.element('invite-start').hidden === false);
    const old = calls[0]!.json.binding as string;

    const other = await openSignInInvite(t.cloud, invite.token, undefined); // another browser opens it meanwhile
    secrets.push(other!.binding!);
    tab.element('invite-start-button').click();
    await eventually(() => calls.length === 2 && tab.element('invite-start').hidden === true);
    expect(calls[1]).toMatchObject({ path: '/remote-sign-in/invite/start', status: 404, body: { invite: invite.token, binding: old } });
    expect(tab.status()).toBe('This link was opened in another browser or tab since, or it has ended. Reload this page to use it here.');
    expect(tab.session.get(KEY_INVITE)).toBe(invite.token); // kept for the reload
    expect(tab.session.get(KEY_INVITE_BINDING)).toBeUndefined();
    expect(browser.local!.get(KEY_SHELF) ?? '{}').not.toContain(old);
    expect(await t.cloud.db.query('SELECT * FROM enrollment_sessions WHERE account_id = $1', [s.accountId])).toEqual([]);

    const reload = openPageTab(script, { browser, session: tab.session, fetch: pageFetch(calls) });
    await eventually(() => reload.element('invite-start').hidden === false);
    expect(calls[2]).toMatchObject({ path: '/remote-sign-in/invite/open', status: 200, body: { invite: invite.token } });
    expect(calls[2]!.body.binding).toBeUndefined();
    expect(reload.session.get(KEY_INVITE_BINDING)).toBe(calls[2]!.json.binding);
    expect((await inviteRow(t, invite.invite_id))['binding_hash']).toBe(sha256Hex(calls[2]!.json.binding));
  });

  it('still reads a binding a tab kept before sgn-6 and copies it to localStorage; without localStorage it works per tab as before', async () => {
    const script = await pageScript();
    const s = await openedInvite(); // bound by a tab that kept the binding in its sessionStorage only
    const calls: PageCall[] = [];
    const browser: StandInBrowser = { local: new Map() };
    const keptTab = () => new Map([[KEY_INVITE, s.invite.token], [KEY_INVITE_BINDING, s.binding]]);

    const reloaded = openPageTab(script, { browser, session: keptTab(), fetch: pageFetch(calls) }); // a reload: no invite in the address
    await eventually(() => reloaded.element('invite-start').hidden === false);
    expect(calls[0]).toMatchObject({ status: 200, body: { invite: s.invite.token, binding: s.binding } });
    expect(JSON.stringify(JSON.parse(browser.local!.get(KEY_SHELF)!)[fingerprintOf(s.invite.token)])).toContain(s.binding);
    const newTab = openPageTab(script, { browser, hash: `#invite.${s.invite.token}`, fetch: pageFetch(calls) });
    await eventually(() => newTab.element('invite-start').hidden === false);
    expect(calls[1]).toMatchObject({ status: 200, body: { invite: s.invite.token, binding: s.binding } });

    // A private window that refuses localStorage: the tab that bound still works with its binding; a new tab has none
    // to send and, since sgn-8, simply gets a new binding (it is then the latest browser).
    const privateWindow: StandInBrowser = { local: null };
    const keeps = openPageTab(script, { browser: privateWindow, session: keptTab(), fetch: pageFetch(calls) });
    await eventually(() => keeps.element('invite-start').hidden === false);
    expect(calls[2]).toMatchObject({ status: 200, body: { invite: s.invite.token, binding: s.binding } });
    expect(calls[2]!.json.binding).toBeUndefined();
    const fresh = openPageTab(script, { browser: privateWindow, hash: `#invite.${s.invite.token}`, fetch: pageFetch(calls) });
    await eventually(() => fresh.element('invite-start').hidden === false);
    expect(calls[3]).toMatchObject({ status: 200, body: { invite: s.invite.token } });
    expect(calls[3]!.body.binding).toBeUndefined();
    expect(fresh.session.get(KEY_INVITE_BINDING)).toBe(calls[3]!.json.binding);
  });

  it('keeps at most 5 invite bindings per browser, and drops one when the server answers that its invite is not valid', async () => {
    const script = await pageScript();
    const s = await signedOut();
    const invite = await makeInvite(s.accountId);
    const hash = `#invite.${invite.token}`;
    const older = Object.fromEntries([0, 1, 2, 3, 4].map((n) => [`00000000000000a${n}`, { b: `${'o'.repeat(42)}${n}`, t: 1000 + n }]));
    const browser: StandInBrowser = { local: new Map([[KEY_SHELF, JSON.stringify(older)]]) };
    const calls: PageCall[] = [];

    const first = openPageTab(script, { browser, hash, fetch: pageFetch(calls) });
    await eventually(() => first.element('invite-start').hidden === false);
    const kept = JSON.parse(browser.local!.get(KEY_SHELF)!);
    expect(Object.keys(kept).sort()).toEqual(['00000000000000a1', '00000000000000a2', '00000000000000a3', '00000000000000a4', fingerprintOf(invite.token)].sort());

    await revokeSignInInvite(t.cloud, t.admin, invite.invite_id);
    const again = openPageTab(script, { browser, hash, fetch: pageFetch(calls) });
    await eventually(() => again.status() === PAGE_NOT_VALID);
    expect(calls.at(-1)).toMatchObject({ status: 404, body: { invite: invite.token, binding: calls[0]!.json.binding } });
    expect(Object.keys(JSON.parse(browser.local!.get(KEY_SHELF)!)).sort()).toEqual(['00000000000000a1', '00000000000000a2', '00000000000000a3', '00000000000000a4']);
    expect(again.element('link-live').hidden).toBe(true);
  });

  it('drops the invite binding from the browser once a sign-in it started is COMPLETED, not after a cancel', async () => {
    const script = await pageScript();
    // A stand-in cloud for the page calls: binds the first browser, then wants that binding, as the real one does.
    const token = 'i'.repeat(43);
    const binding = 'b'.repeat(43);
    let bound = false;
    const answer = (status: number, json: Json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    const fakeCloud = async (url: string, init: Json) => {
      const body = JSON.parse(init.body);
      if (url === '/remote-sign-in/invite/open') {
        if (body.invite !== token) return answer(404, { error: 'LINK_NOT_VALID' });
        if (!bound && body.binding === undefined) return (bound = true), answer(200, { label: 'Sam Seller', open: false, binding });
        return body.binding === binding ? answer(200, { label: 'Sam Seller', open: false }) : answer(404, { error: 'LINK_NOT_VALID' });
      }
      if (url === '/remote-sign-in/invite/start') return body.binding === binding ? answer(200, { link: 'l'.repeat(43), resumed: false }) : answer(404, { error: 'LINK_NOT_VALID' });
      if (url === '/remote-sign-in/redeem') return answer(200, { ticket: 't'.repeat(43), label: 'Sam Seller' });
      return answer(404, { error: 'NOT_FOUND' });
    };
    const browser: StandInBrowser = { local: new Map() };
    const signIn = async (ending: string) => {
      const tab = openPageTab(script, { browser, hash: `#invite.${token}`, fetch: fakeCloud });
      await eventually(() => tab.element('invite-start').hidden === false);
      tab.element('invite-start-button').click();
      await eventually(() => tab.sockets.length === 1);
      tab.sockets[0]!.onmessage!({ data: JSON.stringify({ type: 'ended', state: ending }) });
      return tab;
    };
    await signIn('CANCELLED');
    expect(JSON.parse(browser.local!.get(KEY_SHELF)!)[fingerprintOf(token)]).toBeTruthy(); // the invite can start again
    const done = await signIn('COMPLETED');
    expect(done.status()).toBe('Done. You are signed in. You can close this page.');
    expect(browser.local!.get(KEY_SHELF) ?? '{}').not.toContain(binding);
    expect(done.session.get(KEY_INVITE_BINDING)).toBeUndefined();
  });

  it('serves the page with the invite Start box and the invite calls in its connect policy', async () => {
    const page = await call(server.url, 'GET', '/remote-sign-in/');
    const csp = String(page.headers['content-security-policy']);
    expect(csp).toContain(`connect-src ${ORIGIN}/remote-sign-in/redeem wss://signin.example.test/remote-sign-in/ws ${ORIGIN}/remote-sign-in/invite/;`);
    expect(page.text).toContain('data-testid="invite-start"');
    expect(page.text).toContain('data-testid="invite-start-button"');
    expect(page.text).toContain('data-testid="link-explain"');
    expect(page.text).toContain('id="link-screen"');
    expect(page.text).toContain("'invite.'");
    // sgn-6: no dangling colon before the account label is known; the label keeps its id and test id.
    expect(page.text).not.toContain('Sign in: <span');
    expect(page.text).toContain('<h1>Sign in<span id="link-account-sep" hidden>: </span><span id="link-account" data-testid="link-account"></span></h1>');
    const nonce = /script-src 'nonce-([A-Za-z0-9_-]+)'/.exec(csp)?.[1];
    const script = page.text.slice(page.text.indexOf(`<script nonce="${nonce}">`) + `<script nonce="${nonce}">`.length, page.text.lastIndexOf('</script>'));
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain('localStorage'); // the invite binding per browser profile (sgn-6)
    for (const p of ['/remote-sign-in/invite/open', '/remote-sign-in/invite/start']) {
      const res = await call(server.url, 'GET', p);
      expect(res.status, p).toBe(404);
      expect(res.headers['x-frame-options']).toBe('DENY');
    }
    // An invite secret is no ticket and no link.
    const s = await openedInvite();
    expect(await handshakeStatus(wsUrl(server.url, `/remote-sign-in/ws?ticket=${s.invite.token}`), { origin: ORIGIN })).toBe(401);
    expect((await redeemPage({ token: s.invite.token, binding: s.binding })).status).toBe(404);
  });

  it('shows admins the invite form on the accounts page, shows the invite once, and lets any staff turn it off', async () => {
    const s = await signedOut();
    const accounts = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(accounts.text).toContain(`action="/admin/accounts/${s.accountId}/remote-sign-in-invite"`);
    const missing = await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-invite`, { authorized_by: '' });
    expect(missing.status).toBe(400);
    const made = await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-invite`, { authorized_by: AUTHORIZED });
    expect(made.status).toBe(200);
    const url = /data-testid="remote-invite-url" readonly size="80" value="([^"]+)"/.exec(made.text)?.[1];
    expect(url).toMatch(/^https:\/\/signin\.example\.test\/remote-sign-in\/#invite\.[A-Za-z0-9_-]{43}$/);
    const token = url!.split('#invite.')[1]!;
    secrets.push(token);
    expect(made.text).toContain('7 days');
    // D51 (sgn-8): the page tells staff what the code does. Any browser, the latest takes over; no first-browser claim.
    expect(made.text).not.toContain('first browser');
    expect(made.text).toContain('in any browser');
    expect(made.text).toContain('the latest browser to open it is the one that can start the sign-in');
    expect(made.text).toContain('Anyone who has the invite can use it until it ends');

    const after = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: staff.cookie } });
    expect(after.text).toContain('data-testid="remote-invite-live"');
    expect(after.text).not.toContain(token); // shown once
    const live = (await t.cloud.db.one('SELECT invite_id FROM sign_in_invites WHERE account_id = $1 AND revoked_at IS NULL', [s.accountId]))!;
    expect(after.text).toContain(`/admin/remote-sign-in-invites/${live['invite_id']}/revoke`);

    const op = await operatorOf(t);
    const operator = await dashboardSession(t.cloud, op.email, op.password);
    secrets.push(operator.sessionToken);
    const opPage = await call(server.url, 'GET', '/admin/accounts', { headers: { cookie: operator.cookie } });
    expect(opPage.text).toContain('data-testid="remote-invite-live"');
    expect(opPage.text).not.toContain(`action="/admin/accounts/${s.accountId}/remote-sign-in-invite"`);
    expect((await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-invite`, { authorized_by: AUTHORIZED }, operator)).status).toBe(403);
    expect((await dashPost(`/admin/remote-sign-in-invites/${live['invite_id']}/revoke`, {}, operator)).status).toBe(303);
    expect((await inviteRow(t, String(live['invite_id'])))['revoked_by']).toBe(op.userId);

    const outsider = await otherTenantAdmin(t);
    const outsiderSession = await dashboardSession(t.cloud, outsider.email, outsider.password);
    secrets.push(outsiderSession.sessionToken);
    expect((await dashPost(`/admin/accounts/${s.accountId}/remote-sign-in-invite`, { authorized_by: AUTHORIZED }, outsiderSession)).status).toBe(404);
  });

  it('writes no invite, binding, link, ticket, session token or typed text to any log line or table', async () => {
    const s = await inviteViewing();
    s.viewer.type(TYPED);
    await s.worker.waitFor((m) => m.type === 'text');
    await s.viewer.close();
    await s.worker.close();

    const known = [...new Set(secrets)].filter((x) => x.length >= 8);
    expect(known.length).toBeGreaterThan(10);
    const dir = mkdtempSync(path.join(tmpdir(), 'sgn4-scan-'));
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
