// Task dsh-1a (D45, the dashboard goes public): wrong-password limits and lockout without account enumeration, and the
// Staff page (/admin/staff) with its role rules, one-time passwords and session ends. Cloud on PGlite, real HTTP.
import type { IncomingMessage } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clientAddress, csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { attemptStaffLogin, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;
let otherTenantId: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  otherTenantId = (await createTenant(t.cloud, 'Other Tenant B')).tenant_id;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

let counter = 0;
const PASSWORD = 'fixture-staff-password-1';

/** TEST FIXTURE: a staff member with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator') {
  const who = { email: `staff${++counter}@security.test`, password: PASSWORD };
  const row = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, userId: row['user_id'] as string };
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

/** One sign-in attempt through the real form. */
async function tryLogin(client: CookieClient, email: string, password: string) {
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email, password, csrf: csrfFrom(form.body), next: '' });
  return { status: res.status, location: res.headers.get('location'), body: await res.text() };
}

async function signIn(who: { email: string; password: string }) {
  const client = new CookieClient(server.url);
  const res = await tryLogin(client, who.email, who.password);
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return { client, csrf: csrfToken(t.cloud, token) };
}

/** The page without its per-request CSRF values, so two answers can be compared byte for byte. */
const stripCsrf = (html: string) => html.replace(/name="csrf" value="[^"]+"/g, 'name="csrf" value=""');

async function auditRows(action: string) {
  return t.cloud.db.query('SELECT tenant_id, actor_type, actor_id, target, data FROM audit_events WHERE action = $1 ORDER BY at, audit_id', [action]);
}

async function allAuditText(): Promise<string> {
  return JSON.stringify(await t.cloud.db.query('SELECT action, target, data FROM audit_events'));
}

describe('wrong-password limits and lockout', () => {
  it('locks an email after 5 failures in the window, refuses even the right password, and releases after the window', async () => {
    const who = await staffOf(t.tenantId, 'operator');
    const client = new CookieClient(server.url);
    for (let i = 0; i < 5; i += 1) {
      const res = await tryLogin(client, who.email, `wrong-password-${i}`);
      expect(res.status).toBe(401);
      expect(res.body).toContain('Wrong email or password.');
    }
    const locked = await tryLogin(client, who.email, who.password);
    expect(locked.status).toBe(429);
    expect(locked.body).toContain('Too many sign-in attempts');
    expect(client.cookies.has('ml_staff')).toBe(false);

    const failed = (await auditRows('STAFF_LOGIN_FAILED')).filter((r) => r['data']['email_masked'] === 's***@security.test' && r['target'] === who.userId);
    expect(failed.length).toBeGreaterThanOrEqual(6);
    const lockRows = (await auditRows('STAFF_LOCKED')).filter((r) => r['target'] === who.userId);
    expect(lockRows).toHaveLength(1);
    expect(lockRows[0]!['data']).toMatchObject({ failures: 5, lock_seconds: 900 });
    const text = await allAuditText();
    expect(text).not.toContain(who.email);
    expect(text).not.toContain('wrong-password-');
    expect(text).not.toContain(PASSWORD);

    // The window passes (rows backdated instead of waiting 15 minutes): the right password works again.
    await t.cloud.db.query("UPDATE staff_login_locks SET locked_until = now() - interval '1 second'");
    const after = await tryLogin(client, who.email, who.password);
    expect(after.status).toBe(303);
    expect(client.cookies.has('ml_staff')).toBe(true);
    const row = await t.cloud.db.one('SELECT last_sign_in_at FROM staff_users WHERE user_id = $1', [who.userId]);
    expect(row!['last_sign_in_at']).not.toBeNull();
  });

  it('counts only failures inside the window and clears them after a good sign-in', async () => {
    const who = await staffOf(t.tenantId, 'operator');
    const client = new CookieClient(server.url);
    for (let i = 0; i < 4; i += 1) expect((await tryLogin(client, who.email, 'nope-nope-nope')).status).toBe(401);
    await t.cloud.db.query("UPDATE staff_login_failures SET failed_at = failed_at - interval '16 minutes'");
    for (let i = 0; i < 4; i += 1) expect((await tryLogin(client, who.email, 'nope-nope-nope')).status).toBe(401);
    expect((await tryLogin(client, who.email, who.password)).status).toBe(303);
    for (let i = 0; i < 4; i += 1) expect((await tryLogin(new CookieClient(server.url), who.email, 'nope-nope-nope')).status).toBe(401);
    expect((await tryLogin(new CookieClient(server.url), who.email, who.password)).status).toBe(303);
  });

  it('answers an unknown email exactly like a wrong password, also once locked, and on the JSON login', async () => {
    const who = await staffOf(t.tenantId, 'operator');
    const unknown = `nobody${++counter}@security.test`;
    const a = new CookieClient(server.url);
    const b = new CookieClient(server.url);
    for (let i = 0; i < 6; i += 1) {
      const wrong = await tryLogin(a, who.email, 'wrong-password-x');
      const missing = await tryLogin(b, unknown, 'wrong-password-x');
      expect(missing.status).toBe(wrong.status);
      expect(stripCsrf(missing.body)).toBe(stripCsrf(wrong.body));
      expect(wrong.status).toBe(i < 5 ? 401 : 429);
    }
    expect((await auditRows('STAFF_LOCKED')).some((r) => r['target'] === null && r['data']['email_masked'] === 'n***@security.test')).toBe(true);

    const fresh = await staffOf(t.tenantId, 'operator');
    const api = async (email: string) => {
      const res = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'wrong-password-y' }) });
      return { status: res.status, body: await res.text() };
    };
    const apiWrong = await api(fresh.email);
    const apiMissing = await api(`nobody${++counter}@security.test`);
    expect(apiWrong.status).toBe(401);
    expect(apiMissing).toEqual(apiWrong);
  });

  it('spends similar time on an unknown email and a wrong password (both run the password hash)', async () => {
    const who = await staffOf(t.tenantId, 'operator');
    const time = async (email: string) => {
      const started = process.hrtime.bigint();
      const result = await attemptStaffLogin(t.cloud, { email, password: 'wrong-password-z', address: null });
      expect(result.ok).toBe(false);
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    const known: number[] = [];
    const missing: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      known.push(await time(who.email));
      missing.push(await time(`ghost${++counter}@security.test`));
    }
    const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
    expect(median(missing)).toBeGreaterThan(median(known) * 0.3);
    expect(median(known)).toBeGreaterThan(median(missing) * 0.3);
  });

  it('throttles one client address with a token bucket, and reads a forwarded address only when told to trust the proxy', async () => {
    const own = await openTestCloud({ staffLoginAddressBurst: 3, staffLoginAddressRefillSeconds: 600 });
    try {
      const who = (await createStaffUser(own.cloud, { tenantId: own.tenantId, email: 'bucket@security.test', role: 'operator', password: PASSWORD }))['email'] as string;
      for (let i = 0; i < 3; i += 1) {
        expect(await attemptStaffLogin(own.cloud, { email: `x${i}@security.test`, password: 'wrong-password-b', address: '203.0.113.7' })).toMatchObject({ ok: false, reason: 'WRONG' });
      }
      expect(await attemptStaffLogin(own.cloud, { email: who, password: PASSWORD, address: '203.0.113.7' })).toMatchObject({ ok: false, reason: 'THROTTLED' });
      expect(await attemptStaffLogin(own.cloud, { email: who, password: PASSWORD, address: '198.51.100.9' })).toMatchObject({ ok: true });
      const throttled = await own.cloud.db.query("SELECT data FROM audit_events WHERE action = 'STAFF_LOGIN_THROTTLED'");
      expect(throttled).toHaveLength(1);
      expect(throttled[0]!['data']).toMatchObject({ address: '203.0.113.7' });
      // The bucket refills with time.
      await own.cloud.db.query("UPDATE staff_login_buckets SET updated_at = updated_at - interval '700 seconds'");
      expect(await attemptStaffLogin(own.cloud, { email: who, password: PASSWORD, address: '203.0.113.7' })).toMatchObject({ ok: true });
    } finally {
      await own.close();
    }

    const req = (remote: string, forwarded?: string) =>
      ({ socket: { remoteAddress: remote }, headers: forwarded ? { 'x-forwarded-for': forwarded } : {} }) as unknown as IncomingMessage;
    expect(clientAddress(req('127.0.0.1', '203.0.113.7'), false)).toBe('127.0.0.1');
    expect(clientAddress(req('127.0.0.1', '10.0.0.1, 203.0.113.7'), true)).toBe('203.0.113.7');
    expect(clientAddress(req('::ffff:192.0.2.4'), true)).toBe('192.0.2.4');
    expect(clientAddress(req('127.0.0.1', 'not an address'), true)).toBe('127.0.0.1');
  });
});

describe('the Staff page', () => {
  it('lets an operator neither open nor use it, but every user may change their own password', async () => {
    const op = await staffOf(t.tenantId, 'operator');
    const target = await staffOf(t.tenantId, 'operator');
    const { client, csrf } = await signIn(op);
    expect((await client.text('/admin/staff')).status).toBe(403);
    expect((await client.postForm('/admin/staff', { csrf, email: 'new@security.test', role: 'operator', tenant_id: t.tenantId })).status).toBe(403);
    expect((await client.postForm(`/admin/staff/${target.userId}/disable`, { csrf })).status).toBe(403);
    expect((await client.text('/admin/password')).status).toBe(200);
    expect(await t.cloud.db.one('SELECT 1 FROM staff_users WHERE email = $1', ['new@security.test'])).toBeUndefined();
  });

  it('keeps a tenant admin inside their tenant and below platform admin, and away from their own role', async () => {
    const admin = await staffOf(t.tenantId, 'tenant_admin');
    const mine = await staffOf(t.tenantId, 'operator');
    const theirs = await staffOf(otherTenantId, 'operator');
    const platform = await staffOf(null, 'platform_admin');
    const { client, csrf } = await signIn(admin);

    const page = await client.text('/admin/staff');
    expect(page.status).toBe(200);
    expect(page.body).toContain(mine.email);
    expect(page.body).not.toContain(theirs.email);
    expect(page.body).not.toContain(platform.email);
    expect(page.body).not.toContain('value="platform_admin"');

    expect((await client.postForm(`/admin/staff/${theirs.userId}/disable`, { csrf })).status).toBe(404);
    expect((await client.postForm(`/admin/staff/${theirs.userId}/reset-password`, { csrf })).status).toBe(404);
    expect((await client.postForm(`/admin/staff/${platform.userId}/disable`, { csrf })).status).toBe(404);
    expect((await client.postForm('/admin/staff', { csrf, email: 'pa@security.test', role: 'platform_admin', tenant_id: '' })).status).toBe(403);
    expect((await client.postForm('/admin/staff', { csrf, email: 'other@security.test', role: 'operator', tenant_id: otherTenantId })).status).toBe(404);
    expect((await client.postForm(`/admin/staff/${mine.userId}/role`, { csrf, role: 'platform_admin' })).status).toBe(403);
    expect((await client.postForm(`/admin/staff/${admin.userId}/role`, { csrf, role: 'operator' })).status).toBe(403);
    expect((await client.postForm(`/admin/staff/${admin.userId}/disable`, { csrf })).status).toBe(403);
    expect((await client.postForm(`/admin/staff/${mine.userId}/disable`, { csrf: 'forged' })).status).toBe(403);
    expect(await t.cloud.db.one('SELECT 1 FROM staff_users WHERE email = ANY($1)', [['pa@security.test', 'other@security.test']])).toBeUndefined();
    expect((await t.cloud.db.one('SELECT status FROM staff_users WHERE user_id = $1', [mine.userId]))!['status']).toBe('ACTIVE');

    const promoted = await client.postForm(`/admin/staff/${mine.userId}/role`, { csrf, role: 'tenant_admin' });
    expect(promoted.status).toBe(303);
    expect((await t.cloud.db.one('SELECT role FROM staff_users WHERE user_id = $1', [mine.userId]))!['role']).toBe('tenant_admin');
    expect((await auditRows('STAFF_ROLE_CHANGED')).some((r) => r['target'] === mine.userId && r['actor_id'] === admin.userId)).toBe(true);
  });

  it('lets a platform admin see and manage every tenant', async () => {
    const platform = await staffOf(null, 'platform_admin');
    const theirs = await staffOf(otherTenantId, 'operator');
    const { client, csrf } = await signIn(platform);
    const page = await client.text('/admin/staff');
    expect(page.body).toContain(theirs.email);
    expect(page.body).toContain('Other Tenant B');
    expect((await client.postForm(`/admin/staff/${theirs.userId}/role`, { csrf, role: 'tenant_admin' })).status).toBe(303);
    const added = await client.postForm('/admin/staff', { csrf, email: `pa${++counter}@security.test`, role: 'platform_admin', tenant_id: '' });
    expect(added.status).toBe(201);
  });

  it('adds a user with a one-time password shown once, which must be changed at first sign-in', async () => {
    const admin = await staffOf(t.tenantId, 'tenant_admin');
    const { client, csrf } = await signIn(admin);
    const email = `fresh${++counter}@security.test`;
    const added = await client.postForm('/admin/staff', { csrf, email, role: 'operator', tenant_id: '' });
    expect(added.status).toBe(201);
    const body = await added.text();
    const match = /<code class="code" id="one-time">([^<]+)<\/code>/.exec(body);
    expect(match).not.toBeNull();
    const oneTime = match![1]!;
    expect(oneTime.length).toBeGreaterThanOrEqual(16);
    const row = (await t.cloud.db.one('SELECT user_id, tenant_id, role, must_change_password FROM staff_users WHERE email = $1', [email]))!;
    expect(row).toMatchObject({ tenant_id: t.tenantId, role: 'operator', must_change_password: true });
    expect((await client.text('/admin/staff')).body).not.toContain(oneTime);
    expect(await allAuditText()).not.toContain(oneTime);
    expect((await auditRows('STAFF_USER_CREATED')).some((r) => r['target'] === row['user_id'] && r['actor_id'] === admin.userId)).toBe(true);

    // First sign-in: straight to the password page; every other page and the JSON API stay closed.
    const user = new CookieClient(server.url);
    const first = await tryLogin(user, email, oneTime);
    expect(first.status).toBe(303);
    expect(first.location).toBe('/admin/password');
    expect((await user.text('/admin/jobs')).status).toBe(303);
    expect((await user.text('/admin/login')).location).toBe('/admin/password');
    const apiLogin = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: oneTime }) });
    expect(apiLogin.status).toBe(403);
    expect(await apiLogin.json()).toMatchObject({ error: 'PASSWORD_CHANGE_REQUIRED' });

    const pwPage = await user.text('/admin/password');
    expect(pwPage.status).toBe(200);
    const pwCsrf = csrfFrom(pwPage.body);
    expect((await user.postForm('/admin/password', { csrf: pwCsrf, current: 'not-the-password', password: 'a-brand-new-password-1', confirm: 'a-brand-new-password-1' })).status).toBe(400);
    expect((await user.postForm('/admin/password', { csrf: pwCsrf, current: oneTime, password: 'short', confirm: 'short' })).status).toBe(400);
    expect((await user.postForm('/admin/password', { csrf: pwCsrf, current: oneTime, password: 'a-brand-new-password-1', confirm: 'a-brand-new-password-2' })).status).toBe(400);
    const changed = await user.postForm('/admin/password', { csrf: pwCsrf, current: oneTime, password: 'a-brand-new-password-1', confirm: 'a-brand-new-password-1' });
    expect(changed.status).toBe(303);
    expect((await user.text('/admin/jobs')).status).toBe(200);
    expect((await t.cloud.db.one('SELECT must_change_password FROM staff_users WHERE email = $1', [email]))!['must_change_password']).toBe(false);
    expect((await tryLogin(new CookieClient(server.url), email, oneTime)).status).toBe(401);
    expect((await tryLogin(new CookieClient(server.url), email, 'a-brand-new-password-1')).status).toBe(303);
    expect(await allAuditText()).not.toContain('a-brand-new-password-1');
    expect((await auditRows('STAFF_PASSWORD_CHANGED')).some((r) => r['target'] === row['user_id'])).toBe(true);
  });

  it('ends the sessions of a user who is switched off or whose password is reset', async () => {
    const admin = await staffOf(t.tenantId, 'tenant_admin');
    const target = await staffOf(t.tenantId, 'operator');
    const { client, csrf } = await signIn(admin);
    const victim = await signIn(target);
    expect((await victim.client.text('/admin/jobs')).status).toBe(200);

    expect((await client.postForm(`/admin/staff/${target.userId}/disable`, { csrf })).status).toBe(303);
    expect((await victim.client.text('/admin/jobs')).status).toBe(303);
    const refused = await tryLogin(new CookieClient(server.url), target.email, target.password);
    expect(refused.status).toBe(401);
    expect(refused.body).toContain('Wrong email or password.');
    expect(await t.cloud.db.one('SELECT 1 FROM staff_tokens WHERE user_id = $1', [target.userId])).toBeUndefined();
    expect((await client.text('/admin/staff')).body).toContain('Switched off');

    expect((await client.postForm(`/admin/staff/${target.userId}/enable`, { csrf })).status).toBe(303);
    const again = await signIn(target);
    expect((await again.client.text('/admin/jobs')).status).toBe(200);

    const reset = await client.postForm(`/admin/staff/${target.userId}/reset-password`, { csrf });
    expect(reset.status).toBe(200);
    const oneTime = /<code class="code" id="one-time">([^<]+)<\/code>/.exec(await reset.text())![1]!;
    expect((await again.client.text('/admin/jobs')).status).toBe(303);
    expect((await tryLogin(new CookieClient(server.url), target.email, target.password)).status).toBe(401);
    expect((await tryLogin(new CookieClient(server.url), target.email, oneTime)).location).toBe('/admin/password');
    for (const action of ['STAFF_DISABLED', 'STAFF_ENABLED', 'STAFF_PASSWORD_RESET']) {
      expect((await auditRows(action)).some((r) => r['target'] === target.userId && r['actor_id'] === admin.userId)).toBe(true);
    }
    expect(await allAuditText()).not.toContain(oneTime);
  });
});
