// SIMULATED, testmarket only (task ghl-13-assistant-booking-chain): the scoped conversation principal of the in-cloud
// assistant runtime against the localhost fake GHL and seeded PGlite data. The principal is bound to one tenant, one
// dealership and one conversation; it reaches nothing else (NOT_FOUND) and no call outside the facade (NOT_ALLOWED).
// The chain: inbox thread -> lead -> GHL contact (the lead reference field) -> opportunity (vehicle) -> free slots ->
// a booking only with the buyer's agreeing message -> read back -> opportunity moved to Appointment Booked. One
// appointment across a retry, a restart and an unknown answer. Real-customer writes stay off (D31).
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ASSISTANT_CONTRACT_VERSION } from '../src/cloud/assistant/contracts.js';
import { CONVERSATION_CALLS, openConversationPrincipal, type ConversationPrincipal, type ConversationPrincipalOptions } from '../src/cloud/assistant/principal.js';
import type { Cloud } from '../src/cloud/context.js';
import type { GhlSlot } from '../src/cloud/ghl/contracts.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { setSalespersonRoute, setSalespersonRouteEnabled } from '../src/cloud/ghl/routes.js';
import { GhlRunner } from '../src/cloud/ghl/runner.js';
import { newId } from '../src/shared/ids.js';
import { ALPHA, FAST_TIMING, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';

const V = ASSISTANT_CONTRACT_VERSION;
const CHI = 'America/Chicago';

let h: CrmHarness;
let bodies: { endpoint: string; body: unknown }[] = [];
beforeAll(async () => {
  h = await openCrmHarness();
  // Records every request body the cloud builds (the fake keeps only some fields).
  const client = h.t.cloud.ghl!.client;
  const call = client.call.bind(client);
  client.call = async (id, input, ctx, options) => {
    bodies.push({ endpoint: id, body: input.body });
    return call(id, input, ctx, options);
  };
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  bodies = [];
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  if (h) expect(h.fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  await h?.close();
});

let seq = 0;
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);
const count = async (sql: string, params: unknown[] = []) => Number((await h.db.one<{ n: number }>(sql, params))!.n);
const since = (from: number, endpoint?: string) => h.fake.requests.slice(from).filter((r) => endpoint === undefined || r.endpoint === endpoint);
const eventsOn = (cal: string) => h.fake.eventsOf(ALPHA).filter((e) => e['calendarId'] === cal);
const binding = (l: Lead) => ({ tenantId: l.tenantId, dealershipId: l.dealershipId, accountId: l.accountId, externalThreadId: l.threadId });

async function open(l: Lead, opts: ConversationPrincipalOptions = {}, cloud: Cloud = h.t.cloud): Promise<ConversationPrincipal> {
  const r = await openConversationPrincipal(cloud, binding(l), { runner: h.runner(), ...opts });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.principal;
}

/** A dealership with a sandbox ALPHA link, a link calendar and booking rules, and one testmarket lead. */
async function bookable(): Promise<{ d: Dealer; link: LinkRow; lead: Lead; cal: string }> {
  const d = await h.dealer();
  const created = await h.link(d, { loc: ALPHA });
  const cal = `calPrin${String(++seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Principal ${seq}` });
  await h.db.query(`UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1`, [
    created.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
  const lead = await h.lead(d);
  return { d, link, lead, cal };
}

/** The lead's contact and opportunity in GHL, made through the principal from a buyer message with a phone number. */
async function synced(p: ConversationPrincipal, lead: Lead): Promise<{ contactId: string; opportunityId: string }> {
  const phone = h.phone();
  const msg = await h.message(lead, 'IN', `You can text me at ${phone}`, '2026-11-13T10:05:00Z');
  const r = await p.requestContactSync({ contractVersion: V, requestId: `sync-${++seq}`, contact: { displayName: 'Jamie Buyer', phoneE164: phone, messageId: msg } });
  expect(codeOf(r)).toBe('OK');
  await h.drain(h.runner());
  const s = await p.contactSyncStatus({ contractVersion: V });
  if (!s.ok || s.sync.status !== 'SYNCED') throw new Error(JSON.stringify(s));
  return { contactId: s.sync.contactId, opportunityId: s.sync.opportunityId! };
}

async function slotsOf(p: ConversationPrincipal): Promise<GhlSlot[]> {
  const a = await p.availability({ contractVersion: V });
  if (!a.ok) throw new Error(JSON.stringify(a));
  expect(a.slots.length).toBeGreaterThan(3);
  return a.slots;
}

const agree = (lead: Lead, slot: GhlSlot) => h.message(lead, 'IN', `Yes, ${slot.display} works for me`, '2026-11-13T10:10:00Z');

// ---- the scope ----

describe('the conversation principal is bound to one conversation', () => {
  it('opens only on a thread of its own dealership and tenant; anything else is NOT_FOUND', async () => {
    const { d, lead } = await bookable();
    const other = await h.dealer();
    const otherLead = await h.lead(other);
    const stranger = await h.tenant();

    const p = await open(lead);
    expect(p.scope).toEqual({ ...binding(lead), leadId: lead.leadId });
    expect(p.auditActor).toBe(`assistant:ai:conv:${lead.leadId}`);

    const wrongThread = await openConversationPrincipal(h.t.cloud, { ...binding(lead), externalThreadId: otherLead.threadId });
    expect(codeOf(wrongThread)).toBe('NOT_FOUND');
    const wrongAccount = await openConversationPrincipal(h.t.cloud, { ...binding(lead), accountId: otherLead.accountId });
    expect(codeOf(wrongAccount)).toBe('NOT_FOUND');
    const wrongTenant = await openConversationPrincipal(h.t.cloud, { ...binding(lead), tenantId: stranger.tenantId });
    expect(codeOf(wrongTenant)).toBe('NOT_FOUND');
    const otherDealer = await openConversationPrincipal(h.t.cloud, { ...binding(otherLead), dealershipId: d.dealershipId });
    expect(codeOf(otherDealer)).toBe('NOT_FOUND');
    expect(codeOf(await openConversationPrincipal(h.t.cloud, { ...binding(lead), externalThreadId: '' }))).toBe('INVALID_INPUT');
  });

  it("answers NOT_FOUND for another lead, dealership, vehicle or booking, and sends nothing", async () => {
    const { d, lead } = await bookable();
    const sibling = await h.lead(d);
    const other = await h.dealer();
    const otherLead = await h.lead(other);
    const p = await open(lead);
    const from = h.fake.requests.length;
    const rows = await count('SELECT count(*)::int AS n FROM ghl_operations');

    for (const leadId of [sibling.leadId, otherLead.leadId]) {
      expect(codeOf(await p.lookupLead({ contractVersion: V, leadId }))).toBe('NOT_FOUND');
      expect(codeOf(await p.contactSyncStatus({ contractVersion: V, leadId }))).toBe('NOT_FOUND');
      expect(codeOf(await p.requestContactSync({ contractVersion: V, leadId, requestId: `x-${++seq}` }))).toBe('NOT_FOUND');
      expect(codeOf(await p.requestOpportunityStage({ contractVersion: V, leadId, stage: 'ENGAGED', requestId: `x-${++seq}` }))).toBe('NOT_FOUND');
      expect(codeOf(await p.availability({ contractVersion: V, leadId }))).toBe('NOT_FOUND');
      expect(codeOf(await p.checkSlot({ contractVersion: V, leadId, slotStart: '2026-11-20T10:00:00-06:00' }))).toBe('NOT_FOUND');
      expect(codeOf(await p.book({ contractVersion: V, leadId, slotStart: '2026-11-20T10:00:00-06:00', requestId: `x-${++seq}`, agreement: { messageId: lead.firstMessageId } }))).toBe('NOT_FOUND');
      expect(codeOf(await p.bookingStatus({ contractVersion: V, leadId }))).toBe('NOT_FOUND');
    }
    expect(codeOf(await p.lookupInventory({ contractVersion: V, vehicleId: otherLead.vehicleId! }))).toBe('NOT_FOUND');
    expect(codeOf(await p.cancelBooking({ contractVersion: V, ghlEventId: 'evtNone' }))).toBe('NOT_FOUND');
    expect(since(from)).toEqual([]);
    expect(await count('SELECT count(*)::int AS n FROM ghl_operations')).toBe(rows);
  });

  it('can make only the facade calls: no other name, no cloud, no database', async () => {
    const { lead } = await bookable();
    const p = await open(lead);
    expect(Object.isFrozen(p)).toBe(true);
    expect(Object.keys(p).sort()).toEqual(['auditActor', 'call', 'scope', ...CONVERSATION_CALLS].sort());
    for (const key of ['cloud', 'db', 'service', 'runner', 'ghl']) expect(key in p).toBe(false);
    for (const name of ['rawGhl', 'callForLink', 'constructor', '__proto__', 'toString', 'hasOwnProperty', 'call', 'scope', '']) {
      expect(codeOf(await p.call(name, { contractVersion: V }))).toBe('NOT_ALLOWED');
    }
    // Facade calls by name work and keep their own input checks.
    const viaName = await p.call('lookupLead', { contractVersion: V });
    expect(viaName.ok && 'lead' in viaName && viaName.lead.leadId).toBe(lead.leadId);
    expect(codeOf(await p.call('lookupLead', { contractVersion: 2 }))).toBe('UNSUPPORTED_VERSION');
    expect(codeOf(await p.call('book', { contractVersion: V, slotStart: 'x', requestId: 'r', approvedBy: 'operator' }))).toBe('INVALID_INPUT');
  });
});

// ---- attribution ----

describe('lead identity and vehicle attribution', () => {
  it('thread -> lead -> GHL contact (lead reference field) -> opportunity (vehicle), audited as the principal', async () => {
    const { d, link, lead } = await bookable();
    const vin = (await h.db.one<{ vin: string }>('SELECT vin FROM vehicles WHERE vehicle_id = $1', [lead.vehicleId]))!.vin;
    const listingId = newId('lst');
    await h.db.query(
      `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id, external_url)
       VALUES ($1, $2, $3, $4, $5, 'LIVE', $6, $7)`,
      [listingId, d.tenantId, d.dealershipId, d.accountId, lead.vehicleId, `ext-${listingId}`, `https://testmarket.local/listing/${listingId}`],
    );
    await h.db.query('UPDATE leads SET listing_id = $2 WHERE lead_id = $1', [lead.leadId, listingId]);
    const p = await open(lead);

    const found = await p.lookupLead({ contractVersion: V });
    if (!found.ok) throw new Error(JSON.stringify(found));
    expect(found.lead).toMatchObject({ leadId: lead.leadId, accountId: lead.accountId, externalThreadId: lead.threadId, platform: 'testmarket' });
    expect(found.vehicle).toMatchObject({ vehicleId: lead.vehicleId, vin });
    expect(found.attribution).toMatchObject({ listingId, accountId: lead.accountId, platform: 'testmarket' });

    const { contactId, opportunityId } = await synced(p, lead);
    const contact = h.fake.location(ALPHA).contacts.get(contactId)!;
    expect(contact['customFields']).toEqual([{ id: 'cfAlphaLeadRef', fieldValue: lead.leadId }]);
    const opp = h.fake.location(ALPHA).opportunities.get(opportunityId)!;
    expect(opp).toMatchObject({ contactId, pipelineId: 'pipeAlphaSales', pipelineStageId: 'stgAlphaNew' });
    expect(opp['customFields']).toEqual([{ id: 'cfAlphaVehicle', fieldValue: expect.stringContaining(`VIN ${vin}`) }]);
    const row = await h.db.one<{ ghl_contact_id: string; ghl_opportunity_id: string }>('SELECT ghl_contact_id, ghl_opportunity_id FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [
      lead.leadId,
      link.link_id,
    ]);
    expect(row).toEqual({ ghl_contact_id: contactId, ghl_opportunity_id: opportunityId });

    // ENGAGED through the principal moves the opportunity forward.
    expect(codeOf(await p.requestOpportunityStage({ contractVersion: V, stage: 'ENGAGED', requestId: `eng-${++seq}` }))).toBe('OK');
    await h.drain(h.runner());
    expect(h.fake.location(ALPHA).opportunities.get(opportunityId)!['pipelineStageId']).toBe('stgAlphaEngaged');

    const actors = await h.db.query<{ actor_type: string; actor_id: string }>(
      "SELECT DISTINCT actor_type, actor_id FROM audit_events WHERE target = $1 AND action LIKE 'GHL_LEAD_SYNC%'",
      [lead.leadId],
    );
    expect(actors).toEqual([{ actor_type: 'system', actor_id: p.auditActor }]);
  });
});

// ---- booking ----

describe('booking after the buyer agreed, read back, stage moved', () => {
  it('refuses a booking without an agreement or with a message that is not the buyer agreeing in this thread', async () => {
    const { d, lead } = await bookable();
    const p = await open(lead);
    await synced(p, lead);
    const [slot] = await slotsOf(p);
    const from = h.fake.requests.length;
    const base = { contractVersion: V, slotStart: slot!.start } as const;

    expect(codeOf(await p.book({ ...base, requestId: `bk-${++seq}` }))).toBe('AGREEMENT_REQUIRED');
    const out = await h.message(lead, 'OUT', `Would ${slot!.display} work?`, '2026-11-13T10:09:00Z');
    expect(codeOf(await p.book({ ...base, requestId: `bk-${++seq}`, agreement: { messageId: out } }))).toBe('AGREEMENT_INVALID');
    const sibling = await h.lead(d);
    expect(codeOf(await p.book({ ...base, requestId: `bk-${++seq}`, agreement: { messageId: sibling.firstMessageId } }))).toBe('AGREEMENT_INVALID');
    expect(codeOf(await p.book({ ...base, requestId: `bk-${++seq}`, agreement: { messageId: 'msg_none' } }))).toBe('AGREEMENT_INVALID');
    expect(since(from)).toEqual([]);
    expect(await count('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1', [lead.leadId])).toBe(0);
  });

  it('books the agreed slot once, reads it back by id, moves the opportunity to Appointment Booked', async () => {
    const { lead, cal } = await bookable();
    const p = await open(lead);
    const { contactId, opportunityId } = await synced(p, lead);
    const slots = await slotsOf(p);
    const slot = slots[1]!;
    const check = await p.checkSlot({ contractVersion: V, slotStart: slot.start });
    expect(check.ok && check.status).toBe('AVAILABLE');
    const msg = await agree(lead, slot);

    const from = h.fake.requests.length;
    const r = await p.book({ contractVersion: V, slotStart: slot.start, requestId: 'conv-book-1', agreement: { messageId: msg } });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r).toMatchObject({ status: 'BOOKED', verified: true, simulated: true, slot: { slotId: slot.slotId, start: slot.start } });
    const reqs = since(from);
    const post = reqs.findIndex((x) => x.endpoint === 'E-22');
    expect(reqs.filter((x) => x.endpoint === 'E-22')).toHaveLength(1);
    expect(reqs.findIndex((x, i) => i > post && x.endpoint === 'E-23' && x.path.endsWith(r.ghlEventId))).toBeGreaterThan(post);
    const event = h.fake.location(ALPHA).events.get(r.ghlEventId)!;
    expect(event).toMatchObject({ calendarId: cal, contactId });

    const row = await h.db.one<{ approved_by: string; approval_ref: string; details: Record<string, unknown>; state: string }>(
      'SELECT approved_by, approval_ref, details, state FROM ghl_appointments WHERE appointment_id = $1',
      [r.appointmentId],
    );
    expect(row).toMatchObject({ approved_by: 'ai', approval_ref: `msg:${msg}`, state: 'BOOKED' });
    expect(row!.details['agreement']).toEqual({ message_id: msg, slot_start: new Date(slot.start).toISOString() });
    const requested = await h.db.one<{ actor_id: string }>("SELECT actor_id FROM audit_events WHERE action = 'GHL_APPOINTMENT_REQUESTED' AND target = $1", [r.appointmentId]);
    expect(requested?.actor_id).toBe(p.auditActor);

    // The E-18 stage move (never LIVE-tested; SIMULATED here) runs from the ledger.
    await h.drain(h.runner());
    const move = bodies.filter((b) => b.endpoint === 'E-18').at(-1);
    expect(move?.body).toMatchObject({ pipelineStageId: 'stgAlphaBooked' });
    expect(h.fake.location(ALPHA).opportunities.get(opportunityId)!['pipelineStageId']).toBe('stgAlphaBooked');

    // One agreement is one slot: the same message for another slot is refused before anything is read.
    const again = since(0).length;
    expect(codeOf(await p.book({ contractVersion: V, slotStart: slots[2]!.start, requestId: 'conv-book-2', agreement: { messageId: msg } }))).toBe('AGREEMENT_SLOT_MISMATCH');
    expect(since(again)).toEqual([]);
    // A second booking for the lead while one stands.
    expect(codeOf(await p.book({ contractVersion: V, slotStart: slots[2]!.start, requestId: 'conv-book-3', agreement: { messageId: await agree(lead, slots[2]!) } }))).toBe('ALREADY_BOOKED');

    const status = await p.bookingStatus({ contractVersion: V });
    expect(status.ok && status.bookings.map((b) => [b.appointmentId, b.state])).toEqual([[r.appointmentId, 'BOOKED']]);
    expect(eventsOn(cal)).toHaveLength(1);
  });

  it("another conversation's principal cannot see or cancel this booking", async () => {
    const { d, lead } = await bookable();
    const p = await open(lead);
    await synced(p, lead);
    const [slot] = await slotsOf(p);
    const r = await p.book({ contractVersion: V, slotStart: slot!.start, requestId: `bk-iso-${++seq}`, agreement: { messageId: await agree(lead, slot!) } });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const sibling = await open(await h.lead(d));
    const from = h.fake.requests.length;
    expect(codeOf(await sibling.cancelBooking({ contractVersion: V, ghlEventId: r.ghlEventId }))).toBe('NOT_FOUND');
    const seen = await sibling.bookingStatus({ contractVersion: V, requestId: `bk-iso-${seq}` });
    expect(codeOf(seen)).toBe('NOT_FOUND');
    expect(since(from)).toEqual([]);
    const own = await p.cancelBooking({ contractVersion: V, ghlEventId: r.ghlEventId });
    expect(own).toMatchObject({ ok: true, status: 'CANCELLED', appointmentId: r.appointmentId });
  });
});

describe('one appointment per lead and slot', () => {
  it('a retried book with the same request id returns the first answer and sends nothing', async () => {
    const { lead, cal } = await bookable();
    const p = await open(lead);
    await synced(p, lead);
    const [slot] = await slotsOf(p);
    const req = { contractVersion: V, slotStart: slot!.start, requestId: `bk-retry-${++seq}`, agreement: { messageId: await agree(lead, slot!) } } as const;
    const from = h.fake.requests.length;
    const first = await p.book(req);
    expect(codeOf(first)).toBe('OK');
    const second = await p.book(req);
    expect(second).toEqual(first);
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(cal)).toHaveLength(1);
  });

  it('a timed-out create stays UNKNOWN, is settled by reads only, and a restarted cloud never books again', async () => {
    const { lead, cal } = await bookable();
    const p = await open(lead);
    await synced(p, lead);
    const [slot] = await slotsOf(p);
    const req = { contractVersion: V, slotStart: slot!.start, requestId: `bk-unknown-${++seq}`, agreement: { messageId: await agree(lead, slot!) } } as const;
    // GHL stores the appointment, then the connection drops: the outcome is not known.
    h.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-22', times: 1 });
    const from = h.fake.requests.length;
    expect(codeOf(await p.book(req))).toBe('BOOKING_UNKNOWN');
    expect(eventsOn(cal)).toHaveLength(1);
    // A retry while it is unknown never posts again.
    expect(['BOOKING_UNKNOWN', 'OK']).toContain(codeOf(await p.book(req)));
    expect(since(from, 'E-22')).toHaveLength(1);

    // A restart: a new Cloud on the same database, a new runner and a new principal for the same conversation.
    const cloud2 = h.freshCloud();
    const runner2 = new GhlRunner(cloud2, { sweeps: [], timing: FAST_TIMING });
    const p2 = await open(lead, { runner: runner2 }, cloud2);
    await h.drain(runner2);
    const settled = await p2.book(req);
    if (!settled.ok) throw new Error(JSON.stringify(settled));
    expect(settled.status).toBe('BOOKED');
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(cal)).toHaveLength(1);
    expect(await count("SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1 AND state <> 'CANCELLED'", [lead.leadId])).toBe(1);
  });

  it('a response timeout answers BOOKING_UNKNOWN and the slot stays held: another request id is IN_PROGRESS', async () => {
    const { lead } = await bookable();
    const p = await open(lead);
    await synced(p, lead);
    const slots = await slotsOf(p);
    h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
    const msg = await agree(lead, slots[0]!);
    expect(codeOf(await p.book({ contractVersion: V, slotStart: slots[0]!.start, requestId: `bk-to-${++seq}`, agreement: { messageId: msg } }))).toBe('BOOKING_UNKNOWN');
    const from = h.fake.requests.length;
    expect(codeOf(await p.book({ contractVersion: V, slotStart: slots[0]!.start, requestId: `bk-to-${++seq}`, agreement: { messageId: msg } }))).toBe('IN_PROGRESS');
    expect(since(from, 'E-22')).toHaveLength(0);
    expect(await count('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1', [lead.leadId])).toBe(1);
  });
});

// ---- the per-salesperson calendar (salesperson routes, #362) ----

describe('per-salesperson route (ghl_salesperson_routes)', () => {
  it("books on the conversation account's route calendar and user; disabling the route falls back to the link calendar for a testmarket lead", async () => {
    const { d, link, lead, cal } = await bookable();
    const mapped = `calSales${String(++seq).padStart(3, '0')}`;
    h.fake.addCalendar(ALPHA, { id: mapped, name: `Salesperson ${seq}` });
    const view = await setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, d.accountId, { salesperson_name: 'Sam Seller', calendar_id: mapped, ghl_user_id: 'usrFakeSales01', appointment_minutes: 60 });
    expect(view).toMatchObject({ account_id: d.accountId, calendar_id: mapped, ghl_user_id: 'usrFakeSales01', enabled: true });
    const set = await h.db.one<{ actor_id: string; data: Record<string, unknown> }>("SELECT actor_id, data FROM audit_events WHERE action = 'GHL_SALESPERSON_ROUTE_SET' AND target = $1", [link.link_id]);
    expect(set).toMatchObject({ actor_id: h.t.admin.userId, data: { account_id: d.accountId, before: null, after: { calendar_id: mapped, ghl_user_id: 'usrFakeSales01' } } });

    const p = await open(lead);
    await synced(p, lead);
    const from = h.fake.requests.length;
    const slots = await slotsOf(p);
    expect(since(from, 'E-20').length).toBeGreaterThan(0);
    expect(since(from, 'E-20').every((r) => r.path.includes(mapped))).toBe(true);
    const r = await p.book({ contractVersion: V, slotStart: slots[0]!.start, requestId: `bk-map-${++seq}`, agreement: { messageId: await agree(lead, slots[0]!) } });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(bodies.find((b) => b.endpoint === 'E-22')?.body).toMatchObject({ calendarId: mapped, assignedUserId: 'usrFakeSales01' });
    expect(h.fake.location(ALPHA).events.get(r.ghlEventId)).toMatchObject({ calendarId: mapped, assignedUserId: 'usrFakeSales01' });
    expect(eventsOn(cal)).toHaveLength(0);

    // With the route disabled, a testmarket lead of the account keeps the link calendar.
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, link.link_id, d.accountId, false);
    const second = await open(await h.lead(d));
    const from2 = h.fake.requests.length;
    await slotsOf(second);
    expect(since(from2, 'E-20').length).toBeGreaterThan(0);
    expect(since(from2, 'E-20').every((x) => x.path.includes(cal))).toBe(true);
  });

  it('is an admin change of an account of the same dealership, never across tenants', async () => {
    const own = await h.tenant();
    const d = await h.dealer(undefined, own.tenantId);
    const link = await h.link(d, { loc: ALPHA });
    const other = await h.dealer(undefined, own.tenantId);
    const stranger = await h.tenant();
    const ok = { salesperson_name: 'Sam Seller', calendar_id: 'calX001' };
    await expect(setSalespersonRoute(h.t.cloud, own.operator, link.link_id, d.accountId, ok)).rejects.toMatchObject({ status: 403 });
    await expect(setSalespersonRoute(h.t.cloud, own.admin, link.link_id, other.accountId, ok)).rejects.toMatchObject({ status: 404 });
    await expect(setSalespersonRoute(h.t.cloud, stranger.admin, link.link_id, d.accountId, ok)).rejects.toMatchObject({ status: 404 });
    await expect(setSalespersonRoute(h.t.cloud, own.admin, link.link_id, d.accountId, { ...ok, calendar_id: 'bad id/../x' })).rejects.toMatchObject({ status: 400 });
    await expect(setSalespersonRoute(h.t.cloud, own.admin, link.link_id, d.accountId, { ...ok, ghl_user_id: 'bad id/x' })).rejects.toMatchObject({ status: 400 });
    await expect(setSalespersonRoute(h.t.cloud, own.admin, link.link_id, d.accountId, { ...ok, notify_phone_e164: '555-1234' })).rejects.toMatchObject({ status: 400 });
    expect(await h.db.one('SELECT 1 FROM ghl_salesperson_routes WHERE link_id = $1', [link.link_id])).toBeUndefined();
    const view = await setSalespersonRoute(h.t.cloud, own.admin, link.link_id, d.accountId, ok);
    expect(view).toMatchObject({ calendar_id: 'calX001', ghl_user_id: null, appointment_minutes: 30 });
  });
});

// ---- real-customer writes (D31) ----

describe('real-customer writes stay off (D31)', () => {
  it('with the setting off (the default), a Marketplace conversation gets no GHL write and no row', async () => {
    const { d } = await bookable();
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const p = await open(fb);
    const from = h.fake.requests.length;
    const msg = await h.message(fb, 'IN', 'Saturday at 10 works', '2026-11-13T10:10:00Z');
    expect(codeOf(await p.requestContactSync({ contractVersion: V, requestId: `fb-${++seq}`, contact: { phoneE164: h.phone(), messageId: msg } }))).toBe('REAL_TRAFFIC_DISABLED');
    expect(codeOf(await p.requestOpportunityStage({ contractVersion: V, stage: 'ENGAGED', requestId: `fb-${++seq}` }))).toBe('REAL_TRAFFIC_DISABLED');
    expect(codeOf(await p.book({ contractVersion: V, slotStart: '2026-11-21T10:00:00-06:00', requestId: `fb-${++seq}`, agreement: { messageId: msg } }))).toBe('REAL_TRAFFIC_DISABLED');
    expect(codeOf(await p.cancelBooking({ contractVersion: V, ghlEventId: 'evtNone' }))).toBe('REAL_TRAFFIC_DISABLED');
    // Reads stay allowed and say what they are.
    const seen = await p.lookupLead({ contractVersion: V });
    expect(seen.ok && seen.lead.platform).toBe('facebook_marketplace');
    expect(since(from)).toEqual([]);
    for (const table of ['ghl_lead_sync', 'ghl_operations', 'ghl_appointments']) {
      expect(await count(`SELECT count(*)::int AS n FROM ${table} WHERE ${table === 'ghl_operations' ? 'subject_ref' : 'lead_id'} = $1`, [fb.leadId])).toBe(0);
    }
    const refused = await h.db.query<{ actor_id: string }>("SELECT actor_id FROM audit_events WHERE action = 'ASSISTANT_REAL_TRAFFIC_REFUSED' AND target = $1", [fb.leadId]);
    expect(refused).toHaveLength(4);
    expect(refused.every((a) => a.actor_id === p.auditActor)).toBe(true);
  });

  it('even with the setting on, the GHL platform walls still refuse (this task opens nothing)', async () => {
    const { d } = await bookable();
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const p = await open(fb, { realCustomerWrites: true });
    const from = h.fake.requests.length;
    const msg = await h.message(fb, 'IN', 'Saturday at 10 works', '2026-11-13T10:10:00Z');
    const sync = await p.requestContactSync({ contractVersion: V, requestId: `fb-${++seq}`, contact: { phoneE164: h.phone(), messageId: msg } });
    expect(sync.ok && sync.sync.status).not.toBe('SYNCED');
    const book = await p.book({ contractVersion: V, slotStart: '2026-11-21T10:00:00-06:00', requestId: `fb-${++seq}`, agreement: { messageId: msg } });
    expect(book).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PLATFORM_NOT_TESTMARKET' } });
    expect(since(from)).toEqual([]);
    expect(await count('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1', [fb.leadId])).toBe(0);
  });
});
