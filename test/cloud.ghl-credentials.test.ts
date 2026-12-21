// T-G07 and the credential rules of ghl-1: token validation, sealing, rotation, 401 handling, the AAD binding and the
// write gates of the gateway. Against PGlite and the localhost fake GHL server only (results are SIMULATED).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud } from '../src/cloud/context.js';
import { openAttentionFor } from '../src/cloud/ghl/attention.js';
import { linkScope, loadToken, setCredential } from '../src/cloud/ghl/credentials.js';
import { AccessToken, credentialAad, ghlKeyFromBase64, tokenFingerprint } from '../src/cloud/ghl/crypto.js';
import { GhlRefusedError } from '../src/cloud/ghl/endpoints.js';
import { assertCallAllowed, callForLink } from '../src/cloud/ghl/gateway.js';
import { createLink, pauseLink, resumeLink, type LinkRow } from '../src/cloud/ghl/links.js';
import { createGhl, type GhlRuntime } from '../src/cloud/ghl/runtime.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { HttpError } from '../src/shared/http.js';
import { newId } from '../src/shared/ids.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { ALL_SCOPES, READ_SCOPES, startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

const ALPHA = 'locFakeAlpha01';
const BRAVO = 'locFakeBravo02';
const ALPHA1 = 'pit-fake-alpha-0000000001';
const BRAVO1 = 'pit-fake-bravo-0000000001';

let t: TestCloud;
let fake: FakeGhl;
let rt: GhlRuntime;
let seq = 0;

beforeAll(async () => {
  t = await openTestCloud();
  // A wide fake burst: the tests share its tokens within seconds (the rate limits are T-G08).
  fake = await startFakeGhl({ locations: twoLocations(), burstMax: 100_000 });
  rt = createGhl(t.cloud.db, {
    key: ghlKeyFromBase64(randomBytes(32).toString('base64')),
    simulatorBaseUrl: fake.url,
    client: { readRetry: { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 } },
  });
  t.cloud.ghl = rt;
});
afterAll(async () => {
  await fake.close();
  await t.close();
});

const db = () => t.cloud.db;
const linkRow = async (linkId: string) => (await db().one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [linkId]))!;
const creds = (linkId: string) =>
  db().query<{ credential_id: string; state: string; token_ciphertext: unknown; replaced_by: string | null; token_fingerprint: string; last_auth_error: string | null; aad: string; key_id: string; details: Record<string, unknown> }>(
    'SELECT * FROM ghl_credentials WHERE link_id = $1 ORDER BY created_at, credential_id',
    [linkId],
  );
const auditRows = (linkId: string, action: string) =>
  db().query<{ data: Record<string, unknown> }>('SELECT data FROM audit_events WHERE target = $1 AND action = $2 ORDER BY at, audit_id', [linkId, action]);

/** Retires every earlier link and token of the location (tests share the fake's locations), then a fresh link on a new dealership. */
async function retire(loc: string): Promise<void> {
  await db().query(
    "UPDATE ghl_credentials SET state = 'REVOKED', token_ciphertext = NULL, token_iv = NULL, token_auth_tag = NULL WHERE ghl_location_id = $1 AND state <> 'REVOKED'",
    [loc],
  );
  await db().query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE ghl_location_id = $1", [loc]);
}
async function freshLink(loc: string, environment: 'sandbox' | 'production' = 'sandbox'): Promise<LinkRow> {
  await retire(loc);
  const d = await createDealership(t.cloud, t.tenantId, `Synthetic Dealer ${++seq}`);
  const view = await createLink(t.cloud, t.admin, { dealership_id: d.dealership_id, ghl_location_id: loc, environment });
  return linkRow(view.link_id);
}

async function httpError(p: Promise<unknown>): Promise<HttpError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  return err as HttpError;
}

async function refused(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GhlRefusedError);
  return (err as GhlRefusedError).code;
}

const e04 = (loc: string) => ({ path: { locationId: loc } });

describe('T-G07: a token is validated, sealed to its link and location, and rotated atomically', () => {
  it('validates with read-only probes first, then stores it sealed (AAD, key id) and uses it', async () => {
    const link = await freshLink(ALPHA);
    expect(link.write_mode).toBe('OFF'); // rule 1: a new link starts with write mode OFF
    const before = fake.requests.length;
    const view = await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    expect(view).toMatchObject({ state: 'ACTIVE', fingerprint: tokenFingerprint(ALPHA1), missing_scopes: [], rotated: false, key_id: rt.key.keyId });
    expect(view.verified_scopes).toEqual(['locations.readonly', 'locations/customFields.readonly', 'opportunities.readonly', 'calendars.readonly', 'contacts.readonly']);
    const probes = fake.requests.slice(before);
    expect(probes.map((r) => r.endpoint)).toEqual(['E-04', 'E-05', 'E-14', 'E-19', 'E-07']);
    expect(probes.every((r) => !r.applied && r.version === 'v3' && r.tokenLabel === 'alpha-1')).toBe(true);
    expect(probes.find((r) => r.endpoint === 'E-07')!.method).toBe('POST'); // a search: read-only

    const [row] = await creds(link.link_id);
    expect(row!.aad).toBe(credentialAad(link.link_id, ALPHA));
    expect(row!.aad).toBe(`ghl-pit|${link.link_id}|${ALPHA}`);
    expect(row!.key_id).toBe(rt.key.keyId);
    expect(Buffer.from(row!.token_ciphertext as Uint8Array).includes(Buffer.from(ALPHA1))).toBe(false);
    const [audit] = await auditRows(link.link_id, 'GHL_CREDENTIAL_SET');
    expect(audit!.data).toMatchObject({ fingerprint: tokenFingerprint(ALPHA1), key_id: rt.key.keyId, target: 'SIMULATED' });

    const out = await callForLink(t.cloud, link, 'E-04', e04(ALPHA));
    expect(out.kind).toBe('OK');
    expect(fake.requests.at(-1)!.tokenLabel).toBe('alpha-1');
  });

  it('rotation validates the new token, then swaps it in one transaction: the old one is REVOKED and its ciphertext erased', async () => {
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    const alpha2 = 'pit-fake-alpha-0000000002';
    fake.addToken(ALPHA, alpha2, ALL_SCOPES, 'alpha-2');
    const rotated = await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(alpha2));
    expect(rotated).toMatchObject({ state: 'ACTIVE', rotated: true, replaced_fingerprints: [tokenFingerprint(ALPHA1)] });
    const rows = await creds(link.link_id);
    expect(rows.map((r) => r.state)).toEqual(['REVOKED', 'ACTIVE']);
    expect(rows[0]!.token_ciphertext).toBeNull();
    expect(rows[0]!.replaced_by).toBe(rows[1]!.credential_id);
    const [audit] = await auditRows(link.link_id, 'GHL_CREDENTIAL_ROTATED');
    expect(audit!.data).toMatchObject({ fingerprint: tokenFingerprint(alpha2), replaced_fingerprints: [tokenFingerprint(ALPHA1)] });
    expect(JSON.stringify(audit!.data)).not.toContain(alpha2);

    await callForLink(t.cloud, link, 'E-04', e04(ALPHA));
    expect(fake.requests.at(-1)!.tokenLabel).toBe('alpha-2');
  });

  it('a token that fails validation is not stored, and the old one stays ACTIVE and in use', async () => {
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    const unknown = 'pit-fake-unknown-00000000001';
    let err = await httpError(setCredential(t.cloud, t.admin, link.link_id, new AccessToken(unknown)));
    expect([err.status, err.code]).toEqual([400, 'GHL_TOKEN_INVALID']);
    expect(err.message).not.toContain(unknown);

    // Bravo's token on Alpha's link: GHL refuses the foreign location.
    err = await httpError(setCredential(t.cloud, t.admin, link.link_id, new AccessToken(BRAVO1)));
    expect([err.status, err.code]).toEqual([400, 'GHL_TOKEN_WRONG_LOCATION']);

    // GHL unreachable: NOT_SENT, nothing stored, try again later.
    await fake.refuseConnections();
    try {
      err = await httpError(setCredential(t.cloud, t.admin, link.link_id, new AccessToken('pit-fake-alpha-0000000003')));
    } finally {
      await fake.acceptConnections();
    }
    expect([err.status, err.code]).toEqual([503, 'GHL_UNAVAILABLE']);

    expect((await creds(link.link_id)).map((r) => [r.state, r.token_fingerprint])).toEqual([['ACTIVE', tokenFingerprint(ALPHA1)]]);
    const rejected = await auditRows(link.link_id, 'GHL_CREDENTIAL_REJECTED');
    expect(rejected.map((r) => r.data['code'])).toEqual(['GHL_TOKEN_INVALID', 'GHL_TOKEN_WRONG_LOCATION', 'GHL_UNAVAILABLE']);
    expect(rejected[0]!.data['fingerprint']).toBe(tokenFingerprint(unknown));
    await callForLink(t.cloud, link, 'E-04', e04(ALPHA));
    expect(fake.requests.at(-1)!.tokenLabel).toBe('alpha-1');
  });

  it('a missing read scope is recorded and opens GHL_SCOPE_MISSING; a full token resolves it', async () => {
    const link = await freshLink(ALPHA);
    const partial = 'pit-fake-alpha-noscope-0001';
    fake.addToken(ALPHA, partial, READ_SCOPES.filter((s) => s !== 'calendars.readonly'), 'alpha-partial');
    const view = await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(partial));
    expect(view.state).toBe('ACTIVE');
    expect(view.missing_scopes).toEqual(['calendars.readonly']);
    expect(view.verified_scopes).not.toContain('calendars.readonly');
    let open = await openAttentionFor(db(), linkScope(link));
    expect(open.map((a) => a.kind)).toEqual(['GHL_SCOPE_MISSING']);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    open = await openAttentionFor(db(), linkScope(link));
    expect(open).toEqual([]);
  });

  it('a paused link takes no token; an operator may not put one; without GHL the answer is 503 GHL_NOT_ENABLED', async () => {
    const link = await freshLink(ALPHA);
    await pauseLink(t.cloud, t.admin, link.link_id, 'test');
    expect((await httpError(setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1)))).code).toBe('GHL_LINK_NOT_ACTIVE');
    await resumeLink(t.cloud, t.admin, link.link_id);
    const operator = { kind: 'staff' as const, userId: t.admin.userId, tenantId: t.tenantId, role: 'operator' as const };
    expect((await httpError(setCredential(t.cloud, operator, link.link_id, new AccessToken(ALPHA1)))).code).toBe('ADMIN_ONLY');
    const off: Cloud = { db: t.cloud.db, config: t.cloud.config };
    const before = fake.requests.length;
    expect((await httpError(setCredential(off, t.admin, link.link_id, new AccessToken(ALPHA1)))).code).toBe('GHL_NOT_ENABLED');
    expect(fake.requests.length).toBe(before);
    expect(await creds(link.link_id)).toEqual([]);
  });
});

describe('a 401 makes the credential INVALID; nothing else is sent with it', () => {
  it('marks it INVALID, opens GHL_AUTH_REQUIRED, refuses further calls without I/O; a new token resolves it', async () => {
    const link = await freshLink(ALPHA);
    const expiring = 'pit-fake-alpha-expiring-001';
    fake.addToken(ALPHA, expiring, ALL_SCOPES, 'alpha-expiring');
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(expiring));
    fake.revokeToken(expiring);
    const out = await callForLink(t.cloud, link, 'E-04', e04(ALPHA));
    expect(out.kind).toBe('AUTH'); // the outcome is returned; the caller's operation is not failed here
    const [row] = await creds(link.link_id);
    expect([row!.state, row!.last_auth_error]).toEqual(['INVALID', 'HTTP 401']);
    expect((await openAttentionFor(db(), linkScope(link))).map((a) => a.kind)).toEqual(['GHL_AUTH_REQUIRED']);
    expect((await auditRows(link.link_id, 'GHL_CREDENTIAL_INVALID'))[0]!.data).toMatchObject({ fingerprint: tokenFingerprint(expiring), error: 'HTTP 401' });

    const before = fake.requests.length;
    expect(await refused(callForLink(t.cloud, link, 'E-04', e04(ALPHA)))).toBe('NO_USABLE_CREDENTIAL');
    expect(fake.requests.length).toBe(before);

    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    expect(await openAttentionFor(db(), linkScope(link))).toEqual([]);
    expect((await creds(link.link_id)).map((r) => r.state)).toEqual(['REVOKED', 'ACTIVE']);
  });

  it('NOT_SENT and a 5xx leave the credential ACTIVE (only a 401 invalidates it)', async () => {
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    await fake.refuseConnections();
    let out;
    try {
      out = await callForLink(t.cloud, link, 'E-04', e04(ALPHA));
    } finally {
      await fake.acceptConnections();
    }
    expect(out).toMatchObject({ kind: 'NOT_SENT', code: 'ECONNREFUSED' });
    fake.inject({ kind: 'status-before-apply', status: 503 }, { endpoint: 'E-04' });
    out = await callForLink(t.cloud, link, 'E-04', e04(ALPHA));
    fake.clearFaults();
    expect(out.kind).not.toBe('OK');
    expect((await creds(link.link_id)).map((r) => r.state)).toEqual(['ACTIVE']);
  });
});

describe('AAD: a ciphertext opens only on its own link and location row', () => {
  /** Inserts a link row with a chosen id (the tests need ids that contain, or are contained in, a real one). */
  async function rawLink(linkId: string, loc: string): Promise<LinkRow> {
    const d = await createDealership(t.cloud, t.tenantId, `Synthetic Dealer ${++seq}`);
    await db().query(
      "INSERT INTO ghl_location_links (link_id, tenant_id, dealership_id, ghl_location_id, environment, created_by) VALUES ($1, $2, $3, $4, 'sandbox', $5)",
      [linkId, t.tenantId, d.dealership_id, loc, t.admin.userId],
    );
    return linkRow(linkId);
  }
  async function rawCredential(link: LinkRow, parts: { token_ciphertext: unknown; token_iv: unknown; token_auth_tag: unknown; key_id: string }, aad: string): Promise<string> {
    const id = newId('gcr');
    await db().query(
      `INSERT INTO ghl_credentials (credential_id, tenant_id, dealership_id, link_id, ghl_location_id, token_ciphertext, token_iv, token_auth_tag,
                                    key_id, aad, token_fingerprint, state, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'ACTIVE', $12)`,
      [id, link.tenant_id, link.dealership_id, link.link_id, link.ghl_location_id, parts.token_ciphertext, parts.token_iv, parts.token_auth_tag, parts.key_id, aad, tokenFingerprint(ALPHA1), t.admin.userId],
    );
    return id;
  }
  async function sealedAlpha(): Promise<{ link: LinkRow; parts: { token_ciphertext: unknown; token_iv: unknown; token_auth_tag: unknown; key_id: string; aad: string } }> {
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    const parts = (await db().one<{ token_ciphertext: unknown; token_iv: unknown; token_auth_tag: unknown; key_id: string; aad: string }>(
      "SELECT token_ciphertext, token_iv, token_auth_tag, key_id, aad FROM ghl_credentials WHERE link_id = $1 AND state = 'ACTIVE'",
      [link.link_id],
    ))!;
    return { link, parts };
  }
  /** The copied credential is unreadable, marked INVALID with the reason, GHL_AUTH_REQUIRED opens, and nothing is sent. */
  async function expectNeverSent(link: LinkRow, credentialId: string, reason: string): Promise<void> {
    const before = fake.requests.length;
    expect(await refused(callForLink(t.cloud, link, 'E-04', e04(link.ghl_location_id)))).toBe('NO_USABLE_CREDENTIAL');
    expect(fake.requests.length).toBe(before);
    const row = await db().one<{ state: string; last_auth_error: string }>('SELECT state, last_auth_error FROM ghl_credentials WHERE credential_id = $1', [credentialId]);
    expect(row).toEqual({ state: 'INVALID', last_auth_error: `CIPHERTEXT_UNREADABLE: ${reason}` });
    expect((await openAttentionFor(db(), linkScope(link))).map((a) => a.kind)).toEqual(['GHL_AUTH_REQUIRED']);
  }

  it('is built by credentialAad as exactly ghl-pit|<link_id>|<ghl_location_id>', () => {
    expect(credentialAad('gll_abc', 'locX')).toBe('ghl-pit|gll_abc|locX');
  });

  it("a ciphertext copied to another link and location fails GCM; the database refuses it with the original row's AAD", async () => {
    const { parts } = await sealedAlpha();
    await retire(BRAVO);
    const other = await rawLink(newId('gll'), BRAVO);
    await expect(rawCredential(other, parts, parts.aad)).rejects.toThrow(); // ghl_credentials_aad_binds_link
    const id = await rawCredential(other, parts, credentialAad(other.link_id, BRAVO));
    await expectNeverSent(other, id, 'GCM_FAILED');
  });

  it('a ciphertext copied to a row whose link id merely contains the real one (same location) fails GCM', async () => {
    const { link, parts } = await sealedAlpha();
    await db().query("UPDATE ghl_credentials SET state = 'INVALID' WHERE link_id = $1", [link.link_id]);
    await db().query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE link_id = $1", [link.link_id]);
    const longer = await rawLink(`${link.link_id}x`, ALPHA);
    const id = await rawCredential(longer, parts, credentialAad(longer.link_id, ALPHA));
    await expectNeverSent(longer, id, 'GCM_FAILED');
  });

  it("a ciphertext with the original AAD on a row whose link id is a prefix of the real one passes the database check but not decryption", async () => {
    const { link, parts } = await sealedAlpha();
    await db().query("UPDATE ghl_credentials SET state = 'INVALID' WHERE link_id = $1", [link.link_id]);
    await db().query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE link_id = $1", [link.link_id]);
    const shorter = await rawLink(link.link_id.slice(0, -1), ALPHA);
    const id = await rawCredential(shorter, parts, parts.aad);
    await expectNeverSent(shorter, id, 'AAD_MISMATCH');
  });

  it('a ciphertext under another key is unreadable and never sent', async () => {
    const { link } = await sealedAlpha();
    const otherKey = { ...rt, key: ghlKeyFromBase64(randomBytes(32).toString('base64')) };
    expect(await loadToken(otherKey, db(), link)).toEqual({ ok: false, reason: 'CIPHERTEXT_UNREADABLE' });
    const row = await db().one<{ state: string; last_auth_error: string }>('SELECT state, last_auth_error FROM ghl_credentials WHERE link_id = $1', [link.link_id]);
    expect(row).toEqual({ state: 'INVALID', last_auth_error: 'CIPHERTEXT_UNREADABLE: KEY_MISMATCH' });
  });
});

describe("link A's credential is never used for location B", () => {
  it('a link without its own token sends nothing, even while another link has one; with its own token it uses only that', async () => {
    const a = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, a.link_id, new AccessToken(ALPHA1));
    const b = await freshLink(BRAVO);
    const before = fake.requests.length;
    expect(await refused(callForLink(t.cloud, b, 'E-04', e04(BRAVO)))).toBe('NO_CREDENTIAL');
    // B's link naming A's location: refused by the client before any I/O.
    await setCredential(t.cloud, t.admin, b.link_id, new AccessToken(BRAVO1));
    const mark = fake.requests.length;
    expect(await refused(callForLink(t.cloud, b, 'E-04', e04(ALPHA)))).toBe('LOCATION_MISMATCH');
    expect(fake.requests.length).toBe(mark);
    expect(fake.requests.slice(before, mark).every((r) => r.tokenLabel === 'bravo-1')).toBe(true); // B's own probes

    expect((await callForLink(t.cloud, b, 'E-04', e04(BRAVO))).kind).toBe('OK');
    expect(fake.requests.at(-1)).toMatchObject({ tokenLabel: 'bravo-1', tokenLocation: BRAVO });
    expect((await callForLink(t.cloud, a, 'E-04', e04(ALPHA))).kind).toBe('OK');
    expect(fake.requests.at(-1)).toMatchObject({ tokenLabel: 'alpha-1', tokenLocation: ALPHA });
    // Over the whole file: every E-04 that reached the fake used a token of the location in its path.
    const e04s = fake.requests.filter((r) => r.endpoint === 'E-04' && r.tokenLocation);
    expect(e04s.every((r) => r.path.includes(r.tokenLocation!) || r.status === 403)).toBe(true);
  });
});

describe('rules 1 and 2: the gateway refuses before any I/O', () => {
  it('needs GHL enabled, an ACTIVE link and a write mode that allows the write and its subject', async () => {
    const link = await freshLink(ALPHA);
    const off: Cloud = { db: t.cloud.db, config: t.cloud.config };
    const code = (fn: () => void): string | null => {
      try {
        fn();
        return null;
      } catch (err) {
        return (err as GhlRefusedError).code;
      }
    };
    const v = (patch: Partial<LinkRow>) => ({ ...link, ...patch });
    expect(code(() => assertCallAllowed(off, link, 'E-04'))).toBe('GHL_DISABLED');
    expect(code(() => assertCallAllowed(t.cloud, v({ state: 'PAUSED' }), 'E-04'))).toBe('LINK_NOT_ACTIVE');
    expect(code(() => assertCallAllowed(t.cloud, v({ state: 'DISABLED' }), 'E-04'))).toBe('LINK_NOT_ACTIVE');
    expect(code(() => assertCallAllowed(t.cloud, link, 'E-04'))).toBeNull(); // a read on an ACTIVE link
    expect(code(() => assertCallAllowed(t.cloud, link, 'E-09', { subject: 'synthetic' }))).toBe('WRITE_NOT_ALLOWED'); // OFF
    expect(code(() => assertCallAllowed(t.cloud, v({ write_mode: 'SYNTHETIC_ONLY' }), 'E-09'))).toBe('WRITE_NOT_ALLOWED'); // no subject
    // Production: only synthetic subjects, only in SYNTHETIC_ONLY.
    const prod = v({ environment: 'production', write_mode: 'SYNTHETIC_ONLY' });
    expect(code(() => assertCallAllowed(t.cloud, prod, 'E-17', { subject: 'synthetic' }))).toBeNull();
    expect(code(() => assertCallAllowed(t.cloud, prod, 'E-17', { subject: 'testmarket' }))).toBe('WRITE_NOT_ALLOWED');
    expect(code(() => assertCallAllowed(t.cloud, v({ environment: 'production', write_mode: 'TESTMARKET' }), 'E-17', { subject: 'synthetic' }))).toBe('WRITE_NOT_ALLOWED');
    // Testmarket leads: only a sandbox link in TESTMARKET mode.
    expect(code(() => assertCallAllowed(t.cloud, v({ write_mode: 'SYNTHETIC_ONLY' }), 'E-22', { subject: 'testmarket' }))).toBe('WRITE_NOT_ALLOWED');
    expect(code(() => assertCallAllowed(t.cloud, v({ write_mode: 'TESTMARKET' }), 'E-22', { subject: 'testmarket' }))).toBeNull();

    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    const before = fake.requests.length;
    expect(await refused(callForLink(t.cloud, link, 'E-09', { body: { locationId: ALPHA, firstName: 'Synthetic' } }, { write: { subject: 'synthetic' } }))).toBe(
      'WRITE_NOT_ALLOWED',
    );
    expect(await refused(callForLink(off, link, 'E-04', e04(ALPHA)))).toBe('GHL_DISABLED');
    expect(fake.requests.length).toBe(before);
  });
});
