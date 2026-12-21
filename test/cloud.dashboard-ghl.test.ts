// The GHL status pages of the operator dashboard (task ghl-4-dashboard): one page per dealership with three sections
// (connection, configuration, operations), a short list across the staff member's dealerships, and two POST actions
// (check the connection, save or replace the API token). Everything here is SIMULATED: the localhost fake GHL only,
// synthetic dealerships and two synthetic locations, testmarket only. Nothing talks to Facebook or the real GHL host.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tokenFingerprint } from '../src/cloud/ghl/crypto.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { createLogger, silentLogger } from '../src/shared/log.js';
import { CookieClient } from './helpers/http-client.js';
import { AMBIGUOUS, ALPHA, ALPHA_TOKEN, BRAVO, BRAVO_TOKEN, NOT_SENT, openCrmHarness, type CrmHarness, type Dealer } from './tools/fake-ghl-crm.js';
import { ALL_SCOPES } from './tools/fake-ghl.js';

// Synthetic tokens the fake knows (or does not): never real-looking values.
const NEW_ALPHA = 'pit-fake-alpha-dashboard-0002';
const UNKNOWN_TOKEN = 'pit-fake-unknown-dashboard-0003';
const MALFORMED = 'pit fake has spaces 0004';
const SUBMITTED = [NEW_ALPHA, UNKNOWN_TOKEN, MALFORMED, BRAVO_TOKEN];

const HOSTILE_DEALER = 'Synthetic <b>Bold</b> & "Quoted" Motors';
const HOSTILE_LOCATION = '<img src=x onerror=alert(1)>';
const HOSTILE_OUTCOME = '<script>alert("x")</script>';

let h: CrmHarness;
let server: CloudServer;
const logLines: string[] = [];
const processOut: string[] = [];
const responses: string[] = [];
let restoreWrites: () => void = () => undefined;

let configured: Dealer;
let unconfigured: Dealer;
let unlinked: Dealer;
let foreign: Dealer;
let alphaLinkId: string;

const who = {
  platform: { email: 'ops@dreidas.test', password: 'admin-pass-1' },
  adminA: { email: 'dash-admin-a@synthetic.test', password: 'synthetic-pass-a1' },
  operatorA: { email: 'dash-operator-a@synthetic.test', password: 'synthetic-pass-o1' },
  adminB: { email: 'dash-admin-b@synthetic.test', password: 'synthetic-pass-b1' },
};

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

interface Session {
  client: CookieClient;
  csrf: string;
  get(path: string): Promise<{ status: number; body: string; headers: Headers }>;
  post(path: string, fields: Record<string, string>): Promise<{ status: number; body: string; headers: Headers }>;
}

/** Keeps every response (body and headers) for the token scan. */
async function record(res: Response): Promise<{ status: number; body: string; headers: Headers }> {
  const body = await res.text();
  responses.push(body, JSON.stringify([...res.headers.entries()]));
  return { status: res.status, body, headers: res.headers };
}

async function signIn(user: { email: string; password: string }): Promise<Session> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: user.email, password: user.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return {
    client,
    csrf: csrfToken(h.t.cloud, token),
    get: async (path) => record(await client.request(path)),
    post: async (path, fields) => record(await client.postForm(path, fields)),
  };
}

const s: Record<keyof typeof who, Session> = {} as Record<keyof typeof who, Session>;

const page = (d: Pick<Dealer, 'dealershipId'>) => `/admin/ghl/${d.dealershipId}`;

/** Everything a refused POST must leave as it was. */
async function snapshot() {
  return {
    credentials: await h.db.query('SELECT credential_id, state, token_fingerprint, last_validated_at, last_auth_error FROM ghl_credentials ORDER BY credential_id'),
    links: await h.db.query('SELECT link_id, state, last_verification, verified_at, location_name, updated_at FROM ghl_location_links ORDER BY link_id'),
    attention: await h.db.query('SELECT attention_id, resolved_at, summary FROM ghl_attention ORDER BY attention_id'),
    audits: (await h.db.one<{ n: number }>('SELECT count(*)::int AS n FROM audit_events'))!.n,
    requests: h.fake.requests.length,
  };
}

beforeAll(async () => {
  h = await openCrmHarness();
  // Capture the GHL runtime's log and anything written to stdout or stderr (the dashboard logger writes there).
  (h.t.cloud.ghl as { logger?: unknown }).logger = createLogger({ svc: 'test' }, (line) => logLines.push(line));
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    processOut.push(String(chunk));
    return (out as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    processOut.push(String(chunk));
    return (err as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  restoreWrites = () => {
    process.stdout.write = out;
    process.stderr.write = err;
  };
  h.fake.addToken(ALPHA, NEW_ALPHA, ALL_SCOPES, 'alpha-dashboard');
  server = await startCloudServer({ cloud: h.t.cloud, reaperIntervalMs: 0, logger: silentLogger });

  const tenantA = h.t.tenantId;
  const tenantB = await h.tenant('Synthetic Tenant B');
  await createStaffUser(h.t.cloud, { tenantId: tenantA, email: who.adminA.email, role: 'tenant_admin', password: who.adminA.password });
  await createStaffUser(h.t.cloud, { tenantId: tenantA, email: who.operatorA.email, role: 'operator', password: who.operatorA.password });
  await createStaffUser(h.t.cloud, { tenantId: tenantB.tenantId, email: who.adminB.email, role: 'tenant_admin', password: who.adminB.password });

  configured = await h.dealer(HOSTILE_DEALER, tenantA);
  unconfigured = await h.dealer('Synthetic Unconfigured Motors', tenantA);
  unlinked = await h.dealer('Synthetic Unlinked Motors', tenantA);
  foreign = await h.dealer('Synthetic Foreign Motors', tenantB.tenantId);
  alphaLinkId = (await h.link(configured)).link_id;
  await h.link(unconfigured, { loc: BRAVO, config: null });

  // Lead syncs on the configured link: one SYNCED, one UNKNOWN (an ambiguous create), one FAILED.
  const r = h.runner();
  const synced = await h.lead(configured);
  await h.sync(synced, { phoneE164: h.phone() });
  await h.drain(r);
  const stuck = await h.lead(configured);
  h.stub((e) => e === 'E-09', AMBIGUOUS, 1);
  h.stub((e) => e === 'E-08', NOT_SENT, 100);
  await h.sync(stuck, { phoneE164: h.phone() });
  for (let i = 0; i < 6; i++) await r.tick();
  h.clearStubs();
  const failed = await h.lead(configured);
  await h.sync(failed);
  await h.db.query("UPDATE ghl_lead_sync SET status = 'FAILED', last_error_code = 'CONTACT_REJECTED' WHERE lead_id = $1", [failed.leadId]);

  // Two past appointments GHL closed: one with a known outcome, one with a value we have no words for.
  const closed = (id: string, status: string, day: string) =>
    h.db.query(
      `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref,
                                     ghl_contact_id, calendar_id, slot_start, slot_end, location_timezone, request_id, state, ghl_event_id,
                                     match_basis, verified_at, verified_status, approved_by, approval_ref, closed_at)
       VALUES ($1, $2, $3, $4, $5, 'sandbox', 'SYNTHETIC', $1, 'ctFakeSynthetic01', 'calAlphaSales', $6, $7, 'America/Chicago', $8, 'CLOSED',
               $9, 'MARKER', $10, $11, 'operator', 'synthetic', $12)`,
      [
        id,
        configured.tenantId,
        configured.dealershipId,
        alphaLinkId,
        ALPHA,
        `${day}T15:00:00Z`,
        `${day}T15:30:00Z`,
        `req-${id}`,
        `evFake-${id}`,
        `${day}T09:00:00Z`,
        status,
        `${day}T18:00:00Z`,
      ],
    );
  await closed('gap_dash_showed', 'showed', '2026-11-02');
  await closed('gap_dash_hostile', HOSTILE_OUTCOME, '2026-11-03');

  s.platform = await signIn(who.platform);
  s.adminA = await signIn(who.adminA);
  s.operatorA = await signIn(who.operatorA);
  s.adminB = await signIn(who.adminB);
}, 60_000);

afterAll(async () => {
  restoreWrites();
  await server?.close();
  await h?.close();
});

describe('the GHL list across the staff member dealerships', () => {
  it('shows each dealership of the tenant with its location, and none of another tenant', async () => {
    const res = await s.adminA.get('/admin/ghl');
    expect(res.status).toBe(200);
    expect(res.body).toContain('Synthetic &lt;b&gt;Bold&lt;/b&gt; &amp; &quot;Quoted&quot; Motors');
    expect(res.body).toContain('Synthetic Unconfigured Motors');
    expect(res.body).toContain('Synthetic Unlinked Motors');
    expect(res.body).toContain(ALPHA);
    expect(res.body).toContain(BRAVO);
    expect(res.body).toContain(`href="${page(configured)}"`);
    // Tenant isolation: tenant A never sees tenant B's dealership, and B sees only its own.
    expect(res.body).not.toContain('Synthetic Foreign Motors');
    expect(res.body).not.toContain(foreign.dealershipId);
    const b = await s.adminB.get('/admin/ghl');
    expect(b.body).toContain('Synthetic Foreign Motors');
    expect(b.body).not.toContain('Synthetic Unconfigured Motors');
    expect(b.body).not.toContain(configured.dealershipId);
    // A Dreidas admin sees all of them.
    const p = await s.platform.get('/admin/ghl');
    expect(p.body).toContain('Synthetic Foreign Motors');
    expect(p.body).toContain('Synthetic Unconfigured Motors');
  });

  it('is linked from the navigation, has no script and sends the dashboard CSP', async () => {
    const res = await s.adminA.get('/admin/ghl');
    expect(res.body).toContain('href="/admin/ghl"');
    expect(res.body).not.toMatch(/<script/i);
    expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'none'/);
  });
});

describe('one dealership: connection, configuration and operations from real service data', () => {
  it('renders the three sections of a configured link, labelled SIMULATED', async () => {
    const res = await s.adminA.get(page(configured));
    expect(res.status).toBe(200);
    const body = res.body;
    for (const heading of ['Connection', 'Configuration', 'Operations']) expect(body).toContain(`<h2>${heading}</h2>`);
    expect(body).toContain('SIMULATED');
    // Connection.
    expect(body).toContain(ALPHA);
    expect(body).toContain(tokenFingerprint(ALPHA_TOKEN));
    expect(body).toContain('Not checked yet');
    // Configuration, in plain words.
    expect(body).toContain('Sandbox: a GHL test location');
    expect(body).toContain('Testmarket leads are written to GHL');
    for (const id of ['pipeAlphaSales', 'stgAlphaNew', 'stgAlphaEngaged', 'stgAlphaBooked', 'stgAlphaDone', 'calAlphaSales', 'cfAlphaLeadRef']) {
      expect(body).toContain(id);
    }
    expect(body).not.toContain('Missing:');
    // Operations: lead syncs succeeded and failed.
    expect(body).toMatch(/Lead syncs: 1 succeeded, 1 failed/);
    expect(body).toMatch(/<td>Outcome unknown: being checked<\/td><td>1<\/td>/);
    // The UNKNOWN create needs attention, with a plain reason and what to check in GHL.
    expect(body).toContain('Create contact');
    expect(body).toContain('We do not know whether GHL applied it');
    expect(body).toContain('What to check in GHL');
    expect(body).toContain('CONTACT_REJECTED');
  });

  it('shows a CLOSED booking as a past appointment with GHL outcome: known words, unknown verbatim and escaped', async () => {
    const res = await s.adminA.get(page(configured));
    expect(res.body).toMatch(/<td>Past appointment<\/td><td>2<\/td>/);
    expect(res.body).toContain('2026-11-02 15:00 UTC');
    expect(res.body).toContain('The buyer came (showed)');
    expect(res.body).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(res.body).not.toMatch(/<script/i);
  });

  it('escapes hostile values and sends no script and the CSP', async () => {
    await h.db.query('UPDATE ghl_location_links SET location_name = $1 WHERE link_id = $2', [HOSTILE_LOCATION, alphaLinkId]);
    try {
      const res = await s.adminA.get(page(configured));
      expect(res.body).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(res.body).not.toContain('<img');
      expect(res.body).toContain('Synthetic &lt;b&gt;Bold&lt;/b&gt; &amp; &quot;Quoted&quot; Motors');
      expect(res.body).not.toContain('<b>Bold</b>');
      expect(res.body).not.toMatch(/<script/i);
      expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'none'/);
    } finally {
      await h.db.query('UPDATE ghl_location_links SET location_name = NULL WHERE link_id = $1', [alphaLinkId]);
    }
  });

  it('lists what is missing as a checklist for an unconfigured location', async () => {
    const res = await s.adminA.get(page(unconfigured));
    expect(res.status).toBe(200);
    expect(res.body).toContain(BRAVO);
    for (const item of ['Pipeline', 'New lead stage', 'Lead reference field', 'Calendar']) expect(res.body).toContain(`Missing: ${item}`);
    expect(res.body).toContain('Done: An API token GHL accepts');
    expect(res.body).toMatch(/<th>Pipeline<\/th><td>Not set<\/td>/);
    expect(res.body).not.toMatch(/<script/i);
  });

  it('says plainly when no GHL location is linked', async () => {
    const res = await s.adminA.get(page(unlinked));
    expect(res.status).toBe(200);
    expect(res.body).toContain('Missing: A GHL location linked to this dealership');
    expect(res.body).not.toContain('/verify');
    expect(res.body).not.toContain('name="token"');
  });

  it('answers 404 for another tenant dealership, or one that does not exist', async () => {
    expect((await s.adminB.get(page(configured))).status).toBe(404);
    expect((await s.adminA.get(page(foreign))).status).toBe(404);
    expect((await s.adminA.get('/admin/ghl/dlr_does_not_exist')).status).toBe(404);
    expect((await s.platform.get(page(foreign))).status).toBe(200);
  });
});

describe('the two actions', () => {
  it('refuse a missing, wrong or foreign CSRF value with no database change', async () => {
    for (const action of ['verify', 'token']) {
      for (const csrf of [undefined, 'not-the-right-value', s.adminB.csrf]) {
        const before = await snapshot();
        const fields: Record<string, string> = action === 'token' ? { token: NEW_ALPHA } : {};
        if (csrf !== undefined) fields['csrf'] = csrf;
        const res = await s.adminA.post(`${page(configured)}/${action}`, fields);
        expect(res.status, `${action} with csrf ${csrf === undefined ? 'missing' : 'bad'}`).toBe(403);
        expect(await snapshot()).toEqual(before);
      }
    }
  });

  it('answer 404 for another tenant dealership, with no database change', async () => {
    const before = await snapshot();
    expect((await s.adminB.post(`${page(configured)}/verify`, { csrf: s.adminB.csrf })).status).toBe(404);
    expect((await s.adminB.post(`${page(configured)}/token`, { csrf: s.adminB.csrf, token: NEW_ALPHA })).status).toBe(404);
    // An unlinked dealership is refused by the dashboard itself (no GHL service is reached): still 404, never "no link".
    expect((await s.adminB.post(`${page(unlinked)}/verify`, { csrf: s.adminB.csrf })).status).toBe(404);
    expect((await s.adminB.post(`${page(unlinked)}/token`, { csrf: s.adminB.csrf, token: NEW_ALPHA })).status).toBe(404);
    expect(await snapshot()).toEqual(before);
  });

  it('check the connection read-only and show the result', async () => {
    const from = h.fake.requests.length;
    const res = await s.operatorA.post(`${page(configured)}/verify`, { csrf: s.operatorA.csrf });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${page(configured)}?checked=1`);
    const sent = h.fake.requests.slice(from);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => r.method === 'GET')).toBe(true);
    const after = await s.operatorA.get(`${page(configured)}?checked=1`);
    expect(after.body).toContain('Connected: GHL answered for this location');
    expect(after.body).toContain('Alpha Synthetic Motors');
    expect(after.body).not.toContain('Not checked yet');
    const audits = await h.db.query<{ action: string }>("SELECT action FROM audit_events WHERE action = 'GHL_LINK_VERIFIED' AND target = $1", [alphaLinkId]);
    expect(audits.length).toBeGreaterThan(0);
  });

  it('let only an admin save the token: an operator sees no form and is refused with no change', async () => {
    const view = await s.operatorA.get(page(configured));
    expect(view.body).not.toContain('name="token"');
    const before = await snapshot();
    const res = await s.operatorA.post(`${page(configured)}/token`, { csrf: s.operatorA.csrf, token: NEW_ALPHA });
    expect(res.status).toBe(403);
    expect(await snapshot()).toEqual(before);
  });

  it('save a token: a password field, then only its fingerprint and last check are shown', async () => {
    const form = await s.adminA.get(page(configured));
    expect(form.body).toMatch(/<input type="password" name="token" autocomplete="off"[^>]*>/);
    expect(form.body).not.toMatch(/name="token"[^>]* value=/);
    const res = await s.adminA.post(`${page(configured)}/token`, { csrf: s.adminA.csrf, token: NEW_ALPHA });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${page(configured)}?saved=1`);
    const after = await s.adminA.get(`${page(configured)}?saved=1`);
    expect(after.body).toContain('The token was checked with GHL and saved.');
    expect(after.body).toContain(tokenFingerprint(NEW_ALPHA));
    const active = await h.db.query<{ token_fingerprint: string; last_validated_at: unknown }>(
      "SELECT token_fingerprint, last_validated_at FROM ghl_credentials WHERE link_id = $1 AND state = 'ACTIVE'",
      [alphaLinkId],
    );
    expect(active.map((c) => c.token_fingerprint)).toEqual([tokenFingerprint(NEW_ALPHA)]);
    expect(after.body).toContain(new Date(String(active[0]!.last_validated_at instanceof Date ? active[0]!.last_validated_at.toISOString() : active[0]!.last_validated_at)).toISOString().slice(0, 16).replace('T', ' '));
  });

  it('refuse a token GHL does not accept, a malformed one and one of another location, in fixed words with no change', async () => {
    const cases: [string, number, string][] = [
      [UNKNOWN_TOKEN, 400, 'GHL did not accept this token'],
      [MALFORMED, 400, 'A token is 10 to 2000 characters with no spaces'],
      [BRAVO_TOKEN, 400, 'This token opens a different GHL location'],
    ];
    for (const [token, status, words] of cases) {
      const before = await snapshot();
      const res = await s.adminA.post(`${page(configured)}/token`, { csrf: s.adminA.csrf, token });
      expect(res.status).toBe(status);
      expect(res.body).toContain(words);
      expect(res.headers.get('location')).toBeNull();
      const after = await snapshot();
      expect(after.credentials).toEqual(before.credentials);
    }
  });

  it('never put a submitted token in a response body, header, redirect or log line', async () => {
    // The scan is not vacuous: the set and the rejections were logged, with fingerprints.
    const messages = logLines.map((l) => JSON.parse(l).msg as string);
    expect(messages).toEqual(expect.arrayContaining(['GHL token rotated', 'GHL token rejected']));
    expect(logLines.join('')).toContain(tokenFingerprint(NEW_ALPHA));
    expect(responses.length).toBeGreaterThan(20);
    const audits = await h.db.query<{ data: unknown }>("SELECT data FROM audit_events WHERE action LIKE 'GHL_%'");
    const haystacks: [string, string][] = [
      ['responses', responses.join('\n')],
      ['logs', logLines.join('')],
      ['process output', processOut.join('')],
      ['audit', JSON.stringify(audits)],
    ];
    for (const secret of SUBMITTED) {
      const forms = [secret, encodeURIComponent(secret), new URLSearchParams({ t: secret }).toString().slice(2), Buffer.from(secret).toString('base64'), Buffer.from(secret).toString('hex')];
      for (const [where, text] of haystacks) {
        // Says where, not what: a failure must not print the token itself.
        expect(forms.some((f) => text.includes(f)), `a submitted token form found in ${where}`).toBe(false);
      }
    }
  });
});
