// Verification and discovery of a GHL link (task ghl-1), and how the cloud turns GHL on from its settings. Against
// PGlite and the localhost fake GHL server only: every report here is SIMULATED.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openAttentionFor } from '../src/cloud/ghl/attention.js';
import { linkScope, setCredential } from '../src/cloud/ghl/credentials.js';
import { AccessToken, ghlKeyFromBase64 } from '../src/cloud/ghl/crypto.js';
import { createLink, pauseLink, updateLink, type LinkPatch, type LinkRow } from '../src/cloud/ghl/links.js';
import { createGhl, ghlFromEnv } from '../src/cloud/ghl/runtime.js';
import { verifyLink, type MissingItem } from '../src/cloud/ghl/verify.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { HttpError } from '../src/shared/http.js';
import { createLogger } from '../src/shared/log.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { ALL_SCOPES, startFakeGhl, twoLocations, type FakeGhl } from './tools/fake-ghl.js';

const ALPHA = 'locFakeAlpha01';
const BRAVO = 'locFakeBravo02';
const ALPHA1 = 'pit-fake-alpha-0000000001';
const BRAVO1 = 'pit-fake-bravo-0000000001';

let t: TestCloud;
let fake: FakeGhl;
let seq = 0;

beforeAll(async () => {
  t = await openTestCloud();
  fake = await startFakeGhl({ locations: twoLocations(), burstMax: 100_000 });
  t.cloud.ghl = createGhl(t.cloud.db, {
    key: ghlKeyFromBase64(randomBytes(32).toString('base64')),
    simulatorBaseUrl: fake.url,
    client: { readRetry: { maxRetries: 0, baseMs: 1, capMs: 1, totalMs: 1 } },
  });
});
afterAll(async () => {
  await fake.close();
  await t.close();
});

const db = () => t.cloud.db;

async function freshLink(loc: string, timezone = 'America/Chicago'): Promise<LinkRow> {
  await db().query(
    "UPDATE ghl_credentials SET state = 'REVOKED', token_ciphertext = NULL, token_iv = NULL, token_auth_tag = NULL WHERE ghl_location_id = $1 AND state <> 'REVOKED'",
    [loc],
  );
  await db().query("UPDATE ghl_location_links SET state = 'DISABLED' WHERE ghl_location_id = $1", [loc]);
  const d = await createDealership(t.cloud, t.tenantId, `Synthetic Dealer ${++seq}`, timezone);
  const view = await createLink(t.cloud, t.admin, { dealership_id: d.dealership_id, ghl_location_id: loc, environment: 'sandbox' });
  return (await db().one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [view.link_id]))!;
}

const codes = (missing: MissingItem[]) => missing.map((m) => (m.detail ? `${m.code}:${m.detail}` : m.code));
const ALPHA_CONFIG: LinkPatch = {
  pipeline_id: 'pipeAlphaSales',
  stage_new_lead_id: 'stgAlphaNew',
  stage_engaged_id: 'stgAlphaEngaged',
  stage_appointment_booked_id: 'stgAlphaBooked',
  stage_appointment_completed_id: 'stgAlphaDone',
  calendar_id: 'calAlphaSales',
  lead_ref_custom_field_id: 'cfAlphaLeadRef',
};

describe('verification reads the location with its own token and reports what is missing', () => {
  it('a fully configured location: nothing missing, the discovered objects listed, a redacted summary stored', async () => {
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    await updateLink(t.cloud, t.admin, link.link_id, ALPHA_CONFIG);
    const before = fake.requests.length;
    const report = await verifyLink(t.cloud, t.admin, link.link_id);

    expect(report).toMatchObject({
      target: 'SIMULATED',
      link_id: link.link_id,
      ghl_location_id: ALPHA,
      environment: 'sandbox',
      connection: 'OK',
      location: { id: ALPHA, name: 'Alpha Synthetic Motors', timezone: 'America/Chicago' },
      dealership_timezone: 'America/Chicago',
      suggested_lead_ref_field_id: 'cfAlphaLeadRef',
      missing: [],
      // Issue #363: the read scope probed (E-27 on an id no message has); the write scope is never probed.
      messaging_scopes: { 'conversations/message.readonly': 'GRANTED', 'conversations/message.write': 'NOT_CHECKED' },
    });
    expect(report.pipelines).toEqual([
      {
        id: 'pipeAlphaSales',
        name: 'Sales',
        stages: [
          { id: 'stgAlphaNew', name: 'New Lead' },
          { id: 'stgAlphaEngaged', name: 'Engaged' },
          { id: 'stgAlphaBooked', name: 'Appointment Booked' },
          { id: 'stgAlphaDone', name: 'Appointment Completed' },
        ],
      },
    ]);
    expect(report.calendars).toEqual([{ id: 'calAlphaSales', name: 'Sales Appointments', is_active: true, team_member_user_ids: [], timezone: null }]);
    // Contact fields only: the opportunity field is not a place for the lead reference.
    expect(report.custom_fields).toEqual([{ id: 'cfAlphaLeadRef', name: 'Meta Lister lead reference', field_key: 'contact.meta_lister_lead_ref', data_type: 'TEXT' }]);

    const reads = fake.requests.slice(before);
    expect(reads.map((r) => r.endpoint)).toEqual(['E-04', 'E-14', 'E-19', 'E-05', 'E-27']);
    expect(reads.every((r) => !r.applied && r.tokenLabel === 'alpha-1' && r.method === 'GET')).toBe(true);

    const stored = (await db().one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [link.link_id]))!;
    expect([stored.location_name, stored.location_timezone, stored.verified_at !== null]).toEqual(['Alpha Synthetic Motors', 'America/Chicago', true]);
    expect(stored.last_verification).toEqual({
      target: 'SIMULATED',
      checked_at: report.checked_at,
      connection: 'OK',
      location: report.location,
      dealership_timezone: 'America/Chicago',
      counts: { pipelines: 1, calendars: 1, custom_fields: 1, users: null },
      routes: [],
      missing: [],
    });
    expect(await openAttentionFor(db(), linkScope(link))).toEqual([]);
    const [audit] = await db().query<{ data: unknown }>("SELECT data FROM audit_events WHERE target = $1 AND action = 'GHL_LINK_VERIFIED'", [link.link_id]);
    expect(audit!.data).toEqual({ target: 'SIMULATED', connection: 'OK', missing: [], routes: [] });
  });

  it('ids that GHL does not have are reported as not found, and GHL_CONFIG_MISSING opens', async () => {
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    await updateLink(t.cloud, t.admin, link.link_id, { ...ALPHA_CONFIG, stage_engaged_id: 'stgNope', calendar_id: 'calNope', lead_ref_custom_field_id: 'cfAlphaVehicle' });
    let report = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(codes(report.missing)).toEqual(['STAGE_NOT_FOUND:stage_engaged_id', 'CALENDAR_NOT_FOUND:calNope', 'LEAD_REF_FIELD_NOT_FOUND:cfAlphaVehicle']);
    expect((await openAttentionFor(db(), linkScope(link))).map((a) => a.kind)).toEqual(['GHL_CONFIG_MISSING']);

    await updateLink(t.cloud, t.admin, link.link_id, { pipeline_id: 'pipeNope' });
    report = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(codes(report.missing)).toContain('PIPELINE_NOT_FOUND:pipeNope');

    // Fixed: the next verification resolves the item.
    await updateLink(t.cloud, t.admin, link.link_id, ALPHA_CONFIG);
    report = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(report.missing).toEqual([]);
    expect(await openAttentionFor(db(), linkScope(link))).toEqual([]);
  });

  it('an empty, pilot-like location (Bravo) lists everything that is missing, and a timezone mismatch', async () => {
    const link = await freshLink(BRAVO, 'America/Chicago');
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(BRAVO1));
    const report = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(report).toMatchObject({
      connection: 'OK',
      location: { id: BRAVO, name: 'Bravo Synthetic Autos', timezone: 'America/New_York' },
      pipelines: [],
      calendars: [],
      custom_fields: [],
      suggested_lead_ref_field_id: null,
    });
    expect(codes(report.missing)).toEqual([
      'NO_PIPELINE_MAPPED',
      'NO_STAGE_MAPPED:stage_new_lead_id',
      'NO_STAGE_MAPPED:stage_engaged_id',
      'NO_STAGE_MAPPED:stage_appointment_booked_id',
      'NO_STAGE_MAPPED:stage_appointment_completed_id',
      'NO_CALENDAR',
      'NO_LEAD_REF_FIELD:contact.meta_lister_lead_ref',
      'TIMEZONE_MISMATCH:GHL America/New_York, dealership America/Chicago',
    ]);
    const open = await openAttentionFor(db(), linkScope(link));
    expect(open.map((a) => a.kind).sort()).toEqual(['GHL_CONFIG_MISSING', 'GHL_TIMEZONE_MISMATCH']);

    // The dealership's timezone corrected: the mismatch is resolved, the configuration items stay.
    await db().query("UPDATE dealerships SET timezone = 'America/New_York' WHERE dealership_id = $1", [link.dealership_id]);
    const again = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(codes(again.missing)).not.toContain('TIMEZONE_MISMATCH:GHL America/New_York, dealership America/Chicago');
    expect(again.missing.some((m) => m.code === 'TIMEZONE_MISMATCH')).toBe(false);
    expect((await openAttentionFor(db(), linkScope(link))).map((a) => a.kind)).toEqual(['GHL_CONFIG_MISSING']);
  });

  it('issue #363: a token without the conversations scopes is reported MISSING for reading messages, and nothing is sent', async () => {
    const token = 'pit-fake-alpha-noconv-0001';
    fake.addToken(ALPHA, token, ALL_SCOPES.filter((s) => !s.startsWith('conversations/')), 'alpha-noconv');
    const link = await freshLink(ALPHA);
    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(token));
    const before = fake.requests.length;
    const report = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(report.connection).toBe('OK');
    expect(report.messaging_scopes).toEqual({ 'conversations/message.readonly': 'MISSING', 'conversations/message.write': 'NOT_CHECKED' });
    expect(fake.requests.slice(before).every((r) => r.method === 'GET' && !r.applied)).toBe(true);
  });

  it('without a token, or with GHL unreachable, the report says so and nothing is claimed about GHL objects', async () => {
    const link = await freshLink(ALPHA);
    const before = fake.requests.length;
    let report = await verifyLink(t.cloud, t.admin, link.link_id);
    expect(fake.requests.length).toBe(before);
    expect(report).toMatchObject({ connection: 'NO_CREDENTIAL', location: null, pipelines: null, calendars: null, custom_fields: null });
    expect(codes(report.missing)).toEqual(['NO_CREDENTIAL', 'NO_PIPELINE_MAPPED', ...['new_lead', 'engaged', 'appointment_booked', 'appointment_completed'].map((s) => `NO_STAGE_MAPPED:stage_${s}_id`), 'NO_CALENDAR', 'NO_LEAD_REF_FIELD:contact.meta_lister_lead_ref']);
    expect(await openAttentionFor(db(), linkScope(link))).toEqual([]); // not connected: no config verdict

    await setCredential(t.cloud, t.admin, link.link_id, new AccessToken(ALPHA1));
    await updateLink(t.cloud, t.admin, link.link_id, { ...ALPHA_CONFIG, calendar_id: 'calNope' });
    await fake.refuseConnections();
    try {
      report = await verifyLink(t.cloud, t.admin, link.link_id);
    } finally {
      await fake.acceptConnections();
    }
    expect(report.connection).toBe('UNREACHABLE');
    expect(codes(report.missing)).toEqual(['NOT_CONNECTED:UNREACHABLE']); // calNope is not claimed missing: nothing was read
    const stored = (await db().one<LinkRow>('SELECT verified_at, last_verification FROM ghl_location_links WHERE link_id = $1', [link.link_id]))!;
    expect(stored.verified_at).toBeNull();
    expect((stored.last_verification as { connection: string }).connection).toBe('UNREACHABLE');
  });

  it('a paused link is not verified', async () => {
    const link = await freshLink(ALPHA);
    await pauseLink(t.cloud, t.admin, link.link_id, 'test');
    const err = await verifyLink(t.cloud, t.admin, link.link_id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('GHL_LINK_NOT_ACTIVE');
  });
});

describe('ghlFromEnv: GHL is on only when asked for and a key is readable; it never throws', () => {
  let dir: string;
  const keyText = randomBytes(32).toString('base64');
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ghl-key-'));
    writeFileSync(path.join(dir, 'good.key'), `${keyText}\n`);
    writeFileSync(path.join(dir, 'short.key'), randomBytes(16).toString('base64'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function run(env: NodeJS.ProcessEnv) {
    const lines: string[] = [];
    const runtime = ghlFromEnv(env, t.cloud.db, createLogger({}, (l) => lines.push(l)));
    return { runtime, logs: lines.map((l) => JSON.parse(l) as { level: string; msg: string; [k: string]: unknown }), raw: lines.join('') };
  }

  it('without settings: off and silent', () => {
    expect(run({})).toMatchObject({ runtime: undefined, logs: [] });
    expect(run({ META_LISTER_GHL_ENABLED: '0', META_LISTER_GHL_KEY_FILE: path.join(dir, 'good.key') })).toMatchObject({ runtime: undefined, logs: [] });
  });

  it('enabled without a usable key: a warning, and off', () => {
    for (const file of [undefined, path.join(dir, 'missing.key'), path.join(dir, 'short.key')]) {
      const env: NodeJS.ProcessEnv = { META_LISTER_GHL_ENABLED: '1', ...(file ? { META_LISTER_GHL_KEY_FILE: file } : {}) };
      const out = run(env);
      expect(out.runtime).toBeUndefined();
      expect(out.logs.map((l) => [l.level, l.msg])).toEqual([['warn', 'GHL stays disabled: no usable token key']]);
    }
  });

  it('enabled with a key: on; a loopback simulator is SIMULATED, no simulator is LIVE_GHL, any other simulator is refused', () => {
    const file = path.join(dir, 'good.key');
    const sim = run({ META_LISTER_GHL_ENABLED: '1', META_LISTER_GHL_KEY_FILE: file, META_LISTER_GHL_SIMULATOR_URL: fake.url });
    expect(sim.runtime?.target).toBe('SIMULATED');
    expect(sim.logs).toEqual([expect.objectContaining({ level: 'info', msg: 'GHL integration enabled', target: 'SIMULATED', key_id: sim.runtime!.key.keyId })]);
    expect(sim.raw).not.toContain(keyText);

    const live = run({ META_LISTER_GHL_ENABLED: '1', META_LISTER_GHL_KEY_FILE: file });
    expect(live.runtime?.target).toBe('LIVE_GHL'); // constructed only; no request is made here
    expect(live.runtime!.client.live).toBe(true);

    const remote = run({ META_LISTER_GHL_ENABLED: '1', META_LISTER_GHL_KEY_FILE: file, META_LISTER_GHL_SIMULATOR_URL: 'http://ghl-simulator.example.com' });
    expect(remote.runtime).toBeUndefined();
    expect(remote.logs.map((l) => [l.level, l.msg])).toEqual([['warn', 'GHL stays disabled: the simulator URL is refused']]);
  });
});
