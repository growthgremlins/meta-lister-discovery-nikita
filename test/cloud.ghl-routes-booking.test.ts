// SIMULATED, fake GHL only (issue #362). Salesperson routing: a real-buyer (pilot) lead books only on its account's own
// route (the salesperson's calendar, GHL user and appointment length), never on the link calendar; an account without
// an enabled, complete route is refused NOT_CONFIGURED with a GHL_CONFIG_MISSING attention item naming the account.
// Testmarket leads keep the old behaviour. Nothing here touches Facebook, real GHL or a real calendar.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { availability, bookAppointment } from '../src/cloud/ghl/booking.js';
import type { GhlBookingResult, GhlSlot, LeadSyncActor } from '../src/cloud/ghl/contracts.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { setSalespersonRoute, setSalespersonRouteEnabled, type RouteInput } from '../src/cloud/ghl/routes.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

const CHI = 'America/Chicago';
const MIN = 60_000;

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(async () => {
  h.fake.clearFaults();
  h.fake.onRequest = undefined;
  h.clearStubs();
  delete h.t.cloud.ghl!.pilotLeads;
  await setFacebookPostingList(h.t.cloud, []);
});
afterAll(async () => {
  await h?.close();
});

let seq = 0;
const staffActor: () => LeadSyncActor = () => ({ type: 'staff', staff: h.t.admin });
const since = (from: number, endpoint: string) => h.fake.requests.slice(from).filter((r) => r.endpoint === endpoint);
const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);

/** A dealership with a sandbox TESTMARKET link whose own calendar uses 60-minute bookings, and a second calendar for a salesperson. */
async function setup(opts: { pilot?: boolean } = {}): Promise<{ d: Dealer; link: LinkRow; linkCal: string; salesCal: string; fb: Lead }> {
  const d = await h.dealer();
  const created = await h.link(d, { loc: ALPHA });
  const linkCal = `calLink${String(++seq).padStart(3, '0')}`;
  const salesCal = `calSales${String(seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: linkCal, name: `Link ${seq}` });
  h.fake.addCalendar(ALPHA, { id: salesCal, name: `Sales ${seq}` });
  await h.db.query('UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1', [
    created.link_id,
    linkCal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  if (opts.pilot !== false) {
    h.t.cloud.ghl!.pilotLeads = true;
    await setFacebookPostingList(h.t.cloud, [d.facebookAccountId]);
  }
  const fb = await h.lead(d, { platform: 'facebook_marketplace' });
  const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
  return { d, link, linkCal, salesCal, fb };
}

const route = (link: LinkRow, accountId: string, input: Partial<RouteInput> & { calendar_id: string }) =>
  setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, accountId, { salesperson_name: 'Founder B', ghl_user_id: 'usrFounderB01', ...input });

async function synced(lead: Lead): Promise<void> {
  await h.sync(lead, { displayName: 'Pilot Buyer', phoneE164: h.phone() });
  await h.drain(h.runner());
  expect((await h.view(lead)).ghl).toMatchObject({ status: 'SYNCED' });
}

function book(lead: Lead, slotStart: string): Promise<GhlBookingResult> {
  return bookAppointment(
    h.t.cloud,
    staffActor(),
    { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId, slotStart, requestId: `route-book-${++seq}`, approvedBy: 'operator', approvalRef: 'synthetic-approval-1' },
    { runner: h.runner() },
  );
}

async function slotsOf(lead: Lead): Promise<GhlSlot[]> {
  const r = await availability(h.t.cloud, staffActor(), { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId });
  if (!r.ok) throw new Error(`availability failed: ${JSON.stringify(r.error)}`);
  expect(r.slots.length).toBeGreaterThan(1);
  return r.slots;
}

const openConfigItems = (linkId: string) =>
  h.db.query<{ summary: string; details: Record<string, unknown> }>(
    "SELECT summary, details FROM ghl_attention WHERE link_id = $1 AND kind = 'GHL_CONFIG_MISSING' AND resolved_at IS NULL",
    [linkId],
  );

describe('a real-buyer (pilot) lead books only through its account route', () => {
  it('an account with no route is refused NOT_CONFIGURED with a GHL_CONFIG_MISSING item naming the account, and never falls back to the link calendar', async () => {
    const s = await setup();
    await synced(s.fb);
    const from = h.fake.requests.length;
    const a = await availability(h.t.cloud, staffActor(), { tenantId: s.fb.tenantId, dealershipId: s.fb.dealershipId, leadId: s.fb.leadId });
    expect(a).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'NO_SALESPERSON_ROUTE' } });
    const b = await book(s.fb, '2030-01-07T10:00:00-06:00');
    expect(b).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'NO_SALESPERSON_ROUTE' } });
    expect(since(from, 'E-20')).toHaveLength(0);
    expect(since(from, 'E-22')).toHaveLength(0);
    expect(await h.db.one('SELECT 1 FROM ghl_appointments WHERE lead_id = $1', [s.fb.leadId])).toBeUndefined();
    const name = (await h.db.one<{ display_name: string }>('SELECT display_name FROM accounts WHERE account_id = $1', [s.d.facebookAccountId]))!.display_name;
    const items = await openConfigItems(s.link.link_id);
    expect(items).toHaveLength(1); // one open item per account, however often it is refused
    expect(items[0]!.summary).toContain(name);
    expect(items[0]!.details).toMatchObject({ account_id: s.d.facebookAccountId, reason: 'NO_SALESPERSON_ROUTE' });
  });

  it('a disabled route, or a route without a GHL user, is refused the same way', async () => {
    const s = await setup();
    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal, ghl_user_id: null });
    const a = await availability(h.t.cloud, staffActor(), { tenantId: s.fb.tenantId, dealershipId: s.fb.dealershipId, leadId: s.fb.leadId });
    expect(a).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'ROUTE_HAS_NO_GHL_USER' } });
    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal });
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, s.link.link_id, s.d.facebookAccountId, false);
    const b = await availability(h.t.cloud, staffActor(), { tenantId: s.fb.tenantId, dealershipId: s.fb.dealershipId, leadId: s.fb.leadId });
    expect(b).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'NO_SALESPERSON_ROUTE' } });
  });

  it("turning a complete route back on resolves the account's open GHL_CONFIG_MISSING item; turning on a route without a GHL user does not", async () => {
    const s = await setup();
    const ask = () => availability(h.t.cloud, staffActor(), { tenantId: s.fb.tenantId, dealershipId: s.fb.dealershipId, leadId: s.fb.leadId });
    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal });
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, s.link.link_id, s.d.facebookAccountId, false);
    expect(await ask()).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'NO_SALESPERSON_ROUTE' } });
    expect(await openConfigItems(s.link.link_id)).toHaveLength(1);
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, s.link.link_id, s.d.facebookAccountId, true);
    expect(await openConfigItems(s.link.link_id)).toHaveLength(0);

    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal, ghl_user_id: null });
    expect(await ask()).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'ROUTE_HAS_NO_GHL_USER' } });
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, s.link.link_id, s.d.facebookAccountId, false);
    await setSalespersonRouteEnabled(h.t.cloud, h.t.admin, s.link.link_id, s.d.facebookAccountId, true);
    expect(await openConfigItems(s.link.link_id)).toHaveLength(1);
  });

  it('a mapped account books on its own calendar, assigned to its GHL user, for its appointment length (30 by default)', async () => {
    const s = await setup();
    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal });
    await synced(s.fb);
    const from = h.fake.requests.length;
    const [first] = await slotsOf(s.fb);
    expect(Date.parse(first!.end) - Date.parse(first!.start)).toBe(30 * MIN);
    expect(since(from, 'E-20').map((r) => r.path)).toEqual([expect.stringContaining(s.salesCal)]);
    const r = await book(s.fb, first!.start);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r).toMatchObject({ status: 'BOOKED', verified: true });
    const event = h.fake.location(ALPHA).events.get(r.ghlEventId)!;
    expect(event).toMatchObject({ calendarId: s.salesCal, assignedUserId: 'usrFounderB01' });
    expect(Date.parse(String(event['endTime'])) - Date.parse(String(event['startTime']))).toBe(30 * MIN);
    const appt = await h.db.one<{ calendar_id: string; slot_start: unknown; slot_end: unknown }>('SELECT calendar_id, slot_start, slot_end FROM ghl_appointments WHERE lead_id = $1', [s.fb.leadId]);
    expect(appt!.calendar_id).toBe(s.salesCal);
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(h.fake.eventsOf(ALPHA).filter((e) => e['calendarId'] === s.linkCal)).toHaveLength(0);
  });

  it('the appointment length is the route setting (45 minutes here)', async () => {
    const s = await setup();
    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal, appointment_minutes: 45 });
    await synced(s.fb);
    const [first] = await slotsOf(s.fb);
    const r = await book(s.fb, first!.start);
    if (!r.ok) throw new Error(JSON.stringify(r));
    const event = h.fake.location(ALPHA).events.get(r.ghlEventId)!;
    expect(Date.parse(String(event['endTime'])) - Date.parse(String(event['startTime']))).toBe(45 * MIN);
  });

  it('a read-back whose assignedUserId is another user is DIVERGED: critical attention, never confirmed', async () => {
    const s = await setup();
    await route(s.link, s.d.facebookAccountId, { calendar_id: s.salesCal });
    await synced(s.fb);
    const [first] = await slotsOf(s.fb);
    let done = false;
    h.fake.onRequest = (req) => {
      if (done || req.endpoint !== 'E-23') return;
      const e = h.fake.location(ALPHA).events.get(req.path.split('/').pop() ?? '');
      if (!e) return;
      done = true;
      e['assignedUserId'] = 'usrSomeoneElse01';
    };
    const r = await book(s.fb, first!.start);
    expect(r).toMatchObject({ ok: false, error: { code: 'BOOKING_UNKNOWN', reason: 'EVENT_DIFFERS:assigned_user', attention: 'GHL_DIVERGED' } });
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]).toMatchObject({ state: 'DIVERGED' });
  });
});

describe('testmarket leads keep the old behaviour', () => {
  it('without a route a testmarket lead books on the link calendar, with the link length; with one it books on the route', async () => {
    const s = await setup({ pilot: false });
    const tm = await h.lead(s.d);
    await synced(tm);
    const [first] = await slotsOf(tm);
    expect(Date.parse(first!.end) - Date.parse(first!.start)).toBe(60 * MIN);
    const r = await book(tm, first!.start);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(h.fake.location(ALPHA).events.get(r.ghlEventId)).toMatchObject({ calendarId: s.linkCal });
    expect(h.fake.location(ALPHA).events.get(r.ghlEventId)!['assignedUserId']).toBeUndefined();
    expect(await openConfigItems(s.link.link_id)).toHaveLength(0);

    await route(s.link, s.d.accountId, { calendar_id: s.salesCal, ghl_user_id: null });
    const tm2 = await h.lead(s.d);
    await synced(tm2);
    const [slot2] = await slotsOf(tm2);
    const r2 = await book(tm2, slot2!.start);
    if (!r2.ok) throw new Error(JSON.stringify(r2));
    expect(codeOf(r2)).toBe('OK');
    expect(h.fake.location(ALPHA).events.get(r2.ghlEventId)).toMatchObject({ calendarId: s.salesCal });
  });
});
