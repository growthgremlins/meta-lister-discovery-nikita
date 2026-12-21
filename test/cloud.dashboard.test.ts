import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, type Cloud, type StaffPrincipal } from '../src/cloud/context.js';
import { codeText, describeError, esc, externalLink, renderPage } from '../src/cloud/dashboard/layout.js';
import { assertCsrf, assertLoginCsrf, csrfToken, loginCsrfToken } from '../src/cloud/dashboard/session.js';
import { FAILURE_WORDS, JOB_STATE_WORDS, LISTING_STATUS_WORDS, lookupWord, wordFor } from '../src/cloud/dashboard/words.js';
import type { Db, Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, pauseAccount } from '../src/cloud/services/accounts.js';
import { pairDevice, recordHeartbeat } from '../src/cloud/services/devices.js';
import { recordCallRequest } from '../src/cloud/assistant/runtime/call-request.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { pauseConversation } from '../src/cloud/assistant/runtime/pause.js';
import { beginSend, claimJob, completeJob, recordEvents, requestListingCreate } from '../src/cloud/services/jobs.js';
import { authenticateStaff, createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { holdReasonsText } from '../src/cloud/dashboard/plans-page.js';
import { planListings } from '../src/cloud/services/listing-planner/index.js';
import { createVehicle, NEW_WITHOUT_MILEAGE_HOLD, updateVehicle } from '../src/cloud/services/vehicles.js';
import { generateEd25519, sha256Hex } from '../src/shared/crypto.js';
import { HttpError } from '../src/shared/http.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';
import { solidPng } from './helpers/png.js';

let t: TestCloud;
let server: CloudServer;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

let staffCounter = 0;

/** TEST FIXTURE: a staff member of a tenant (null = Dreidas platform admin) with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator' = 'tenant_admin') {
  const who = { email: `staff${++staffCounter}@dashboard.test`, password: 'fixture-staff-password-1' };
  await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return who;
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

/** Signs in through the real form. Returns the client and this session's CSRF value. */
async function signIn(who: { email: string; password: string }): Promise<{ client: CookieClient; csrf: string }> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return { client, csrf: csrfToken(t.cloud, token) };
}

/** A paired box with one READY testmarket account (tenant A, created by the platform admin). */
async function seedAccount(handle?: string) {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device, handle);
  return { device, account };
}

/** An account with one LIVE listing, made by a verified CREATE_LISTING job that has an event and screenshot evidence. */
async function seedLiveListing(externalId: string) {
  const { device, account } = await seedAccount();
  const vehicle = await addTestVehicle(t);
  const { job, listing } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  const envelope = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, job.job_id, envelope.attempt_no);
  await recordEvents(t.cloud, device, job.job_id, { attempt_no: envelope.attempt_no, events: [{ seq: 1, type: 'MAYBE_SENT', at: new Date().toISOString() }] });
  await completeJob(t.cloud, device, job.job_id, {
    attempt_no: envelope.attempt_no,
    outcome: 'VERIFIED',
    result: {
      external_listing_id: externalId,
      external_url: `http://tm.test/listings/${externalId}`,
      observed_status: 'ACTIVE',
      evidence: { screenshot: `/var/lib/meta-lister/evidence/${job.job_id}-a1-create.png`, sha256: 'ab'.repeat(32) },
    },
  });
  return { device, account, vehicle, listing, createJobId: job.job_id as string };
}

/** A Cloud with a fresh signing key and no database: enough for the pure CSRF helpers. */
const fakeCloud = (): Cloud => ({ db: {} as Db, config: defaultConfig(generateEd25519()) });

describe('dashboard building blocks', () => {
  it('makes a CSRF value that is stable for one session and different for another session, cloud key or purpose', () => {
    const cloud = fakeCloud();
    const value = csrfToken(cloud, 'session-token-a');
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(csrfToken(cloud, 'session-token-a')).toBe(value);
    expect(csrfToken(cloud, 'session-token-b')).not.toBe(value);
    expect(csrfToken(fakeCloud(), 'session-token-a')).not.toBe(value);
    expect(loginCsrfToken(cloud, 'session-token-a')).not.toBe(value);
  });

  it('accepts only the exact CSRF value for the session and throws 403 CSRF for anything else', () => {
    const cloud = fakeCloud();
    const good = csrfToken(cloud, 'tok');
    expect(() => assertCsrf(cloud, 'tok', good)).not.toThrow();
    for (const bad of [undefined, null, '', 'x', good.slice(1), csrfToken(cloud, 'other'), loginCsrfToken(cloud, 'tok'), new Blob([good])]) {
      let caught: unknown;
      try {
        assertCsrf(cloud, 'tok', bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect(caught).toMatchObject({ status: 403, code: 'CSRF' });
    }
    expect(() => assertLoginCsrf(cloud, 'nonce', loginCsrfToken(cloud, 'nonce'))).not.toThrow();
    expect(() => assertLoginCsrf(cloud, undefined, loginCsrfToken(cloud, 'nonce'))).toThrow(HttpError);
    expect(() => assertLoginCsrf(cloud, 'nonce', csrfToken(cloud, 'nonce'))).toThrow(HttpError);
  });

  it('escapes every HTML-special character and treats null and undefined as empty', () => {
    expect(esc(`<script>alert("x")</script> & 'y'`)).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
    expect(esc(42)).toBe('42');
  });

  it('renders a signed-in page with escaped title, navigation, the sign-out form, the testmarket note and no scripts', () => {
    const staff: StaffPrincipal = { kind: 'staff', userId: 'usr_x', tenantId: 'ten_x', role: 'operator' };
    const html = renderPage({ title: 'Jobs <now>', staff, csrf: 'csrf-value', body: '<p>hello</p>' });
    expect(html).toContain('<title>Jobs &lt;now&gt; · Meta Lister</title>');
    expect(html).toContain('<strong>Meta Lister</strong>');
    expect(html).toContain('name="viewport"');
    expect(html).toContain('action="/admin/logout"');
    expect(html).toContain('name="csrf" value="csrf-value"');
    for (const href of ['/admin/dealerships', '/admin/devices', '/admin/accounts', '/admin/vehicles', '/admin/listings', '/admin/jobs', '/admin/leads']) {
      expect(html).toContain(`href="${href}"`);
    }
    expect(html).toContain('Listings and messages run on testmarket');
    expect(html).not.toContain('not connected');
    expect(html).toContain('<p>hello</p>');
    expect(html).not.toMatch(/<script/i);
  });

  it('makes only http and https addresses clickable', () => {
    expect(externalLink('https://tm.test/listings/1')).toContain('href="https://tm.test/listings/1"');
    expect(externalLink('javascript:alert(1)')).not.toContain('href=');
    expect(externalLink(null)).toBe('—');
  });

  it('turns codes and errors into plain words', () => {
    expect(wordFor(JOB_STATE_WORDS, 'UNKNOWN')).toBe('Checking'); // D94: Meta Lister is finding out
    expect(wordFor(LISTING_STATUS_WORDS, 'UNKNOWN')).toBe('Checking');
    expect(wordFor(JOB_STATE_WORDS, 'SOMETHING_NEW')).toBe('SOMETHING_NEW');
    expect(wordFor(JOB_STATE_WORDS, 'constructor')).toBe('constructor');
    expect(wordFor(JOB_STATE_WORDS, null)).toBe('');
    expect(codeText(FAILURE_WORDS, 'NO_CONFIRMATION_AFTER_SEND')).toBe(
      'The box tried to send it but could not confirm it went through. <small>(NO_CONFIRMATION_AFTER_SEND)</small>',
    );
    expect(codeText(FAILURE_WORDS, '<b>NEW</b>')).toBe('&lt;b&gt;NEW&lt;/b&gt;');
    expect(codeText(FAILURE_WORDS, null)).toBe('');
    expect(describeError(new HttpError(403, 'CSRF'))).toMatchObject({ status: 403, title: 'Not allowed' });
    expect(describeError(new HttpError(403, 'CSRF')).text).toContain('This form has expired');
    expect(describeError(new HttpError(404, 'NO_SUCH_JOB')).text).toContain('We could not find that.');
    expect(describeError(new HttpError(400, 'INVALID_INPUT', 'Price must be a whole number.')).text).toBe('Please check the form: Price must be a whole number.');
    expect(describeError(new Error('boom'))).toMatchObject({ status: 500, title: 'Something went wrong' });
  });

  it('has plain words for every reason the worker or the cloud stores on a job, and no others', () => {
    // Every reason in src/worker/executor.ts, src/worker/journal.ts and src/cloud/services/jobs.ts (read 2026-11-06).
    const stored = [
      'ACCOUNT_NOT_READY',
      'PRECONDITION_FAILED',
      'INBOX_LAYOUT_UNSUPPORTED',
      'NETWORK_BEFORE_SEND',
      'INVALID_PAYLOAD',
      'WORKER_ERROR_BEFORE_SEND',
      'EXTERNAL_GATE_NOT_PASSED',
      'LEASE_EXPIRED_BEFORE_SEND',
      'BROWSER_ERROR_BEFORE_SEND',
      'UNSUPPORTED_JOB',
      'BEGIN_SEND_REFUSED',
      'BEGIN_SEND_UNACKED',
      'WORKER_RESTART_BEFORE_SEND',
      'NOT_SENT',
      'NO_CONFIRMATION_AFTER_SEND',
      'NOT_VERIFIED_AFTER_SEND',
      'VERIFICATION_FAILED_AFTER_SEND',
      'WORKER_ERROR_AFTER_POSSIBLE_SEND',
      'WORKER_RESTART_AFTER_POSSIBLE_SEND',
      'OUTCOME_UNKNOWN',
      'LEASE_EXPIRED_DURING_SEND',
      'NOT_PRESENT_AFTER_RECONCILE',
      // src/cloud/services/reply-cancel.ts: staff pressed "Don't send" on a waiting reply (issue #380).
      'CANCELLED_BY_STAFF',
      // src/cloud/services/reply-cancel.ts: staff pressed "It wasn't sent" on a reply whose result was unknown (#374),
      // and the waiting check of that reply it cancelled.
      'NOT_SENT_PER_STAFF',
      'TARGET_SETTLED_BY_STAFF',
      // src/cloud/services/jobs.ts: an inbox read showed the reply a waiting check was for (#374).
      'TARGET_SETTLED_BY_READ',
      // src/cloud/services/unknown-settle.ts: the job a waiting check was for got its yes or no from the records (D94).
      'TARGET_SETTLED',
      // src/cloud/services/reply-drafts.ts: a queued automatic reply stopped when its account left AUTO (#458).
      'REPLY_MODE_CHANGED',
    ];
    for (const code of stored) expect(lookupWord(FAILURE_WORDS, code), code).toBeDefined();
    expect(Object.keys(FAILURE_WORDS).sort()).toEqual([...stored].sort());
  });
});

describe('signing in and out', () => {
  it('signs in through the form and sets an HttpOnly SameSite=Strict cookie that holds a working staff token', async () => {
    const who = await staffOf(t.tenantId);
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    expect(form.status).toBe(200);
    expect(client.cookies.has('ml_login')).toBe(true);
    const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '/admin/leads' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/leads');
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('ml_staff='))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Max-Age=43200/);
    expect(cookie).not.toMatch(/Secure/);
    expect(client.cookies.has('ml_login')).toBe(false);
    expect(await authenticateStaff(t.cloud, client.cookies.get('ml_staff')!)).toMatchObject({ tenantId: t.tenantId, role: 'tenant_admin' });
    expect((await client.text('/admin/login')).location).toBe('/admin/overview'); // dsh-3: the Overview is the landing page
  });

  it('adds Secure to the cookie when the request came over HTTPS through a proxy', async () => {
    const who = await staffOf(t.tenantId);
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const res = await client.request('/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
      body: new URLSearchParams({ email: who.email, password: who.password, csrf: csrfFrom(form.body) }).toString(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.getSetCookie().find((c) => c.startsWith('ml_staff='))).toMatch(/; Secure$/);
  });

  it('refuses a sign-in post without its form value, and a wrong password', async () => {
    const who = await staffOf(t.tenantId);
    const client = new CookieClient(server.url);
    await client.text('/admin/login');
    const forged = await client.postForm('/admin/login', { email: who.email, password: who.password });
    expect(forged.status).toBe(403);
    expect(await forged.text()).toContain('This form has expired');
    const form = await client.text('/admin/login');
    const wrong = await client.postForm('/admin/login', { email: who.email, password: 'not-the-password', csrf: csrfFrom(form.body) });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain('Wrong email or password.');
    expect(client.cookies.has('ml_staff')).toBe(false);
  });

  it('sends visitors without a session to the sign-in page and never sends anyone off-site afterwards', async () => {
    const anon = new CookieClient(server.url);
    const page = await anon.text('/admin?from=test');
    expect(page.status).toBe(303);
    expect(page.location).toBe('/admin/login?next=%2Fadmin%3Ffrom%3Dtest');
    expect((await anon.postForm('/admin/logout', {})).headers.get('location')).toBe('/admin/login');
    const who = await staffOf(t.tenantId);
    const form = await anon.text('/admin/login?next=//evil.example/');
    expect(form.body).not.toContain('evil.example');
    const res = await anon.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '//evil.example/' });
    expect(res.headers.get('location')).toBe('/admin/overview'); // dsh-3: the Overview is the landing page
  });

  it('signs out only with the form value; sign-out deletes the token row and the old cookie stops working', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const token = client.cookies.get('ml_staff')!;
    const refused = await client.postForm('/admin/logout', {});
    expect(refused.status).toBe(403);
    expect(await authenticateStaff(t.cloud, token)).not.toBeNull();
    const out = await client.postForm('/admin/logout', { csrf });
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe('/admin/login');
    expect(client.cookies.has('ml_staff')).toBe(false);
    expect(await t.cloud.db.one('SELECT 1 FROM staff_tokens WHERE token_hash = $1', [sha256Hex(token)])).toBeUndefined();
    const replay = new CookieClient(server.url);
    replay.cookies.set('ml_staff', token);
    expect((await replay.text('/admin')).location).toMatch(/^\/admin\/login/);
  });

  it('sends strict security headers and no scripts on the sign-in page', async () => {
    const res = await new CookieClient(server.url).request('/admin/login');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(await res.text()).not.toMatch(/<script/i);
  });

  it('answers a post that is too large with a plain-words page instead of dropping the connection', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm('/admin/logout', { csrf, filler: 'x'.repeat(150_000) });
    expect(res.status).toBe(413);
    expect(await res.text()).toContain('That is too much to send at once.');
    expect(await authenticateStaff(t.cloud, client.cookies.get('ml_staff')!)).not.toBeNull();
  });
});

describe('devices page', () => {
  it('shows each box with its last heartbeat: agent version, last seen, worker memory and free memory', async () => {
    const { device } = await seedAccount();
    await recordHeartbeat(t.cloud, device, {
      agent_version: 'agent-9.8.7',
      protocol_version: PROTOCOL_VERSION,
      accounts: [],
      stats: { rss_mb: 321, host_free_mb: 4567, host_total_mb: 15890 },
    });
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const page = await client.text('/admin/devices');
    expect(page.status).toBe(200);
    expect(csrfFrom(page.body)).toBe(csrf);
    expect(page.body).toContain(device.deviceId);
    expect(page.body).toContain('agent-9.8.7');
    expect(page.body).toContain('321 MB');
    expect(page.body).toContain('4,567 MB of 15,890 MB');
    expect(page.body).toContain('Online');
  });

  it('shows a box that stopped sending heartbeats as offline, with how long ago it was last seen', async () => {
    const { device } = await seedAccount();
    await recordHeartbeat(t.cloud, device, { agent_version: 'agent-old', protocol_version: PROTOCOL_VERSION, accounts: [] });
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '10 minutes' WHERE device_id = $1", [device.deviceId]);
    const { client } = await signIn(await staffOf(t.tenantId));
    expect((await client.text('/admin/devices')).body).toContain('Offline, last seen 10 min ago');
  });

  it('makes a one-time pairing code that pairs a box to the chosen dealership', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm('/admin/devices/pairing-code', { csrf, dealership_id: t.dealershipId, device_name: 'G10 lot office' });
    expect(res.status).toBe(200);
    const code = /data-testid="pairing-code">([A-Z2-9-]+)</.exec(await res.text())?.[1];
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const paired = await pairDevice(t.cloud, { code: code!, publicKeyPem: generateEd25519().publicKeyPem });
    expect(paired.dealership_id).toBe(t.dealershipId);
  });

  it('asks for a box name before making a code', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm('/admin/devices/pairing-code', { csrf, dealership_id: t.dealershipId, device_name: '' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('give the box a name');
  });
});

describe('accounts page', () => {
  it('lists accounts with status, reason, browser health, web address and a "Sign in this account" link for each', async () => {
    const ready = await seedAccount();
    const paused = await seedAccount();
    await pauseAccount(t.cloud.db, paused.account.account_id, 'CHALLENGED');
    await recordHeartbeat(t.cloud, ready.device, {
      agent_version: 'agent-1',
      protocol_version: PROTOCOL_VERSION,
      accounts: [{ account_id: ready.account.account_id, session_state: 'LOGGED_IN', browser: 'RUNNING' }],
    });
    const { client } = await signIn(await staffOf(t.tenantId));
    const page = await client.text('/admin/accounts');
    expect(page.status).toBe(200);
    for (const account of [ready.account, paused.account]) {
      expect(page.body).toContain(`<a href="/admin/accounts/${account.account_id}/enroll">Sign in this account</a>`);
      expect(page.body).toContain(`action="/admin/accounts/${account.account_id}/sync-inbox"`);
    }
    expect(page.body).toContain('testmarket (test account)<br><small>http://127.0.0.1:1</small>');
    expect(page.body).toContain('Needs the salesperson');
    expect(page.body).toContain('The platform is asking for a security check. Only the salesperson can do it.');
    expect(page.body).toContain('Browser running, signed in');
    expect(page.body).not.toContain('action="/admin/accounts"');
  });

  it('offers no sign-in or inbox check for an account whose platform gate has not passed, and refuses its inbox check', async () => {
    const { device } = await seedAccount();
    const closed = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Gate Closed',
      platform: 'facebook_marketplace',
      platformBaseUrl: null,
      externalHandle: 'gate.closed',
    });
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const page = await client.text('/admin/accounts');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Facebook Marketplace');
    expect(page.body).not.toContain('Facebook Marketplace (not connected)');
    expect(page.body).toContain('Only testmarket accounts can be used for now.');
    expect(page.body).not.toContain(`/admin/accounts/${closed.account_id}/enroll`);
    expect(page.body).not.toContain(`/admin/accounts/${closed.account_id}/sync-inbox`);
    const refused = await client.postForm(`/admin/accounts/${closed.account_id}/sync-inbox`, { csrf });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('Facebook Marketplace is a separate gate that has not been passed.');
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [closed.account_id])).toEqual({ n: 0 });
  });

  it('with Facebook sign-in on, offers sign-in to a Facebook account that passes the rules and shows the plain reason for one that fails (sgn-3)', async () => {
    // SIMULATED: the cloud setting flipped on in-process; no worker, nothing reaches Facebook.
    const { device } = await seedAccount();
    const good = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Good Facebook',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: 'good.seller.7',
    });
    // Made while the setting was off, so it breaks the rules: no web address, and a page name as the handle.
    const noAddress = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'No Address',
      platform: 'facebook_marketplace',
      platformBaseUrl: null,
      externalHandle: 'no.address.7',
    });
    const badHandle = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Bad Handle',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: 'login',
    });
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const rowOf = (html: string, id: string) => html.split('<tr>').find((r) => r.includes(`<small>${id}</small>`)) ?? '';

    const before = (await client.text('/admin/accounts')).body;
    for (const id of [good.account_id, noAddress.account_id, badHandle.account_id]) {
      expect(rowOf(before, id)).toContain('Only testmarket accounts can be used for now.');
      expect(rowOf(before, id)).not.toContain(`/admin/accounts/${id}/enroll`);
    }

    t.cloud.config.facebookSignIn = true;
    try {
      const page = await client.text('/admin/accounts');
      expect(page.status).toBe(200);
      const goodRow = rowOf(page.body, good.account_id);
      expect(goodRow).toContain(`<a href="/admin/accounts/${good.account_id}/enroll">Sign in this account</a>`);
      expect(goodRow).not.toContain('Only testmarket accounts can be used for now.');
      // "Check inbox now" stays testmarket only: the Facebook inbox (inb-1) is not wired.
      expect(goodRow).not.toContain(`/admin/accounts/${good.account_id}/sync-inbox`);
      const addressRow = rowOf(page.body, noAddress.account_id);
      expect(addressRow).toContain('web address is not exactly https://www.facebook.com, so it cannot be signed in');
      expect(addressRow).not.toContain('Only testmarket accounts can be used for now.');
      expect(addressRow).not.toContain(`/admin/accounts/${noAddress.account_id}/enroll`);
      const handleRow = rowOf(page.body, badHandle.account_id);
      expect(handleRow).toContain('has no profile name or number Meta Lister can check (for example jane.doe.42), so it cannot be signed in');
      expect(handleRow).not.toContain('Only testmarket accounts can be used for now.');
      expect(handleRow).not.toContain(`/admin/accounts/${badHandle.account_id}/enroll`);
      const enroll = await client.text(`/admin/accounts/${good.account_id}/enroll`);
      expect(enroll.body).toContain('data-testid="enroll-start"');
      const refused = await client.postForm(`/admin/accounts/${good.account_id}/sync-inbox`, { csrf });
      expect(refused.status).toBe(409);
      expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [good.account_id])).toEqual({ n: 0 });
    } finally {
      t.cloud.config.facebookSignIn = false;
    }
  });

  it('queues an inbox check from "Check inbox now" and opens its job', async () => {
    const { account } = await seedAccount();
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm(`/admin/accounts/${account.account_id}/sync-inbox`, { csrf });
    expect(res.status).toBe(303);
    const job = await t.cloud.db.one("SELECT job_id FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX'", [account.account_id]);
    expect(res.headers.get('location')).toBe(`/admin/jobs/${job!['job_id']}`);
  });
});

describe('vehicle pages', () => {
  it('shows the add form and creates a vehicle with a photo from it', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const blank = await client.text('/admin/vehicles/new');
    expect(blank.status).toBe(200);
    expect(blank.body).toContain('enctype="multipart/form-data"');
    expect(blank.body).toContain(`<option value="${t.dealershipId}">`);
    const photo = solidPng(8, 6, [20, 160, 60]);
    const form = new FormData();
    const fields = {
      csrf,
      dealership_id: t.dealershipId,
      vin: '1hgcm82633a004352',
      stock_number: 'D-100',
      year: '2019',
      make: 'Honda',
      model: 'Accord',
      trim: 'EX',
      mileage: '51,200',
      price_dollars: '$18,995',
      description: 'Line one\r\nLine two',
    };
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    form.append('photos', new Blob([new Uint8Array(photo)], { type: 'image/png' }), 'front.png');
    const res = await client.request('/admin/vehicles', { method: 'POST', body: form });
    expect(res.status).toBe(303);
    const vehicleId = res.headers.get('location')!.split('/').pop()!;
    expect(await t.cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId])).toMatchObject({
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
      vin: '1HGCM82633A004352',
      stock_number: 'D-100',
      mileage: 51200,
      price_cents: 1_899_500,
      description: 'Line one\nLine two',
      version: 1,
    });
    const stored = (await t.cloud.db.one('SELECT photo_id, sha256 FROM vehicle_photos WHERE vehicle_id = $1', [vehicleId]))!;
    expect(stored['sha256']).toBe(sha256Hex(photo));
    const page = await client.text(`/admin/vehicles/${vehicleId}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain(`src="/admin/photos/${stored['photo_id']}"`);
    const img = await client.request(`/admin/photos/${stored['photo_id']}`);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await img.arrayBuffer()).equals(photo)).toBe(true);
  });

  it('refuses a picture type that can carry code, and a VIN that is not 17 characters', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const svg = new FormData();
    const base = { csrf, dealership_id: t.dealershipId, year: '2019', make: 'Honda', model: 'Accord', mileage: '1', price_dollars: '1' };
    for (const [key, value] of Object.entries({ ...base, vin: '1HGCM82633A004353', stock_number: 'D-101' })) svg.set(key, value);
    svg.append('photos', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'], { type: 'image/svg+xml' }), 'x.svg');
    const refused = await client.request('/admin/vehicles', { method: 'POST', body: svg });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('Photos must be JPEG, PNG or WebP pictures.');
    const badVin = await client.postForm('/admin/vehicles', { ...base, vin: 'SHORT', stock_number: 'D-102' });
    expect(badVin.status).toBe(400);
    expect(await badVin.text()).toContain('VIN must be 17 characters');
  });

  it('explains a year out of range and a blank make or stock number in plain words, without code field names', async () => {
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const base = {
      csrf,
      dealership_id: t.dealershipId,
      vin: '1HGCM82633A004354',
      stock_number: 'D-103',
      year: '2019',
      make: 'Honda',
      model: 'Accord',
      mileage: '1',
      price_dollars: '1',
    };
    const cases: [Record<string, string>, string][] = [
      [{ ...base, year: '1850' }, 'Year must be between 1900 and 2100.'],
      [{ ...base, make: '   ' }, 'Enter the make (up to 60 characters).'],
      [{ ...base, stock_number: '  ' }, 'Enter the stock number (up to 40 characters).'],
    ];
    for (const [fields, words] of cases) {
      const res = await client.postForm('/admin/vehicles', fields);
      expect(res.status, words).toBe(400);
      const html = await res.text();
      expect(html).toContain(words);
      expect(html).not.toMatch(/stockNumber|must contain at least|greater than or equal/);
    }
    expect(await t.cloud.db.one("SELECT count(*)::int AS n FROM vehicles WHERE vin = '1HGCM82633A004354'")).toEqual({ n: 0 });
  });

  it('escapes a hostile make and description everywhere they are shown', async () => {
    const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;
    const vehicle = await createVehicle(t.cloud, t.admin, {
      dealershipId: t.dealershipId,
      vin: '2HGFB2F50CH123456',
      stockNumber: 'EVIL-1',
      year: 2012,
      make: '<b>Evil</b>',
      model: 'Civic',
      mileage: 1,
      priceCents: 100_000,
      description: hostile,
    });
    const { client } = await signIn(await staffOf(t.tenantId));
    for (const path of ['/admin/vehicles', `/admin/vehicles/${vehicle.vehicle_id}`]) {
      const page = await client.text(path);
      expect(page.status).toBe(200);
      expect(page.body).not.toContain('<script>');
      expect(page.body).not.toContain('<img src=x');
      expect(page.body).not.toContain('<b>Evil</b>');
      expect(page.body).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    }
    expect((await client.text(`/admin/vehicles/${vehicle.vehicle_id}`)).body).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&quot;&#39;&amp;',
    );
  });

  it('edits price, mileage, description and status, and each save makes a new version', async () => {
    const vehicle = await addTestVehicle(t);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm(`/admin/vehicles/${vehicle.vehicle_id}`, {
      csrf,
      price_dollars: '22,500',
      mileage: '43000',
      description: 'Price drop.',
      status: 'SOLD',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/admin/vehicles/${vehicle.vehicle_id}`);
    expect(
      await t.cloud.db.one('SELECT price_cents, mileage, description, status, version FROM vehicles WHERE vehicle_id = $1', [vehicle.vehicle_id]),
    ).toEqual({ price_cents: 2_250_000, mileage: 43000, description: 'Price drop.', status: 'SOLD', version: 2 });
    const bad = await client.postForm(`/admin/vehicles/${vehicle.vehicle_id}`, { csrf, price_dollars: 'cheap', mileage: '1', description: '', status: 'IN_STOCK' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('Price must be a whole number.');
  });

  it('a new vehicle without a mileage shows "not listed (new vehicle)", can be edited without one, and is not published', async () => {
    const { account } = await seedAccount();
    const vehicle = await addTestVehicle(t);
    await t.cloud.db.query("UPDATE vehicles SET mileage = NULL, condition = 'NEW' WHERE vehicle_id = $1", [vehicle.vehicle_id]);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const path = `/admin/vehicles/${vehicle.vehicle_id}`;
    const row = (html: string) => html.split('<tr>').find((r) => r.includes(vehicle.vin))!;

    const list = await client.text('/admin/vehicles');
    expect(row(list.body)).toContain('<td>not listed (new vehicle)</td>');
    const detail = await client.text(path);
    expect(detail.status).toBe(200);
    expect(detail.body).toContain('not listed (new vehicle)');
    expect(detail.body).toContain('<input name="mileage" inputmode="numeric" value="">'); // empty and not required
    expect(detail.body).not.toContain('null');

    // Saving another field with the mileage left empty keeps it "not listed": no number is made up.
    const kept = await client.postForm(path, { csrf, price_dollars: '23000', mileage: '', description: 'New.', status: 'IN_STOCK' });
    expect(kept.status).toBe(303);
    expect(await t.cloud.db.one('SELECT price_cents, mileage, version FROM vehicles WHERE vehicle_id = $1', [vehicle.vehicle_id])).toEqual({ price_cents: 2_300_000, mileage: null, version: 2 });

    // Publishing by hand is refused while the vehicle has no mileage and no source rule allows it; nothing is queued.
    const publish = await client.postForm(`${path}/publish`, { csrf, account_id: account.account_id });
    expect(publish.status).toBe(409);
    expect(await publish.text()).toContain('has no mileage, so it cannot be published');
    expect(await t.cloud.db.query('SELECT 1 FROM jobs WHERE account_id = $1', [account.account_id])).toEqual([]);
    expect(await t.cloud.db.query('SELECT 1 FROM listings WHERE vehicle_id = $1', [vehicle.vehicle_id])).toEqual([]);

    // The planner holds it, and the plans page says what staff can do.
    await planListings(t.cloud, t.dealershipId);
    const plans = await client.text('/admin/plans?state=HELD');
    expect(plans.body).toContain(esc(NEW_WITHOUT_MILEAGE_HOLD));
    expect(holdReasonsText(['MILEAGE_MISSING'])).toContain('The mileage is missing.');
    expect(holdReasonsText(['MILEAGE_MISSING'], { condition: 'USED', mileage: null })).toContain('The mileage is missing.');

    // Staff enter the mileage: it is stored and shown.
    const entered = await client.postForm(path, { csrf, price_dollars: '23000', mileage: '15', description: 'New.', status: 'IN_STOCK' });
    expect(entered.status).toBe(303);
    expect((await t.cloud.db.one('SELECT mileage FROM vehicles WHERE vehicle_id = $1', [vehicle.vehicle_id]))!['mileage']).toBe(15);
    expect((await client.text(path)).body).toContain('<input name="mileage" required inputmode="numeric" value="15">');
    // A vehicle that has a mileage still needs one.
    const blank = await client.postForm(path, { csrf, price_dollars: '23000', mileage: '', description: 'New.', status: 'IN_STOCK' });
    expect(blank.status).toBe(400);
  });

  it('publishes a vehicle to an account as one CREATE_LISTING job, and asking twice gives the same job', async () => {
    const { account } = await seedAccount();
    const vehicle = await addTestVehicle(t);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    expect((await client.text(`/admin/vehicles/${vehicle.vehicle_id}`)).body).toContain(`<option value="${account.account_id}">`);
    const first = await client.postForm(`/admin/vehicles/${vehicle.vehicle_id}/publish`, { csrf, account_id: account.account_id });
    expect(first.status).toBe(303);
    const job = (await t.cloud.db.one("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'CREATE_LISTING'", [account.account_id]))!;
    expect(first.headers.get('location')).toBe(`/admin/jobs/${job['job_id']}`);
    expect(job).toMatchObject({ state: 'QUEUED', tenant_id: t.tenantId, dealership_id: t.dealershipId });
    expect(job['payload'].listing.vehicle_id).toBe(vehicle.vehicle_id);
    const second = await client.postForm(`/admin/vehicles/${vehicle.vehicle_id}/publish`, { csrf, account_id: account.account_id });
    expect(second.headers.get('location')).toBe(first.headers.get('location'));
  });

  it('offers publishing only to testmarket accounts, and refuses a post that names an account on another platform', async () => {
    const { device, account } = await seedAccount();
    const closed = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Gate Closed Too',
      platform: 'facebook_marketplace',
      platformBaseUrl: null,
      externalHandle: 'gate.closed.2',
    });
    const vehicle = await addTestVehicle(t);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const page = await client.text(`/admin/vehicles/${vehicle.vehicle_id}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain(`<option value="${account.account_id}">`);
    expect(page.body).not.toContain(`<option value="${closed.account_id}">`);
    const refused = await client.postForm(`/admin/vehicles/${vehicle.vehicle_id}/publish`, { csrf, account_id: closed.account_id });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('Facebook Marketplace is a separate gate that has not been passed.');
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM listings WHERE vehicle_id = $1', [vehicle.vehicle_id])).toEqual({ n: 0 });
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [closed.account_id])).toEqual({ n: 0 });
  });
});

describe('listings page', () => {
  it('shows a live listing and turns "Push update" and "Retire" into the expected jobs', async () => {
    const { device, vehicle, listing } = await seedLiveListing('tml_dash_1');
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const before = await client.text('/admin/listings');
    expect(before.status).toBe(200);
    expect(before.body).toContain('href="http://tm.test/listings/tml_dash_1"');
    expect(before.body).not.toContain(`action="/admin/listings/${listing.listing_id}/update"`);
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { priceCents: 2_199_500 });
    expect((await client.text('/admin/listings')).body).toContain(`action="/admin/listings/${listing.listing_id}/update"`);

    const update = await client.postForm(`/admin/listings/${listing.listing_id}/update`, { csrf });
    expect(update.status).toBe(303);
    const updateJob = (await t.cloud.db.one("SELECT * FROM jobs WHERE kind = 'UPDATE_LISTING' AND payload->'listing'->>'listing_id' = $1", [
      listing.listing_id,
    ]))!;
    expect(update.headers.get('location')).toBe(`/admin/jobs/${updateJob['job_id']}`);
    expect(updateJob['payload'].listing).toMatchObject({ vehicle_version: 2, price_usd: 21995 });

    // The box finishes the update; then staff retire the listing.
    const envelope = (await claimJob(t.cloud, device))!;
    expect(envelope.job_id).toBe(updateJob['job_id']);
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: 'tml_dash_1' } });
    const retire = await client.postForm(`/admin/listings/${listing.listing_id}/retire`, { csrf });
    expect(retire.status).toBe(303);
    const retireJob = (await t.cloud.db.one("SELECT * FROM jobs WHERE kind = 'RETIRE_LISTING' AND payload->>'listing_id' = $1", [listing.listing_id]))!;
    expect(retire.headers.get('location')).toBe(`/admin/jobs/${retireJob['job_id']}`);
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [listing.listing_id]))!['status']).toBe('RETIRING');
    expect((await client.text('/admin/listings')).body).toContain('Being retired');
  });

  it('explains why an update cannot be pushed to a listing that is already up to date', async () => {
    const { listing } = await seedLiveListing('tml_dash_2');
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const res = await client.postForm(`/admin/listings/${listing.listing_id}/update`, { csrf });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('That listing already shows the latest vehicle details.');
  });

  it('warns about a sold vehicle that is still listed, offers Retire instead of Push update, and refuses the update', async () => {
    const { vehicle, listing } = await seedLiveListing('tml_dash_sold');
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { status: 'SOLD' });
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const page = await client.text('/admin/listings');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Sold, still listed: press Retire to take it down.');
    expect(page.body).not.toContain(`action="/admin/listings/${listing.listing_id}/update"`);
    expect(page.body).toContain(`action="/admin/listings/${listing.listing_id}/retire"`);
    expect((await client.text(`/admin/vehicles/${vehicle.vehicle_id}`)).body).toContain('Sold, still listed: press Retire to take it down.');
    const refused = await client.postForm(`/admin/listings/${listing.listing_id}/update`, { csrf });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('does not take a listing down');
    expect(
      await t.cloud.db.one("SELECT count(*)::int AS n FROM jobs WHERE kind = 'UPDATE_LISTING' AND payload->'listing'->>'listing_id' = $1", [listing.listing_id]),
    ).toEqual({ n: 0 });
  });
});

/** A CREATE_LISTING job whose send went quiet: the box reported UNKNOWN. Returns its job id. */
async function seedUnknownJob(): Promise<string> {
  const { device, account } = await seedAccount();
  const vehicle = await addTestVehicle(t);
  const { job } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  const envelope = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, job.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, job.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
  return job.job_id as string;
}

describe('jobs pages', () => {
  it('filters by state and shows "Check what happened" only for UNKNOWN jobs', async () => {
    const { createJobId } = await seedLiveListing('tml_dash_3');
    const unknownJobId = await seedUnknownJob();
    const { client } = await signIn(await staffOf(t.tenantId));
    const all = await client.text('/admin/jobs');
    expect(all.status).toBe(200);
    expect(all.body).toContain(`action="/admin/jobs/${unknownJobId}/reconcile"`);
    expect(all.body).not.toContain(`action="/admin/jobs/${createJobId}/reconcile"`);
    const unknownCount = (await t.cloud.db.one<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE tenant_id = $1 AND state = 'UNKNOWN'", [
      t.tenantId,
    ]))!.n;
    expect(all.body.match(/\/reconcile"/g)?.length).toBe(unknownCount);
    const verified = await client.text('/admin/jobs?state=VERIFIED');
    expect(verified.body).toContain(`href="/admin/jobs/${createJobId}"`);
    expect(verified.body).not.toContain(`href="/admin/jobs/${unknownJobId}"`);
    expect(verified.body).not.toContain('/reconcile"');
    const unknown = await client.text('/admin/jobs?state=UNKNOWN');
    expect(unknown.body).toContain(`action="/admin/jobs/${unknownJobId}/reconcile"`);
    expect(unknown.body).not.toContain(`href="/admin/jobs/${createJobId}"`);
  });

  it('D94: what differs on a confirmed post is a note on its result', async () => {
    const { createJobId } = await seedLiveListing('tml_dash_note');
    const { client } = await signIn(await staffOf(t.tenantId));
    await t.cloud.db.query(`UPDATE jobs SET result = result || '{"diffs": ["description"]}'::jsonb WHERE job_id = $1`, [createJobId]);
    const { body } = await client.text(`/admin/jobs/${createJobId}`);
    expect(body).toContain('<th>Differs from what was asked</th><td>description</td>');
  });

  it('shows a job with its events, history and result evidence in plain words, and no check button when the result is known', async () => {
    const { device, createJobId } = await seedLiveListing('tml_dash_4');
    const { client } = await signIn(await staffOf(t.tenantId));
    const page = await client.text(`/admin/jobs/${createJobId}`);
    expect(page.status).toBe(200);
    for (const text of [
      'Verified',
      'Starting the change. From here on it may have happened. <small>(MAYBE_SENT)</small>',
      'The box picked up the job. <small>(JOB_CLAIMED)</small>',
      'The cloud allowed the box to make the change. <small>(JOB_BEGIN_SEND)</small>',
      'The box reported the result. <small>(JOB_COMPLETED)</small>',
      `Box <small>${device.deviceId}</small>`,
      'Active <small>(ACTIVE)</small>',
      'tml_dash_4',
      'Screenshot saved on the box',
      'ab'.repeat(32),
    ]) {
      expect(page.body).toContain(text);
    }
    expect(page.body).toContain('href="http://tm.test/listings/tml_dash_4"');
    expect(page.body).not.toContain('/reconcile"');
  });

  it('turns "Check what happened" into one VERIFY job that only looks, and refuses it for a job whose result is known', async () => {
    const { createJobId } = await seedLiveListing('tml_dash_5');
    const unknownJobId = await seedUnknownJob();
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const detail = await client.text(`/admin/jobs/${unknownJobId}`);
    expect(detail.body).toContain(`action="/admin/jobs/${unknownJobId}/reconcile"`);
    expect(detail.body).toContain('Do not redo it by hand.');
    const check = await client.postForm(`/admin/jobs/${unknownJobId}/reconcile`, { csrf });
    expect(check.status).toBe(303);
    const verify = (await t.cloud.db.one("SELECT * FROM jobs WHERE kind = 'VERIFY_OPERATION' AND payload->>'target_job_id' = $1", [unknownJobId]))!;
    expect(verify['state']).toBe('QUEUED');
    expect(check.headers.get('location')).toBe(`/admin/jobs/${verify['job_id']}`);
    const again = await client.postForm(`/admin/jobs/${unknownJobId}/reconcile`, { csrf });
    expect(again.headers.get('location')).toBe(check.headers.get('location'));
    expect((await client.text(check.headers.get('location')!)).body).toContain(`href="/admin/jobs/${unknownJobId}"`);
    expect((await client.text('/admin/jobs')).body).toContain(`A check is already waiting: <a href="/admin/jobs/${verify['job_id']}">`);
    expect((await client.text(`/admin/jobs/${unknownJobId}`)).body).toContain(`href="/admin/jobs/${verify['job_id']}"`);
    const refused = await client.postForm(`/admin/jobs/${createJobId}/reconcile`, { csrf });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('This job already has its answer.');
  });
});

describe('leads pages', () => {
  it('shows each lead with dealership, account, listing, vehicle and thread attribution and its stored messages', async () => {
    const { device, account, vehicle, listing } = await seedLiveListing('tml_dash_6');
    await ingestInbox(t.cloud, device, {
      account_id: account.account_id,
      threads: [
        {
          external_thread_id: 'tmt_dash_6',
          external_listing_id: 'tml_dash_6',
          buyer_handle: 'Jordan <b>Buyer</b>',
          messages: [
            { external_message_id: 'tmm_d1', direction: 'IN', body: 'Is it available? <script>x()</script>', sent_at: '2026-11-06T10:00:00.000Z' },
            { external_message_id: 'tmm_d2', direction: 'OUT', body: 'Yes it is.', sent_at: '2026-11-06T10:01:00.000Z' },
            { external_message_id: 'tmm_d3', direction: 'IN', body: 'Can I come Saturday?', sent_at: '2026-11-06T10:02:00.000Z' },
          ],
        },
      ],
    });
    const lead = (await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1', [account.account_id]))!;
    const { client } = await signIn(await staffOf(t.tenantId));
    const list = await client.text('/admin/leads');
    expect(list.status).toBe(200);
    expect(list.body).toContain(`href="/admin/leads/${lead['lead_id']}"`);
    expect(list.body).toContain('Jordan &lt;b&gt;Buyer&lt;/b&gt;');
    expect(list.body).not.toContain('<script>');
    const detail = await client.text(`/admin/leads/${lead['lead_id']}`);
    expect(detail.status).toBe(200);
    for (const text of ['Test Motors A', 'Sam Seller', listing.listing_id, 'tml_dash_6', vehicle.vin, 'tmt_dash_6', '2021 Toyota Camry SE', 'tmm_d1']) {
      expect(detail.body).toContain(text);
    }
    expect(detail.body).not.toContain('<script>');
    expect(detail.body).not.toContain('<b>Buyer</b>');
    expect(detail.body).toContain('Is it available? &lt;script&gt;x()&lt;/script&gt;');
    expect(detail.body).toMatch(/Is it available\?[\s\S]*Yes it is\.[\s\S]*Can I come Saturday\?/);
    const reply = (await t.cloud.db.one("SELECT job_id FROM jobs WHERE kind = 'SEND_REPLY' AND payload->>'lead_id' = $1", [lead['lead_id']]))!;
    expect(detail.body).toContain(`href="/admin/jobs/${reply['job_id']}"`);

    // #408 item 12: a buyer who asked for a call is under Needs action until a person presses Mark as called.
    const scope = { tenantId: String(lead['tenant_id']), dealershipId: String(lead['dealership_id']), leadId: String(lead['lead_id']) };
    await recordCallRequest(t.cloud, scope, 'assistant:ai:test', [{ id: 'msg_call', from: 'buyer', text: 'Can someone call me?' }]);
    const asked = 'The buyer asked for a call about the 2021 Toyota Camry SE. There is no number in the chat yet. Call the buyer, then mark it as called.';
    const before = await client.text('/admin/leads');
    expect(before.body).toContain(asked);
    expect(before.body).toContain('Mark as called');
    const done = await client.postForm(`/admin/leads/${lead['lead_id']}/called`, { csrf: csrfFrom(before.body) });
    expect(done.status).toBe(303);
    expect((await client.text('/admin/leads')).body).not.toContain(asked);
  });

  it('marks a lead about a listing we cannot match for review', async () => {
    const { device, account } = await seedLiveListing('tml_dash_7');
    await ingestInbox(t.cloud, device, {
      account_id: account.account_id,
      threads: [
        {
          external_thread_id: 'tmt_mystery_7',
          external_listing_id: 'tml_unknown_7',
          buyer_handle: 'Alex',
          messages: [{ external_message_id: 'tmm_m7', direction: 'IN', body: 'Hello?', sent_at: null }],
        },
      ],
    });
    const lead = (await t.cloud.db.one('SELECT lead_id FROM leads WHERE external_thread_id = $1', ['tmt_mystery_7']))!;
    const { client } = await signIn(await staffOf(t.tenantId));
    const detail = await client.text(`/admin/leads/${lead['lead_id']}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toContain('Needs a person');
    expect(detail.body).toContain('Not matched to one of our listings');
  });

  it('issue #363: lists a lead paused at a booking step under Needs action, and Resume conversation lifts the pause', async () => {
    const { device, account } = await seedLiveListing('tml_dash_9');
    await ingestInbox(t.cloud, device, {
      account_id: account.account_id,
      threads: [
        {
          external_thread_id: 'tmt_dash_9',
          external_listing_id: 'tml_dash_9',
          buyer_handle: 'Riley',
          messages: [{ external_message_id: 'tmm_d9', direction: 'IN', body: 'Saturday at 10 works', sent_at: '2026-11-06T10:00:00.000Z' }],
        },
      ],
    });
    const lead = (await t.cloud.db.one('SELECT lead_id, tenant_id, dealership_id FROM leads WHERE external_thread_id = $1', ['tmt_dash_9']))!;
    await pauseConversation(t.cloud, { tenantId: lead['tenant_id'], dealershipId: lead['dealership_id'], leadId: lead['lead_id'], reason: 'BOOKING_SLOT_NOT_AVAILABLE' });
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const resume = `/admin/leads/${lead['lead_id']}/resume`;
    const list = await client.text('/admin/leads');
    expect(list.status).toBe(200);
    expect(list.body).toContain('Needs action');
    expect(list.body).toContain('The assistant stopped while booking this visit.');
    expect(list.body).toContain('The time the buyer picked was taken.');
    expect(list.body).toContain(`action="${resume}"`);
    const detail = await client.text(`/admin/leads/${lead['lead_id']}`);
    for (const text of ['Needs a person', 'Salesperson text', 'No booking', 'Not sent to GHL', `action="${resume}"`]) expect(detail.body).toContain(text);

    const res = await client.postForm(resume, { csrf });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/leads');
    expect((await t.cloud.db.one('SELECT status FROM leads WHERE lead_id = $1', [lead['lead_id']]))!['status']).not.toBe('NEEDS_REVIEW');
    expect((await client.text('/admin/leads')).body).not.toContain(`action="${resume}"`);
    // Nothing is left to resume.
    expect((await client.postForm(resume, { csrf })).status).toBe(409);
  });
});

describe('tenant and dealership isolation, CSRF on every change, and every page', () => {
  let a: { live: Awaited<ReturnType<typeof seedLiveListing>>; unknownJobId: string; leadId: string; photoId: string };
  let tenantB: Row;

  beforeAll(async () => {
    const live = await seedLiveListing('tml_iso_a');
    await ingestInbox(t.cloud, live.device, {
      account_id: live.account.account_id,
      threads: [
        {
          external_thread_id: 'tmt_iso_a',
          external_listing_id: 'tml_iso_a',
          buyer_handle: 'Casey Buyer',
          messages: [{ external_message_id: 'tmm_iso_1', direction: 'IN', body: 'Still for sale?', sent_at: '2026-11-06T11:00:00.000Z' }],
        },
      ],
    });
    const lead = (await t.cloud.db.one('SELECT lead_id FROM leads WHERE external_thread_id = $1', ['tmt_iso_a']))!;
    const photo = (await t.cloud.db.one('SELECT photo_id FROM vehicle_photos WHERE vehicle_id = $1', [live.vehicle.vehicle_id]))!;
    a = { live, unknownJobId: await seedUnknownJob(), leadId: String(lead['lead_id']), photoId: String(photo['photo_id']) };
    tenantB = await createTenant(t.cloud, 'Tenant B');
    await createDealership(t.cloud, String(tenantB['tenant_id']), 'B Motors');
  });

  const count = async (sql: string, params: unknown[] = []) => (await t.cloud.db.one<{ n: number }>(sql, params))!.n;

  it('shows tenant B staff none of tenant A rows on any list page', async () => {
    const { client } = await signIn(await staffOf(String(tenantB['tenant_id']), 'operator'));
    const aValues = [
      a.live.device.deviceId,
      a.live.account.account_id,
      a.live.vehicle.vehicle_id,
      a.live.vehicle.vin,
      a.live.listing.listing_id,
      a.live.createJobId,
      a.unknownJobId,
      a.leadId,
      'Test Motors A',
      'Casey Buyer',
    ];
    for (const path of ['/admin/dealerships', '/admin/devices', '/admin/accounts', '/admin/vehicles', '/admin/vehicles/new', '/admin/listings', '/admin/jobs', '/admin/jobs?state=UNKNOWN', '/admin/leads']) {
      const page = await client.text(path);
      expect(page.status, path).toBe(200);
      for (const value of aValues) expect(page.body, `${path} shows ${value}`).not.toContain(value);
    }
  });

  it('answers 404 to tenant B staff for every tenant A id, on pages and on changes, and changes nothing', async () => {
    const { client, csrf } = await signIn(await staffOf(String(tenantB['tenant_id']), 'operator'));
    for (const path of [
      `/admin/jobs/${a.live.createJobId}`,
      `/admin/jobs/${a.unknownJobId}`,
      `/admin/vehicles/${a.live.vehicle.vehicle_id}`,
      `/admin/leads/${a.leadId}`,
      `/admin/photos/${a.photoId}`,
    ]) {
      expect((await client.text(path)).status, path).toBe(404);
    }
    const changes: [string, Record<string, string>][] = [
      [`/admin/jobs/${a.unknownJobId}/reconcile`, {}],
      [`/admin/listings/${a.live.listing.listing_id}/update`, {}],
      [`/admin/listings/${a.live.listing.listing_id}/retire`, {}],
      [`/admin/vehicles/${a.live.vehicle.vehicle_id}`, { price_dollars: '1', mileage: '1', description: 'taken over', status: 'SOLD' }],
      [`/admin/vehicles/${a.live.vehicle.vehicle_id}/publish`, { account_id: a.live.account.account_id }],
      [`/admin/accounts/${a.live.account.account_id}/sync-inbox`, {}],
      ['/admin/devices/pairing-code', { dealership_id: t.dealershipId, device_name: 'intruder-box' }],
      ['/admin/vehicles', { dealership_id: t.dealershipId, vin: '3VWFE21C04M000001', stock_number: 'B-1', year: '2020', make: 'VW', model: 'Golf', mileage: '1', price_dollars: '1' }],
    ];
    for (const [path, fields] of changes) {
      expect((await client.postForm(path, { csrf, ...fields })).status, path).toBe(404);
    }
    expect(await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [a.live.listing.listing_id])).toMatchObject({ status: 'LIVE' });
    expect(await t.cloud.db.one('SELECT version FROM vehicles WHERE vehicle_id = $1', [a.live.vehicle.vehicle_id])).toMatchObject({ version: 1 });
    expect(await count("SELECT count(*)::int AS n FROM jobs WHERE kind = 'VERIFY_OPERATION' AND payload->>'target_job_id' = $1", [a.unknownJobId])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM jobs WHERE account_id = $1 AND kind IN ('SYNC_INBOX', 'UPDATE_LISTING', 'RETIRE_LISTING')", [a.live.account.account_id])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM jobs WHERE account_id = $1 AND kind = 'CREATE_LISTING'", [a.live.account.account_id])).toBe(1);
    expect(await count("SELECT count(*)::int AS n FROM vehicles WHERE vin = '3VWFE21C04M000001'")).toBe(0);
  });

  it('keeps two dealerships of one tenant apart: no publishing a vehicle through an account of the other dealership', async () => {
    const second = await createDealership(t.cloud, t.tenantId, 'Second Lot A');
    const { device } = await pairTestDevice(t, String(second['dealership_id']));
    const otherAccount = await addTestAccount(t, device);
    const vehicle = await addTestVehicle(t);
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const page = await client.text(`/admin/vehicles/${vehicle.vehicle_id}`);
    expect(page.status).toBe(200);
    expect(page.body).not.toContain(`<option value="${otherAccount.account_id}">`);
    const res = await client.postForm(`/admin/vehicles/${vehicle.vehicle_id}/publish`, { csrf, account_id: otherAccount.account_id });
    expect(res.status).toBe(404);
    expect(await count('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [otherAccount.account_id])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM listings WHERE vehicle_id = $1', [vehicle.vehicle_id])).toBe(0);
  });

  it('refuses every change without the CSRF value, with a wrong one, or with one from another session', async () => {
    const mine = await signIn(await staffOf(t.tenantId));
    const other = await signIn(await staffOf(t.tenantId));
    const actions = [
      '/admin/logout',
      '/admin/devices/pairing-code',
      `/admin/accounts/${a.live.account.account_id}/sync-inbox`,
      '/admin/vehicles',
      `/admin/vehicles/${a.live.vehicle.vehicle_id}`,
      `/admin/vehicles/${a.live.vehicle.vehicle_id}/publish`,
      `/admin/listings/${a.live.listing.listing_id}/update`,
      `/admin/listings/${a.live.listing.listing_id}/retire`,
      `/admin/jobs/${a.unknownJobId}/reconcile`,
      `/admin/leads/${a.leadId}/resume`,
    ];
    const attempts: Record<string, string>[] = [{}, { csrf: 'wrong' }, { csrf: other.csrf }];
    for (const path of actions) {
      for (const fields of attempts) {
        expect((await mine.client.postForm(path, fields)).status, `${path} ${JSON.stringify(fields)}`).toBe(403);
      }
    }
    expect((await mine.client.text('/admin/jobs')).status).toBe(200);
    expect(await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [a.live.listing.listing_id])).toMatchObject({ status: 'LIVE' });
    expect(await count("SELECT count(*)::int AS n FROM jobs WHERE kind = 'VERIFY_OPERATION' AND payload->>'target_job_id' = $1", [a.unknownJobId])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX'", [a.live.account.account_id])).toBe(0);
  });

  it('renders every page for tenant A staff with strict headers, the sign-out form and no scripts', async () => {
    const { client } = await signIn(await staffOf(t.tenantId, 'operator'));
    const pages = [
      '/admin/dealerships',
      '/admin/devices',
      '/admin/accounts',
      '/admin/vehicles',
      '/admin/vehicles/new',
      `/admin/vehicles/${a.live.vehicle.vehicle_id}`,
      '/admin/listings',
      '/admin/jobs',
      '/admin/jobs?state=UNKNOWN',
      `/admin/jobs/${a.live.createJobId}`,
      `/admin/jobs/${a.unknownJobId}`,
      '/admin/leads',
      `/admin/leads/${a.leadId}`,
    ];
    for (const path of pages) {
      const res = await client.request(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-security-policy'), path).toContain("default-src 'none'");
      const html = await res.text();
      expect(html, path).toContain('action="/admin/logout"');
      expect(html, path).not.toMatch(/<script/i);
    }
  });
});
