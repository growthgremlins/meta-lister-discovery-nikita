// Task acc-1 (D45, the dashboard goes public): the optional second, public listener. Plain HTTP on loopback behind
// Tailscale Funnel; it serves only /admin/* and, when remote sign-in is on, /remote-sign-in/*. It starts with
// optional or required staff 2FA (owner decision 2026-11-21: basic login), sends the hardening headers, ends idle staff sessions sooner, and leaves the private listener as
// it was. Cloud on PGlite, real HTTP. Every password below is a TEST FIXTURE made in this file.
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientAddress, isHttps } from '../src/cloud/dashboard/session.js';
import {
  isPublicPath,
  markPublicRequest,
  parsePublicListen,
  publicListenContainerProblem,
  publicDashboardProblem,
  publicIdleMinutesProblem,
} from '../src/cloud/public-listener.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { createLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;
let clock = Date.parse('2026-11-20T09:00:00Z');
const logLines: string[] = [];
const logger = createLogger({ svc: 'cloud' }, (line) => void logLines.push(line));

beforeAll(async () => {
  t = await openTestCloud({ staffTwoFactor: 'required' });
  server = await startCloudServer({
    cloud: t.cloud,
    reaperIntervalMs: 0,
    logger,
    publicListener: { host: '127.0.0.1', port: 0, idleMinutes: 30, now: () => clock },
  });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

let counter = 0;
const PASSWORD = 'fixture-staff-password-public';

/** TEST FIXTURE: an operator with a labelled fixture password (no 2FA yet, so a session stops at enrolment). */
async function staffOf() {
  const who = { email: `staff${++counter}@public-listener.test`, password: PASSWORD };
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: who.email, role: 'operator', password: who.password });
  return who;
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

async function signIn(client: CookieClient, who: { email: string; password: string }, headers: Record<string, string> = {}) {
  const form = await client.text('/admin/login');
  return client.request('/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams({ email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' }).toString(),
  });
}

/** A request with the path exactly as written (fetch would normalise dot segments away). */
function rawRequest(base: string, rawPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: url.hostname, port: url.port, path: rawPath, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => (body += c.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('public listener: what it serves', () => {
  it('serves the sign-in page with the hardening headers and a Secure cookie', async () => {
    expect(server.publicUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const res = await fetch(`${server.publicUrl}/admin/login`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => c.startsWith('ml_login=') && /;\s*Secure/i.test(c) && /HttpOnly/i.test(c))).toBe(true);
  });

  it('answers 404 with the headers to /v1/*, /healthz, / and anything outside /admin', async () => {
    for (const p of ['/v1/admin/tenants', '/v1/device/jobs/claim', '/v1/admin/alerts', '/healthz', '/', '/administrator', '/remote-sign-in/', '/favicon.ico']) {
      const res = await fetch(`${server.publicUrl}${p}`, { redirect: 'manual' });
      expect(res.status, p).toBe(404);
      expect(await res.json(), p).toEqual({ error: 'NOT_FOUND' });
      expect(res.headers.get('strict-transport-security'), p).toBe('max-age=31536000');
    }
    const post = await fetch(`${server.publicUrl}/v1/device/pair`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(post.status).toBe(404);
  });

  it('answers 404 to paths that only reach /v1 or /healthz after dot segments or backslashes', async () => {
    for (const p of ['/admin/../v1/admin/tenants', '/admin/%2e%2e/healthz', '/admin/%2E%2E/v1/admin/tenants', '/admin\\..\\healthz', 'admin/login', '//v1/admin/tenants']) {
      const res = await rawRequest(server.publicUrl!, p);
      // Node's own parser answers 400 to a target without a leading slash, before any handler runs.
      expect(p.startsWith('/') ? [404] : [400, 404], p).toContain(res.status);
      expect(res.body, p).not.toContain('"ok":true');
    }
  });

  it('refuses a device websocket upgrade and any other non-dashboard upgrade', async () => {
    const url = new URL(server.publicUrl!);
    for (const p of ['/v1/device/enrollments/enr_abc123/stream', '/healthz', '/remote-sign-in/ws']) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: url.hostname,
          port: url.port,
          path: p,
          headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
        });
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('upgrade', () => resolve(101));
        req.on('error', reject);
        req.end();
      });
      expect(status, p).toBe(404);
    }
  });

  it('trusts the forwarded client address only on the public listener', async () => {
    const who = { email: 'nobody@public-listener.test', password: 'wrong-fixture-password' };
    const saved = t.cloud.config.staffLoginAddressBurst;
    t.cloud.config.staffLoginAddressBurst = 2;
    try {
      // Private listener, trust_proxy off: a typed X-Forwarded-For is ignored, the loopback peer is never throttled.
      const priv = new CookieClient(server.url);
      for (let i = 0; i < 4; i++) {
        const res = await signIn(priv, { ...who, email: `p${i}-${who.email}` }, { 'x-forwarded-for': '203.0.113.77' });
        expect(res.status).toBe(401);
      }
      // Public listener: the last X-Forwarded-For entry (written by Funnel) is the client, so its bucket runs dry.
      const pub = new CookieClient(server.publicUrl!);
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await signIn(pub, { ...who, email: `q${i}-${who.email}` }, { 'x-forwarded-for': '198.51.100.1, 203.0.113.78' });
        statuses.push(res.status);
      }
      expect(statuses).toEqual([401, 401, 429, 429]);
    } finally {
      t.cloud.config.staffLoginAddressBurst = saved;
    }
    const fake = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.9' } } as unknown as http.IncomingMessage;
    expect(clientAddress(fake, false)).toBe('127.0.0.1');
    expect(isHttps(fake)).toBe(false);
    markPublicRequest(fake);
    expect(clientAddress(fake, false)).toBe('203.0.113.9');
    expect(isHttps(fake)).toBe(true);
  });
});

describe('public listener: staff sessions', () => {
  it('signs in there (held at 2FA enrolment) and ends a session idle for longer than the setting', async () => {
    const who = await staffOf();
    const client = new CookieClient(server.publicUrl!);
    const res = await signIn(client, who);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/2fa');
    expect(res.headers.getSetCookie().some((c) => c.startsWith('ml_staff=') && /;\s*Secure/i.test(c))).toBe(true);
    const token = client.cookies.get('ml_staff')!;
    expect(token).toBeTruthy();

    clock += 29 * 60_000;
    expect((await client.text('/admin/2fa')).status).toBe(200);
    clock += 29 * 60_000; // used a minute ago: still on
    expect((await client.text('/admin/2fa')).status).toBe(200);

    clock += 31 * 60_000;
    const idle = await client.request('/admin/2fa');
    expect(idle.status).toBe(303);
    expect(idle.headers.get('location')).toBe('/admin/login?next=%2Fadmin%2F2fa');
    expect(idle.headers.getSetCookie().some((c) => c.startsWith('ml_staff=;') && /Max-Age=0/i.test(c))).toBe(true);
    expect(client.cookies.has('ml_staff')).toBe(false);
    // The token row is gone, so the token no longer works anywhere, the private listener included.
    expect(await t.cloud.db.one('SELECT 1 FROM staff_tokens WHERE token_hash = $1', [sha256Hex(token)])).toBeFalsy();
    const priv = new CookieClient(server.url);
    priv.cookies.set('ml_staff', token);
    expect((await priv.text('/admin/2fa')).status).toBe(303);
  });

  it('treats a session that was not signed in on the public listener as signed out there', async () => {
    const who = await staffOf();
    const priv = new CookieClient(server.url);
    expect((await signIn(priv, who)).status).toBe(303);
    const token = priv.cookies.get('ml_staff')!;
    expect((await priv.text('/admin/2fa')).status).toBe(200);

    const pub = new CookieClient(server.publicUrl!);
    pub.cookies.set('ml_staff', token);
    const res = await pub.text('/admin/2fa');
    expect(res.status).toBe(303);
    expect(res.location).toBe('/admin/login?next=%2Fadmin%2F2fa');
    // Not ended: the private session goes on (browsers share cookies across ports of one host).
    expect((await priv.text('/admin/2fa')).status).toBe(200);
  });

  it('refuses the dashboard viewer socket for an idle session', async () => {
    const who = await staffOf();
    const client = new CookieClient(server.publicUrl!);
    expect((await signIn(client, who)).status).toBe(303);
    const token = client.cookies.get('ml_staff')!;
    clock += 31 * 60_000;
    const url = new URL(server.publicUrl!);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: url.hostname,
        port: url.port,
        path: '/admin/enrollments/enr_abc123/view',
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          cookie: `ml_staff=${token}`,
        },
      });
      req.on('response', (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      });
      req.on('upgrade', () => resolve(101));
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(401);
    expect(await t.cloud.db.one('SELECT 1 FROM staff_tokens WHERE token_hash = $1', [sha256Hex(token)])).toBeFalsy();
  });
});

describe('private listener: unchanged', () => {
  it('still serves /healthz, the device and admin APIs, without HSTS, and keeps plain cookies over plain HTTP', async () => {
    const health = await fetch(`${server.url}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect(health.headers.get('strict-transport-security')).toBeNull();
    const admin = await fetch(`${server.url}/v1/admin/tenants`);
    expect(admin.status).toBe(401);
    const device = await fetch(`${server.url}/v1/device/jobs/claim`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    expect(device.status).not.toBe(404); // answered by the device API (no token), as before
    const login = await fetch(`${server.url}/admin/login`);
    expect(login.status).toBe(200);
    expect(login.headers.get('strict-transport-security')).toBeNull();
    expect(login.headers.getSetCookie().some((c) => c.startsWith('ml_login=') && !/;\s*Secure/i.test(c))).toBe(true);
    // A typed X-Forwarded-Proto still only adds the Secure flag, as before.
    const viaProxy = await fetch(`${server.url}/admin/login`, { headers: { 'x-forwarded-proto': 'https' } });
    expect(viaProxy.headers.getSetCookie().some((c) => c.startsWith('ml_login=') && /;\s*Secure/i.test(c))).toBe(true);
  });

  it('starts no second listener without the option', async () => {
    const t2 = await openTestCloud();
    const plain = await startCloudServer({ cloud: t2.cloud, reaperIntervalMs: 0, logger });
    try {
      expect(plain.publicUrl).toBeUndefined();
    } finally {
      await plain.close();
      await t2.close();
    }
  });
});

describe('remote sign-in on the public listener', () => {
  it('serves /remote-sign-in/ there only when the feature is on', async () => {
    const t2 = await openTestCloud({ staffTwoFactor: 'required' });
    const on = await startCloudServer({
      cloud: t2.cloud,
      reaperIntervalMs: 0,
      logger,
      remoteSignIn: { origin: 'http://127.0.0.1:1', allowLoopbackHttp: true },
      publicListener: { host: '127.0.0.1', port: 0 },
    });
    try {
      const page = await fetch(`${on.publicUrl}/remote-sign-in/`);
      expect(page.status).toBe(200);
      expect(page.headers.get('strict-transport-security')).toBe('max-age=31536000');
      expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect((await fetch(`${on.publicUrl}/admin/login`)).status).toBe(200);
      expect((await fetch(`${on.publicUrl}/v1/admin/remote-sign-in-links/x/revoke`, { method: 'POST' })).status).toBe(404);
    } finally {
      await on.close();
      await t2.close();
    }
  });
});

describe('preconditions', () => {
  it('starts the public listener with optional 2FA (owner decision 2026-11-21, D45) and warns once, and with required 2FA', async () => {
    for (const mode of ['optional', 'required'] as const) {
      const t2 = await openTestCloud({ staffTwoFactor: mode });
      const lines: string[] = [];
      const log2 = createLogger({ svc: 'cloud' }, (line) => void lines.push(line));
      const s2 = await startCloudServer({ cloud: t2.cloud, reaperIntervalMs: 0, logger: log2, publicListener: { host: '127.0.0.1', port: 0 } });
      try {
        expect((await fetch(`${s2.publicUrl}/admin/login`, { redirect: 'manual' })).status).toBe(200);
        expect((await fetch(`${s2.publicUrl}/v1/admin/tenants`, { redirect: 'manual' })).status).toBe(404);
        const warned = lines.filter((l) => l.includes('public dashboard without required 2FA (owner decision 2026-11-21, D45)'));
        expect(warned).toHaveLength(mode === 'optional' ? 1 : 0);
      } finally {
        await s2.close();
        await t2.close();
      }
    }
  });

  it('still refuses a non-loopback public address', async () => {
    const t2 = await openTestCloud();
    try {
      await expect(
        startCloudServer({ cloud: t2.cloud, reaperIntervalMs: 0, logger, publicListener: { host: '0.0.0.0', port: 0 } }),
      ).rejects.toThrow();
    } finally {
      await t2.close();
    }
  });

  it('inside a container (pub-2) accepts 0.0.0.0 only, and only with inContainer', async () => {
    const t2 = await openTestCloud();
    try {
      for (const host of ['10.0.0.5', '::', '192.168.1.50']) {
        await expect(
          startCloudServer({ cloud: t2.cloud, reaperIntervalMs: 0, logger, publicListener: { host, port: 0, inContainer: true } }),
        ).rejects.toThrow(/loopback address only/);
      }
      await expect(
        startCloudServer({ cloud: t2.cloud, reaperIntervalMs: 0, logger, publicListener: { host: '0.0.0.0', port: 0, inContainer: false } }),
      ).rejects.toThrow(/loopback address only/);
    } finally {
      await t2.close();
    }
  });

  // Binding every interface on a Windows PC can raise a firewall prompt, so the bind itself runs on Linux (CI) only.
  it.skipIf(process.platform === 'win32')('inside a container (pub-2) binds 0.0.0.0 for the public listener', async () => {
    const t2 = await openTestCloud();
    const s2 = await startCloudServer({ cloud: t2.cloud, reaperIntervalMs: 0, logger, publicListener: { host: '0.0.0.0', port: 0, inContainer: true } });
    try {
      expect(s2.publicUrl).toMatch(/^http:\/\/0\.0\.0\.0:[0-9]+$/);
      const port = new URL(s2.publicUrl!).port;
      expect((await fetch(`http://127.0.0.1:${port}/admin/login`, { redirect: 'manual' })).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${port}/healthz`, { redirect: 'manual' })).status).toBe(404);
    } finally {
      await s2.close();
      await t2.close();
    }
  });

  it('checks the settings', () => {
    expect(parsePublicListen('127.0.0.1:8480')).toEqual({ host: '127.0.0.1', port: 8480 });
    expect(parsePublicListen('[::1]:8480')).toEqual({ host: '::1', port: 8480 });
    expect(parsePublicListen('localhost:8480')).toEqual({ host: 'localhost', port: 8480 });
    for (const bad of ['0.0.0.0:8480', '100.64.0.1:8480', 'cloudhost:8480', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:70000', ':8480', '127.0.0.1:84a0']) {
      expect(parsePublicListen(bad), bad).toHaveProperty('problem');
    }
    // Task pub-2: inside a container (META_LISTER_PUBLIC_LISTEN_CONTAINER=yes) exactly 0.0.0.0:<port> is also accepted.
    expect(parsePublicListen('0.0.0.0:8480', { inContainer: true })).toEqual({ host: '0.0.0.0', port: 8480 });
    expect(parsePublicListen('127.0.0.1:8480', { inContainer: true })).toEqual({ host: '127.0.0.1', port: 8480 });
    expect(parsePublicListen('0.0.0.0:8480', { inContainer: false })).toHaveProperty('problem');
    for (const bad of ['10.0.0.5:8480', '[::]:8480', '::', '[::]', '100.64.0.1:8480', 'cloudhost:8480', '0.0.0.0:0', '0.0.0.0', '00.0.0.0:8480']) {
      expect(parsePublicListen(bad, { inContainer: true }), bad).toHaveProperty('problem');
    }
    expect(publicListenContainerProblem('yes')).toBeNull();
    for (const bad of ['no', 'YES', '1', 'true', 'yes please']) expect(publicListenContainerProblem(bad), bad).not.toBeNull();
    expect(publicListenContainerProblem('maybe')).not.toContain('maybe');

    expect(publicIdleMinutesProblem('30')).toBeNull();
    expect(publicIdleMinutesProblem('0')).not.toBeNull();
    expect(publicIdleMinutesProblem('1441')).not.toBeNull();
    expect(publicIdleMinutesProblem('ten')).not.toBeNull();

    const base = t.cloud.config;
    expect(publicDashboardProblem(base)).toBeNull();
    expect(publicDashboardProblem({ ...base, staffTwoFactor: 'optional' })).toBeNull();
    expect(publicDashboardProblem({ ...base, staffLoginMaxFailures: 0 })).not.toBeNull();
    expect(publicDashboardProblem({ ...base, staffLockoutSeconds: 0 })).not.toBeNull();
    expect(publicDashboardProblem({ ...base, staffLoginAddressBurst: 0 })).not.toBeNull();

    expect(isPublicPath('/admin', false)).toBe(true);
    expect(isPublicPath('/admin/jobs', false)).toBe(true);
    expect(isPublicPath('/administrator', false)).toBe(false);
    expect(isPublicPath('/remote-sign-in/', false)).toBe(false);
    expect(isPublicPath('/remote-sign-in/', true)).toBe(true);
    expect(isPublicPath('/remote-sign-in', true)).toBe(true);
    expect(isPublicPath('/remote-sign-inx', true)).toBe(false);
    expect(isPublicPath('/v1/admin/tenants', true)).toBe(false);
    expect(isPublicPath('/healthz', true)).toBe(false);
    // The Sold page (sold-2): public only while its setting is on, and only its own path.
    expect(isPublicPath('/sold/', true)).toBe(false);
    expect(isPublicPath('/sold/', false, false)).toBe(false);
    expect(isPublicPath('/sold', false, true)).toBe(true);
    expect(isPublicPath('/sold/', false, true)).toBe(true);
    expect(isPublicPath('/sold/car/v1', false, true)).toBe(true);
    expect(isPublicPath('/soldx', false, true)).toBe(false);
    expect(isPublicPath('/remote-sign-in/', false, true)).toBe(false);
    expect(isPublicPath('/v1/device/heartbeat', true, true)).toBe(false);
  });

  it('main.ts stops with exit 2 on a non-loopback public address or a bad 2FA or idle value', async () => {
    const dir = mkdtempSync(path.join(process.env['TEMP'] ?? tmpdir(), 'public-listener-'));
    try {
      for (const [extra, message] of [
        [{ META_LISTER_PUBLIC_LISTEN: '127.0.0.1:8480', META_LISTER_STAFF_2FA: 'sometimes' }, /Not starting: META_LISTER_STAFF_2FA /],
        [{ META_LISTER_PUBLIC_LISTEN: '0.0.0.0:8480', META_LISTER_STAFF_2FA: 'required' }, /Not starting: META_LISTER_PUBLIC_LISTEN /],
        [{ META_LISTER_PUBLIC_IDLE_MINUTES: '0' }, /Not starting: META_LISTER_PUBLIC_IDLE_MINUTES /],
        [{ META_LISTER_PUBLIC_LISTEN: '0.0.0.0:8480', META_LISTER_PUBLIC_LISTEN_CONTAINER: 'sure-thing' }, /Not starting: META_LISTER_PUBLIC_LISTEN_CONTAINER /],
        [{ META_LISTER_PUBLIC_LISTEN: '10.0.0.5:8480', META_LISTER_PUBLIC_LISTEN_CONTAINER: 'yes' }, /Not starting: META_LISTER_PUBLIC_LISTEN /],
      ] as const) {
        const err = (await runEntry('src/cloud/main.ts', cleanEnv({ CLOUD_DATA_DIR: dir, CLOUD_PORT: '0', ...extra })).then(
          () => null,
          (e: unknown) => e,
        )) as { code?: number; stderr?: string } | null;
        expect(err?.code).toBe(2);
        expect(err?.stderr).toMatch(message);
        expect(err?.stderr).not.toContain('sure-thing');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
