// The admin JSON API for GHL links (task ghl-1) over real HTTP, against PGlite and the localhost fake GHL server
// (results are SIMULATED). Covers who may do what, 404 across tenants (with a mutation check), the token never being
// echoed, and T-G27: no token in logs, API responses, audit rows, error messages or any database column but the
// ciphertext, after a set, a rotation, a failed validation and a 401. GHL has no HTML page in ghl-1, so there is no
// page to scan.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, StaffPrincipal } from '../src/cloud/context.js';
import type { Db } from '../src/cloud/db/db.js';
import { ghlKeyFromBase64, tokenFingerprint } from '../src/cloud/ghl/crypto.js';
import { loadLinkFor, type LinkRow } from '../src/cloud/ghl/links.js';
import { createGhl } from '../src/cloud/ghl/runtime.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createDealership, createStaffUser, createTenant } from '../src/cloud/services/tenancy.js';
import { HttpError } from '../src/shared/http.js';
import { createLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { ALL_SCOPES, startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

const ALPHA = 'locFakeAlpha01';
const BRAVO = 'locFakeBravo02';
const ALPHA1 = 'pit-fake-alpha-0000000001';
const BRAVO1 = 'pit-fake-bravo-0000000001';
const ALPHA2 = 'pit-fake-alpha-rotated-0002';
const UNKNOWN = 'pit-fake-unknown-token-0003';
/** Every token the tests send to the cloud. None may come back anywhere. */
const TOKENS = [ALPHA1, BRAVO1, ALPHA2, UNKNOWN];

let t: TestCloud;
let fake: FakeGhl;
let server: CloudServer;
let offServer: CloudServer;
const logLines: string[] = [];
const responses: string[] = [];
const tok: Record<'platform' | 'adminA' | 'operatorA' | 'adminB', string> = { platform: '', adminA: '', operatorA: '', adminB: '' };
let tenantB: string;
let dealerA2: string;
let dealerB: string;

async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; base?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  const res = await fetch((opts.base ?? server.url) + path, { method, headers, body });
  const text = await res.text();
  responses.push(text);
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('POST', '/v1/admin/login', { body: { email, password } });
  expect(res.status).toBe(200);
  return res.body.token;
}

const link = (id: string) => `/v1/admin/ghl/links/${id}`;

beforeAll(async () => {
  t = await openTestCloud();
  fake = await startFakeGhl({ locations: twoLocations(), burstMax: 100_000 });
  fake.addToken(ALPHA, ALPHA2, ALL_SCOPES, 'alpha-2');
  const logger = createLogger({ svc: 'test' }, (line) => logLines.push(line));
  t.cloud.ghl = createGhl(t.cloud.db, {
    key: ghlKeyFromBase64(randomBytes(32).toString('base64')),
    simulatorBaseUrl: fake.url,
    logger,
    client: { readRetry: { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 } },
  });
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger });
  // The same database, with GHL not enabled (no key, or no META_LISTER_GHL_ENABLED).
  const off: Cloud = { db: t.cloud.db, config: t.cloud.config };
  offServer = await startCloudServer({ cloud: off, reaperIntervalMs: 0, logger });

  tenantB = (await createTenant(t.cloud, 'Synthetic Tenant B'))['tenant_id'];
  dealerB = (await createDealership(t.cloud, tenantB, 'Synthetic Dealer B'))['dealership_id'];
  dealerA2 = (await createDealership(t.cloud, t.tenantId, 'Synthetic Dealer A2'))['dealership_id'];
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'admin-a@synthetic.test', role: 'tenant_admin', password: 'pass-admin-a-1' });
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'operator-a@synthetic.test', role: 'operator', password: 'pass-oper-a-1' });
  await createStaffUser(t.cloud, { tenantId: tenantB, email: 'admin-b@synthetic.test', role: 'tenant_admin', password: 'pass-admin-b-1' });
  tok.platform = await login('ops@dreidas.test', 'admin-pass-1');
  tok.adminA = await login('admin-a@synthetic.test', 'pass-admin-a-1');
  tok.operatorA = await login('operator-a@synthetic.test', 'pass-oper-a-1');
  tok.adminB = await login('admin-b@synthetic.test', 'pass-admin-b-1');
});
afterAll(async () => {
  await offServer.close();
  await server.close();
  await fake.close();
  await t.close();
});

describe('links: who may create and change them', () => {
  let linkA: string;

  it("a tenant_admin creates a link for its tenant's dealership, starting with write mode OFF; others may not", async () => {
    const created = await call('POST', '/v1/admin/ghl/links', { token: tok.adminA, body: { dealership_id: t.dealershipId, ghl_location_id: ALPHA, environment: 'sandbox' } });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ dealership_id: t.dealershipId, ghl_location_id: ALPHA, state: 'ACTIVE', write_mode: 'OFF', auto_sync_trigger: 'NONE' });
    expect(created.body.link_id).toMatch(/^gll_/);
    linkA = created.body.link_id;

    const foreign = await call('POST', '/v1/admin/ghl/links', { token: tok.adminB, body: { dealership_id: dealerA2, ghl_location_id: BRAVO, environment: 'sandbox' } });
    expect(foreign.status).toBe(404);
    const byOperator = await call('POST', '/v1/admin/ghl/links', { token: tok.operatorA, body: { dealership_id: dealerA2, ghl_location_id: BRAVO, environment: 'sandbox' } });
    expect([byOperator.status, byOperator.body.error]).toEqual([403, 'ADMIN_ONLY']);
    const sameLocation = await call('POST', '/v1/admin/ghl/links', { token: tok.adminA, body: { dealership_id: dealerA2, ghl_location_id: ALPHA, environment: 'sandbox' } });
    expect([sameLocation.status, sameLocation.body.error]).toEqual([409, 'GHL_LINK_EXISTS']);
    const badId = await call('POST', '/v1/admin/ghl/links', { token: tok.adminA, body: { dealership_id: dealerA2, ghl_location_id: 'not a/location', environment: 'sandbox' } });
    expect(badId.status).toBe(400);
    const audits = await t.cloud.db.query('SELECT actor_id FROM audit_events WHERE target = $1 AND action = $2', [linkA, 'GHL_LINK_CREATED']);
    expect(audits).toHaveLength(1);
  });

  it('a write mode other than OFF is a platform_admin decision, and audited', async () => {
    let res = await call('PATCH', link(linkA), { token: tok.adminA, body: { write_mode: 'SYNTHETIC_ONLY' } });
    expect([res.status, res.body.error]).toEqual([403, 'PLATFORM_ADMIN_ONLY']);
    res = await call('PATCH', link(linkA), { token: tok.adminA, body: { pipeline_id: 'pipeAlphaSales', stage_new_lead_id: 'stgAlphaNew', calendar_id: 'calAlphaSales' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ pipeline_id: 'pipeAlphaSales', stage_new_lead_id: 'stgAlphaNew', calendar_id: 'calAlphaSales', write_mode: 'OFF' });
    res = await call('PATCH', link(linkA), { token: tok.operatorA, body: { calendar_id: null } });
    expect([res.status, res.body.error]).toEqual([403, 'ADMIN_ONLY']);

    res = await call('PATCH', link(linkA), { token: tok.platform, body: { write_mode: 'TESTMARKET' } });
    expect(res.status).toBe(200);
    expect(res.body.write_mode).toBe('TESTMARKET');
    const [changed] = await t.cloud.db.query<{ data: Record<string, unknown> }>('SELECT data FROM audit_events WHERE target = $1 AND action = $2', [linkA, 'GHL_WRITE_MODE_CHANGED']);
    expect(changed!.data).toEqual({ from: 'OFF', to: 'TESTMARKET', environment: 'sandbox' });
    // Moving a writing link to production is also the platform_admin's, and testmarket never goes to production.
    res = await call('PATCH', link(linkA), { token: tok.adminA, body: { environment: 'production' } });
    expect([res.status, res.body.error]).toEqual([403, 'PLATFORM_ADMIN_ONLY']);
    res = await call('PATCH', link(linkA), { token: tok.platform, body: { environment: 'production' } });
    expect([res.status, res.body.error]).toEqual([400, 'GHL_TESTMARKET_ONLY_SANDBOX']);
    res = await call('PATCH', link(linkA), { token: tok.adminA, body: { write_mode: 'OFF' } }); // turning writes off: any admin
    expect([res.status, res.body.write_mode]).toEqual([200, 'OFF']);
    res = await call('PATCH', link(linkA), { token: tok.adminA, body: { write_mode: 'OFF', unknown_field: 1 } });
    expect(res.status).toBe(400);
  });

  it('pause (any staff), resume and disable (admins) change the state and are audited', async () => {
    const other = await call('POST', '/v1/admin/ghl/links', { token: tok.adminA, body: { dealership_id: dealerA2, ghl_location_id: BRAVO, environment: 'sandbox' } });
    expect(other.status).toBe(201);
    const id = other.body.link_id;
    let res = await call('POST', `${link(id)}/pause`, { token: tok.operatorA, body: { reason: 'checking' } });
    expect([res.status, res.body.state, res.body.paused_reason]).toEqual([200, 'PAUSED', 'checking']);
    res = await call('POST', `${link(id)}/resume`, { token: tok.operatorA, body: {} });
    expect(res.status).toBe(403);
    res = await call('POST', `${link(id)}/resume`, { token: tok.adminA, body: {} });
    expect(res.body.state).toBe('ACTIVE');
    res = await call('POST', `${link(id)}/disable`, { token: tok.adminA, body: {} });
    expect(res.body).toMatchObject({ state: 'DISABLED', write_mode: 'OFF' });
    res = await call('POST', `${link(id)}/resume`, { token: tok.adminA, body: {} });
    expect([res.status, res.body.error]).toEqual([409, 'GHL_LINK_DISABLED']);
    const actions = (await t.cloud.db.query<{ action: string }>('SELECT action FROM audit_events WHERE target = $1 ORDER BY at, audit_id', [id])).map((r) => r.action);
    expect(actions).toEqual(['GHL_LINK_CREATED', 'GHL_LINK_PAUSED', 'GHL_LINK_RESUMED', 'GHL_LINK_DISABLED']);
  });
});

describe("another tenant's link answers 404", () => {
  /** Staff of tenant B asks for tenant A's link through `load`; it must look exactly like a link that does not exist. */
  async function assertIsolated(load: (db: Db, staff: StaffPrincipal, linkId: string) => Promise<LinkRow>, linkId: string): Promise<void> {
    const staffB: StaffPrincipal = { kind: 'staff', userId: 'usr_synthetic_b', tenantId: tenantB, role: 'tenant_admin' };
    const err = await load(t.cloud.db, staffB, linkId).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(404);
  }

  it('on every route, and the list shows only the own tenant', async () => {
    const created = await call('POST', '/v1/admin/ghl/links', { token: tok.platform, body: { dealership_id: dealerB, ghl_location_id: BRAVO, environment: 'sandbox' } });
    expect(created.status).toBe(201);
    const linkB = created.body.link_id;
    const [linkA] = (await call('GET', '/v1/admin/ghl/links', { token: tok.adminA })).body.filter((l: { ghl_location_id: string }) => l.ghl_location_id === ALPHA);
    const routes: [string, string, unknown][] = [
      ['GET', link(linkA.link_id), undefined],
      ['PATCH', link(linkA.link_id), { calendar_id: null }],
      ['POST', `${link(linkA.link_id)}/pause`, { reason: 'x' }],
      ['POST', `${link(linkA.link_id)}/resume`, {}],
      ['POST', `${link(linkA.link_id)}/disable`, {}],
      ['POST', `${link(linkA.link_id)}/verify`, {}],
      ['PUT', `${link(linkA.link_id)}/credential`, { token: BRAVO1 }],
    ];
    const before = fake.requests.length;
    for (const [method, path, body] of routes) {
      const res = await call(method, path, { token: tok.adminB, body });
      expect([method, path, res.status, res.body.error]).toEqual([method, path, 404, 'NOT_FOUND']);
      const missing = await call(method, path.replace(linkA.link_id, 'gll_doesnotexist0000'), { token: tok.adminB, body });
      expect(missing.text).toBe(res.text); // the same answer as for a link that does not exist
    }
    expect(fake.requests.length).toBe(before); // B's token was never even tried
    expect((await t.cloud.db.one('SELECT state FROM ghl_location_links WHERE link_id = $1', [linkA.link_id]))!['state']).toBe('ACTIVE');

    const listB = (await call('GET', '/v1/admin/ghl/links', { token: tok.adminB })).body;
    expect(listB.map((l: { link_id: string }) => l.link_id)).toEqual([linkB]);
    expect((await call('GET', `/v1/admin/ghl/links?dealership_id=${t.dealershipId}`, { token: tok.adminB })).body).toEqual([]);
    // A's admin sees its own links, by dealership, and not B's.
    const listA = (await call('GET', `/v1/admin/ghl/links?dealership_id=${dealerA2}`, { token: tok.adminA })).body;
    expect(listA.every((l: { dealership_id: string }) => l.dealership_id === dealerA2)).toBe(true);
    expect((await call('GET', link(linkB), { token: tok.adminA })).status).toBe(404);
    expect((await call('GET', link(linkB), { token: tok.platform })).status).toBe(200);

    await assertIsolated(loadLinkFor, linkA.link_id);
  });

  it('mutation check: the same assertion fails against a loader whose tenant filter is broken', async () => {
    const [linkA] = await t.cloud.db.query<LinkRow>("SELECT * FROM ghl_location_links WHERE ghl_location_id = $1 AND state <> 'DISABLED'", [ALPHA]);
    const broken = async (db: Db, _staff: StaffPrincipal, linkId: string) => (await db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [linkId]))!;
    await expect(assertIsolated(broken, linkA!.link_id)).rejects.toThrow();
    await expect(assertIsolated(loadLinkFor, linkA!.link_id)).resolves.toBeUndefined();
  });
});

describe('the token is accepted once and never echoed', () => {
  let linkA: string;
  beforeAll(async () => {
    linkA = (await t.cloud.db.one<{ link_id: string }>("SELECT link_id FROM ghl_location_links WHERE ghl_location_id = $1 AND state <> 'DISABLED'", [ALPHA]))!.link_id;
  });

  it('a malformed body answers one fixed message that never contains what was sent', async () => {
    const bodies = [
      JSON.stringify({ token: ALPHA1, extra: 'x' }),
      JSON.stringify({ token: `${ALPHA1} with spaces` }),
      JSON.stringify({ token: [ALPHA1] }),
      JSON.stringify({ secret: ALPHA1 }),
      `{"token": "${ALPHA1}"`, // not JSON
      JSON.stringify({ token: 'short' }),
      JSON.stringify(ALPHA1),
    ];
    const before = fake.requests.length;
    const texts = new Set<string>();
    for (const raw of bodies) {
      const res = await call('PUT', `${link(linkA)}/credential`, { token: tok.platform, raw });
      expect([res.status, res.body.error]).toEqual([400, 'GHL_TOKEN_MALFORMED']);
      expect(res.text).not.toContain(ALPHA1);
      texts.add(res.text);
    }
    expect(texts.size).toBe(1);
    expect(fake.requests.length).toBe(before);
    const big = await call('PUT', `${link(linkA)}/credential`, { token: tok.platform, raw: JSON.stringify({ token: 'x'.repeat(9000) }) });
    expect(big.status).toBe(413);
  });

  it('an operator may not put a token, and without GHL enabled the answer is 503 GHL_NOT_ENABLED', async () => {
    const res = await call('PUT', `${link(linkA)}/credential`, { token: tok.operatorA, body: { token: ALPHA1 } });
    expect([res.status, res.body.error]).toEqual([403, 'ADMIN_ONLY']);
    const offPut = await call('PUT', `${link(linkA)}/credential`, { token: tok.platform, body: { token: ALPHA1 }, base: offServer.url });
    expect([offPut.status, offPut.body.error]).toEqual([503, 'GHL_NOT_ENABLED']);
    const offVerify = await call('POST', `${link(linkA)}/verify`, { token: tok.platform, body: {}, base: offServer.url });
    expect([offVerify.status, offVerify.body.error]).toEqual([503, 'GHL_NOT_ENABLED']);
    const offGet = await call('GET', link(linkA), { token: tok.platform, base: offServer.url });
    expect(offGet.body).toMatchObject({ ghl_enabled: false, target: null, credentials: [] });
  });
});

describe('T-G27: a token is never in logs, responses, audit rows, error messages or any column but the ciphertext', () => {
  it('after a set, a rotation, a failed validation and a 401', async () => {
    const linkA = (await t.cloud.db.one<{ link_id: string }>("SELECT link_id FROM ghl_location_links WHERE ghl_location_id = $1 AND state <> 'DISABLED'", [ALPHA]))!.link_id;
    const linkB = (await t.cloud.db.one<{ link_id: string }>("SELECT link_id FROM ghl_location_links WHERE ghl_location_id = $1 AND state <> 'DISABLED'", [BRAVO]))!.link_id;
    const put = (id: string, token: string) => call('PUT', `${link(id)}/credential`, { token: tok.platform, body: { token } });

    // Set.
    let res = await put(linkA, ALPHA1);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ state: 'ACTIVE', fingerprint: tokenFingerprint(ALPHA1), rotated: false });
    expect((await put(linkB, BRAVO1)).status).toBe(200);
    // Failed validations: an unknown token, and a token of another location.
    res = await put(linkA, UNKNOWN);
    expect([res.status, res.body.error]).toEqual([400, 'GHL_TOKEN_INVALID']);
    res = await put(linkA, BRAVO1);
    expect([res.status, res.body.error]).toEqual([400, 'GHL_TOKEN_WRONG_LOCATION']);
    // Rotation.
    res = await put(linkA, ALPHA2);
    expect(res.body).toMatchObject({ rotated: true, replaced_fingerprints: [tokenFingerprint(ALPHA1)] });
    // A 401: GHL revokes the token; the next verification meets it.
    fake.revokeToken(ALPHA2);
    res = await call('POST', `${link(linkA)}/verify`, { token: tok.platform, body: {} });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connection: 'AUTH_FAILED', missing: expect.arrayContaining([{ code: 'CREDENTIAL_INVALID' }]) });
    const status = await call('GET', link(linkA), { token: tok.platform });
    expect(status.body.credentials.map((c: { state: string }) => c.state)).toEqual(['INVALID', 'REVOKED']); // newest first
    expect(status.body.attention.map((a: { kind: string }) => a.kind)).toContain('GHL_AUTH_REQUIRED');
    expect(status.body).toMatchObject({ ghl_enabled: true, target: 'SIMULATED' });
    expect((await call('GET', link(linkB), { token: tok.platform })).status).toBe(200);
    expect((await call('GET', '/v1/admin/ghl/links', { token: tok.platform })).status).toBe(200);

    // Where a token could have gone.
    const audits = await t.cloud.db.query<{ action: string; data: unknown }>("SELECT action, data FROM audit_events WHERE action LIKE 'GHL_%' ORDER BY at, audit_id");
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining(['GHL_CREDENTIAL_SET', 'GHL_CREDENTIAL_REJECTED', 'GHL_CREDENTIAL_ROTATED', 'GHL_CREDENTIAL_INVALID', 'GHL_LINK_VERIFIED']),
    );
    const tables = (
      await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")
    ).map((r) => r.table_name);
    expect(tables).toContain('ghl_credentials');
    const dump: string[] = [];
    for (const table of tables) {
      const rows = await t.cloud.db.query<{ j: unknown }>(`SELECT row_to_json(x) AS j FROM "${table}" x`);
      for (const r of rows) dump.push(JSON.stringify(r.j));
    }
    const ciphertexts = await t.cloud.db.query<{ c: Uint8Array | null }>('SELECT token_ciphertext AS c FROM ghl_credentials');
    expect(ciphertexts.some((r) => r.c !== null)).toBe(true);

    const haystacks: [string, string][] = [
      ['logs', logLines.join('')],
      ['responses', responses.join('\n')],
      ['audit', JSON.stringify(audits)],
      ['database', dump.join('\n')],
    ];
    // The four events were logged (with fingerprints), so the log scan below is not vacuous.
    const logged = logLines.map((l) => JSON.parse(l).msg as string);
    expect(logged).toEqual(expect.arrayContaining(['GHL token set', 'GHL token rejected', 'GHL token rotated', 'GHL credential marked INVALID']));
    expect(logLines.join('')).toContain(tokenFingerprint(ALPHA2));
    for (const secret of TOKENS) {
      const forms = [secret, Buffer.from(secret).toString('hex'), Buffer.from(secret).toString('base64')];
      for (const [where, text] of haystacks) {
        // Says where, not what: a failure must not print the token itself.
        expect(forms.some((f) => text.includes(f)), `a token form found in ${where}`).toBe(false);
      }
    }
    // The bytes a token is sealed into do not contain it either.
    for (const r of ciphertexts) if (r.c) for (const secret of TOKENS) expect(Buffer.from(r.c).includes(Buffer.from(secret))).toBe(false);
    // What may appear instead: the short fingerprint.
    expect(JSON.stringify(audits)).toContain(tokenFingerprint(ALPHA2));
  });
});

describe('issue #363: needs action, the salesperson text and the notify link over the admin API', () => {
  it('lists needs-action items for staff; retry, check and the notify link are admins only and stay inside the tenant', async () => {
    const list = await call('GET', `/v1/admin/ghl/needs-action?dealership_id=${t.dealershipId}`, { token: tok.operatorA });
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.items)).toBe(true);
    expect((await call('GET', `/v1/admin/ghl/needs-action?dealership_id=${t.dealershipId}`, { token: tok.adminB })).status).toBe(404);

    for (const [method, path, body] of [
      ['POST', '/v1/admin/ghl/texts/no-such-op/retry', {}],
      ['POST', '/v1/admin/ghl/operations/no-such-op/check', {}],
      ['PUT', `/v1/admin/ghl/dealerships/${t.dealershipId}/notify-link`, { link_id: null }],
    ] as const) {
      expect((await call(method, path, { token: tok.operatorA, body })).status, path).toBe(403);
    }
    expect((await call('POST', '/v1/admin/ghl/texts/no-such-op/retry', { token: tok.adminA, body: {} })).status).toBe(404);
    expect((await call('POST', '/v1/admin/ghl/operations/no-such-op/check', { token: tok.adminA, body: {} })).status).toBe(404);
    expect((await call('PUT', `/v1/admin/ghl/dealerships/${t.dealershipId}/notify-link`, { token: tok.adminB, body: { link_id: null } })).status).toBe(404);
    const cleared = await call('PUT', `/v1/admin/ghl/dealerships/${t.dealershipId}/notify-link`, { token: tok.adminA, body: { link_id: null } });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toEqual({ dealership_id: t.dealershipId, notify_link_id: null });
    expect((await call('PUT', `/v1/admin/ghl/dealerships/${t.dealershipId}/notify-link`, { token: tok.adminA, body: { link_id: 'x', extra: 1 } })).status).toBe(400);
  });
});
