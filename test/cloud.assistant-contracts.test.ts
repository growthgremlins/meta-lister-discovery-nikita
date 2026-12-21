// SIMULATED, testmarket only: the assistant service contracts (task ai-1-assistant-contracts) against the localhost
// fake GHL and seeded PGlite data. Each call's happy path, its typed errors, idempotent booking by requestId and
// dealership/tenant isolation: another dealership's lead, vehicle or booking answers NOT_FOUND and writes nothing.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ASSISTANT_CONTRACT_VERSION, type AssistantPrincipal, type AssistantVehicle } from '../src/cloud/assistant/contracts.js';
import { createAssistantService, type AssistantService } from '../src/cloud/assistant/service.js';
import type { GhlSlot } from '../src/cloud/ghl/contracts.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { createVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';

const V = ASSISTANT_CONTRACT_VERSION;
const CHI = 'America/Chicago';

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
  if (h) expect(h.fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  await h?.close();
});

let seq = 0;
const principal = (d: Pick<Dealer, 'tenantId' | 'dealershipId'>, actor: 'ai' | 'operator' = 'ai'): AssistantPrincipal => ({
  tenantId: d.tenantId,
  dealershipId: d.dealershipId,
  actor,
  ref: `conv-test-${++seq}`,
});
const svc = (d: Pick<Dealer, 'tenantId' | 'dealershipId'>, actor: 'ai' | 'operator' = 'ai'): AssistantService =>
  createAssistantService(h.t.cloud, principal(d, actor), { runner: h.runner() });
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);
const count = async (sql: string, params: unknown[] = []) => Number((await h.db.one<{ n: number }>(sql, params))!.n);

async function vehicle(d: Dealer, o: { make?: string; model?: string; year?: number; priceCents?: number; mileage?: number } = {}) {
  const n = ++seq;
  return createVehicle(h.t.cloud, h.t.admin, {
    dealershipId: d.dealershipId,
    vin: `2T1BURHE0KC${String(100000 + n).slice(-6)}`,
    stockNumber: `A${n}`,
    year: o.year ?? 2020,
    make: o.make ?? 'Honda',
    model: o.model ?? 'Civic',
    trim: 'EX',
    mileage: o.mileage ?? 30000,
    priceCents: o.priceCents ?? 1_850_000,
  });
}

async function liveListing(d: Dealer, vehicleId: string, url: string): Promise<string> {
  const listingId = newId('lst');
  await h.db.query(
    `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id, external_url)
     VALUES ($1, $2, $3, $4, $5, 'LIVE', $6, $7)`,
    [listingId, d.tenantId, d.dealershipId, d.accountId, vehicleId, `ext-${listingId}`, url],
  );
  return listingId;
}

/** A dealership with a sandbox ALPHA link, a mapped calendar and booking rules, and one testmarket lead. */
async function bookable(): Promise<{ d: Dealer; link: LinkRow; lead: Lead; cal: string }> {
  const d = await h.dealer();
  const created = await h.link(d, { loc: ALPHA });
  const cal = `calAsst${String(++seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Assistant ${seq}` });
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

// ---- version and input ----

describe('contract version and input', () => {
  it('refuses another contract version and malformed input with typed errors', async () => {
    const d = await h.dealer();
    const lead = await h.lead(d);
    const s = svc(d);
    expect(codeOf(await s.lookupLead({ contractVersion: 2, leadId: lead.leadId } as never))).toBe('UNSUPPORTED_VERSION');
    expect(codeOf(await s.lookupLead({ leadId: lead.leadId } as never))).toBe('UNSUPPORTED_VERSION');
    expect(codeOf(await s.lookupLead({ contractVersion: V, leadId: '' } as never))).toBe('INVALID_INPUT');
    expect(codeOf(await s.lookupLead({ contractVersion: V, leadId: lead.leadId, tenantId: 'other' } as never))).toBe('INVALID_INPUT');
    expect(codeOf(await s.lookupInventory({ contractVersion: V, filter: { yearMin: 'old' } } as never))).toBe('INVALID_INPUT');
  });

  it('refuses an invalid principal at construction', () => {
    expect(() => createAssistantService(h.t.cloud, { tenantId: 't', dealershipId: 'd', actor: 'robot', ref: 'x' } as never)).toThrow();
    expect(() => createAssistantService(h.t.cloud, { tenantId: 't', dealershipId: 'd', actor: 'ai', ref: '' })).toThrow();
  });

  it('answers NOT_FOUND for a principal whose dealership is not in its tenant', async () => {
    const d = await h.dealer();
    const other = await h.tenant();
    const lead = await h.lead(d);
    const s = svc({ tenantId: other.tenantId, dealershipId: d.dealershipId });
    expect(codeOf(await s.lookupLead({ contractVersion: V, leadId: lead.leadId }))).toBe('NOT_FOUND');
    expect(codeOf(await s.lookupInventory({ contractVersion: V }))).toBe('NOT_FOUND');
    expect(codeOf(await s.bookingStatus({ contractVersion: V }))).toBe('NOT_FOUND');
  });
});

// ---- lead lookup ----

describe('lead lookup', () => {
  it('finds a lead by id and by conversation thread, with its vehicle, attribution and GHL sync state', async () => {
    const d = await h.dealer();
    const lead = await h.lead(d);
    const listingId = await liveListing(d, lead.vehicleId!, 'https://testmarket.local/listing/abc');
    await h.db.query('UPDATE leads SET listing_id = $2 WHERE lead_id = $1', [lead.leadId, listingId]);
    const s = svc(d);

    const byId = await s.lookupLead({ contractVersion: V, leadId: lead.leadId });
    if (!byId.ok) throw new Error(JSON.stringify(byId));
    expect(byId.contractVersion).toBe(1);
    expect(byId.lead).toMatchObject({ leadId: lead.leadId, status: 'NEW', accountId: d.accountId, platform: 'testmarket', externalThreadId: lead.threadId });
    expect(byId.vehicle).toMatchObject({ vehicleId: lead.vehicleId, make: 'Toyota', model: 'Camry', year: 2021, priceCents: 2_399_500, mileage: 42115, status: 'IN_STOCK' });
    expect(byId.vehicle!.listingUrl).toBe('https://testmarket.local/listing/abc');
    expect(byId.attribution).toMatchObject({ listingId, listingUrl: 'https://testmarket.local/listing/abc', accountId: d.accountId, platform: 'testmarket' });
    expect(byId.crm).toMatchObject({ status: 'NEEDS_CONFIGURATION' }); // no GHL link for this dealership
    expect(byId.contact).toEqual({ hasPhone: false, hasEmail: false });

    const byThread = await s.lookupLead({ contractVersion: V, conversation: { accountId: d.accountId, externalThreadId: lead.threadId } });
    expect(byThread).toEqual(byId);
  });

  it('reports the GHL sync state once the lead is synced, without its raw contact facts', async () => {
    const { d, lead } = await bookable();
    await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: h.phone() });
    await h.drain(h.runner());
    const r = await svc(d).lookupLead({ contractVersion: V, leadId: lead.leadId });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.crm).toMatchObject({ status: 'SYNCED' });
    expect(r.contact).toEqual({ hasPhone: true, hasEmail: false });
    expect(JSON.stringify(r)).not.toContain('+1555');
  });

  it("answers NOT_FOUND for another dealership's or another tenant's lead, by id and by thread", async () => {
    const a = await h.dealer();
    const b = await h.dealer();
    const other = await h.tenant();
    const c = await h.dealer(undefined, other.tenantId);
    const leadB = await h.lead(b);
    const leadC = await h.lead(c);
    const s = svc(a);
    expect(codeOf(await s.lookupLead({ contractVersion: V, leadId: leadB.leadId }))).toBe('NOT_FOUND');
    expect(codeOf(await s.lookupLead({ contractVersion: V, leadId: leadC.leadId }))).toBe('NOT_FOUND');
    expect(codeOf(await s.lookupLead({ contractVersion: V, conversation: { accountId: b.accountId, externalThreadId: leadB.threadId } }))).toBe('NOT_FOUND');
    expect(codeOf(await s.lookupLead({ contractVersion: V, leadId: 'lead_missing' }))).toBe('NOT_FOUND');
    // The owner still sees it.
    expect(codeOf(await svc(b).lookupLead({ contractVersion: V, leadId: leadB.leadId }))).toBe('OK');
  });
});

// ---- inventory lookup ----

describe('inventory lookup', () => {
  it('a vehicle stored without a mileage has mileage null, never 0, and does not match a mileage limit', async () => {
    const a = await h.dealer();
    const used = await vehicle(a, { make: 'Honda', model: 'Civic', mileage: 20000 });
    const brandNew = await vehicle(a, { make: 'Honda', model: 'Prologue', year: 2026 });
    await h.db.query("UPDATE vehicles SET mileage = NULL, condition = 'NEW' WHERE vehicle_id = $1", [brandNew['vehicle_id']]);
    const s = svc(a);
    const all = await s.lookupInventory({ contractVersion: V });
    if (!all.ok) throw new Error(JSON.stringify(all));
    expect(all.vehicles.find((v) => v.vehicleId === brandNew['vehicle_id'])).toMatchObject({ model: 'Prologue', mileage: null });
    expect(all.vehicles.find((v) => v.vehicleId === used['vehicle_id'])).toMatchObject({ mileage: 20000 });
    // "Under 40,000 miles" is a claim about a mileage; a vehicle with none on file is not offered as matching it.
    const limited = await s.lookupInventory({ contractVersion: V, filter: { maxMileage: 40000 } });
    expect(limited.ok && limited.vehicles.map((v) => v.model)).toEqual(['Civic']);
  });

  it("lists only the dealership's in-stock vehicles, with price, mileage, specs and listing URL, filtered", async () => {
    const a = await h.dealer();
    const b = await h.dealer();
    const civic = await vehicle(a, { make: 'Honda', model: 'Civic', year: 2019, priceCents: 1_500_000, mileage: 60000 });
    const accord = await vehicle(a, { make: 'Honda', model: 'Accord', year: 2022, priceCents: 2_800_000, mileage: 12000 });
    const f150 = await vehicle(a, { make: 'Ford', model: 'F-150', year: 2021, priceCents: 3_500_000 });
    const sold = await vehicle(a, { make: 'Honda', model: 'Fit' });
    await h.db.query("UPDATE vehicles SET status = 'SOLD' WHERE vehicle_id = $1", [sold['vehicle_id']]);
    await vehicle(b, { make: 'Honda', model: 'Pilot' });
    await liveListing(a, accord['vehicle_id'] as string, 'https://testmarket.local/listing/accord');
    const s = svc(a);

    const all = await s.lookupInventory({ contractVersion: V });
    if (!all.ok) throw new Error(JSON.stringify(all));
    expect(all.vehicles.map((v) => v.vehicleId).sort()).toEqual([civic['vehicle_id'], accord['vehicle_id'], f150['vehicle_id']].sort());
    expect(all.truncated).toBe(false);
    const acc = all.vehicles.find((v) => v.vehicleId === accord['vehicle_id']) as AssistantVehicle;
    expect(acc).toMatchObject({ make: 'Honda', model: 'Accord', year: 2022, trim: 'EX', priceCents: 2_800_000, mileage: 12000, status: 'IN_STOCK', title: '2022 Honda Accord EX' });
    expect(acc.vin).toMatch(/^[A-HJ-NPR-Z0-9]{17}$/);
    expect(acc.listingUrl).toBe('https://testmarket.local/listing/accord');
    expect(all.vehicles.find((v) => v.vehicleId === civic['vehicle_id'])!.listingUrl).toBeNull();

    const hondas = await s.lookupInventory({ contractVersion: V, filter: { make: 'honda' } });
    expect(hondas.ok && hondas.vehicles.map((v) => v.model).sort()).toEqual(['Accord', 'Civic']);
    const cheap = await s.lookupInventory({ contractVersion: V, filter: { maxPriceCents: 2_000_000 } });
    expect(cheap.ok && cheap.vehicles.map((v) => v.model)).toEqual(['Civic']);
    const recent = await s.lookupInventory({ contractVersion: V, filter: { yearMin: 2021, maxMileage: 40000 } });
    expect(recent.ok && recent.vehicles.map((v) => v.model).sort()).toEqual(['Accord', 'F-150']);
    const one = await s.lookupInventory({ contractVersion: V, limit: 1 });
    expect(one.ok && one.vehicles.length).toBe(1);
    expect(one.ok && one.truncated).toBe(true);

    // By id: its own vehicle (even a sold one, with its status); another dealership's is NOT_FOUND.
    const byId = await s.lookupInventory({ contractVersion: V, vehicleId: sold['vehicle_id'] as string });
    expect(byId.ok && byId.vehicles[0]!.status).toBe('SOLD');
  });

  it("answers NOT_FOUND for another dealership's vehicle", async () => {
    const a = await h.dealer();
    const b = await h.dealer();
    const vb = await vehicle(b);
    expect(codeOf(await svc(a).lookupInventory({ contractVersion: V, vehicleId: vb['vehicle_id'] as string }))).toBe('NOT_FOUND');
    expect(codeOf(await svc(b).lookupInventory({ contractVersion: V, vehicleId: vb['vehicle_id'] as string }))).toBe('OK');
  });
});

// ---- CRM contact sync ----

describe('CRM contact sync', () => {
  it('reads the sync status and requests the sync through the ghl-2 boundary, idempotent by requestId', async () => {
    const { d, link, lead } = await bookable();
    const s = svc(d);
    const before = await s.contactSyncStatus({ contractVersion: V, leadId: lead.leadId });
    expect(before.ok && before.sync.status).toBe('NOT_REQUESTED');

    const msgId = await h.message(lead, 'IN', 'call me', '2026-11-13T11:00:00Z');
    const req = { contractVersion: V, leadId: lead.leadId, requestId: 'ai-sync-1', contact: { displayName: 'Jamie', phoneE164: h.phone(), messageId: msgId } } as const;
    const first = await s.requestContactSync(req);
    expect(first.ok && first.sync.status).toBe('QUEUED');
    const again = await s.requestContactSync(req);
    expect(again).toEqual(first);
    await h.drain(h.runner());
    const after = await s.contactSyncStatus({ contractVersion: V, leadId: lead.leadId });
    expect(after.ok && after.sync.status).toBe('SYNCED');
    expect(await count('SELECT count(*)::int AS n FROM ghl_operations WHERE link_id = $1 AND kind = $2', [link.link_id, 'CONTACT_CREATE'])).toBe(1);
    const audits = await h.db.query<{ actor_type: string; actor_id: string }>("SELECT actor_type, actor_id FROM audit_events WHERE action = 'GHL_LEAD_SYNC_REQUESTED' AND target = $1", [lead.leadId]);
    expect(audits[0]).toMatchObject({ actor_type: 'system' });
    expect(audits[0]!.actor_id).toMatch(/^assistant:ai:conv-test-/);
  });

  it('refuses a contact fact whose message is not a buyer message of the lead, and a lead with no contact', async () => {
    const { d, lead } = await bookable();
    const s = svc(d);
    expect(codeOf(await s.requestContactSync({ contractVersion: V, leadId: lead.leadId, requestId: 'ai-sync-x', contact: { phoneE164: h.phone(), messageId: 'msg_nope' } }))).toBe('INVALID_INPUT');
    const none = await s.requestContactSync({ contractVersion: V, leadId: lead.leadId, requestId: 'ai-sync-y' });
    expect(none.ok && none.sync.status).toBe('NEEDS_CONTACT_INFO');
  });

  it('keeps the platform wall: a Marketplace lead is refused and nothing is written', async () => {
    const { d } = await bookable();
    const fb = await h.lead(d, { platform: 'facebook_marketplace' });
    const r = await svc(d).requestContactSync({ contractVersion: V, leadId: fb.leadId, requestId: 'ai-sync-fb' });
    expect(r.ok && r.sync.status).toBe('REFUSED_ENVIRONMENT');
    expect(await count('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1', [fb.leadId])).toBe(0);
  });

  it("answers NOT_FOUND for another dealership's lead and writes nothing", async () => {
    const { lead } = await bookable();
    const other = await h.dealer();
    const s = svc(other);
    expect(codeOf(await s.contactSyncStatus({ contractVersion: V, leadId: lead.leadId }))).toBe('NOT_FOUND');
    expect(codeOf(await s.requestContactSync({ contractVersion: V, leadId: lead.leadId, requestId: 'ai-sync-iso' }))).toBe('NOT_FOUND');
    expect(await count('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1', [lead.leadId])).toBe(0);
  });
});

// ---- opportunity stage ----

describe('opportunity stage update', () => {
  it('accepts ENGAGED only (the transition the GHL integration supports on request)', async () => {
    const { d, lead } = await bookable();
    await h.sync(lead, { phoneE164: h.phone() });
    await h.drain(h.runner());
    const s = svc(d);
    const r = await s.requestOpportunityStage({ contractVersion: V, leadId: lead.leadId, stage: 'ENGAGED', requestId: 'ai-stage-1' });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.stage).toBe('ENGAGED');
    const row = await h.db.one<{ details: Record<string, unknown> }>('SELECT details FROM ghl_lead_sync WHERE lead_id = $1', [lead.leadId]);
    expect(row!.details['reached_stage']).toBe('ENGAGED');

    for (const stage of ['NEW_LEAD', 'APPOINTMENT_BOOKED', 'APPOINTMENT_COMPLETED'] as const) {
      expect(codeOf(await s.requestOpportunityStage({ contractVersion: V, leadId: lead.leadId, stage, requestId: `ai-stage-${stage}` }))).toBe('STAGE_NOT_SUPPORTED');
    }
    expect(codeOf(await s.requestOpportunityStage({ contractVersion: V, leadId: lead.leadId, stage: 'WON', requestId: 'ai-stage-won' } as never))).toBe('INVALID_INPUT');
    const still = await h.db.one<{ details: Record<string, unknown> }>('SELECT details FROM ghl_lead_sync WHERE lead_id = $1', [lead.leadId]);
    expect(still!.details['reached_stage']).toBe('ENGAGED');
  });

  it("answers NOT_FOUND for another dealership's lead", async () => {
    const { lead } = await bookable();
    const other = await h.dealer();
    expect(codeOf(await svc(other).requestOpportunityStage({ contractVersion: V, leadId: lead.leadId, stage: 'ENGAGED', requestId: 'ai-stage-iso' }))).toBe('NOT_FOUND');
    expect(await count('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1', [lead.leadId])).toBe(0);
  });
});

// ---- availability and booking ----

describe('availability, slot check, booking, status and cancellation (ghl-3 types)', () => {
  it('books once per requestId, reports status and cancels', async () => {
    const { d, link, lead } = await bookable();
    await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: h.phone() });
    await h.drain(h.runner());
    const p = principal(d);
    const s = createAssistantService(h.t.cloud, p, { runner: h.runner() });

    const avail = await s.availability({ contractVersion: V, leadId: lead.leadId });
    if (!avail.ok) throw new Error(JSON.stringify(avail));
    expect(avail.timezone).toBe(CHI);
    expect(avail.slots.length).toBeGreaterThan(1);
    const slot = avail.slots[1] as GhlSlot;

    const check = await s.checkSlot({ contractVersion: V, slotStart: slot.start });
    expect(check.ok && check.status).toBe('AVAILABLE');
    const bad = await s.checkSlot({ contractVersion: V, slotStart: '2026-11-20T10:00:00' });
    expect(codeOf(bad)).toBe('SLOT_NOT_AVAILABLE');

    const creates = () => h.fake.requests.filter((r) => r.endpoint === 'E-22').length;
    const before = creates();
    const first = await s.book({ contractVersion: V, leadId: lead.leadId, slotStart: slot.start, requestId: 'ai-book-1' });
    if (!first.ok) throw new Error(JSON.stringify(first));
    expect(first.status).toBe('BOOKED');
    expect(first.simulated).toBe(true);
    expect(creates()).toBe(before + 1);
    const appt = await h.db.one<{ approved_by: string; approval_ref: string }>('SELECT approved_by, approval_ref FROM ghl_appointments WHERE appointment_id = $1', [first.appointmentId]);
    expect(appt).toEqual({ approved_by: 'ai', approval_ref: p.ref });

    // Idempotent by requestId: the same answer, no second create.
    const replay = await s.book({ contractVersion: V, leadId: lead.leadId, slotStart: slot.start, requestId: 'ai-book-1' });
    expect(replay).toEqual(first);
    expect(creates()).toBe(before + 1);
    // The same requestId for another slot is a reuse, refused.
    expect(codeOf(await s.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[2]!.start, requestId: 'ai-book-1' }))).toBe('REJECTED');
    // A second booking for the lead while one stands.
    expect(codeOf(await s.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[3]!.start, requestId: 'ai-book-2' }))).toBe('ALREADY_BOOKED');

    const status = await s.bookingStatus({ contractVersion: V, requestId: 'ai-book-1' });
    if (!status.ok) throw new Error(JSON.stringify(status));
    expect(status.bookings).toHaveLength(1);
    expect(status.bookings[0]).toMatchObject({ appointmentId: first.appointmentId, state: 'BOOKED', verified: true, ghlEventId: first.ghlEventId });
    const byLead = await s.bookingStatus({ contractVersion: V, leadId: lead.leadId });
    expect(byLead.ok && byLead.bookings.map((b) => b.appointmentId)).toContain(first.appointmentId);

    const cancel = await s.cancelBooking({ contractVersion: V, ghlEventId: first.ghlEventId });
    expect(cancel).toEqual({ contractVersion: 1, ok: true, status: 'CANCELLED', appointmentId: first.appointmentId });
    const gone = await s.cancelBooking({ contractVersion: V, ghlEventId: first.ghlEventId });
    expect(codeOf(gone)).toBe('NOT_FOUND');
    expect(link.link_id).toBeTruthy();
  });

  it('returns the typed ghl-3 errors: no contact, no link, GHL off', async () => {
    const { d, lead } = await bookable();
    const s = svc(d);
    const avail = await s.availability({ contractVersion: V });
    if (!avail.ok) throw new Error(JSON.stringify(avail));
    expect(codeOf(await s.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[0]!.start, requestId: 'ai-book-nc' }))).toBe('NEEDS_CONTACT_INFO');

    const bare = await h.dealer();
    const bareLead = await h.lead(bare);
    expect(codeOf(await svc(bare).availability({ contractVersion: V, leadId: bareLead.leadId }))).toBe('NOT_CONFIGURED');

    const off = createAssistantService({ db: h.db, config: h.t.cloud.config }, principal(d));
    expect(codeOf(await off.availability({ contractVersion: V }))).toBe('DISABLED');
    expect(codeOf(await off.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[0]!.start, requestId: 'ai-book-off' }))).toBe('DISABLED');
    expect(codeOf(await off.cancelBooking({ contractVersion: V, ghlEventId: 'evtNone' }))).toBe('NOT_FOUND');
  });

  it("answers NOT_FOUND for another dealership's lead and booking, and sends nothing", async () => {
    const { d, lead } = await bookable();
    await h.sync(lead, { phoneE164: h.phone() });
    await h.drain(h.runner());
    const own = svc(d);
    const avail = await own.availability({ contractVersion: V, leadId: lead.leadId });
    if (!avail.ok) throw new Error(JSON.stringify(avail));
    const booked = await own.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[0]!.start, requestId: 'ai-book-iso' });
    if (!booked.ok) throw new Error(JSON.stringify(booked));

    const intruder = svc(await h.dealer());
    const from = h.fake.requests.length;
    expect(codeOf(await intruder.availability({ contractVersion: V, leadId: lead.leadId }))).toBe('NOT_FOUND');
    expect(codeOf(await intruder.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[1]!.start, requestId: 'ai-book-iso-2' }))).toBe('NOT_FOUND');
    expect(codeOf(await intruder.book({ contractVersion: V, leadId: lead.leadId, slotStart: avail.slots[0]!.start, requestId: 'ai-book-iso' }))).toBe('NOT_FOUND');
    expect(codeOf(await intruder.bookingStatus({ contractVersion: V, requestId: 'ai-book-iso' }))).toBe('NOT_FOUND');
    expect(codeOf(await intruder.bookingStatus({ contractVersion: V, leadId: lead.leadId }))).toBe('NOT_FOUND');
    expect(codeOf(await intruder.cancelBooking({ contractVersion: V, ghlEventId: booked.ghlEventId }))).toBe('NOT_FOUND');
    expect(h.fake.requests.slice(from)).toEqual([]);
    const still = await own.bookingStatus({ contractVersion: V, requestId: 'ai-book-iso' });
    expect(still.ok && still.bookings[0]!.state).toBe('BOOKED');
  });
});
