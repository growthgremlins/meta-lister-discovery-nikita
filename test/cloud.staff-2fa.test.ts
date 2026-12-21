// Task dsh-1b (D45, the dashboard goes public): the second sign-in step. TOTP (RFC 6238, SHA-1, 30 s, 6 digits) from an
// authenticator app, 10 single-use recovery codes, META_LISTER_STAFF_2FA=optional|required, and an admin reset on the
// Staff page. Cloud on PGlite, real HTTP. Every secret below is a TEST FIXTURE made in this file.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import {
  base32Decode,
  base32Encode,
  decryptTotpSecret,
  encryptTotpSecret,
  hotp,
  matchTotp,
  newRecoveryCodes,
  normalizeRecoveryInput,
  otpauthUri,
  qrFormatBits,
  qrMatrix,
  recoveryCodeHash,
  reedSolomonDivisor,
  reedSolomonRemainder,
  totpCode,
  totpStep,
} from '../src/cloud/services/totp.js';
import { createLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;
const logLines: string[] = [];
const stdoutLines: string[] = [];
let stdoutSpy: { mockRestore(): void } | undefined;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: createLogger({ svc: 'cloud' }, (line) => void logLines.push(line)) });
  const realWrite = process.stdout.write.bind(process.stdout);
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    stdoutLines.push(String(chunk));
    return (realWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write);
});

afterAll(async () => {
  stdoutSpy?.mockRestore();
  await server?.close();
  await t?.close();
});

afterEach(() => {
  t.cloud.config.staffTwoFactor = 'optional';
});

let counter = 0;
const PASSWORD = 'fixture-staff-password-2fa';

/** TEST FIXTURE: a staff member with a labelled fixture password. */
async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator') {
  const who = { email: `staff${++counter}@two-factor.test`, password: PASSWORD };
  const row = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, userId: row['user_id'] as string };
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

/** The password step through the real form. */
async function passwordStep(client: CookieClient, who: { email: string; password: string }, next = '') {
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next });
  return { status: res.status, location: res.headers.get('location'), body: await res.text() };
}

function csrfOf(client: CookieClient): string {
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('no session cookie');
  return csrfToken(t.cloud, token);
}

async function codeStep(client: CookieClient, code: string, next = '') {
  const res = await client.postForm('/admin/2fa/code', { code, csrf: csrfOf(client), next });
  return { status: res.status, location: res.headers.get('location'), body: await res.text() };
}

/** Enrols through the real pages: reads the key from the page, confirms with a valid code. */
async function enrol(client: CookieClient) {
  const page = await client.text('/admin/2fa');
  expect(page.status).toBe(200);
  const key = /<code id="totp-key">([A-Z2-7 ]+)<\/code>/.exec(page.body)?.[1]?.replace(/ /g, '');
  if (!key) throw new Error('no key on the enrolment page');
  expect(page.body).toContain('<svg xmlns="http://www.w3.org/2000/svg"'); // the QR code (the menu icons carry no xmlns)
  const secret = base32Decode(key);
  const res = await client.postForm('/admin/2fa', { code: totpCode(secret, Date.now()), csrf: csrfOf(client) });
  const body = await res.text();
  expect(res.status).toBe(200);
  const recovery = [...body.matchAll(/<code class="recovery">([A-Z0-9-]+)<\/code>/g)].map((m) => m[1]!);
  return { key, secret, recovery, body, cacheControl: res.headers.get('cache-control') };
}

/** A signed-in, enrolled staff member and the key their app holds. */
async function enrolledStaff(role: 'platform_admin' | 'tenant_admin' | 'operator' = 'operator') {
  const who = await staffOf(role === 'platform_admin' ? null : t.tenantId, role);
  const client = new CookieClient(server.url);
  expect((await passwordStep(client, who)).status).toBe(303);
  const enrolled = await enrol(client);
  return { who, client, ...enrolled };
}

/** Moves the last accepted step back, as if the code a test just used was from long ago. */
async function forgetLastStep(userId: string) {
  await t.cloud.db.query('UPDATE staff_users SET totp_last_step = totp_last_step - 10 WHERE user_id = $1', [userId]);
}

async function auditRows(action: string) {
  return t.cloud.db.query('SELECT tenant_id, actor_type, actor_id, target, data FROM audit_events WHERE action = $1 ORDER BY at, audit_id', [action]);
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('TOTP and the helpers (pure)', () => {
  // RFC 6238 appendix B, SHA-1, key "12345678901234567890". The 8-digit values are the RFC's; 6 digits are their tails.
  const RFC_KEY = Buffer.from('12345678901234567890', 'ascii');
  const VECTORS: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];

  it('matches the RFC 6238 SHA-1 test vectors (8 and 6 digits)', () => {
    for (const [seconds, expected] of VECTORS) {
      expect(totpCode(RFC_KEY, seconds * 1000, 8)).toBe(expected);
      expect(totpCode(RFC_KEY, seconds * 1000)).toBe(expected.slice(2));
    }
    // RFC 4226 appendix D, HOTP counter 0 and 9.
    expect(hotp(RFC_KEY, 0)).toBe('755224');
    expect(hotp(RFC_KEY, 9)).toBe('520489');
  });

  it('encodes and decodes base32 like RFC 4648', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW 6YTB OI').toString()).toBe('foobar');
    expect(base32Encode(RFC_KEY)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  it('accepts one step of clock drift either way, not two', () => {
    const now = 1_800_000_000_000;
    const code = (offsetSteps: number) => totpCode(RFC_KEY, now + offsetSteps * 30_000);
    const step = totpStep(now);
    expect(matchTotp(RFC_KEY, code(0), now, null)).toBe(step);
    expect(matchTotp(RFC_KEY, code(-1), now, null)).toBe(step - 1);
    expect(matchTotp(RFC_KEY, code(1), now, null)).toBe(step + 1);
    expect(matchTotp(RFC_KEY, code(-2), now, null)).toBeNull();
    expect(matchTotp(RFC_KEY, code(2), now, null)).toBeNull();
    expect(matchTotp(RFC_KEY, 'abcdef', now, null)).toBeNull();
    expect(matchTotp(RFC_KEY, `${code(0).slice(0, 3)} ${code(0).slice(3)}`, now, null)).toBe(step);
  });

  it('never matches a step at or below the last one accepted (a code is never accepted twice)', () => {
    const now = 1_800_000_000_000;
    const step = totpStep(now);
    const code = totpCode(RFC_KEY, now);
    expect(matchTotp(RFC_KEY, code, now, step)).toBeNull();
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, now - 30_000), now, step)).toBeNull();
    expect(matchTotp(RFC_KEY, totpCode(RFC_KEY, now + 30_000), now, step)).toBe(step + 1);
    expect(matchTotp(RFC_KEY, code, now, step - 1)).toBe(step);
  });

  it('encrypts the secret at rest (AES-GCM, bound to the user) and refuses another key or user', () => {
    const root = t.cloud.config.signingKey.privateKeyPem;
    const secret = Buffer.from('0123456789abcdefghij');
    const stored = encryptTotpSecret(root, 'usr_a', secret);
    expect(stored.startsWith('v1.')).toBe(true);
    expect(stored).not.toContain(base32Encode(secret));
    expect(stored).not.toContain(secret.toString('base64url'));
    expect(encryptTotpSecret(root, 'usr_a', secret)).not.toBe(stored);
    expect(decryptTotpSecret(root, 'usr_a', stored).equals(secret)).toBe(true);
    expect(() => decryptTotpSecret(root, 'usr_b', stored)).toThrow();
    expect(() => decryptTotpSecret(`${root}x`, 'usr_a', stored)).toThrow();
  });

  it('makes 10 distinct recovery codes and hashes them per user', () => {
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    const root = t.cloud.config.signingKey.privateKeyPem;
    const hash = recoveryCodeHash(root, 'usr_a', codes[0]!);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(recoveryCodeHash(root, 'usr_a', codes[0]!.toLowerCase().replace('-', ' '))).toBe(hash);
    expect(recoveryCodeHash(root, 'usr_b', codes[0]!)).not.toBe(hash);
    expect(normalizeRecoveryInput('ab')).toBeNull();
  });

  it('builds a QR code: Reed-Solomon, format bits and the function patterns are right', () => {
    // ISO/IEC 18004 worked example (1-M "HELLO WORLD"): the 10 error correction codewords of its 16 data codewords.
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(reedSolomonRemainder(data, reedSolomonDivisor(10))).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
    for (let mask = 0; mask < 8; mask += 1) {
      // Unmasked, the 15 format bits are a codeword of the (15,5) BCH code with generator 0x537.
      let rem = qrFormatBits(mask) ^ 0x5412;
      for (let i = 14; i >= 10; i -= 1) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
      expect(rem).toBe(0);
    }
    const uri = otpauthUri({ secretBase32: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', account: 'ops@dreidas.test', issuer: 'Meta Lister' });
    expect(uri).toBe('otpauth://totp/Meta%20Lister:ops%40dreidas.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Meta%20Lister&algorithm=SHA1&digits=6&period=30');
    const m = qrMatrix(uri);
    expect(m.length).toBe(49); // version 8 at level M for these 121 bytes
    const finder = (x0: number, y0: number) => {
      for (let y = 0; y < 7; y += 1) {
        for (let x = 0; x < 7; x += 1) {
          const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
          expect(m[y0 + y]![x0 + x]).toBe(ring !== 2);
        }
      }
    };
    finder(0, 0);
    finder(m.length - 7, 0);
    finder(0, m.length - 7);
    for (let i = 8; i < m.length - 8; i += 1) {
      expect(m[6]![i]).toBe(i % 2 === 0);
      expect(m[i]![6]).toBe(i % 2 === 0);
    }
    expect(m[m.length - 8]![8]).toBe(true); // the dark module
    expect(qrMatrix('HELLO').length).toBe(21);
  });
});

describe('enrolment and the code at sign-in', () => {
  it('enrols with a QR code and the key, confirmed by one code, and shows 10 recovery codes once', async () => {
    const { who, client, key, recovery, body, cacheControl } = await enrolledStaff();
    expect(recovery).toHaveLength(10);
    expect(new Set(recovery).size).toBe(10);
    expect(cacheControl).toBe('no-store');
    expect(body).not.toContain(key);
    const row = (await t.cloud.db.one('SELECT totp_secret_enc, totp_enabled_at, totp_last_step FROM staff_users WHERE user_id = $1', [who.userId]))!;
    expect(row['totp_enabled_at']).not.toBeNull();
    expect(String(row['totp_secret_enc'])).toMatch(/^v1\./);
    expect(String(row['totp_secret_enc'])).not.toContain(key);
    const stored = await t.cloud.db.query('SELECT code_hash, used_at FROM staff_recovery_codes WHERE user_id = $1', [who.userId]);
    expect(stored).toHaveLength(10);
    const storedText = JSON.stringify(stored);
    for (const code of recovery) {
      expect(storedText).not.toContain(code);
      expect(storedText).not.toContain(code.replace('-', ''));
    }
    // After enrolment the page shows only that it is on: no key, no QR code, no recovery codes.
    const again = await client.text('/admin/2fa');
    expect(again.status).toBe(200);
    expect(again.body).not.toContain(key);
    expect(again.body).not.toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    for (const code of recovery) expect(again.body).not.toContain(code);
    expect(again.body).toContain('10 of 10');
    expect((await auditRows('STAFF_2FA_ENROLLED')).some((r) => r['target'] === who.userId)).toBe(true);
  });

  it('refuses a wrong confirmation code and keeps the same key while enrolment is pending', async () => {
    const who = await staffOf(t.tenantId, 'operator');
    const client = new CookieClient(server.url);
    await passwordStep(client, who);
    const first = await client.text('/admin/2fa');
    const key = /<code id="totp-key">([A-Z2-7 ]+)<\/code>/.exec(first.body)![1]!;
    const wrong = await client.postForm('/admin/2fa', { code: '000000', csrf: csrfOf(client) });
    // (a 1-in-a-million chance that 000000 is right is accepted by this test)
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain('not right');
    const second = await client.text('/admin/2fa');
    expect(second.body).toContain(key);
    const row = await t.cloud.db.one('SELECT totp_enabled_at FROM staff_users WHERE user_id = $1', [who.userId]);
    expect(row!['totp_enabled_at']).toBeNull();
  });

  it('asks for the code after the password; nothing else opens until it is given; the API refuses the half session', async () => {
    const { who, secret } = await enrolledStaff();
    await forgetLastStep(who.userId);
    const client = new CookieClient(server.url);
    const pw = await passwordStep(client, who, '/admin/accounts');
    expect(pw.status).toBe(303);
    expect(pw.location).toBe('/admin/2fa/code?next=%2Fadmin%2Faccounts');
    const halfToken = client.cookies.get('ml_staff')!;
    expect((await client.text('/admin/jobs')).status).toBe(303);
    expect((await client.text('/admin/password')).location).toBe('/admin/2fa/code');
    expect((await client.text('/admin/2fa')).location).toBe('/admin/2fa/code');
    expect((await fetch(`${server.url}/v1/admin/devices`, { headers: bearer(halfToken) })).status).toBe(401);
    expect((await client.text('/admin/login')).location).toBe('/admin/2fa/code');
    const page = await client.text('/admin/2fa/code');
    expect(page.status).toBe(200);
    expect(page.body).toContain('authenticator');

    const done = await codeStep(client, totpCode(secret, Date.now()), '/admin/accounts');
    expect(done.status).toBe(303);
    expect(done.location).toBe('/admin/accounts');
    expect((await client.text('/admin/jobs')).status).toBe(200);
    expect((await fetch(`${server.url}/v1/admin/devices`, { headers: bearer(client.cookies.get('ml_staff')!) })).status).toBe(200);
    expect((await auditRows('STAFF_2FA_PASSED')).some((r) => r['target'] === who.userId && r['data']['method'] === 'totp')).toBe(true);
  });

  it('refuses a code used once already (at enrolment, or at an earlier sign-in)', async () => {
    const { who, secret } = await enrolledStaff();
    const client = new CookieClient(server.url);
    await passwordStep(client, who);
    // The code that confirmed enrolment a moment ago: same step, already accepted. The step enrolment used is read
    // before the attempt and compared with the step the code is made for: across a 30 s boundary the code is a new
    // one, rightly accepted, and only then is this half skipped (#467: reading the step after the attempt saw the
    // new code's step and expected a refusal of a fresh code).
    const enrolledStep = Number((await t.cloud.db.one('SELECT totp_last_step FROM staff_users WHERE user_id = $1', [who.userId]))!['totp_last_step']);
    const at = Date.now();
    const reused = await codeStep(client, totpCode(secret, at));
    if (enrolledStep === totpStep(at)) {
      expect(reused.status).toBe(401);
      expect(reused.body).toContain('not right');
    }
    // A code is accepted once at sign-in, then refused at the next sign-in.
    await forgetLastStep(who.userId);
    const code = totpCode(secret, Date.now());
    const c1 = new CookieClient(server.url);
    await passwordStep(c1, who);
    expect((await codeStep(c1, code)).status).toBe(303);
    const c2 = new CookieClient(server.url);
    await passwordStep(c2, who);
    const second = await codeStep(c2, code);
    expect(second.status).toBe(401);
    expect((await c2.text('/admin/jobs')).status).toBe(303);
  });

  it('the JSON login refuses an enrolled user with SECOND_FACTOR_REQUIRED and keeps no token', async () => {
    const { who } = await enrolledStaff();
    const before = await t.cloud.db.one('SELECT count(*)::int AS n FROM staff_tokens WHERE user_id = $1', [who.userId]);
    const res = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: who.email, password: who.password }) });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('SECOND_FACTOR_REQUIRED');
    const after = await t.cloud.db.one('SELECT count(*)::int AS n FROM staff_tokens WHERE user_id = $1', [who.userId]);
    expect(after!['n']).toBe(before!['n']);
  });
});

describe('the code step has its own attempt limit and lockout', () => {
  it('locks the code step after 5 wrong codes, refuses even a right code, ends the half session, and leaves the password count alone', async () => {
    const { who, secret } = await enrolledStaff();
    await forgetLastStep(who.userId);
    const client = new CookieClient(server.url);
    await passwordStep(client, who);
    const right = totpCode(secret, Date.now());
    const wrong = right === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i += 1) {
      const res = await codeStep(client, wrong);
      if (i < 4) expect(res.status).toBe(401);
      else expect(res.status).toBe(429);
    }
    expect(client.cookies.has('ml_staff')).toBe(false);
    const lockRows = (await auditRows('STAFF_2FA_LOCKED')).filter((r) => r['target'] === who.userId);
    expect(lockRows).toHaveLength(1);
    expect((await auditRows('STAFF_2FA_FAILED')).filter((r) => r['target'] === who.userId).length).toBeGreaterThanOrEqual(5);
    // The password step still works (its own count), but the code step stays locked even for the right code.
    const again = new CookieClient(server.url);
    expect((await passwordStep(again, who)).status).toBe(303);
    const locked = await codeStep(again, right);
    expect(locked.status).toBe(429);
    expect(locked.body).toContain('Too many');
    // After the lock ends the right code works.
    await t.cloud.db.query("UPDATE staff_login_locks SET locked_until = now() - interval '1 second'");
    const after = new CookieClient(server.url);
    await passwordStep(after, who);
    expect((await codeStep(after, right)).status).toBe(303);
  });
});

describe('recovery codes', () => {
  it('signs in with a recovery code once; the same code is refused the second time', async () => {
    const { who, recovery } = await enrolledStaff();
    const code = recovery[3]!;
    const c1 = new CookieClient(server.url);
    await passwordStep(c1, who);
    const used = await codeStep(c1, code.toLowerCase());
    expect(used.status).toBe(303);
    expect((await c1.text('/admin/jobs')).status).toBe(200);
    expect((await auditRows('STAFF_2FA_PASSED')).some((r) => r['target'] === who.userId && r['data']['method'] === 'recovery_code' && r['data']['recovery_codes_left'] === 9)).toBe(true);
    expect((await c1.text('/admin/2fa')).body).toContain('9 of 10');

    const c2 = new CookieClient(server.url);
    await passwordStep(c2, who);
    expect((await codeStep(c2, code)).status).toBe(401);
    expect((await codeStep(c2, recovery[4]!)).status).toBe(303);
  });
});

describe('META_LISTER_STAFF_2FA=required', () => {
  it('sends a user without 2FA to enrolment before any page, also an existing session, and opens everything after', async () => {
    const who = await staffOf(t.tenantId, 'operator');
    const client = new CookieClient(server.url);
    expect((await passwordStep(client, who)).location).toBe('/admin/overview'); // dsh-3: the Overview is the landing page
    expect((await client.text('/admin/jobs')).status).toBe(200);
    t.cloud.config.staffTwoFactor = 'required';
    // The session from before the switch is held at enrolment too.
    expect((await client.text('/admin/jobs')).status).toBe(303);
    expect((await client.text('/admin/login')).location).toBe('/admin/2fa');
    expect((await fetch(`${server.url}/v1/admin/devices`, { headers: bearer(client.cookies.get('ml_staff')!) })).status).toBe(401);

    const fresh = new CookieClient(server.url);
    const pw = await passwordStep(fresh, who, '/admin/accounts');
    expect(pw.location).toBe('/admin/2fa');
    expect((await fresh.text('/admin/accounts')).status).toBe(303);
    expect((await fresh.text('/admin/password')).location).toBe('/admin/2fa');
    const page = await fresh.text('/admin/2fa');
    expect(page.status).toBe(200);
    expect(page.body).toContain('must set up');
    const { recovery } = await enrol(fresh);
    expect(recovery).toHaveLength(10);
    expect((await fresh.text('/admin/accounts')).status).toBe(200);

    const api = await fetch(`${server.url}/v1/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: who.email, password: who.password }) });
    expect(api.status).toBe(403);
  });

  it('a user with a one-time password changes it first, then enrols', async () => {
    t.cloud.config.staffTwoFactor = 'required';
    const who = await staffOf(t.tenantId, 'operator');
    await t.cloud.db.query('UPDATE staff_users SET must_change_password = true WHERE user_id = $1', [who.userId]);
    const client = new CookieClient(server.url);
    expect((await passwordStep(client, who)).location).toBe('/admin/password');
    expect((await client.text('/admin/2fa')).location).toBe('/admin/password');
    const page = await client.text('/admin/password');
    const res = await client.postForm('/admin/password', { current: who.password, password: 'a-brand-new-password-1', confirm: 'a-brand-new-password-1', csrf: csrfFrom(page.body) });
    expect(res.status).toBe(303);
    expect((await client.text('/admin/jobs')).status).toBe(303);
    expect((await client.text('/admin/login')).location).toBe('/admin/2fa');
  });
});

describe('admin reset on the Staff page', () => {
  it('a tenant admin resets a user\'s 2FA: audited, their sessions end, and they sign in with the password alone', async () => {
    const admin = await staffOf(t.tenantId, 'tenant_admin');
    const adminClient = new CookieClient(server.url);
    await passwordStep(adminClient, admin);
    const { who, client } = await enrolledStaff();
    expect((await client.text('/admin/jobs')).status).toBe(200);

    const staffPage = await adminClient.text('/admin/staff');
    expect(staffPage.body).toContain(`/admin/staff/${who.userId}/reset-2fa`);
    expect(staffPage.body).toContain('2FA on');
    const res = await adminClient.postForm(`/admin/staff/${who.userId}/reset-2fa`, { csrf: csrfOf(adminClient) });
    expect(res.status).toBe(303);

    expect((await client.text('/admin/jobs')).status).toBe(303);
    const row = (await t.cloud.db.one('SELECT totp_secret_enc, totp_enabled_at, totp_last_step FROM staff_users WHERE user_id = $1', [who.userId]))!;
    expect(row).toEqual({ totp_secret_enc: null, totp_enabled_at: null, totp_last_step: null });
    expect(await t.cloud.db.query('SELECT 1 FROM staff_recovery_codes WHERE user_id = $1', [who.userId])).toHaveLength(0);
    expect(await t.cloud.db.query('SELECT 1 FROM staff_tokens WHERE user_id = $1', [who.userId])).toHaveLength(0);
    const audit = (await auditRows('STAFF_2FA_RESET')).filter((r) => r['target'] === who.userId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'staff', actor_id: admin.userId, tenant_id: t.tenantId });

    const again = new CookieClient(server.url);
    expect((await passwordStep(again, who)).location).toBe('/admin/overview'); // dsh-3: the Overview is the landing page
    expect((await again.text('/admin/jobs')).status).toBe(200);
  });

  it('an operator cannot reset, nobody resets their own, and another tenant\'s admin gets 404', async () => {
    const { who } = await enrolledStaff();
    const operator = await staffOf(t.tenantId, 'operator');
    const opClient = new CookieClient(server.url);
    await passwordStep(opClient, operator);
    expect((await opClient.postForm(`/admin/staff/${who.userId}/reset-2fa`, { csrf: csrfOf(opClient) })).status).toBe(403);

    const self = await enrolledStaff('tenant_admin');
    await forgetLastStep(self.who.userId);
    const selfClient = new CookieClient(server.url);
    await passwordStep(selfClient, self.who);
    await codeStep(selfClient, totpCode(self.secret, Date.now()));
    expect((await selfClient.postForm(`/admin/staff/${self.who.userId}/reset-2fa`, { csrf: csrfOf(selfClient) })).status).toBe(403);

    const otherTenant = (await t.cloud.db.one("INSERT INTO tenants (tenant_id, name) VALUES ('ten_2fa_other', 'Other 2FA') RETURNING tenant_id"))!;
    const otherAdmin = await staffOf(String(otherTenant['tenant_id']), 'tenant_admin');
    const otherClient = new CookieClient(server.url);
    await passwordStep(otherClient, otherAdmin);
    expect((await otherClient.postForm(`/admin/staff/${who.userId}/reset-2fa`, { csrf: csrfOf(otherClient) })).status).toBe(404);
    expect((await t.cloud.db.one('SELECT totp_enabled_at FROM staff_users WHERE user_id = $1', [who.userId]))!['totp_enabled_at']).not.toBeNull();
  });
});

describe('the secret never leaves', () => {
  it('appears in no response after enrolment, no audit entry and no log line; recovery codes neither', async () => {
    const { who, client, key, secret, recovery } = await enrolledStaff('platform_admin');
    const forms = [key, base32Encode(secret), secret.toString('base64'), secret.toString('base64url'), secret.toString('hex')];
    const bodies: string[] = [];
    for (const path of ['/admin/2fa', '/admin/staff', '/admin/jobs', '/admin/password', '/admin/health']) bodies.push((await client.text(path)).body);
    await forgetLastStep(who.userId);
    const c2 = new CookieClient(server.url);
    await passwordStep(c2, who);
    bodies.push((await c2.text('/admin/2fa/code')).body);
    bodies.push((await codeStep(c2, '999999')).body);
    bodies.push((await codeStep(c2, 'WRONG-CODE1')).body);
    bodies.push((await codeStep(c2, totpCode(secret, Date.now()))).body);
    const auditText = JSON.stringify(await t.cloud.db.query('SELECT action, target, data FROM audit_events'));
    const everything = [...bodies, auditText, ...logLines, ...stdoutLines].join('\n');
    for (const form of forms) expect(everything).not.toContain(form);
    for (const code of recovery) {
      expect(everything).not.toContain(code);
      expect(everything).not.toContain(code.replace('-', ''));
    }
    expect(everything).not.toContain(PASSWORD);
  });
});
