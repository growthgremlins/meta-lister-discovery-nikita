// SIMULATED: the OpportunityGateway (task ghl-2, spec 5.4) against the localhost fake GHL. T-G13 (search before
// create, forward-only stages, the furthest stage of a shared opportunity, staff changes, one opportunity per contact
// and pipeline) and T-G32 (E-17 400 OPPORTUNITY_NO_DUPLICATE). Never the status endpoint, never won or lost, never a
// delete.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { recordStageEvent, type StageKey } from '../src/cloud/ghl/opportunities.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  h.fake.searchLagMs = 0;
  h.fake.duplicateLagMs = 0;
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  // Across the whole suite: no delete, no status endpoint, no won or lost on any opportunity of the fake.
  if (h) {
    expect(h.fake.requests.filter((r) => r.method === 'DELETE' || /\/status$/.test(r.path))).toEqual([]);
    expect([...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['status'] !== 'open' && !String(o['id']).startsWith('oppStaff'))).toEqual([]);
  }
  await h?.close();
});

interface OppDbRow {
  opp_row_id: string;
  ghl_opportunity_id: string;
  ghl_contact_id: string;
  origin: string;
  managed: boolean;
  staff_changed: boolean;
  last_written_stage_key: string | null;
  last_written_stage_id: string | null;
}
const oppRows = (linkId: string) => h.db.query<OppDbRow>('SELECT * FROM ghl_opportunities WHERE link_id = $1 ORDER BY created_at', [linkId]);
const syncRow = (linkId: string, leadId: string) =>
  h.db.one<{ status: string; last_error_code: string | null; ghl_contact_id: string | null; ghl_opportunity_id: string | null }>(
    'SELECT status, last_error_code, ghl_contact_id, ghl_opportunity_id FROM ghl_lead_sync WHERE link_id = $1 AND lead_id = $2',
    [linkId, leadId],
  );
const fakeOpp = (id: string) => h.fake.location(ALPHA).opportunities.get(id)!;
const o0ContactId = (oppId: string) => String(fakeOpp(oppId)['contactId']);
const since = (from: number, endpoint: string) => h.fake.requests.slice(from).filter((r) => r.endpoint === endpoint);
const stage = (link: LinkRow, leadId: string, key: StageKey, cause: string) => h.db.tx((tx) => recordStageEvent(tx, link, leadId, key, cause));

/** A dealer, a link and one lead synced all the way (contact and opportunity). */
async function syncedLead(d?: Dealer, phone = h.phone()): Promise<{ d: Dealer; link: LinkRow; lead: Lead; phone: string; oppId: string }> {
  const dealer = d ?? (await h.dealer());
  const link = d ? (await h.db.one<LinkRow>("SELECT * FROM ghl_location_links WHERE dealership_id = $1 AND state = 'ACTIVE'", [dealer.dealershipId]))! : await h.link(dealer);
  const lead = await h.lead(dealer);
  await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: phone });
  await h.drain(h.runner());
  const row = await syncRow(link.link_id, lead.leadId);
  expect(row?.status).toBe('SYNCED');
  return { d: dealer, link, lead, phone, oppId: row!.ghl_opportunity_id! };
}

/** A contact staff made in GHL before Meta Lister saw the lead (so its id is known up front). */
function staffContact(id: string, phone: string): void {
  h.fake.location(ALPHA).contacts.set(id, { id, locationId: ALPHA, firstName: 'Staff', phone, tags: [], dateAdded: '2026-01-01T00:00:00.000Z', visibleAt: 0, createdMs: 0 });
}

describe('T-G13 one opportunity per contact and pipeline, moved forward only', () => {
  it('searches (E-15) before the create (E-17), creates in the mapped pipeline at "new lead", then reads it back (E-16)', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: h.phone() });
    await h.drain(h.runner());

    const creates = since(before, 'E-17');
    expect(creates).toHaveLength(1);
    const createAt = h.fake.requests.indexOf(creates[0]!);
    const searchAt = h.fake.requests.findIndex((r, i) => i >= before && r.endpoint === 'E-15');
    expect(searchAt).toBeGreaterThan(-1);
    expect(searchAt).toBeLessThan(createAt);
    // ghl-7: the exact E-15 query, in the v3 camelCase names LIVE GHL accepts (snake_case answered 422 on 2026-11-13).
    const search = h.fake.requests[searchAt]!;
    expect(search.version).toBe('v3');
    expect(search.status).toBe(200);
    expect(search.query).toEqual({ locationId: ALPHA, pipelineId: 'pipeAlphaSales', contactId: o0ContactId(creates[0]!.objectId!), limit: '20' });
    expect(h.fake.requests.some((r) => r.endpoint === 'E-16' && r.seq > creates[0]!.seq && r.path.endsWith(creates[0]!.objectId!))).toBe(true);

    const o = fakeOpp(creates[0]!.objectId!);
    expect(o).toMatchObject({ pipelineId: 'pipeAlphaSales', pipelineStageId: 'stgAlphaNew', status: 'open', locationId: ALPHA });
    expect(String(o['name'])).toBe('2021 Toyota Camry SE · Jamie');
    expect(o['customFields']).toEqual([{ id: 'cfAlphaVehicle', fieldValue: expect.stringContaining('2021 Toyota Camry SE VIN ') }]);

    const rows = await oppRows(link.link_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ghl_opportunity_id: o['id'], origin: 'CREATED', managed: true, staff_changed: false, last_written_stage_key: 'NEW_LEAD' });
    expect(await syncRow(link.link_id, lead.leadId)).toMatchObject({ status: 'SYNCED', ghl_opportunity_id: o['id'], ghl_contact_id: o['contactId'] });
    expect((await h.ops(link.link_id, 'OPPORTUNITY_CREATE'))[0]).toMatchObject({ state: 'CONFIRMED', attempt_no: 1 });
  });

  it('an opportunity already in GHL for the contact is linked by the search, with no create', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    staffContact('ctOppStaff0001', phone);
    h.fake.location(ALPHA).opportunities.set('oppStaff0001', {
      id: 'oppStaff0001', locationId: ALPHA, contactId: 'ctOppStaff0001', pipelineId: 'pipeAlphaSales', pipelineStageId: 'stgAlphaEngaged', status: 'open', name: 'Staff deal',
    });
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    await h.sync(lead, { phoneE164: phone });
    await h.drain(h.runner());
    expect(since(before, 'E-17')).toEqual([]);
    expect((await oppRows(link.link_id))[0]).toMatchObject({ ghl_opportunity_id: 'oppStaff0001', origin: 'EXISTING_FOREIGN', managed: false });
    expect(await syncRow(link.link_id, lead.leadId)).toMatchObject({ status: 'SYNCED', ghl_opportunity_id: 'oppStaff0001' });
    // Not ours: never moved, whatever the lead does.
    await stage(link, lead.leadId, 'APPOINTMENT_BOOKED', 'evt-foreign');
    await h.drain(h.runner());
    expect(since(before, 'E-18')).toEqual([]);
    expect(fakeOpp('oppStaff0001')['pipelineStageId']).toBe('stgAlphaEngaged');
  });

  it('a second lead of the same contact uses the same opportunity: no second create', async () => {
    const first = await syncedLead();
    const before = h.fake.requests.length;
    const second = await h.lead(first.d);
    await h.sync(second, { phoneE164: first.phone });
    await h.drain(h.runner());
    expect(since(before, 'E-09')).toEqual([]);
    expect(since(before, 'E-17')).toEqual([]);
    expect(await syncRow(first.link.link_id, second.leadId)).toMatchObject({ status: 'SYNCED', ghl_opportunity_id: first.oppId });
    expect(await oppRows(first.link.link_id)).toHaveLength(1);
    const forContact = [...h.fake.location(ALPHA).opportunities.values()].filter((o) => o['contactId'] === fakeOpp(first.oppId)['contactId']);
    expect(forContact).toHaveLength(1);
  });

  it('stages move forward only, to the furthest stage any lead of a shared opportunity reached, on explicit events', async () => {
    const a = await syncedLead();
    const b = await h.lead(a.d);
    await h.sync(b, { phoneE164: a.phone });
    await h.drain(h.runner());
    const before = h.fake.requests.length;

    // Lead B engages (an explicit ENGAGED request): the shared opportunity moves to "engaged", with an E-16 read first.
    await h.sync(b, undefined, { trigger: 'ENGAGED' });
    await h.drain(h.runner());
    const moves1 = since(before, 'E-18');
    expect(moves1).toHaveLength(1);
    expect(h.fake.requests.some((r) => r.endpoint === 'E-16' && r.seq < moves1[0]!.seq && r.seq > h.fake.requests[before - 1]!.seq)).toBe(true);
    expect(fakeOpp(a.oppId)['pipelineStageId']).toBe('stgAlphaEngaged');

    // Lead A books: the furthest stage wins.
    await stage(a.link, a.lead.leadId, 'APPOINTMENT_BOOKED', 'evt-booked-a');
    await h.drain(h.runner());
    expect(fakeOpp(a.oppId)['pipelineStageId']).toBe('stgAlphaBooked');
    expect(since(before, 'E-18')).toHaveLength(2);

    // Lead B engaging again, or an earlier stage for anyone, moves nothing back.
    await stage(a.link, b.leadId, 'ENGAGED', 'evt-engaged-b-again');
    await stage(a.link, a.lead.leadId, 'NEW_LEAD', 'evt-new-again');
    await h.drain(h.runner());
    expect(since(before, 'E-18')).toHaveLength(2);
    expect(fakeOpp(a.oppId)['pipelineStageId']).toBe('stgAlphaBooked');
    expect((await oppRows(a.link.link_id))[0]).toMatchObject({ last_written_stage_key: 'APPOINTMENT_BOOKED', last_written_stage_id: 'stgAlphaBooked', managed: true });

    // Every stage write carried the stage only: never status, never won or lost.
    for (const op of await h.ops(a.link.link_id, 'OPPORTUNITY_STAGE')) {
      expect(Object.keys((op.payload['body'] ?? {}) as object)).toEqual(['pipelineStageId']);
    }
    expect(fakeOpp(a.oppId)['status']).toBe('open');
  });
});

describe('T-G13 staff changes: never overwritten', () => {
  it('a staff stage change is seen by the E-16 read before a move: STAFF_OWNED, managed=false, GHL_STAFF_CHANGED, then no writes', async () => {
    const a = await syncedLead();
    // Staff move the opportunity in GHL to a stage Meta Lister did not write.
    fakeOpp(a.oppId)['pipelineStageId'] = 'stgAlphaDone';
    const before = h.fake.requests.length;
    await h.sync(a.lead, undefined, { trigger: 'ENGAGED' });
    await h.drain(h.runner());

    expect(since(before, 'E-18')).toEqual([]);
    expect(since(before, 'E-16').length).toBeGreaterThan(0);
    expect(fakeOpp(a.oppId)['pipelineStageId']).toBe('stgAlphaDone');
    expect((await oppRows(a.link.link_id))[0]).toMatchObject({ managed: false, staff_changed: true });
    expect((await h.ops(a.link.link_id, 'OPPORTUNITY_STAGE'))[0]).toMatchObject({ state: 'CANCELLED', failure_reason: 'STAFF_CHANGED' });
    expect(await h.attention(a.link.link_id, 'GHL_STAFF_CHANGED')).toHaveLength(1);
    expect((await syncRow(a.link.link_id, a.lead.leadId))?.status).toBe('STAFF_OWNED');
    expect((await h.view(a.lead)).ghl).toMatchObject({ status: 'SYNCED', staffOwned: true, opportunityId: a.oppId });

    // Later events, another lead of the same contact: nothing is written to it again.
    await stage(a.link, a.lead.leadId, 'APPOINTMENT_COMPLETED', 'evt-done');
    const other = await h.lead(a.d);
    await h.sync(other, { phoneE164: a.phone });
    await h.sync(other, undefined, { trigger: 'ENGAGED' });
    await h.drain(h.runner());
    expect(since(before, 'E-18')).toEqual([]);
    expect(since(before, 'E-17')).toEqual([]);
    expect((await syncRow(a.link.link_id, other.leadId))?.status).toBe('STAFF_OWNED');
  });

  it('staff closing the opportunity (won) is a staff change too; Meta Lister never sets won or lost itself', async () => {
    const a = await syncedLead();
    fakeOpp(a.oppId)['status'] = 'won';
    await h.sync(a.lead, undefined, { trigger: 'ENGAGED' });
    await h.drain(h.runner());
    expect((await oppRows(a.link.link_id))[0]).toMatchObject({ managed: false, staff_changed: true });
    expect(fakeOpp(a.oppId)['status']).toBe('won');
    fakeOpp(a.oppId)['status'] = 'open'; // for the suite-wide check: only staff-made opportunities may be closed
  });
});

describe('T-G32 E-17 400 OPPORTUNITY_NO_DUPLICATE', () => {
  /** The E-15 search misses once (as if it lagged), so the create runs into GHL's duplicate rule. */
  const searchMissesOnce = () => h.fake.inject({ kind: 'status-before-apply', status: 200, body: { opportunities: [], meta: { total: 0 } } }, { endpoint: 'E-15', times: 1 });

  async function setup(oppId: string, opp: { name?: string; status?: string }) {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    const contactId = `ct${oppId.slice(3)}`;
    staffContact(contactId, phone);
    const lead = await h.lead(d);
    // Named as Meta Lister names it ("ours", as checked in the first T-G13 test) unless the case names it otherwise.
    const ourName = '2021 Toyota Camry SE · Jamie';
    h.fake.location(ALPHA).opportunities.set(oppId, {
      id: oppId, locationId: ALPHA, contactId, pipelineId: 'pipeAlphaSales', pipelineStageId: 'stgAlphaNew', status: opp.status ?? 'open', name: opp.name ?? ourName,
    });
    return { d, link, lead, phone, contactId };
  }

  it('with meta.existingId: ACKNOWLEDGED, read back, linked as EXISTING_OURS (our name) and managed', async () => {
    const s = await setup('oppStaff0101', {});
    const before = h.fake.requests.length;
    searchMissesOnce();
    await h.sync(s.lead, { displayName: 'Jamie Buyer', phoneE164: s.phone });
    await h.drain(h.runner());
    const creates = since(before, 'E-17');
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ status: 400, applied: false });
    const op = (await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]!;
    expect(op).toMatchObject({ state: 'CONFIRMED', external_id: 'oppStaff0101', http_status: 400 });
    expect(h.fake.requests.some((r) => r.endpoint === 'E-16' && r.seq > creates[0]!.seq && r.path.endsWith('oppStaff0101'))).toBe(true);
    expect((await oppRows(s.link.link_id))[0]).toMatchObject({ ghl_opportunity_id: 'oppStaff0101', origin: 'EXISTING_OURS', managed: true });
    expect(await syncRow(s.link.link_id, s.lead.leadId)).toMatchObject({ status: 'SYNCED', ghl_opportunity_id: 'oppStaff0101' });
  });

  it("with meta.existingId pointing at staff's opportunity: EXISTING_FOREIGN, managed=false", async () => {
    const s = await setup('oppStaff0102', { name: 'Staff deal' });
    searchMissesOnce();
    await h.sync(s.lead, { phoneE164: s.phone });
    await h.drain(h.runner());
    expect((await oppRows(s.link.link_id))[0]).toMatchObject({ ghl_opportunity_id: 'oppStaff0102', origin: 'EXISTING_FOREIGN', managed: false });
    expect((await syncRow(s.link.link_id, s.lead.leadId))?.status).toBe('SYNCED');
  });

  it('without meta: found through the E-15 search, then linked', async () => {
    const s = await setup('oppStaff0103', {});
    searchMissesOnce();
    h.fake.inject(
      { kind: 'status-before-apply', status: 400, body: { statusCode: 400, message: 'Can not create duplicate opportunity for the contact.', code: 'OPPORTUNITY_NO_DUPLICATE' } },
      { endpoint: 'E-17', times: 1 },
    );
    const before = h.fake.requests.length;
    await h.sync(s.lead, { displayName: 'Jamie Buyer', phoneE164: s.phone });
    await h.drain(h.runner());
    const creates = since(before, 'E-17');
    expect(creates).toHaveLength(1);
    expect(h.fake.requests.some((r) => r.endpoint === 'E-15' && r.seq > creates[0]!.seq)).toBe(true);
    expect((await h.ops(s.link.link_id, 'OPPORTUNITY_CREATE'))[0]).toMatchObject({ state: 'CONFIRMED', external_id: 'oppStaff0103' });
    expect((await oppRows(s.link.link_id))[0]).toMatchObject({ ghl_opportunity_id: 'oppStaff0103', origin: 'EXISTING_OURS' });
  });

  it('a duplicate that points at a won opportunity is linked with managed=false and never moved', async () => {
    const s = await setup('oppStaff0104', { status: 'won' });
    searchMissesOnce();
    await h.sync(s.lead, { displayName: 'Jamie Buyer', phoneE164: s.phone });
    await h.drain(h.runner());
    expect((await oppRows(s.link.link_id))[0]).toMatchObject({ ghl_opportunity_id: 'oppStaff0104', managed: false });
    const before = h.fake.requests.length;
    await stage(s.link, s.lead.leadId, 'ENGAGED', 'evt-won');
    await h.drain(h.runner());
    expect(since(before, 'E-18')).toEqual([]);
    expect(fakeOpp('oppStaff0104')['status']).toBe('won');
  });

  it('any other 400 from E-17 is REJECTED (GHL_OP_REJECTED), the lead FAILED, nothing created', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    h.fake.inject({ kind: 'status-before-apply', status: 400, body: { statusCode: 400, message: 'Pipeline stage not found' } }, { endpoint: 'E-17', times: 1 });
    const before = h.fake.requests.length;
    await h.sync(lead, { phoneE164: h.phone() });
    await h.drain(h.runner());
    expect(since(before, 'E-17')).toHaveLength(1);
    expect((await h.ops(link.link_id, 'OPPORTUNITY_CREATE'))[0]).toMatchObject({ state: 'REJECTED', failure_reason: 'HTTP_400', http_status: 400 });
    expect(await h.attention(link.link_id, 'GHL_OP_REJECTED')).toHaveLength(1);
    expect(await oppRows(link.link_id)).toEqual([]);
    expect((await syncRow(link.link_id, lead.leadId))?.status).toBe('FAILED');
  });
});
