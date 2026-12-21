// SIMULATED: the lead-to-GHL boundary (task ghl-2, contracts.ts contract version 1) against the localhost fake GHL.
// The gate (GHL enabled, link ACTIVE, write mode), the platform wall (no facebook_marketplace lead on any link, in
// any mode), the production link that takes no leads, dedupe, isolation across dealerships and tenants (in process and
// over HTTP), the provisional ENGAGED sweep and the G1 guard's own test. Nothing here touches Facebook or real GHL.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { requestLeadSync } from '../src/cloud/ghl/contracts.js';
import { runEngagedSweep } from '../src/cloud/ghl/engaged.js';
import { listOps, opKey, prepareOp, resolveUnknownOp } from '../src/cloud/ghl/ledger.js';
import { updateLink } from '../src/cloud/ghl/links.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { createLogger } from '../src/shared/log.js';
import { AMBIGUOUS, BRAVO, NOT_SENT, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  await h?.close();
});

const rowsFor = async (leadId: string) => {
  const q = async (table: string) => (await h.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE lead_id = $1`, [leadId]))!.n;
  return { sync: await q('ghl_lead_sync'), ops: await q('ghl_operations'), contacts: await q('ghl_contacts') };
};
const NONE = { sync: 0, ops: 0, contacts: 0 };
const auditActions = async (target: string) =>
  (await h.db.query<{ action: string; data: Record<string, unknown> }>('SELECT action, data FROM audit_events WHERE target = $1 ORDER BY at', [target])).map((r) => r);

describe('the gate: nothing is written unless GHL is enabled, the link is ACTIVE and its write mode allows it', () => {
  it('write mode OFF (a new link) refuses before any row or request, and audits the refusal', async () => {
    const d = await h.dealer();
    await h.link(d, { writeMode: 'OFF' });
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ contractVersion: 1, status: 'DISABLED', reason: 'WRITE_MODE_OFF' });
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    expect(await rowsFor(lead.leadId)).toEqual(NONE);
    const refused = (await auditActions(lead.leadId)).filter((a) => a.action === 'GHL_LEAD_SYNC_REFUSED');
    expect(refused).toHaveLength(1);
    expect(refused[0]!.data).toMatchObject({ status: 'DISABLED', reason: 'WRITE_MODE_OFF' });
    expect(JSON.stringify(refused[0]!.data)).not.toMatch(/\+1555/);
  });

  it('a paused link refuses (LINK_NOT_ACTIVE), and a cloud without GHL refuses (GHL_DISABLED)', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    await h.db.query("UPDATE ghl_location_links SET state = 'PAUSED' WHERE link_id = $1", [link.link_id]);
    expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ status: 'DISABLED', reason: 'LINK_NOT_ACTIVE' });
    await h.db.query("UPDATE ghl_location_links SET state = 'ACTIVE' WHERE link_id = $1", [link.link_id]);

    const rt = h.t.cloud.ghl;
    h.t.cloud.ghl = undefined;
    try {
      expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ status: 'DISABLED', reason: 'GHL_DISABLED' });
      expect(await runEngagedSweep(h.t.cloud)).toBe(0);
    } finally {
      h.t.cloud.ghl = rt;
    }
    expect(h.fake.requests.length).toBe(before);
    expect(await rowsFor(lead.leadId)).toEqual(NONE);
  });

  it('a NEEDS_REVIEW lead is FAILED LEAD_NEEDS_REVIEW and nothing is prepared', async () => {
    const d = await h.dealer();
    await h.link(d);
    const lead = await h.lead(d, { status: 'NEEDS_REVIEW' });
    expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ status: 'FAILED', reason: 'LEAD_NEEDS_REVIEW' });
    expect(await rowsFor(lead.leadId)).toEqual(NONE);
  });

  it('a link without its pipeline or lead-ref field reports NEEDS_CONFIGURATION and prepares nothing', async () => {
    const d = await h.dealer();
    await h.link(d, { config: null });
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    const r = await h.sync(lead, { phoneE164: h.phone() });
    expect(r).toMatchObject({ status: 'NEEDS_CONFIGURATION' });
    expect(r.status === 'NEEDS_CONFIGURATION' && r.missing).toEqual(expect.arrayContaining(['lead_ref_custom_field_id', 'pipeline_id', 'stage_new_lead_id']));
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    expect((await rowsFor(lead.leadId)).ops).toBe(0);
  });

  it('dedupe: the same request id changes nothing, and a second request for the lead reuses its operations', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    const phone = h.phone();
    const first = await h.sync(lead, { phoneE164: phone }, { requestId: 'dup-req-1' });
    // The same request again, even with different facts, is the same request: the first facts stay.
    expect(await h.sync(lead, { phoneE164: h.phone() }, { requestId: 'dup-req-1' })).toEqual(first);
    expect((await h.view(lead)).contact?.phoneE164).toBe(phone);
    await h.drain(h.runner());
    // A new request for the same lead finds the lead's row and its confirmed operations.
    const again = await h.sync(lead, undefined, { requestId: 'dup-req-2' });
    expect(again).toMatchObject({ status: 'SYNCED' });
    await h.drain(h.runner());
    expect((await h.ops(link.link_id, 'CONTACT_CREATE')).filter((o) => o.lead_id === lead.leadId)).toHaveLength(1);
    expect(h.fake.writes({ endpoint: 'E-09' }).filter((w) => w.applied)).toHaveLength(1);
    expect((await rowsFor(lead.leadId)).sync).toBe(1);
  });
});

describe('the platform wall: a facebook_marketplace lead never reaches GHL', () => {
  it('is refused before any request on a sandbox TESTMARKET link, with no ledger, sync or contact row', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    expect(link.environment).toBe('sandbox');
    expect(link.write_mode).toBe('TESTMARKET');
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const before = h.fake.requests.length;
    for (const trigger of ['MANUAL', 'ENGAGED', 'BOOKING'] as const) {
      expect(await h.sync(fb, { displayName: 'Real Buyer', phoneE164: h.phone() }, { trigger })).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason: 'PLATFORM_NOT_TESTMARKET' });
    }
    // The ENGAGED sweep never picks it either.
    await h.message(fb as Lead, 'OUT', 'Yes, it is.', '2026-11-13T10:05:00Z');
    await h.message(fb as Lead, 'IN', 'Can I see it today?', '2026-11-13T10:10:00Z');
    await updateLink(h.t.cloud, h.t.admin, link.link_id, { auto_sync_trigger: 'ENGAGED' });
    expect(await runEngagedSweep(h.t.cloud)).toBe(0);
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    expect(await rowsFor(fb.leadId)).toEqual(NONE);
    const view = await h.view(fb);
    expect(view).toMatchObject({ platform: 'facebook_marketplace', ghl: { status: 'REFUSED_ENVIRONMENT', reason: 'PLATFORM_NOT_TESTMARKET' }, contact: null });
  });

  it('is refused on every link: a production link and a link in any write mode', async () => {
    for (const opts of [{ environment: 'production' as const }, { writeMode: 'OFF' as const }, { environment: 'production' as const, writeMode: 'OFF' as const }]) {
      const d = await h.dealer();
      await h.link(d, opts);
      const fb = await h.lead(d, { platform: 'facebook_marketplace' });
      const before = h.fake.requests.length;
      expect(await h.sync(fb, { phoneE164: h.phone() })).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason: 'PLATFORM_NOT_TESTMARKET' });
      expect(h.fake.requests.length).toBe(before);
      expect(await rowsFor(fb.leadId)).toEqual(NONE);
    }
  });

  it('mutation check: an operation forced into the ledger for such a lead is REJECTED PLATFORM_REFUSED by the runner, with zero requests', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    // Bypass the boundary on purpose (as a bug would): the runner's own wall must still stop it.
    const op = await prepareOp(h.db, link, {
      subjectKind: 'LEAD',
      subjectRef: fb.leadId,
      kind: 'CONTACT_CREATE',
      key: opKey.contact(fb.leadId),
      payload: { locationId: link.ghl_location_id, tags: ['meta-lister', 'ml-testmarket'] },
    });
    const before = h.fake.requests.length;
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    const after = (await h.ops(link.link_id)).find((o) => o.ghl_op_id === op.ghl_op_id)!;
    expect(after).toMatchObject({ state: 'REJECTED', failure_reason: 'PLATFORM_REFUSED', attempt_no: 0 });
  });
});

describe('a production link takes no leads', () => {
  it('a testmarket lead to a production link is refused before any request or row', async () => {
    const d = await h.dealer();
    const link = await h.link(d, { environment: 'production' });
    expect(link.write_mode).toBe('SYNTHETIC_ONLY');
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' });
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    expect(await rowsFor(lead.leadId)).toEqual(NONE);
    expect((await h.view(lead)).ghl).toMatchObject({ status: 'REFUSED_ENVIRONMENT', reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' });
  });
});

describe('isolation: other dealerships and tenants answer 404, and nothing changes', () => {
  let home: Dealer;
  let other: Dealer;
  let foreign: Dealer;
  let lead: Lead;
  let otherLead: Lead;
  let homeLinkId: string;
  let otherLinkId: string;
  let unknownOpId: string;
  let foreignAdmin: StaffPrincipal;

  beforeAll(async () => {
    home = await h.dealer('Isolation Home');
    other = await h.dealer('Isolation Other');
    const t2 = await h.tenant('Isolation Tenant Two');
    foreignAdmin = t2.admin;
    foreign = await h.dealer('Isolation Foreign', t2.tenantId);
    homeLinkId = (await h.link(home)).link_id;
    otherLinkId = (await h.link(other, { loc: BRAVO })).link_id;
    lead = await h.lead(home);
    otherLead = await h.lead(other);
    // A home lead with an UNKNOWN create, for the resolve checks.
    const stuck = await h.lead(home);
    h.stub((e) => e === 'E-09', AMBIGUOUS, 1);
    h.stub((e) => e === 'E-08', NOT_SENT, 100);
    await h.sync(stuck, { phoneE164: h.phone() });
    const r = h.runner();
    for (let i = 0; i < 6; i++) await r.tick();
    h.clearStubs();
    unknownOpId = (await h.ops(homeLinkId, 'CONTACT_CREATE')).find((o) => o.lead_id === stuck.leadId && o.state === 'UNKNOWN')!.ghl_op_id;
  });

  const snapshot = async () => ({
    requests: h.fake.requests.length,
    lead: await rowsFor(lead.leadId),
    op: (await h.db.one<{ state: string; attempt_no: number }>('SELECT state, attempt_no FROM ghl_operations WHERE ghl_op_id = $1', [unknownOpId]))!,
    audits: (await h.db.one<{ n: number }>("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'GHL_%'"))!.n,
  });

  it('in process: a lead of another dealership or tenant is 404 for sync and view', async () => {
    const s0 = await snapshot();
    // The other dealership's lead, asked for under the home dealership.
    await expect(h.sync({ ...otherLead, dealershipId: home.dealershipId }, { phoneE164: h.phone() })).rejects.toMatchObject({ status: 404 });
    await expect(h.view({ ...otherLead, dealershipId: home.dealershipId })).rejects.toMatchObject({ status: 404 });
    // Another tenant's admin, for the home lead under either tenant id.
    await expect(h.sync(lead, { phoneE164: h.phone() }, { staff: foreignAdmin })).rejects.toMatchObject({ status: 404 });
    await expect(h.sync({ ...lead, tenantId: foreign.tenantId, dealershipId: foreign.dealershipId }, { phoneE164: h.phone() }, { staff: foreignAdmin })).rejects.toMatchObject({ status: 404 });
    await expect(h.view(lead, foreignAdmin)).rejects.toMatchObject({ status: 404 });
    // A system caller is held to the tenant and dealership it names.
    await expect(
      requestLeadSync(h.t.cloud, { type: 'system', id: 'test' }, { tenantId: home.tenantId, dealershipId: other.dealershipId, leadId: lead.leadId, trigger: 'MANUAL', requestId: 'iso-sys' }),
    ).rejects.toMatchObject({ status: 404 });
    const s1 = await snapshot();
    expect(s1.requests).toBe(s0.requests);
    expect(s1.lead).toEqual(NONE);
    expect(s1.op).toEqual(s0.op);
  });

  it('in process: an operation is listed and resolved only through its own link (another link and another tenant: 404)', async () => {
    const s0 = await snapshot();
    const otherLink = (await h.db.one<Parameters<typeof listOps>[1]>('SELECT * FROM ghl_location_links WHERE link_id = $1', [otherLinkId]))!;
    expect((await listOps(h.db, otherLink)).some((o) => o.ghl_op_id === unknownOpId)).toBe(false);
    await expect(resolveUnknownOp(h.db, h.t.admin, otherLink, unknownOpId, 'abandon', 'wrong link')).rejects.toMatchObject({ status: 404 });
    const s1 = await snapshot();
    expect(s1.op).toEqual(s0.op);
    expect(s1.audits).toBe(s0.audits);
  });

  describe('over HTTP', () => {
    let server: CloudServer;
    let foreignToken: string;
    let otherAdminToken: string;
    let opsToken: string;

    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await fetch(server.url + path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text, body: text ? JSON.parse(text) : null };
    };
    const login = async (email: string, password: string) => {
      const res = await fetch(server.url + '/v1/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
      expect(res.status).toBe(200);
      return ((await res.json()) as { token: string }).token;
    };

    beforeAll(async () => {
      server = await startCloudServer({ cloud: h.t.cloud, reaperIntervalMs: 0, logger: createLogger({ svc: 'test' }, () => undefined) });
      await createStaffUser(h.t.cloud, { tenantId: foreign.tenantId, email: 'iso-foreign@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-1' });
      foreignToken = await login('iso-foreign@synthetic.test', 'synthetic-pass-1');
      const u = await createStaffUser(h.t.cloud, { tenantId: home.tenantId, email: 'iso-home-op@synthetic.test', role: 'operator', password: 'synthetic-pass-1' });
      expect(principalForUser(u).role).toBe('operator');
      otherAdminToken = await login('iso-home-op@synthetic.test', 'synthetic-pass-1');
      opsToken = await login('ops@dreidas.test', 'admin-pass-1');
    });
    afterAll(async () => {
      await server?.close();
    });

    const leadPath = (dealershipId: string, leadId: string) => `/v1/admin/ghl/dealerships/${dealershipId}/leads/${leadId}/sync`;
    const syncBody = () => ({ request_id: `http-${Math.random().toString(36).slice(2)}`, contact: { phone_e164: h.phone(), provenance: { kind: 'staff' } } });

    it('another tenant: the lead, its link, its operations and their resolve all answer 404, and nothing changes', async () => {
      const s0 = await snapshot();
      for (const r of [
        await call('POST', leadPath(home.dealershipId, lead.leadId), foreignToken, syncBody()),
        await call('GET', leadPath(home.dealershipId, lead.leadId), foreignToken),
        await call('POST', leadPath(foreign.dealershipId, lead.leadId), foreignToken, syncBody()),
        await call('GET', leadPath(foreign.dealershipId, lead.leadId), foreignToken),
        await call('GET', `/v1/admin/ghl/links/${homeLinkId}/operations`, foreignToken),
        await call('POST', `/v1/admin/ghl/links/${homeLinkId}/operations/${unknownOpId}/resolve`, foreignToken, { action: 'abandon', note: 'not mine' }),
      ]) {
        expect(r.status).toBe(404);
        expect(r.text).not.toContain(lead.leadId);
      }
      const s1 = await snapshot();
      expect(s1).toEqual(s0);
    });

    it('another dealership: a lead asked for under the wrong dealership and an op resolved through another link are 404', async () => {
      const s0 = await snapshot();
      expect((await call('POST', leadPath(home.dealershipId, otherLead.leadId), opsToken, syncBody())).status).toBe(404);
      expect((await call('GET', leadPath(home.dealershipId, otherLead.leadId), opsToken)).status).toBe(404);
      expect((await call('POST', `/v1/admin/ghl/links/${otherLinkId}/operations/${unknownOpId}/resolve`, opsToken, { action: 'abandon', note: 'wrong link' })).status).toBe(404);
      const listed = await call('GET', `/v1/admin/ghl/links/${otherLinkId}/operations`, opsToken);
      expect(listed.status).toBe(200);
      expect(listed.text).not.toContain(unknownOpId);
      expect(await snapshot()).toEqual(s0);
      expect(await rowsFor(otherLead.leadId)).toEqual(NONE);
    });

    it('mutation check: the same calls with the right ids work (an operator syncs; resolve needs an admin)', async () => {
      const synced = await call('POST', leadPath(home.dealershipId, lead.leadId), otherAdminToken, syncBody());
      expect(synced.status).toBe(200);
      expect(synced.body).toMatchObject({ contractVersion: 1, status: 'QUEUED' });
      const view = await call('GET', leadPath(home.dealershipId, lead.leadId), otherAdminToken);
      expect(view.status).toBe(200);
      expect(view.body).toMatchObject({ leadId: lead.leadId, dealershipId: home.dealershipId, ghl: { status: 'QUEUED' } });
      const listed = await call('GET', `/v1/admin/ghl/links/${homeLinkId}/operations?state=UNKNOWN`, opsToken);
      expect(listed.status).toBe(200);
      expect(listed.text).toContain(unknownOpId);
      expect(listed.text).not.toMatch(/pit-fake/);
      expect((await call('POST', `/v1/admin/ghl/links/${homeLinkId}/operations/${unknownOpId}/resolve`, otherAdminToken, { action: 'abandon' })).status).toBe(403);
      const resolved = await call('POST', `/v1/admin/ghl/links/${homeLinkId}/operations/${unknownOpId}/resolve`, opsToken, { action: 'abandon', note: 'test cleanup' });
      expect(resolved.status).toBe(200);
      expect(resolved.body).toMatchObject({ ghl_op_id: unknownOpId, state: 'CANCELLED' });
    });
  });
});

describe('the provisional ENGAGED sweep', () => {
  it('queues a lead once a buyer writes after our first reply, records the stage cause, and never twice', async () => {
    const d = await h.dealer();
    const link = await h.link(d, { engaged: true });
    const lead = await h.lead(d);
    const quiet = await h.lead(d);
    expect(await h.sync(lead, { phoneE164: h.phone() })).toMatchObject({ status: 'QUEUED' });
    await h.drain(h.runner());
    // Not engaged yet: the buyer's first message is before any reply.
    expect(await runEngagedSweep(h.t.cloud)).toBe(0);
    await h.message(lead, 'OUT', 'Yes, it is available.', '2026-11-13T10:05:00Z');
    await h.message(quiet, 'OUT', 'Yes, it is available.', '2026-11-13T10:05:00Z');
    expect(await runEngagedSweep(h.t.cloud)).toBe(0);
    await h.message(lead, 'IN', 'Great, when can I come by?', '2026-11-13T10:20:00Z');

    expect(await runEngagedSweep(h.t.cloud)).toBe(1);
    const row = (await h.db.one<{ details: Record<string, unknown> }>('SELECT details FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [lead.leadId, link.link_id]))!;
    expect(row.details['engaged_trigger_at']).toBeTruthy();
    expect(row.details['reached_stage']).toBe('ENGAGED');
    expect(row.details['stage_causes']).toMatchObject({ ENGAGED: `engaged:engaged-${lead.leadId}` });
    expect(await runEngagedSweep(h.t.cloud)).toBe(0);
    await h.drain(h.runner());
    const stages = h.fake.writes({ endpoint: 'E-18' });
    expect(stages.length).toBeGreaterThanOrEqual(1);
    const sweepAudit = (await auditActions(lead.leadId)).filter((a) => a.action === 'GHL_LEAD_SYNC_REQUESTED' && a.data['trigger'] === 'ENGAGED');
    expect(sweepAudit).toHaveLength(1);
    // The quiet lead was never requested.
    expect(await rowsFor(quiet.leadId)).toEqual(NONE);
  });
});

describe('the G1 guard', () => {
  it('trips when a GHL request is made while a DB transaction is open', async () => {
    h.stub((e) => e === 'E-08', NOT_SENT, 1);
    await h.db.tx(async () => {
      await h.t.cloud.ghl!.client.call('E-08', {} as never, {} as never);
    });
    expect(h.txCalls).toEqual(['E-08']);
    h.txCalls.length = 0;
    // Outside a transaction the same call is not recorded.
    h.stub((e) => e === 'E-08', NOT_SENT, 1);
    await h.t.cloud.ghl!.client.call('E-08', {} as never, {} as never);
    expect(h.txCalls).toEqual([]);
  });
});
