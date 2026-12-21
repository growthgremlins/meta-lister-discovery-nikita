// SIMULATED: the ContactGateway (task ghl-2, spec 5.3) against the localhost fake GHL. T-G10, T-G11, T-G12 and the
// contact rules (never by name, never an invented phone or email, missing facts and missing lead-ref field).
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ALPHA, openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';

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
  await h?.close();
});

const contactEndpoints = (from: number) => h.fake.requests.slice(from).filter((r) => ['E-06', 'E-07', 'E-08', 'E-09', 'E-10'].includes(r.endpoint ?? ''));
const contactRow = (linkId: string, leadId: string) =>
  h.db.one<{ ghl_contact_id: string; match_basis: string }>('SELECT ghl_contact_id, match_basis FROM ghl_contacts WHERE link_id = $1 AND lead_id = $2', [linkId, leadId]);
const syncRow = (linkId: string, leadId: string) =>
  h.db.one<{ status: string; last_error_code: string | null; ghl_contact_id: string | null; ghl_opportunity_id: string | null }>(
    'SELECT status, last_error_code, ghl_contact_id, ghl_opportunity_id FROM ghl_lead_sync WHERE link_id = $1 AND lead_id = $2',
    [linkId, leadId],
  );
const fakeContacts = () => [...h.fake.location(ALPHA).contacts.values()];

describe('T-G10 the contact gateway links before it creates', () => {
  it('not found: one create with the tags in the body, the id taken from contact.id, then a read-back (E-08)', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    const phone = h.phone();
    const before = h.fake.requests.length;
    expect(await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: phone })).toMatchObject({ status: 'QUEUED' });
    await h.drain(h.runner());

    const calls = h.fake.requests.slice(before);
    const create = calls.filter((r) => r.endpoint === 'E-09');
    expect(create).toHaveLength(1);
    expect(create[0]!.applied).toBe(true);
    // The reconcile-first read (E-06 duplicate lookup, then E-07 marker search) ran before the create.
    expect(calls.findIndex((r) => r.endpoint === 'E-06')).toBeLessThan(calls.indexOf(create[0]!));
    expect(calls.findIndex((r) => r.endpoint === 'E-07')).toBeLessThan(calls.indexOf(create[0]!));
    expect(calls.some((r) => r.endpoint === 'E-08' && r.path.endsWith(create[0]!.objectId!) && r.seq > create[0]!.seq)).toBe(true);

    const ghl = h.fake.location(ALPHA).contacts.get(create[0]!.objectId!)!;
    expect(ghl['tags']).toEqual(['meta-lister', 'ml-testmarket']);
    expect(ghl['phone']).toBe(phone);
    expect(ghl['firstName']).toBe('Jamie');
    expect(ghl['customFields']).toEqual([{ id: 'cfAlphaLeadRef', fieldValue: lead.leadId }]);

    const row = await contactRow(link.link_id, lead.leadId);
    expect(row).toMatchObject({ ghl_contact_id: create[0]!.objectId, match_basis: 'CREATED' });
    const op = (await h.ops(link.link_id, 'CONTACT_CREATE'))[0]!;
    expect(op).toMatchObject({ state: 'CONFIRMED', external_id: create[0]!.objectId, attempt_no: 1 });
    // The stored payload holds references to the facts, never the phone itself.
    expect(JSON.stringify(op.payload)).not.toContain(phone);
    expect((await syncRow(link.link_id, lead.leadId))?.status).toBe('SYNCED');
  });

  it('the attribution note carries the vehicle, stock number, VIN, lead ref and marker, never message text', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    await h.sync(lead, { phoneE164: h.phone() });
    await h.drain(h.runner());
    const contactId = (await contactRow(link.link_id, lead.leadId))!.ghl_contact_id;
    const notes = h.fake.location(ALPHA).notes.get(contactId) ?? [];
    expect(notes).toHaveLength(1);
    const text = String(notes[0]!['body']);
    const v = await h.db.one<{ stock_number: string; vin: string }>('SELECT stock_number, vin FROM vehicles WHERE vehicle_id = $1', [lead.vehicleId]);
    expect(text).toContain('2021 Toyota Camry SE');
    expect(text).toContain(v!.stock_number);
    expect(text).toContain(v!.vin);
    expect(text).toContain(`Lead ref: ${lead.leadId}`);
    expect(text).toMatch(/Marker: \S+/);
    expect(text).not.toContain('Is this still available?');
    const note = (await h.ops(link.link_id, 'CONTACT_NOTE'))[0]!;
    expect(note.state).toBe('CONFIRMED');
    expect(text).toContain(note.marker!);
  });

  it('local identity: a second lead with the same phone is linked to our contact with no GHL contact call', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    const a = await h.lead(d);
    await h.sync(a, { phoneE164: phone });
    await h.drain(h.runner());
    const first = (await contactRow(link.link_id, a.leadId))!;

    const b = await h.lead(d);
    const before = h.fake.requests.length;
    await h.sync(b, { phoneE164: phone });
    await h.drain(h.runner());
    expect(contactEndpoints(before)).toEqual([]);
    expect(await contactRow(link.link_id, b.leadId)).toMatchObject({ ghl_contact_id: first.ghl_contact_id, match_basis: 'LOCAL_IDENTITY' });
    expect(fakeContacts().filter((c) => c['phone'] === phone)).toHaveLength(1);
  });

  it('duplicate found (E-06): a contact staff already have is linked, never created or updated; tags are only added', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    h.fake.location(ALPHA).contacts.set('ctStaffMade0001', {
      id: 'ctStaffMade0001', locationId: ALPHA, firstName: 'Staff', phone, tags: ['vip'], dateAdded: '2026-01-01T00:00:00.000Z', visibleAt: 0, createdMs: 0,
    });
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    await h.sync(lead, { phoneE164: phone });
    await h.drain(h.runner());
    const calls = h.fake.requests.slice(before);
    expect(calls.filter((r) => r.endpoint === 'E-09' || r.endpoint === 'E-10')).toEqual([]);
    expect(await contactRow(link.link_id, lead.leadId)).toMatchObject({ ghl_contact_id: 'ctStaffMade0001', match_basis: 'DUPLICATE_PHONE' });
    // Additive tags through E-11 (spec 5.3 step 5); staff's own tag stays.
    expect(h.fake.location(ALPHA).contacts.get('ctStaffMade0001')!['tags']).toEqual(expect.arrayContaining(['vip', 'meta-lister', 'ml-testmarket']));
    expect((await h.ops(link.link_id, 'CONTACT_TAG'))[0]?.state).toBe('CONFIRMED');
    expect((await syncRow(link.link_id, lead.leadId))?.status).toBe('SYNCED');
  });

  it('400 uniqueness from the create: the existing contact is acknowledged, read back and linked', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const email = `buyer${Date.now()}@synthetic.test`;
    // The duplicate lookup does not see the staff contact yet (lag), so the create is sent and answers 400.
    h.fake.duplicateLagMs = 60_000;
    h.fake.location(ALPHA).contacts.set('ctStaffMade0002', {
      id: 'ctStaffMade0002', locationId: ALPHA, email, tags: [], dateAdded: new Date().toISOString(), visibleAt: Date.now() + 60_000, createdMs: Date.now(),
    });
    const lead = await h.lead(d);
    await h.sync(lead, { email });
    await h.drain(h.runner());
    const op = (await h.ops(link.link_id, 'CONTACT_CREATE'))[0]!;
    expect(op).toMatchObject({ state: 'CONFIRMED', external_id: 'ctStaffMade0002', http_status: 400 });
    expect(op.result).toMatchObject({ match_basis: 'DUPLICATE_EMAIL' });
    expect(h.fake.writes({ endpoint: 'E-09' }).filter((w) => w.objectId === 'ctStaffMade0002')).toHaveLength(0);
    expect(await contactRow(link.link_id, lead.leadId)).toMatchObject({ ghl_contact_id: 'ctStaffMade0002', match_basis: 'DUPLICATE_EMAIL' });
    expect(fakeContacts().filter((c) => c['email'] === email)).toHaveLength(1);
  });
});

describe('T-G11 a create applied and then dropped is resolved by our marker, never re-sent', () => {
  it('reset-after-apply -> UNKNOWN -> found by marker after the search lag -> CONFIRMED, exactly one create', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    const phone = h.phone();
    h.fake.searchLagMs = 400;
    h.fake.duplicateLagMs = 400;
    h.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-09' });
    await h.sync(lead, { phoneE164: phone });
    const r = h.runner();
    await r.tick();
    let op = (await h.ops(link.link_id, 'CONTACT_CREATE'))[0]!;
    expect(op.state).toBe('UNKNOWN');
    expect((await syncRow(link.link_id, lead.leadId))?.status).toBe('UNKNOWN');
    // While the lag hides it, reconciliation reads and finds nothing; it never sends again.
    for (let i = 0; i < 3; i++) {
      await new Promise((res) => setTimeout(res, 5));
      await r.tick();
    }
    op = (await h.ops(link.link_id, 'CONTACT_CREATE'))[0]!;
    expect(op.state).toBe('UNKNOWN');
    expect(h.fake.writes({ endpoint: 'E-09' }).filter((w) => w.objectId === fakeContacts().find((c) => c['phone'] === phone)?.['id'])).toHaveLength(1);
    await new Promise((res) => setTimeout(res, 450));
    await h.drain(r);
    op = (await h.ops(link.link_id, 'CONTACT_CREATE'))[0]!;
    expect(op).toMatchObject({ state: 'CONFIRMED', attempt_no: 1 });
    expect(op.result).toMatchObject({ match_basis: 'MARKER', confirmed_by: 'reconciliation' });
    expect(fakeContacts().filter((c) => c['phone'] === phone)).toHaveLength(1);
    expect(h.fake.writes({ endpoint: 'E-09' }).filter((w) => w.objectId === op.external_id)).toHaveLength(1);
    expect((await syncRow(link.link_id, lead.leadId))?.status).toBe('SYNCED');
    // The UNKNOWN exception was opened and is resolved by the read.
    const items = await h.attention(link.link_id, 'GHL_OP_UNKNOWN');
    expect(items.length).toBe(1);
    expect(items[0]!.resolved_at).not.toBeNull();
  });
});

describe('T-G12 the lookup fence', () => {
  it('two leads with one phone, two racing runners, the duplicate lookup lagging: exactly one create', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    h.fake.duplicateLagMs = 60_000;
    h.fake.searchLagMs = 60_000;
    const a = await h.lead(d);
    const b = await h.lead(d);
    await Promise.all([h.sync(a, { phoneE164: phone }), h.sync(b, { phoneE164: phone })]);
    const before = h.fake.requests.length;
    const r1 = h.runner({ executorId: 'runner-one', timing: { settleMs: 5_000 } });
    const r2 = h.runner({ executorId: 'runner-two', timing: { settleMs: 5_000 } });
    for (let i = 0; i < 20; i++) {
      await Promise.all([r1.tick(), r2.tick()]);
      await new Promise((res) => setTimeout(res, 3));
    }
    expect(h.fake.requests.slice(before).filter((r) => r.endpoint === 'E-09')).toHaveLength(1);
    expect(fakeContacts().filter((c) => c['phone'] === phone)).toHaveLength(1);
    const ca = await contactRow(link.link_id, a.leadId);
    const cb = await contactRow(link.link_id, b.leadId);
    expect(ca?.ghl_contact_id).toBeDefined();
    expect(cb?.ghl_contact_id).toBe(ca?.ghl_contact_id);
  });

  it('a lead behind an UNKNOWN create waits with FENCE_WAIT and is listed on that exception', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    h.fake.duplicateLagMs = 60_000;
    h.fake.searchLagMs = 60_000;
    h.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-09' });
    const a = await h.lead(d);
    await h.sync(a, { phoneE164: phone });
    const r = h.runner();
    await r.tick();
    const unknown = (await h.ops(link.link_id, 'CONTACT_CREATE'))[0]!;
    expect(unknown.state).toBe('UNKNOWN');

    const b = await h.lead(d);
    await h.sync(b, { phoneE164: phone });
    for (let i = 0; i < 4; i++) {
      await new Promise((res) => setTimeout(res, 3));
      await r.tick();
    }
    const opB = (await h.ops(link.link_id, 'CONTACT_CREATE')).find((o) => o.lead_id === b.leadId)!;
    expect(opB).toMatchObject({ state: 'PREPARED', attempt_no: 0 });
    expect(opB.failure_reason).toBe(`FENCE_WAIT:${unknown.ghl_op_id}`);
    expect(await syncRow(link.link_id, b.leadId)).toMatchObject({ status: 'QUEUED', last_error_code: 'FENCE_WAIT' });
    const item = (await h.attention(link.link_id, 'GHL_OP_UNKNOWN')).find((x) => x.ghl_op_id === unknown.ghl_op_id)!;
    expect(item.resolved_at).toBeNull();
    expect(item.details['waiting_leads']).toEqual([b.leadId]);
    // Only one create was ever sent for the phone.
    expect(h.fake.writes({ endpoint: 'E-09' }).filter((w) => fakeContacts().find((c) => c['id'] === w.objectId)?.['phone'] === phone)).toHaveLength(1);

    // Once the lag passes, the read confirms A and B is linked to the same contact without a second create.
    h.fake.duplicateLagMs = 0;
    h.fake.searchLagMs = 0;
    for (const c of fakeContacts()) c['visibleAt'] = 0;
    await h.drain(r);
    const ca = await contactRow(link.link_id, a.leadId);
    expect(ca?.match_basis).toBe('MARKER');
    expect((await contactRow(link.link_id, b.leadId))?.ghl_contact_id).toBe(ca?.ghl_contact_id);
    expect(fakeContacts().filter((c) => c['phone'] === phone)).toHaveLength(1);
  });
});

describe('contact identity rules', () => {
  it('the same name with different phones gives two contacts; the name is never a match', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const a = await h.lead(d);
    const b = await h.lead(d);
    await h.sync(a, { displayName: 'Alex Same', phoneE164: h.phone() });
    await h.sync(b, { displayName: 'Alex Same', phoneE164: h.phone() });
    await h.drain(h.runner());
    const ca = await contactRow(link.link_id, a.leadId);
    const cb = await contactRow(link.link_id, b.leadId);
    expect(ca?.match_basis).toBe('CREATED');
    expect(cb?.match_basis).toBe('CREATED');
    expect(ca?.ghl_contact_id).not.toBe(cb?.ghl_contact_id);
  });

  it('the same phone gives one contact', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const phone = h.phone();
    const a = await h.lead(d);
    const b = await h.lead(d);
    await h.sync(a, { displayName: 'Pat One', phoneE164: phone });
    await h.sync(b, { displayName: 'Chris Two', phoneE164: phone });
    await h.drain(h.runner());
    expect((await contactRow(link.link_id, a.leadId))?.ghl_contact_id).toBe((await contactRow(link.link_id, b.leadId))?.ghl_contact_id);
    expect(fakeContacts().filter((c) => c['phone'] === phone)).toHaveLength(1);
  });

  it('a name alone is not enough: NEEDS_CONTACT_INFO and nothing is sent (no phone or email is invented)', async () => {
    const d = await h.dealer();
    const link = await h.link(d);
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    expect(await h.sync(lead, { displayName: 'Only A Name' })).toMatchObject({ status: 'NEEDS_CONTACT_INFO' });
    // No facts at all: the same answer (the buyer handle is not a phone or an email).
    expect(await h.sync(await h.lead(d))).toMatchObject({ status: 'NEEDS_CONTACT_INFO' });
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    expect(await h.ops(link.link_id)).toEqual([]);
    expect(await syncRow(link.link_id, lead.leadId)).toMatchObject({ status: 'NEEDS_CONTACT_INFO' });
  });

  it('a link without the lead-ref custom field: NEEDS_CONFIGURATION and nothing is sent', async () => {
    const d = await h.dealer();
    const link = await h.link(d, { config: { pipeline_id: 'pipeAlphaSales', stage_new_lead_id: 'stgAlphaNew', stage_engaged_id: 'stgAlphaEngaged', stage_appointment_booked_id: 'stgAlphaBooked', stage_appointment_completed_id: 'stgAlphaDone', calendar_id: 'calAlphaSales' } });
    const lead = await h.lead(d);
    const before = h.fake.requests.length;
    const result = await h.sync(lead, { phoneE164: h.phone() });
    expect(result).toMatchObject({ status: 'NEEDS_CONFIGURATION' });
    expect(result.status === 'NEEDS_CONFIGURATION' && result.missing).toContain('lead_ref_custom_field_id');
    await h.drain(h.runner());
    expect(h.fake.requests.length).toBe(before);
    expect(await h.ops(link.link_id)).toEqual([]);
  });
});
