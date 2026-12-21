// SIMULATED, testmarket only: GHL booking (task ghl-3, spec 11 and 12) against the localhost fake GHL. Availability
// (T-G14, T-G25), the booking ledger operation (T-G15 to T-G19), cancel (T-G20, T-G35), the production wall (T-G28),
// the platform wall, rebooking after a no-show, the reconcile sweep, the admin routes and tenant isolation.
import { appendFileSync } from 'node:fs';
import http from 'node:http';
import { Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, StaffPrincipal } from '../src/cloud/context.js';
import { availability, bookAppointment, cancelAppointment, checkSlot, getBookingStatus, getGhlStatus, opOfAppointment, runBookingSweep } from '../src/cloud/ghl/booking.js';
import { bookingConfig, bookingHandlers, readingOf } from '../src/cloud/ghl/booking-ops.js';
import { isoInZone, slotIdOf, displaySlot } from '../src/cloud/ghl/calendar.js';
import type { CallOutcome } from '../src/cloud/ghl/client.js';
import type { GhlBookingResult, GhlSlot, LeadSyncActor } from '../src/cloud/ghl/contracts.js';
import { DEFAULT_TIMING, resolveUnknownOp, type OpRow } from '../src/cloud/ghl/ledger.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { GhlRunner } from '../src/cloud/ghl/runner.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createStaffUser } from '../src/cloud/services/tenancy.js';
import { createLogger } from '../src/shared/log.js';
import {
  ALPHA,
  ALPHA_TOKEN,
  arrangeReplayable,
  type ArrangeReplay,
  BRAVO,
  FAST_TIMING,
  LOCAL_SOCKET_RESOURCE_CODES,
  openCrmHarness,
  SETUP_RERUNS_MAX,
  SETUP_RESPONSE_TIMEOUT_MS,
  socketExhaustionOnly,
  STRICT_RESPONSE_TIMEOUT_MS,
  type CrmHarness,
  type Dealer,
  type Lead,
} from './tools/fake-ghl-crm.js';
import type { FakeCalendar } from './tools/fake-ghl.js';

const CHI = 'America/Chicago';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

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
  restoreSockets();
  h.fake.clearFaults();
  h.clearStubs();
  h.fake.freeSlotsMode = 'normal';
  h.fake.hideNewEvents = false;
  h.fake.hiddenEvents.clear();
  h.fake.onRequest = undefined;
  bodies = [];
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  if (h) {
    // ghl-11: how many harness setup steps ran again because the OS refused a socket (counted in the load run).
    // The simulated ones of the ghl-11 tests are dropped by those tests; GHL_SETUP_RERUN_LOG appends the line to a file.
    const real = h.setupReruns;
    const line = `[ghl-11] harness setup re-runs absorbed in this file: ${real.length}${real.length > 0 ? ` (${real.map((r) => `${r.step} attempt ${r.attempt} ${r.codes.join('/')}`).join('; ')})` : ''}`;
    console.log(line);
    if (process.env['GHL_SETUP_RERUN_LOG']) appendFileSync(process.env['GHL_SETUP_RERUN_LOG'], `${line}\n`);
    // ghl-12: how many arrange bookings were replayed after IN_PROGRESS (the simulated ones of the ghl-12 tests are dropped).
    const replays = h.arrangeReplays;
    const replayLine = `[ghl-12] arrange replays absorbed in this file: ${replays.length}${replays.length > 0 ? ` (${replays.map(replayText).join('; ')})` : ''}`;
    console.log(replayLine);
    if (process.env['GHL_SETUP_RERUN_LOG']) appendFileSync(process.env['GHL_SETUP_RERUN_LOG'], `${replayLine}\n`);
    // Across the whole suite: never a delete, never a forbidden booking field.
    expect(h.fake.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
  }
  await h?.close();
});

// ---- helpers ----

interface Setup {
  d: Dealer;
  link: LinkRow;
  lead: Lead;
  cal: string;
  loc: string;
}
interface ApptRow {
  appointment_id: string;
  lead_id: string;
  state: string;
  ghl_event_id: string | null;
  match_basis: string | null;
  verified_at: unknown;
  verified_status: string | null;
  slot_start: Date | string;
  slot_end: Date | string;
  closed_at: Date | string | null;
  cancelled_at: unknown;
  changed_externally: boolean;
  failure_code: string | null;
  marker: string | null;
  approved_by: string;
  external_starts_at: Date | string | null;
  external_ends_at: Date | string | null;
}

let calSeq = 0;
let reqSeq = 0;
const staffActor = (staff: StaffPrincipal = h.t.admin): LeadSyncActor => ({ type: 'staff', staff });
const ms = (v: Date | string | unknown) => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
const appts = (linkId: string) => h.db.query<ApptRow>('SELECT * FROM ghl_appointments WHERE link_id = $1 ORDER BY created_at, appointment_id', [linkId]);
const apptsOfLead = (leadId: string) => h.db.query<ApptRow>('SELECT * FROM ghl_appointments WHERE lead_id = $1 ORDER BY created_at, appointment_id', [leadId]);
const eventsOn = (loc: string, cal: string) => h.fake.eventsOf(loc).filter((e) => e['calendarId'] === cal);
const since = (from: number, endpoint?: string) => h.fake.requests.slice(from).filter((r) => !endpoint || r.endpoint === endpoint);

async function setup(opts: { d?: Dealer; booking?: Record<string, unknown>; cal?: Partial<FakeCalendar>; contact?: boolean; loc?: string; tz?: string } = {}): Promise<Setup> {
  const d = opts.d ?? (await h.dealer());
  const loc = opts.loc ?? ALPHA;
  const tz = opts.tz ?? (loc === ALPHA ? CHI : 'America/New_York');
  if (tz !== CHI) await h.db.query('UPDATE dealerships SET timezone = $2 WHERE dealership_id = $1', [d.dealershipId, tz]);
  const created = await h.link(d, { loc, ...(loc === ALPHA ? {} : { config: null }) });
  const cal = `calBk${String(++calSeq).padStart(3, '0')}`;
  h.fake.addCalendar(loc, { id: cal, name: `Booking ${calSeq}`, ...(opts.cal ?? {}) });
  await h.db.query(
    `UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1`,
    [created.link_id, cal, tz, JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60, ...(opts.booking ?? {}) } })],
  );
  const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
  const lead = await h.lead(d);
  const s = { d, link, lead, cal, loc };
  if (opts.contact !== false) await withContact(s, lead);
  return s;
}

/** Gives a lead a confirmed GHL contact: the ghl-2 path on ALPHA, a seeded sync row on BRAVO (it has no pipeline). */
async function withContact(s: Pick<Setup, 'link' | 'loc'>, lead: Lead): Promise<void> {
  const mark = h.callMark();
  if (s.loc === ALPHA) {
    await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: h.phone() });
    await h.drain(h.runner());
  } else {
    await h.db.query(
      `INSERT INTO ghl_lead_sync (lead_id, link_id, tenant_id, dealership_id, ghl_location_id, environment, status, ghl_contact_id)
       VALUES ($1, $2, $3, $4, $5, 'sandbox', 'IN_PROGRESS', $6)`,
      [lead.leadId, s.link.link_id, lead.tenantId, lead.dealershipId, s.loc, `ctc${lead.leadId.replace(/[^A-Za-z0-9]/g, '').slice(-12)}`],
    );
  }
  const row = await h.db.one<{ ghl_contact_id: string | null }>('SELECT ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [lead.leadId, s.link.link_id]);
  // A setup step: when it fails, name every GHL call it made (outcome, elapsed ms, timeout, the fake's timing).
  expect(row?.ghl_contact_id, `setup withContact: no GHL contact for the lead; GHL calls of the step: ${h.describeCalls(mark)}`).toBeTruthy();
}

/**
 * How far past the lead-time cutoff a slot the tests book or check must start (task ghl-10). Availability, checkSlot
 * and booking each read the clock and drop slots inside the minimum lead time, so a first slot listed just before the
 * cutoff drops out a moment later; on a loaded PC that moment can be seconds. A slot this far clear stays offerable
 * for this long after its listing.
 */
const CUTOFF_MARGIN_MS = 15 * 60_000;

/** The slots of a listing made at listedAt that start at least CUTOFF_MARGIN_MS after its lead-time cutoff. */
function clearOfCutoff(slots: GhlSlot[], listedAt: number, minLeadMinutes: number): GhlSlot[] {
  const cutoff = listedAt + minLeadMinutes * 60_000 + CUTOFF_MARGIN_MS;
  return slots.filter((x) => Date.parse(x.start) >= cutoff);
}

/**
 * The offered slots. With opts.now the clock is pinned and the listing is returned as is. On the real clock (opts.now
 * absent) only the slots clear of the lead-time cutoff are returned (clearOfCutoff), so a test that lists, then books
 * or checks one, does not depend on how long passes in between.
 */
async function slotsOf(s: Setup, opts: { now?: number; lead?: Lead } = {}): Promise<GhlSlot[]> {
  const listedAt = Date.now();
  const r = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, leadId: (opts.lead ?? s.lead).leadId }, opts.now ? { now: opts.now } : {});
  if (!r.ok) throw new Error(`availability failed: ${JSON.stringify(r.error)}`);
  if (opts.now) return r.slots;
  const link = (await h.db.one<Pick<LinkRow, 'details'>>('SELECT details FROM ghl_location_links WHERE link_id = $1', [s.link.link_id]))!;
  return clearOfCutoff(r.slots, listedAt, bookingConfig(link).minLeadMinutes);
}

type BookOpts = { requestId?: string; runner?: GhlRunner; now?: number; actor?: LeadSyncActor; cloud?: Cloud; approvedBy?: 'ai' | 'operator' };
type Booked = Extract<GhlBookingResult, { ok: true }>;
/** What a book() call was (ghl-12): its request id, tenant and the client call mark before it, for a failure message. */
interface BookCall {
  requestId: string;
  tenantId: string;
  cloud: Cloud;
  mark: number;
}
const bookCalls = new WeakMap<object, BookCall>();

function book(lead: Lead, slotStart: string, o: BookOpts = {}): Promise<GhlBookingResult> {
  const requestId = o.requestId ?? `bk-${++reqSeq}`;
  const cloud = o.cloud ?? h.t.cloud;
  const mark = h.callMark();
  return bookAppointment(
    cloud,
    o.actor ?? staffActor(),
    {
      tenantId: lead.tenantId,
      dealershipId: lead.dealershipId,
      leadId: lead.leadId,
      slotStart,
      requestId,
      approvedBy: o.approvedBy ?? 'operator',
      approvalRef: 'synthetic-approval-1',
    },
    { runner: o.runner ?? h.runner(), ...(o.now ? { now: o.now } : {}) },
  ).then((r) => {
    bookCalls.set(r, { requestId, tenantId: lead.tenantId, cloud, mark });
    return r;
  });
}

const codeOf = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);

/** The create operation of the appointment a request id stored, or null (no appointment, or no create). */
async function createOpOf(call: Pick<BookCall, 'requestId' | 'tenantId' | 'cloud'>): Promise<{ appt: Pick<ApptRow, 'appointment_id' | 'state' | 'failure_code'> | null; op: OpRow | null }> {
  const appt = await call.cloud.db.one<Pick<ApptRow, 'appointment_id' | 'state' | 'failure_code'>>(
    'SELECT appointment_id, state, failure_code FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2',
    [call.tenantId, call.requestId],
  );
  return { appt: appt ?? null, op: appt ? await opOfAppointment(call.cloud.db, appt.appointment_id, 'APPOINTMENT_CREATE') : null };
}

const replayText = (r: ArrangeReplay) => `${r.helper} attempt ${r.attempt} op ${r.opState} ${r.failureReason || '(no failure_reason)'}`;

/**
 * A not-booked answer explained (ghl-12): the error code, the appointment's state, the create operation's state,
 * failure_reason and attempts, the helper's attempt, the step's client calls (outcome, code, elapsed ms) and any arrange
 * replays absorbed before it.
 */
async function notBooked(helper: string, r: GhlBookingResult, o: { attempt?: number; replayMark?: number; mark?: number } = {}): Promise<Error> {
  const call = bookCalls.get(r);
  const error = r.ok ? 'OK' : `${r.error.code}${r.error.retryable ? ' (retryable)' : ''}${r.error.reason ? ` reason ${r.error.reason}` : ''}${r.error.attention ? ` attention ${r.error.attention}` : ''}`;
  const parts = [`${helper}: not booked: ${error}`];
  if (call) {
    parts.push(`request ${call.requestId}`);
    try {
      const { appt, op } = await createOpOf(call);
      parts.push(appt ? `appointment ${appt.state}${appt.failure_code ? ` (${appt.failure_code})` : ''}` : 'no appointment for the request id');
      if (appt) {
        parts.push(op ? `op ${op.state}, failure_reason ${op.failure_reason || '(none)'}, attempt_no ${op.attempt_no}, not_sent_retries ${op.not_sent_retries}` : 'no create operation');
      }
    } catch (e) {
      parts.push(`(the appointment could not be read: ${(e as Error).message})`);
    }
  }
  if (o.attempt !== undefined) parts.push(`attempt ${o.attempt} of ${SETUP_RERUNS_MAX + 1}`);
  const mark = o.mark ?? call?.mark;
  if (mark !== undefined) parts.push(`GHL calls of the step: ${h.describeCalls(mark)}`);
  const absorbed = o.replayMark !== undefined ? h.arrangeReplays.slice(o.replayMark) : [];
  if (absorbed.length > 0) parts.push(`arrange replays absorbed before this failure: ${absorbed.map(replayText).join('; ')}`);
  return new Error(parts.join('; '));
}

/** A booking the test acts on or asserts on: anything but BOOKED fails at once, explained (notBooked). */
async function booked(r: GhlBookingResult): Promise<Booked> {
  if (!r.ok) throw await notBooked('booked', r);
  return r;
}

/**
 * An arrange booking (task ghl-12): one the test only needs to exist before the step it acts on, whose answer it does
 * not assert on. On a loaded PC the booking's drive (DRIVE_MS) can run out before the create is sent, or the OS can
 * refuse its socket; the booking then answers IN_PROGRESS with the create still PREPARED. Only then (arrangeReplayable:
 * no fault or stub armed, the op PREPARED with no failure_reason or NOT_SENT with a local socket-resource code) the
 * runner is drained and the booking is asked again with the SAME request id, at most SETUP_RERUNS_MAX more times. A
 * replay reads or drives the stored create and never prepares a second one. Every replay is kept in h.arrangeReplays
 * and named in a later failure; anything else fails at once, explained.
 */
async function bookedForSetup(lead: Lead, slotStart: string, o: BookOpts = {}): Promise<Booked> {
  const helper = 'bookedForSetup';
  const requestId = o.requestId ?? `bk-${++reqSeq}`;
  const runner = o.runner ?? h.runner();
  const replayMark = h.arrangeReplays.length;
  for (let attempt = 1; ; attempt++) {
    const mark = h.callMark();
    const armedBefore = h.faultArmed();
    const r = await book(lead, slotStart, { ...o, requestId, runner });
    if (r.ok) return r;
    const call = bookCalls.get(r)!;
    const { op } = await createOpOf(call);
    const accepted = attempt <= SETUP_RERUNS_MAX ? arrangeReplayable(r, op, h.calls.filter((c) => c.seq > mark), armedBefore || h.faultArmed()) : null;
    if (!accepted) throw await notBooked(helper, r, { attempt, replayMark, mark });
    const replay: ArrangeReplay = { helper, requestId, attempt, opState: op!.state, failureReason: op!.failure_reason ?? '' };
    h.arrangeReplays.push(replay);
    console.warn(`[ghl-12 arrange replay] ${replayText(replay)} (${accepted}): draining the runner and asking again with request ${requestId}`);
    await h.drain(runner);
  }
}
const REJECTED_400 = (endpoint: CallOutcome['endpoint']): CallOutcome => ({ kind: 'REJECTED', endpoint, attempts: 1, status: 400, messages: ['rejected'], versionRejected: false });

// ---- T-G14 availability ----

describe('T-G14 availability', () => {
  it('sends timezone and a bounded range, filters lead time and horizon locally, gives stable ids and at most 20 slots', async () => {
    const s = await setup({ contact: false });
    const now = Date.now();
    const from = h.fake.requests.length;
    // The clock pinned for both listings (ghl-10): the whole listing is checked, so no slot may cross the cutoff between.
    const first = await slotsOf(s, { now });
    expect(first.length).toBe(20);
    for (const slot of first) {
      const start = Date.parse(slot.start);
      expect(start).toBeGreaterThanOrEqual(now + 120 * 60_000);
      expect(start).toBeLessThanOrEqual(now + 7 * DAY + 60_000);
      expect(slot.start).toBe(isoInZone(start, CHI));
      expect(slot.end).toBe(isoInZone(start + HOUR, CHI));
      expect(slot.slotId).toBe(slotIdOf(s.cal, start, 60));
      expect(slot.slotId.length).toBeLessThanOrEqual(16);
      expect(slot.display).toBe(displaySlot(start, CHI));
    }
    const reads = since(from, 'E-20');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.path).toContain(`/calendars/${s.cal}/free-slots`);
    expect(reads[0]!.query['timezone']).toBe(CHI);
    const range = Number(reads[0]!.query['endDate']) - Number(reads[0]!.query['startDate']);
    expect(range).toBeGreaterThan(0);
    expect(range).toBeLessThanOrEqual(31 * DAY);
    const again = await slotsOf(s, { now });
    expect(again.map((x) => x.slotId)).toEqual(first.map((x) => x.slotId));
  });

  it('ignores non-date keys; one bad slot or a wrong offset rejects the whole answer', async () => {
    const s = await setup({ contact: false });
    const now = Date.now(); // pinned for both listings (ghl-10)
    const normal = await slotsOf(s, { now });
    h.fake.freeSlotsMode = 'junk-keys';
    expect((await slotsOf(s, { now })).map((x) => x.slotId)).toEqual(normal.map((x) => x.slotId));

    h.fake.freeSlotsMode = 'bad-slot';
    const bad = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId });
    expect(codeOf(bad)).toBe('PROVIDER_UNAVAILABLE');
    expect(bad).not.toHaveProperty('slots');

    h.fake.freeSlotsMode = 'wrong-offset';
    const wrong = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId });
    expect(codeOf(wrong)).toBe('TIMEZONE_MISMATCH');
    expect((await h.attention(s.link.link_id, 'GHL_TIMEZONE_MISMATCH')).filter((a) => a.resolved_at === null)).toHaveLength(1);
  });

  it("hides slots held by our in-flight bookings, even while GHL still lists them", async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(0); // GHL has nothing: its free slots still list the slot
    const after = await slotsOf(s);
    expect(after.map((x) => x.slotId)).not.toContain(slot!.slotId);
  });

  it('a dealership timezone other than the location timezone is TIMEZONE_MISMATCH, with no request', async () => {
    const s = await setup({ contact: false });
    await h.db.query("UPDATE dealerships SET timezone = 'America/Denver' WHERE dealership_id = $1", [s.d.dealershipId]);
    const from = h.fake.requests.length;
    const r = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId });
    expect(codeOf(r)).toBe('TIMEZONE_MISMATCH');
    expect(since(from)).toHaveLength(0);
  });

  it('GHL unreachable is PROVIDER_UNAVAILABLE and no time is invented', async () => {
    const s = await setup({ contact: false });
    h.stub((e) => e === 'E-20', (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }));
    const r = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId });
    expect(r).toMatchObject({ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', retryable: true } });
    expect(r).not.toHaveProperty('slots');
  });

  it('an invalid location mapping is LOCATION_MISMATCH: a calendar the location lacks, or a request naming another location', async () => {
    const s = await setup({ contact: false });
    const named = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, locationId: BRAVO });
    expect(codeOf(named)).toBe('LOCATION_MISMATCH');
    await h.db.query("UPDATE ghl_location_links SET calendar_id = 'calNoSuchCalendar' WHERE link_id = $1", [s.link.link_id]);
    const r = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId });
    expect(codeOf(r)).toBe('LOCATION_MISMATCH');
    await h.db.query('UPDATE ghl_location_links SET calendar_id = NULL WHERE link_id = $1', [s.link.link_id]);
    expect(codeOf(await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId }))).toBe('NOT_CONFIGURED');
  });
});

// ---- T-G25 time through the whole read ----

describe('T-G25 DST through availability', () => {
  const offsetOf = (iso: string) => iso.slice(-6);
  function checkSlots(slots: GhlSlot[], tz: string, cal: string): void {
    for (const slot of slots) {
      const start = Date.parse(slot.start);
      expect(slot.start).toBe(isoInZone(start, tz));
      expect(Date.parse(slot.end) - start).toBe(HOUR);
      expect(slot.end).toBe(isoInZone(start + HOUR, tz));
      expect(slot.slotId).toBe(slotIdOf(cal, start, 60));
    }
    expect(new Set(slots.map((x) => x.slotId)).size).toBe(slots.length);
  }

  it('Chicago on 2026-11-01: both offsets, and a slot that crosses the change ends at start + 1 h with its own offset', async () => {
    const s = await setup({ contact: false, cal: { openHour: 0, closeHour: 4, slotMinutes: 30 }, booking: { min_lead_minutes: 60, max_days_ahead: 1 } });
    const slots = await slotsOf(s, { now: Date.parse('2026-10-31T23:00:00-05:00') });
    const day = slots.filter((x) => x.start.startsWith('2026-11-01'));
    expect(day.length).toBeGreaterThan(3);
    checkSlots(slots, CHI, s.cal);
    expect(new Set(day.map((x) => offsetOf(x.start)))).toEqual(new Set(['-05:00', '-06:00']));
    expect(day.some((x) => offsetOf(x.start) === '-05:00' && offsetOf(x.end) === '-06:00')).toBe(true);
  });

  it('Chicago on 2027-03-14: the missing hour gives no slot and a crossing slot ends in CDT', async () => {
    const s = await setup({ contact: false, cal: { openHour: 0, closeHour: 4, slotMinutes: 30 }, booking: { min_lead_minutes: 60, max_days_ahead: 1 } });
    const slots = await slotsOf(s, { now: Date.parse('2027-03-13T22:00:00-06:00') });
    const day = slots.filter((x) => x.start.startsWith('2027-03-14'));
    checkSlots(slots, CHI, s.cal);
    expect(day.every((x) => !x.start.startsWith('2027-03-14T02:'))).toBe(true);
    expect(day.some((x) => offsetOf(x.start) === '-06:00' && offsetOf(x.end) === '-05:00')).toBe(true);
  });

  it('America/Indiana/Indianapolis on a second synthetic location', async () => {
    const IND = 'America/Indiana/Indianapolis';
    const bravo = h.fake.location(BRAVO) as { timezone: string };
    const saved = bravo.timezone;
    bravo.timezone = IND;
    try {
      const s = await setup({ contact: false, loc: BRAVO, tz: IND, cal: { openHour: 0, closeHour: 4, slotMinutes: 30 }, booking: { min_lead_minutes: 60, max_days_ahead: 1 } });
      const slots = await slotsOf(s, { now: Date.parse('2026-10-31T23:00:00-04:00') });
      expect(h.fake.requests.at(-1)!.query['timezone']).toBe(IND);
      checkSlots(slots, IND, s.cal);
      expect(new Set(slots.filter((x) => x.start.startsWith('2026-11-01')).map((x) => offsetOf(x.start)))).toEqual(new Set(['-04:00', '-05:00']));
    } finally {
      bravo.timezone = saved;
    }
  });
});

// ---- slot check ----

describe('checkSlot', () => {
  it('AVAILABLE for a listed slot; NOT_AVAILABLE with the nearest alternatives once it is gone', async () => {
    const s = await setup({ contact: false });
    const slots = await slotsOf(s);
    const target = slots[3]!;
    const ok = await checkSlot(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, slotStart: target.start });
    expect(ok).toMatchObject({ ok: true, status: 'AVAILABLE', slot: { slotId: target.slotId } });
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(target.start), Date.parse(target.end));
    const gone = await checkSlot(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, slotStart: target.start });
    if (!gone.ok || gone.status !== 'NOT_AVAILABLE') throw new Error(JSON.stringify(gone));
    expect(gone.alternatives.length).toBeGreaterThan(0);
    expect(gone.alternatives.length).toBeLessThanOrEqual(3);
    expect(gone.alternatives.map((x) => x.slotId)).not.toContain(target.slotId);
    expect([slots[2]!.slotId, slots[4]!.slotId]).toContain(gone.alternatives[0]!.slotId);
  });
});

// ---- T-G15 happy path ----

describe('T-G15 booking happy path', () => {
  it('the result, the event description, the row and the audits carry the runtime target: SIMULATED on the fake; a runtime marked LIVE_GHL (the localhost fake still behind it) gives the LIVE GHL label, kept on replay', async () => {
    const s = await setup();
    const [first, second] = await slotsOf(s);
    const description = () => String((bodies.filter((b) => b.endpoint === 'E-22').at(-1)!.body as Record<string, unknown>)['description']);
    const targets = async () =>
      (await h.db.query<{ details: Record<string, unknown> }>('SELECT details FROM ghl_appointments WHERE link_id = $1 ORDER BY created_at, appointment_id', [s.link.link_id])).map((x) => x.details['target']);
    const auditTargets = async (action: string) =>
      (
        await h.db.query<{ data: Record<string, unknown> }>(
          'SELECT e.data FROM audit_events e JOIN ghl_appointments a ON a.appointment_id = e.target WHERE a.link_id = $1 AND e.action = $2 ORDER BY e.at, e.audit_id',
          [s.link.link_id, action],
        )
      ).map((x) => [x.data['target'], x.data['simulated']]);

    expect(h.t.cloud.ghl!.target).toBe('SIMULATED');
    const simId = `bk-sim-label-${++reqSeq}`;
    const sim = await booked(await book(s.lead, first!.start, { requestId: simId }));
    expect(sim.simulated).toBe(true);
    expect(description()).toContain('SIMULATED, testmarket only.');
    expect(await targets()).toEqual(['SIMULATED']);

    // Only the label differs: the same client still sends to the localhost fake.
    const live: Cloud = { ...h.t.cloud, ghl: { ...h.t.cloud.ghl!, target: 'LIVE_GHL' } };
    const lead2 = await h.lead(s.d);
    await withContact(s, lead2);
    const from = h.fake.requests.length;
    const liveId = `bk-live-label-${++reqSeq}`;
    const r = await booked(await book(lead2, second!.start, { requestId: liveId, cloud: live, runner: new GhlRunner(live, { sweeps: [], timing: FAST_TIMING }) }));
    expect(r.simulated).toBe(false);
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(description()).toContain('LIVE GHL sandbox, testmarket only.');
    expect(description()).not.toContain('SIMULATED');
    expect(await targets()).toEqual(['SIMULATED', 'LIVE_GHL']);
    expect(await auditTargets('GHL_APPOINTMENT_REQUESTED')).toEqual([['SIMULATED', undefined], ['LIVE_GHL', undefined]]);
    expect(await auditTargets('GHL_APPOINTMENT_BOOKED')).toEqual([['SIMULATED', undefined], ['LIVE_GHL', undefined]]);

    // A replay answers with the label the booking was made with, whatever the runtime is now; nothing is sent.
    const fromReplay = h.fake.requests.length;
    expect(await book(lead2, second!.start, { requestId: liveId })).toEqual(r);
    expect(await book(s.lead, first!.start, { requestId: simId, cloud: live })).toEqual(sim);
    expect(since(fromReplay, 'E-22')).toHaveLength(0);
  });

  it('reconcile-first read, fresh free slots, one POST, BOOKED only after the V1 read; marker in title and description', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const from = h.fake.requests.length;
    const r = await booked(await book(s.lead, slot!.start));
    expect(r).toMatchObject({ contractVersion: 1, ok: true, status: 'BOOKED', verified: true, slot: { slotId: slot!.slotId, start: slot!.start, end: slot!.end }, matchBasis: 'MARKER', simulated: true });

    const reqs = since(from);
    const seqOf = (endpoint: string) => reqs.findIndex((x) => x.endpoint === endpoint);
    const post = reqs.findIndex((x) => x.endpoint === 'E-22');
    expect(reqs.filter((x) => x.endpoint === 'E-22')).toHaveLength(1);
    expect(seqOf('E-21')).toBeGreaterThan(-1);
    expect(seqOf('E-21')).toBeLessThan(post);
    expect(reqs.slice(0, post).filter((x) => x.endpoint === 'E-20').length).toBeGreaterThanOrEqual(2); // the request's read and the pre-send re-read
    const window = reqs.find((x) => x.endpoint === 'E-21')!;
    expect(Number(window.query['startTime'])).toBe(Date.parse(slot!.start) - HOUR);
    expect(Number(window.query['endTime'])).toBe(Date.parse(slot!.end) + HOUR);
    const readBack = reqs.findIndex((x, i) => i > post && x.endpoint === 'E-23' && x.path.endsWith(r.ghlEventId));
    expect(readBack).toBeGreaterThan(post);

    const sent = bodies.find((b) => b.endpoint === 'E-22')!.body as Record<string, unknown>;
    for (const forbidden of ['ignoreFreeSlotValidation', 'ignoreDateRange', 'rrule', 'meetingLocationType', 'overrideLocationConfig', 'address']) expect(sent).not.toHaveProperty(forbidden);
    expect(sent).toMatchObject({ calendarId: s.cal, locationId: ALPHA, startTime: slot!.start, endTime: slot!.end, toNotify: false, appointmentStatus: s.link.appointment_status_on_create });
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', ghl_event_id: r.ghlEventId, match_basis: 'MARKER', approved_by: 'operator' });
    expect(row!.marker).toMatch(/^ML-[A-Za-z0-9]{6}$/);
    expect(String(sent['title'])).toContain(row!.marker);
    expect(String(sent['description'])).toContain(row!.marker);
    const event = h.fake.location(ALPHA).events.get(r.ghlEventId)!;
    expect(String(event['title'])).toContain(row!.marker);

    const [op] = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    expect(op).toMatchObject({ state: 'CONFIRMED', operation_key: `book:${s.lead.leadId}:${slot!.slotId}`, dedupe_scope: `cal:${s.cal}`, external_id: r.ghlEventId });

    // The stage moves to "appointment booked" (ghl-2's stage gateway), after the booking.
    await h.drain(h.runner());
    const opp = await h.db.one<{ last_written_stage_key: string | null }>('SELECT last_written_stage_key FROM ghl_opportunities WHERE link_id = $1', [s.link.link_id]);
    expect(opp?.last_written_stage_key).toBe('APPOINTMENT_BOOKED');
    expect(await getBookingStatus(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, leadId: s.lead.leadId })).toMatchObject({
      bookings: [{ state: 'BOOKED', verified: true, ghlEventId: r.ghlEventId, slot: { slotId: slot!.slotId } }],
    });
  });

  it('an AI-approved booking works the same way and sends the address only when configured', async () => {
    const s = await setup({ booking: { address_text: '1 Synthetic Way' } });
    const [slot] = await slotsOf(s);
    const r = await booked(await book(s.lead, slot!.start, { actor: { type: 'system', id: 'ai-agent' }, approvedBy: 'ai' }));
    expect(h.fake.location(ALPHA).events.get(r.ghlEventId)!['address']).toBe('1 Synthetic Way');
    expect((await appts(s.link.link_id))[0]!.approved_by).toBe('ai');
  });

  it('a hidden or delayed read-back gives BOOKING_UNKNOWN, then BOOKED later, with exactly one event', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.hideNewEvents = true;
    const requestId = `bk-hidden-${++reqSeq}`;
    const from = h.fake.requests.length;
    const r = await book(s.lead, slot!.start, { requestId });
    expect(r).toMatchObject({ ok: false, error: { code: 'BOOKING_UNKNOWN', retryable: true } });
    expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
    expect((await h.attention(s.link.link_id, 'GHL_BOOKING_UNKNOWN')).filter((a) => a.resolved_at === null)).toHaveLength(1);

    h.fake.hideNewEvents = false;
    h.fake.hiddenEvents.clear();
    await h.drain(h.runner());
    const again = await booked(await book(s.lead, slot!.start, { requestId }));
    expect(again.status).toBe('BOOKED');
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
    expect((await h.attention(s.link.link_id, 'GHL_BOOKING_UNKNOWN')).filter((a) => a.resolved_at === null)).toHaveLength(0);
  });
});

// ---- T-G16 / T-G17 unknown outcomes ----

describe('T-G16 apply then drop', () => {
  it('UNKNOWN, never a second POST, reconciled by reads to BOOKED', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-22', times: 1 });
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1); // GHL applied it
    await h.drain(h.runner());
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', match_basis: 'MARKER' });
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });
});

describe('T-G17 a 500 before storing', () => {
  it('stays UNKNOWN while reads find nothing; operator "does not exist" re-arms exactly one more POST', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.inject({ kind: 'status-before-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-22', times: 1 });
    const requestId = `bk-500-${++reqSeq}`;
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start, { requestId }))).toBe('BOOKING_UNKNOWN');
    await h.drain(h.runner(), 10);
    expect(codeOf(await book(s.lead, slot!.start, { requestId }))).toBe('BOOKING_UNKNOWN');
    expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(since(from, 'E-21').length).toBeGreaterThanOrEqual(2);

    const [op] = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    expect(op!.state).toBe('UNKNOWN');
    await resolveUnknownOp(h.db, h.t.admin, s.link, op!.ghl_op_id, 'confirm_absent', 'checked in GHL: nothing there');
    expect((await appts(s.link.link_id))[0]!.state).toBe('BOOKING');
    const before = h.fake.requests.length;
    await h.drain(h.runner());
    const after = since(before);
    const post = after.findIndex((x) => x.endpoint === 'E-22');
    expect(after.filter((x) => x.endpoint === 'E-22')).toHaveLength(1);
    expect(after.findIndex((x) => x.endpoint === 'E-21')).toBeLessThan(post);
    expect((await appts(s.link.link_id))[0]!.state).toBe('BOOKED');
    expect((await booked(await book(s.lead, slot!.start, { requestId }))).status).toBe('BOOKED');
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
    expect((await h.attention(s.link.link_id, 'GHL_BOOKING_UNKNOWN')).filter((a) => a.resolved_at === null)).toHaveLength(0);
  });
});

// ghl-6: a match the send-mode pre-send window read (E-21) finds is read back by id (E-23) before BOOKED.
describe('reconcile-first find is read back before BOOKED', () => {
  // A booking GHL stored after a 500 that an operator wrongly marked "does not exist": the re-armed op is PREPARED
  // while the appointment is in GHL, so the next send-mode find matches it in the window.
  async function rearmedOverExisting() {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.inject({ kind: 'status-after-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-22', times: 1 });
    let posted = false;
    h.fake.onRequest = (x) => {
      if (x.endpoint === 'E-22') posted = true;
    };
    // After the post no read gets through, so the booking stays UNKNOWN.
    h.stub((e) => posted && (e === 'E-21' || e === 'E-23'), (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }), 1000);
    const requestId = `bk-rf-${++reqSeq}`;
    expect(codeOf(await book(s.lead, slot!.start, { requestId }))).toBe('BOOKING_UNKNOWN');
    h.clearStubs();
    h.fake.onRequest = undefined;
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1); // GHL stored it
    const [op] = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    expect(op!.state).toBe('UNKNOWN');
    await resolveUnknownOp(h.db, h.t.admin, s.link, op!.ghl_op_id, 'confirm_absent', 'checked in GHL: nothing there');
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('PREPARED');
    return { s, slot: slot!, requestId, eventId: String(eventsOn(ALPHA, s.cal)[0]!['id']) };
  }

  it('the window match is read by id before BOOKED, and nothing is posted again', async () => {
    const { s, slot, requestId, eventId } = await rearmedOverExisting();
    const from = h.fake.requests.length;
    const r = await booked(await book(s.lead, slot.start, { requestId }));
    expect(r).toMatchObject({ status: 'BOOKED', ghlEventId: eventId });
    const after = since(from);
    const window = after.findIndex((x) => x.endpoint === 'E-21');
    const readBack = after.findIndex((x) => x.endpoint === 'E-23' && x.path.includes(eventId));
    expect(window).toBeGreaterThanOrEqual(0);
    expect(readBack).toBeGreaterThan(window);
    expect(since(from, 'E-22')).toHaveLength(0);
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', ghl_event_id: eventId });
  });

  it('a failed read-back keeps the booking UNKNOWN (BOOKING_UNKNOWN), never BOOKED and never re-sent; the sweep settles it', async () => {
    const { s, slot, requestId, eventId } = await rearmedOverExisting();
    const from = h.fake.requests.length;
    h.stub((e) => e === 'E-23', (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }), 1000);
    expect(codeOf(await book(s.lead, slot.start, { requestId }))).toBe('BOOKING_UNKNOWN');
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'UNKNOWN', verified_at: null });
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('ACKNOWLEDGED');
    h.clearStubs();
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', ghl_event_id: eventId });
    expect((await booked(await book(s.lead, slot.start, { requestId }))).status).toBe('BOOKED');
    expect(since(from, 'E-22')).toHaveLength(0);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });
});

// ---- T-G18 refusals ----

describe('T-G18 refusals', () => {
  it('a 400 for a slot someone took: window read, fresh free slots, SLOT_TAKEN, no retry', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    let taken = false;
    h.fake.onRequest = (e) => {
      if (e.endpoint === 'E-22' && !taken) {
        taken = true;
        h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(slot!.start), Date.parse(slot!.end));
      }
    };
    const from = h.fake.requests.length;
    const r = await book(s.lead, slot!.start);
    expect(codeOf(r)).toBe('SLOT_TAKEN');
    const reqs = since(from);
    const post = reqs.findIndex((x) => x.endpoint === 'E-22');
    expect(reqs[post]!.status).toBe(400);
    expect(reqs.slice(post).some((x) => x.endpoint === 'E-21')).toBe(true);
    expect(reqs.slice(post).some((x) => x.endpoint === 'E-20')).toBe(true);
    await h.drain(h.runner());
    expect(since(from, 'E-22')).toHaveLength(1);
    expect((await appts(s.link.link_id))[0]!.state).toBe('SLOT_TAKEN');
  });

  it('a 400 while the slot is still free is REJECTED (PROVIDER_REJECTED) and the appointment FAILED', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.inject({ kind: 'status-before-apply', status: 400, body: { message: 'Something is invalid' } }, { endpoint: 'E-22', times: 1 });
    const r = await book(s.lead, slot!.start);
    expect(r).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PROVIDER_REJECTED' } });
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'FAILED', failure_code: 'PROVIDER_REJECTED' });
  });

  for (const [status, kind, reason] of [
    [403, 'GHL_SCOPE_MISSING', 'FORBIDDEN'],
    [404, 'GHL_CONFIG_DRIFT', 'NOT_FOUND'],
  ] as const) {
    it(`a ${status}: window read but no free-slots read, REJECTED with ${kind}, appointment FAILED`, async () => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      h.fake.inject({ kind: 'status-before-apply', status, body: { message: 'nope' } }, { endpoint: 'E-22', times: 1 });
      const from = h.fake.requests.length;
      const r = await book(s.lead, slot!.start);
      expect(r).toMatchObject({ ok: false, error: { code: 'REJECTED', reason, attention: kind } });
      const reqs = since(from);
      const post = reqs.findIndex((x) => x.endpoint === 'E-22');
      expect(reqs.slice(post + 1).some((x) => x.endpoint === 'E-21')).toBe(true);
      expect(reqs.slice(post + 1).some((x) => x.endpoint === 'E-20')).toBe(false);
      expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'FAILED', failure_code: reason });
      expect((await h.attention(s.link.link_id, kind)).filter((a) => a.resolved_at === null).length).toBeGreaterThan(0);
    });
  }

  it('a 422 for a slot someone took is SLOT_TAKEN as well: window read, fresh free slots, no retry', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    let taken = false;
    h.fake.onRequest = (e) => {
      if (e.endpoint === 'E-22' && !taken) {
        taken = true;
        h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(slot!.start), Date.parse(slot!.end));
      }
    };
    h.fake.inject({ kind: 'status-before-apply', status: 422, body: { statusCode: 422, message: ['The slot you have selected is no longer available.'] } }, { endpoint: 'E-22', times: 1 });
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('SLOT_TAKEN');
    const reqs = since(from);
    const post = reqs.findIndex((x) => x.endpoint === 'E-22');
    expect(reqs[post]!.status).toBe(422);
    expect(reqs.slice(post + 1).some((x) => x.endpoint === 'E-21')).toBe(true);
    expect(reqs.slice(post + 1).some((x) => x.endpoint === 'E-20')).toBe(true);
    await h.drain(h.runner());
    expect(since(from, 'E-22')).toHaveLength(1);
    expect((await appts(s.link.link_id))[0]!.state).toBe('SLOT_TAKEN');
  });

  it('a 422 while the slot is still free is REJECTED (PROVIDER_REJECTED) and the appointment FAILED', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.inject({ kind: 'status-before-apply', status: 422, body: { statusCode: 422, message: ['contactId should not be empty'] } }, { endpoint: 'E-22', times: 1 });
    const r = await book(s.lead, slot!.start);
    expect(r).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PROVIDER_REJECTED', attention: 'GHL_OP_REJECTED' } });
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'FAILED', failure_code: 'PROVIDER_REJECTED' });
  });

  // Spec 13: a refusal is decided by reads; when such a read fails after its retries, the outcome is UNKNOWN.
  for (const [status, failing] of [
    [400, 'E-21'],
    [400, 'E-20'],
    [422, 'E-20'],
    [403, 'E-21'],
    [404, 'E-21'],
  ] as const) {
    it(`a ${status} whose ${failing} read then fails is UNKNOWN, never REJECTED, and nothing is sent again`, async () => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      let posted = false;
      h.fake.onRequest = (e) => {
        if (e.endpoint === 'E-22') posted = true;
      };
      h.fake.inject({ kind: 'status-before-apply', status, body: { statusCode: status, message: status === 422 ? ['refused'] : 'refused' } }, { endpoint: 'E-22', times: 1 });
      h.stub((e) => posted && e === failing, (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }), 1);
      const from = h.fake.requests.length;
      expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
      expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]).toMatchObject({ state: 'UNKNOWN', http_status: status });
      expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
      expect((await h.attention(s.link.link_id, 'GHL_BOOKING_UNKNOWN')).filter((a) => a.resolved_at === null)).toHaveLength(1);
      const kind = status === 403 ? 'GHL_SCOPE_MISSING' : status === 404 ? 'GHL_CONFIG_DRIFT' : null;
      if (kind) expect((await h.attention(s.link.link_id, kind)).filter((a) => a.resolved_at === null).length).toBeGreaterThan(0);
      await h.drain(h.runner(), 10);
      expect(since(from, 'E-22')).toHaveLength(1);
      expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
      expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('UNKNOWN');
    });
  }

  it('a 400 that GHL applied anyway, whose window read fails, is UNKNOWN and then BOOKED by a later read, with one POST', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    let posted = false;
    h.fake.onRequest = (e) => {
      if (e.endpoint === 'E-22') posted = true;
    };
    h.fake.inject({ kind: 'status-after-apply', status: 400, body: { statusCode: 400, message: 'refused' } }, { endpoint: 'E-22', times: 1 });
    h.stub((e) => posted && e === 'E-21', (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }), 1);
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', match_basis: 'MARKER' });
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });

  for (const status of [500, 409]) {
    it(`apply-then-${status} is UNKNOWN at once: never SLOT_TAKEN, never a second POST`, async () => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      h.fake.inject({ kind: 'status-after-apply', status, body: { message: 'conflict or error' } }, { endpoint: 'E-22', times: 1 });
      const from = h.fake.requests.length;
      expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
      const reqs = since(from);
      const post = reqs.findIndex((x) => x.endpoint === 'E-22');
      expect(reqs.slice(post + 1).some((x) => x.endpoint === 'E-20')).toBe(false);
      await h.drain(h.runner());
      expect(since(from, 'E-22')).toHaveLength(1);
      expect((await appts(s.link.link_id))[0]!.state).toBe('BOOKED');
      expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
    });
  }

  it('a 429 goes back to PREPARED and the booking goes through without a counted failure', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.stub((e) => e === 'E-22', (e) => ({ kind: 'RATE_LIMITED', endpoint: e, attempts: 1, waitMs: 1, source: 'remote', status: 429 }));
    const from = h.fake.requests.length;
    expect((await booked(await book(s.lead, slot!.start))).status).toBe('BOOKED');
    expect(since(from, 'E-22')).toHaveLength(1);
  });
});

// ---- rule M (spec 12.1): what counts as our event ----

describe('rule M: which GHL event is our booking', () => {
  const MIN30 = 30 * 60_000;
  const later = (v: unknown) => new Date(Date.parse(String(v)) + MIN30).toISOString();
  type Change = (e: Record<string, unknown>) => void;
  const openAttention = (linkId: string, kind: string) =>
    h.db.query<{ severity: string }>('SELECT severity FROM ghl_attention WHERE link_id = $1 AND kind = $2 AND resolved_at IS NULL', [linkId, kind]);

  /** Staff (or GHL) change our event just before the first read-back (E-23) of it answers. */
  function onFirstRead(change: Change): void {
    let done = false;
    h.fake.onRequest = (r) => {
      if (done || r.endpoint !== 'E-23') return;
      const e = h.fake.location(ALPHA).events.get(r.path.split('/').pop() ?? '');
      if (!e) return;
      done = true;
      change(e);
    };
  }

  /** A booking whose POST was applied but answered 500: UNKNOWN, so only the window read (E-21) can resolve it. */
  async function unknownBooking(): Promise<{ s: Setup; event: Record<string, unknown>; from: number }> {
    const s = await setup();
    const [slot] = await slotsOf(s);
    h.fake.inject({ kind: 'status-after-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-22', times: 1 });
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    const [event] = eventsOn(ALPHA, s.cal);
    expect(event).toBeTruthy();
    return { s, event: event!, from };
  }

  it('a read-back of an event GHL calls invalid is not our booking: it never becomes BOOKED', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    onFirstRead((e) => {
      e['appointmentStatus'] = 'invalid';
    });
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    await h.drain(h.runner(), 5);
    expect((await appts(s.link.link_id))[0]!.state).not.toBe('BOOKED');
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).not.toBe('CONFIRMED');
    expect(since(from, 'E-22')).toHaveLength(1);
  });

  const diverging: [string, Change][] = [
    ['end', (e) => void (e['endTime'] = later(e['endTime']))],
    ['contact', (e) => void (e['contactId'] = 'ctcSomeoneElse01')],
    ['calendar', (e) => void (e['calendarId'] = 'calSomewhereElse')],
    [
      'start,end',
      (e) => {
        e['startTime'] = later(e['startTime']);
        e['endTime'] = later(e['endTime']);
      },
    ],
  ];
  for (const [fields, change] of diverging) {
    it(`our marked event read back with another ${fields} is DIVERGED: critical attention, a human decides, nothing is cancelled`, async () => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      onFirstRead(change);
      const from = h.fake.requests.length;
      const r = await book(s.lead, slot!.start);
      expect(r).toMatchObject({ ok: false, error: { code: 'BOOKING_UNKNOWN', reason: `EVENT_DIFFERS:${fields}`, attention: 'GHL_DIVERGED' } });
      expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]).toMatchObject({ state: 'DIVERGED', failure_reason: `EVENT_DIFFERS:${fields}` });
      expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'UNKNOWN', failure_code: `EVENT_DIFFERS:${fields}`, ghl_event_id: null });
      expect((await openAttention(s.link.link_id, 'GHL_DIVERGED')).map((a) => a.severity)).toEqual(['critical']);
      await h.drain(h.runner());
      expect(since(from, 'E-22')).toHaveLength(1);
      expect(since(from, 'E-24')).toHaveLength(0);
      expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
    });
  }

  it('a DIVERGED booking has a way out: the lead is told a human decides, "absent" is refused, abandon frees the lead with no request, and the slot books again under a new marker', async () => {
    const s = await setup();
    const [slot, other] = await slotsOf(s);
    onFirstRead((e) => void (e['endTime'] = later(e['endTime'])));
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    const [op] = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    const [first] = await appts(s.link.link_id);
    expect(op).toMatchObject({ state: 'DIVERGED' });
    // Until a human decides, a new booking of the lead says why (not a retryable IN_PROGRESS), and reads nothing.
    const fromAsk = h.fake.requests.length;
    expect(await book(s.lead, other!.start)).toEqual({ contractVersion: 1, ok: false, error: { code: 'BOOKING_UNKNOWN', reason: 'EVENT_DIFFERS:end', attention: 'GHL_DIVERGED' } });
    expect(since(fromAsk)).toHaveLength(0);
    // Our event is in GHL (with another end): "it does not exist" is not an answer for it.
    await expect(resolveUnknownOp(h.db, h.t.admin, s.link, op!.ghl_op_id, 'confirm_absent')).rejects.toMatchObject({ status: 409, code: 'DIVERGED_EVENT_EXISTS' });
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('DIVERGED');
    const view = await resolveUnknownOp(h.db, h.t.admin, s.link, op!.ghl_op_id, 'abandon', 'staff keep the moved event in GHL');
    expect(view).toMatchObject({ state: 'CANCELLED', failure_reason: 'OPERATOR_ABANDONED_DIVERGED' });
    expect((await appts(s.link.link_id))[0]).toMatchObject({ appointment_id: first!.appointment_id, state: 'FAILED', failure_code: 'OPERATOR_ABANDONED' });
    expect(await openAttention(s.link.link_id, 'GHL_DIVERGED')).toHaveLength(0);
    expect(eventsOn(ALPHA, s.cal).filter((e) => e['deleted'] !== true)).toHaveLength(1);
    // A second answer is refused: the operation is no longer DIVERGED.
    await expect(resolveUnknownOp(h.db, h.t.admin, s.link, op!.ghl_op_id, 'abandon')).rejects.toMatchObject({ status: 409, code: 'NOT_UNKNOWN' });
    // Once staff remove the moved event, the same slot books again: a new key and marker, one new POST.
    h.fake.deleteEvent(ALPHA, String(eventsOn(ALPHA, s.cal)[0]!['id']));
    expect((await booked(await book(s.lead, slot!.start))).slot).toEqual(slot);
    const ops = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    expect(ops.map((o) => [o.operation_key.endsWith(':2'), o.state])).toEqual([
      [false, 'CANCELLED'],
      [true, 'CONFIRMED'],
    ]);
    const rows = await appts(s.link.link_id);
    expect(rows.map((a) => a.state)).toEqual(['FAILED', 'BOOKED']);
    expect(rows[1]!.marker).not.toBe(rows[0]!.marker);
    expect(since(from, 'E-22')).toHaveLength(2);
    expect(since(from, 'E-24')).toHaveLength(0);
  });

  it('times given as epoch milliseconds are the same instants: BOOKED, with the times stored', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    onFirstRead((e) => {
      e['startTime'] = Date.parse(String(e['startTime']));
      e['endTime'] = String(Date.parse(String(e['endTime'])));
    });
    expect(await booked(await book(s.lead, slot!.start))).toMatchObject({ status: 'BOOKED', matchBasis: 'MARKER' });
    const [row] = await appts(s.link.link_id);
    expect(ms(row!.external_starts_at)).toBe(Date.parse(slot!.start));
    expect(ms(row!.external_ends_at)).toBe(Date.parse(slot!.end));
  });

  it('a time it cannot parse is not a mismatch: the booking stays unproven until a read can parse it', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    let eventId = '';
    let original: unknown;
    onFirstRead((e) => {
      eventId = String(e['id']);
      original = e['startTime'];
      e['startTime'] = 'tomorrow';
    });
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    await h.drain(h.runner(), 5);
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('ACKNOWLEDGED');
    expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
    h.fake.location(ALPHA).events.get(eventId)!['startTime'] = original;
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', match_basis: 'MARKER' });
    expect(since(from, 'E-22')).toHaveLength(1);
  });

  it('in the window, an event without our marker that matches calendar, contact, start and end is ours by NATURAL_KEY', async () => {
    const { s, event, from } = await unknownBooking();
    event['title'] = 'Appointment';
    event['description'] = 'Renamed by staff';
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', match_basis: 'NATURAL_KEY', ghl_event_id: event['id'] });
    expect(since(from, 'E-22')).toHaveLength(1);
  });

  it('in the window, our marked event that GHL calls invalid is not ours: the booking stays UNKNOWN', async () => {
    const { s, event, from } = await unknownBooking();
    event['appointmentStatus'] = 'invalid';
    await h.drain(h.runner(), 5);
    expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('UNKNOWN');
    expect(since(from, 'E-22')).toHaveLength(1);
  });

  it('in the window, our marked event at another time is not a match: never BOOKED, never sent again', async () => {
    const { s, event, from } = await unknownBooking();
    event['startTime'] = later(event['startTime']);
    event['endTime'] = later(event['endTime']);
    await h.drain(h.runner(), 5);
    expect((await appts(s.link.link_id))[0]!.state).toBe('UNKNOWN');
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('UNKNOWN');
    expect(since(from, 'E-22')).toHaveLength(1);
  });
});

// ---- T-G19 slot holds ----

describe('T-G19 slot holds and serialization', () => {
  it('two leads booking one calendar at once are serialized: one slot goes to one lead, two slots to both', async () => {
    const s = await setup();
    const leads = [s.lead];
    for (let i = 0; i < 3; i++) {
      const lead = await h.lead(s.d);
      await withContact(s, lead);
      leads.push(lead);
    }
    const slots = await slotsOf(s);
    const from = h.fake.requests.length;
    const same = await Promise.all([book(leads[0]!, slots[0]!.start), book(leads[1]!, slots[0]!.start)]);
    expect(same.map(codeOf).sort()).toEqual(['OK', 'SLOT_TAKEN']);
    expect(since(from, 'E-22')).toHaveLength(1);
    const two = await Promise.all([book(leads[2]!, slots[2]!.start), book(leads[3]!, slots[4]!.start)]);
    expect(two.map(codeOf)).toEqual(['OK', 'OK']);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(3);
    const ops = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    expect(new Set(ops.map((o) => o.dedupe_scope))).toEqual(new Set([`cal:${s.cal}`]));
  });

  it('the younger of two overlapping picks gets the slot-hold refusal at the claim and nothing is sent', async () => {
    const s = await setup();
    const older = await h.lead(s.d);
    await withContact(s, older);
    const [slot] = await slotsOf(s);
    // The younger booking's reconcile-first read keeps failing, so it stays PREPARED after the request returns.
    h.stub((e) => e === 'E-21', (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }), 100);
    const r = await book(s.lead, slot!.start);
    expect(codeOf(r)).toBe('IN_PROGRESS');
    h.clearStubs();
    // An older overlapping booking (as a race between two prepares would leave it).
    const contact = (await h.db.one<{ ghl_contact_id: string }>('SELECT ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $1', [older.leadId]))!.ghl_contact_id;
    await h.db.query(
      `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref, lead_id,
                                     ghl_contact_id, calendar_id, slot_start, slot_end, location_timezone, request_id, state, approved_by, approval_ref, created_at)
       VALUES ('gap_older_hold_1', $1, $2, $3, $4, 'sandbox', 'LEAD', $5, $5, $6, $7, $8, $9, $10, 'req-older-hold', 'BOOKING', 'operator', 'synthetic', now() - interval '1 hour')`,
      [s.d.tenantId, s.d.dealershipId, s.link.link_id, ALPHA, older.leadId, contact, s.cal, new Date(Date.parse(slot!.start) + 30 * 60_000).toISOString(), new Date(Date.parse(slot!.end) + 30 * 60_000).toISOString(), CHI],
    );
    const from = h.fake.requests.length;
    await h.drain(h.runner());
    expect(since(from, 'E-22')).toHaveLength(0);
    expect((await apptsOfLead(s.lead.leadId))[0]!.state).toBe('SLOT_TAKEN');
    const [op] = (await h.ops(s.link.link_id, 'APPOINTMENT_CREATE')).filter((o) => o.lead_id === s.lead.leadId);
    expect(op).toMatchObject({ state: 'REJECTED', failure_reason: 'SLOT_HELD' });
    await h.db.query("UPDATE ghl_appointments SET state = 'FAILED' WHERE appointment_id = 'gap_older_hold_1'");
  });

  it("a slot held by another lead's UNKNOWN booking is never sent, even when GHL's free slots still list it (no op row)", async () => {
    const s = await setup();
    const other = await h.lead(s.d);
    await withContact(s, other);
    const [slot] = await slotsOf(s);
    h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
    expect(codeOf(await book(s.lead, slot!.start))).toBe('BOOKING_UNKNOWN');
    h.clearStubs();
    const from = h.fake.requests.length;
    const r = await book(other, slot!.start);
    expect(codeOf(r)).toBe('SLOT_TAKEN');
    expect(since(from, 'E-22')).toHaveLength(0);
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE')).filter((o) => o.lead_id === other.leadId)).toHaveLength(0);
    expect((await apptsOfLead(other.leadId))[0]!.state).toBe('SLOT_TAKEN');
  });
});

// ---- idempotency, restarts ----

describe('idempotency and restarts', () => {
  it('the same requestId returns the same result; another requestId for a booked lead is ALREADY_BOOKED', async () => {
    const s = await setup();
    const slots = await slotsOf(s);
    const from = h.fake.requests.length;
    const first = await book(s.lead, slots[0]!.start, { requestId: 'bk-same-1' });
    const second = await book(s.lead, slots[0]!.start, { requestId: 'bk-same-1' });
    expect(second).toEqual(first);
    expect(codeOf(await book(s.lead, slots[1]!.start, { requestId: 'bk-same-2' }))).toBe('ALREADY_BOOKED');
    expect(since(from, 'E-22')).toHaveLength(1);
    const otherLead = await h.lead(s.d);
    expect(await book(otherLead, slots[2]!.start, { requestId: 'bk-same-1' })).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'REQUEST_ID_REUSED' } });
    // The same id with another slot is a reuse too; the same instant written in UTC is the same request.
    expect(await book(s.lead, slots[1]!.start, { requestId: 'bk-same-1' })).toEqual({ contractVersion: 1, ok: false, error: { code: 'REJECTED', reason: 'REQUEST_ID_REUSED' } });
    expect(await book(s.lead, new Date(Date.parse(slots[0]!.start)).toISOString(), { requestId: 'bk-same-1' })).toEqual(first);
    expect(since(from, 'E-22')).toHaveLength(1);
  });

  it('a replay returns the stored result whatever the link is now (write mode OFF, paused, another zone, GHL off) and sends nothing', async () => {
    const s = await setup();
    const [slot, next] = await slotsOf(s);
    const requestId = `bk-replay-${++reqSeq}`;
    const first = await booked(await book(s.lead, slot!.start, { requestId }));
    // An in-flight one as well: its window read failed, so it is still PREPARED.
    const lead2 = await h.lead(s.d);
    await withContact(s, lead2);
    const flightId = `bk-replay-${++reqSeq}`;
    h.stub((e) => e === 'E-21', (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }));
    const inFlight = await book(lead2, next!.start, { requestId: flightId });
    h.clearStubs();
    expect(inFlight).toEqual({ contractVersion: 1, ok: false, error: { code: 'IN_PROGRESS', retryable: true } });
    const from = h.fake.requests.length;
    const changes = [
      "UPDATE ghl_location_links SET write_mode = 'OFF' WHERE link_id = $1",
      "UPDATE ghl_location_links SET write_mode = 'TESTMARKET', state = 'PAUSED', paused_reason = 'synthetic pause' WHERE link_id = $1",
      "UPDATE ghl_location_links SET state = 'ACTIVE', paused_reason = NULL, location_timezone = 'America/Denver' WHERE link_id = $1",
    ];
    for (const sql of changes) {
      await h.db.query(sql, [s.link.link_id]);
      expect(await book(s.lead, slot!.start, { requestId })).toEqual(first);
      if (!sql.includes('Denver')) expect(await book(lead2, next!.start, { requestId: flightId })).toEqual(inFlight);
    }
    const ghlOff: Cloud = { ...h.t.cloud, ghl: undefined };
    expect(await book(s.lead, slot!.start, { requestId, cloud: ghlOff })).toEqual(first);
    expect(await book(lead2, next!.start, { requestId: flightId, cloud: ghlOff })).toEqual(inFlight);
    expect(since(from)).toHaveLength(0);
    // Allowed again, the replay drives the in-flight booking on.
    await h.db.query("UPDATE ghl_location_links SET location_timezone = $2 WHERE link_id = $1", [s.link.link_id, CHI]);
    expect((await booked(await book(lead2, next!.start, { requestId: flightId }))).status).toBe('BOOKED');
  });

  it('another requestId while a booking is UNKNOWN is IN_PROGRESS and sends nothing', async () => {
    const s = await setup();
    const slots = await slotsOf(s);
    h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
    expect(codeOf(await book(s.lead, slots[0]!.start))).toBe('BOOKING_UNKNOWN');
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slots[1]!.start))).toBe('IN_PROGRESS');
    expect(since(from)).toHaveLength(0);
  });

  it('a cloud restart mid-booking (a new Cloud instance on the same DB) never creates a second appointment', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const dying = h.runner({
      hooks: {
        afterSend: () => {
          throw new Error('runner died after the send');
        },
      },
    });
    const requestId = `bk-restart-${++reqSeq}`;
    const from = h.fake.requests.length;
    await expect(book(s.lead, slot!.start, { requestId, runner: dying })).rejects.toThrow('runner died');
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 400)); // past the 300 ms lease

    const cloud2: Cloud = h.freshCloud();
    expect(cloud2.ghl).not.toBe(h.t.cloud.ghl);
    const runner2 = new GhlRunner(cloud2, { sweeps: [], timing: FAST_TIMING });
    const meanwhile = await book(s.lead, slot!.start, { requestId, runner: runner2, cloud: cloud2 });
    expect(['BOOKING_UNKNOWN', 'IN_PROGRESS', 'OK']).toContain(codeOf(meanwhile));
    await h.drain(runner2);
    const r = await booked(await book(s.lead, slot!.start, { requestId, runner: runner2, cloud: cloud2 }));
    expect(r.status).toBe('BOOKED');
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });

  it('two requests with the same requestId at once: the second is IN_PROGRESS (202), one appointment, and the status by requestId shows the first', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const requestId = `bk-twin-${++reqSeq}`;
    const from = h.fake.requests.length;
    const [a, b] = await Promise.all([book(s.lead, slot!.start, { requestId }), book(s.lead, slot!.start, { requestId })]);
    const codes = [a, b].map((x) => (x.ok ? 'BOOKED' : x.error.code)).sort();
    expect(codes).toEqual(['BOOKED', 'IN_PROGRESS']);
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
    const rows = await appts(s.link.link_id);
    expect(rows).toHaveLength(1);
    const st = await getBookingStatus(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, requestId });
    expect(st.bookings).toHaveLength(1);
    expect(st.bookings[0]).toMatchObject({ appointmentId: rows[0]!.appointment_id, state: 'BOOKED', verified: true, requestId });
    expect((await booked(await book(s.lead, slot!.start, { requestId }))).status).toBe('BOOKED');
    expect(since(from, 'E-22')).toHaveLength(1);
  });
});

// ---- walls and typed errors ----

describe('platform wall, T-G28 and typed errors', () => {
  it('a facebook_marketplace lead is refused before any request on every link, sandbox TESTMARKET included', async () => {
    const d = await h.dealer();
    const configs = [
      { environment: 'sandbox' as const, writeMode: 'TESTMARKET' as const },
      { environment: 'sandbox' as const, writeMode: 'OFF' as const },
      { environment: 'production' as const, writeMode: 'SYNTHETIC_ONLY' as const },
    ];
    for (const c of configs) {
      const link = await h.link(d, c);
      await h.db.query("UPDATE ghl_location_links SET location_timezone = 'America/Chicago' WHERE link_id = $1", [link.link_id]);
      const fb = await h.lead(d, { platform: 'facebook_marketplace' });
      const from = h.fake.requests.length;
      const start = new Date(Date.now() + 2 * DAY).toISOString();
      const r = await book(fb, start);
      expect(r).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PLATFORM_NOT_TESTMARKET' } });
      const a = await availability(h.t.cloud, staffActor(), { tenantId: d.tenantId, dealershipId: d.dealershipId, leadId: fb.leadId });
      expect(a).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PLATFORM_NOT_TESTMARKET' } });
      expect(since(from)).toHaveLength(0);
      expect(await apptsOfLead(fb.leadId)).toHaveLength(0);
    }
  });

  it('T-G28: a testmarket lead against a production link is refused, with no row and no request', async () => {
    const d = await h.dealer();
    const link = await h.link(d, { environment: 'production' });
    await h.db.query("UPDATE ghl_location_links SET location_timezone = 'America/Chicago' WHERE link_id = $1", [link.link_id]);
    const lead = await h.lead(d);
    const from = h.fake.requests.length;
    const r = await book(lead, new Date(Date.now() + 2 * DAY).toISOString());
    expect(r).toMatchObject({ ok: false, error: { code: 'REJECTED', reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' } });
    expect(since(from)).toHaveLength(0);
    expect(await apptsOfLead(lead.leadId)).toHaveLength(0);
  });

  it('typed errors: write mode OFF is DISABLED, incomplete buyer info is NEEDS_CONTACT_INFO, an unlisted time is SLOT_NOT_AVAILABLE', async () => {
    const s = await setup({ contact: false });
    const slots = await slotsOf(s);
    expect(codeOf(await book(s.lead, slots[0]!.start))).toBe('NEEDS_CONTACT_INFO');
    await withContact(s, s.lead);
    const unlisted = new Date(Date.parse(slots[0]!.start) + 17 * 60_000).toISOString();
    expect(codeOf(await book(s.lead, unlisted))).toBe('SLOT_NOT_AVAILABLE');
    await h.db.query("UPDATE ghl_location_links SET write_mode = 'OFF' WHERE link_id = $1", [s.link.link_id]);
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slots[0]!.start))).toBe('DISABLED');
    expect(since(from)).toHaveLength(0);
    expect(await apptsOfLead(s.lead.leadId)).toHaveLength(0);
  });

  it('slot time: one without Z or an offset, a date alone, epoch digits or an impossible date is refused before any request; the UTC form of a slot is the same slot', async () => {
    const s = await setup();
    const slots = await slotsOf(s);
    const start = slots[0]!.start; // in the location zone, such as 2026-11-16T09:00:00-06:00
    const bad = [
      start.slice(0, 19), // no zone: Date.parse would read it in the host zone
      start.slice(0, 16),
      start.slice(0, 10),
      String(Date.parse(start)),
      `${start.slice(0, 4)}-02-30T09:00:00-06:00`, // Date.parse rolls it over to March
      `${start.slice(0, 10)}T24:00:00Z`,
    ];
    const ask = { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId };
    const refused = { contractVersion: 1, ok: false, error: { code: 'SLOT_NOT_AVAILABLE', reason: 'TIME_NOT_ISO_WITH_OFFSET' } };
    const from = h.fake.requests.length;
    for (const slotStart of bad) {
      expect(await book(s.lead, slotStart)).toEqual(refused);
      expect(await checkSlot(h.t.cloud, staffActor(), { ...ask, slotStart })).toEqual(refused);
    }
    expect(since(from)).toHaveLength(0);
    expect(await apptsOfLead(s.lead.leadId)).toHaveLength(0);
    const utc = new Date(Date.parse(start)).toISOString();
    expect(await checkSlot(h.t.cloud, staffActor(), { ...ask, slotStart: utc })).toMatchObject({ ok: true, status: 'AVAILABLE', slot: { slotId: slots[0]!.slotId } });
    expect((await booked(await book(s.lead, utc))).slot).toEqual(slots[0]);
  });
});

// ---- rebook, sweep ----

describe('rebook after the slot and the reconcile sweep', () => {
  const past = () => Date.now() - 10 * DAY;

  async function bookedInPast(s: Setup, lead = s.lead): Promise<{ eventId: string; slot: GhlSlot }> {
    const now = past();
    const [slot] = await slotsOf(s, { now, lead });
    const r = await bookedForSetup(lead, slot!.start, { now });
    return { eventId: r.ghlEventId, slot: slot! };
  }

  it('a no-show then a rebook gives one CLOSED and one BOOKED row and two events in GHL', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    h.fake.setEventStatus(ALPHA, eventId, 'noshow');
    const [next] = await slotsOf(s);
    const from = h.fake.requests.length;
    await booked(await book(s.lead, next!.start));
    const reqs = since(from);
    expect(reqs.findIndex((x) => x.endpoint === 'E-23' && x.path.endsWith(eventId))).toBeLessThan(reqs.findIndex((x) => x.endpoint === 'E-22'));
    const rows = await appts(s.link.link_id);
    expect(rows.map((x) => x.state)).toEqual(['CLOSED', 'BOOKED']);
    expect(rows[0]!.verified_status).toBe('noshow');
    expect(ms(rows[0]!.closed_at)).toBeGreaterThanOrEqual(ms(rows[0]!.slot_end));
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(2);
  });

  it('a booked slot still in the future gives ALREADY_BOOKED and sends no create', async () => {
    const s = await setup();
    const slots = await slotsOf(s);
    await bookedForSetup(s.lead, slots[0]!.start);
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slots[3]!.start))).toBe('ALREADY_BOOKED');
    expect(since(from, 'E-22')).toHaveLength(0);
  });

  it('a failed read of the old event returns a typed retryable error and changes nothing', async () => {
    const s = await setup();
    await bookedInPast(s);
    const [next] = await slotsOf(s);
    h.stub((e) => e === 'E-23', (e) => ({ kind: 'NOT_SENT', endpoint: e, attempts: 1, code: 'ECONNREFUSED' }));
    const from = h.fake.requests.length;
    const r = await book(s.lead, next!.start);
    expect(r).toMatchObject({ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', retryable: true } });
    expect((await appts(s.link.link_id)).map((x) => x.state)).toEqual(['BOOKED']);
    expect(since(from, 'E-22')).toHaveLength(0);
  });

  it('after the slot: CLOSED with the verified status; showed also moves the stage to APPOINTMENT_COMPLETED; CLOSED rows are not read again', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    h.fake.setEventStatus(ALPHA, eventId, 'showed');
    expect(await runBookingSweep(h.t.cloud)).toBeGreaterThan(0);
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'CLOSED', verified_status: 'showed' });
    expect(ms(row!.closed_at)).toBeGreaterThanOrEqual(ms(row!.slot_end));
    await h.drain(h.runner());
    const opp = await h.db.one<{ last_written_stage_key: string | null }>('SELECT last_written_stage_key FROM ghl_opportunities WHERE link_id = $1', [s.link.link_id]);
    expect(opp?.last_written_stage_key).toBe('APPOINTMENT_COMPLETED');
    const from = h.fake.requests.length;
    await runBookingSweep(h.t.cloud);
    expect(since(from).filter((x) => x.path.endsWith(eventId))).toHaveLength(0);
  });

  it('a no-show or a staff cancel after the slot: CLOSED with attention and no stage change; a past event GHL still lists is never CANCELLED', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    h.fake.setEventStatus(ALPHA, eventId, 'noshow');
    const lead2 = await h.lead(s.d);
    await withContact(s, lead2);
    const second = await bookedInPast(s, lead2);
    const lead3 = await h.lead(s.d);
    await withContact(s, lead3);
    const third = await bookedInPast(s, lead3);
    h.fake.setEventStatus(ALPHA, third.eventId, 'cancelled');
    await runBookingSweep(h.t.cloud);
    const rows = await appts(s.link.link_id);
    expect(rows.map((x) => [x.ghl_event_id, x.state, x.verified_status])).toEqual([
      [eventId, 'CLOSED', 'noshow'],
      [second.eventId, 'CLOSED', 'confirmed'],
      [third.eventId, 'CLOSED', 'cancelled'],
    ]);
    const att = (await h.db.query<{ appointment_id: string | null; kind: string }>("SELECT appointment_id, kind FROM ghl_attention WHERE link_id = $1 AND kind = 'GHL_APPOINTMENT_CHANGED' AND resolved_at IS NULL", [s.link.link_id])).map((a) => a.appointment_id);
    expect(att.sort()).toEqual([rows[0]!.appointment_id, rows[2]!.appointment_id].sort());
    await h.drain(h.runner());
    const opp = await h.db.query<{ last_written_stage_key: string | null }>('SELECT last_written_stage_key FROM ghl_opportunities WHERE link_id = $1', [s.link.link_id]);
    expect(opp.map((o) => o.last_written_stage_key)).not.toContain('APPOINTMENT_COMPLETED');
  });

  it('cancelled or deleted in GHL before the slot: CANCELLED, changed_externally, with attention', async () => {
    const s = await setup();
    const slots = await slotsOf(s);
    const a = await bookedForSetup(s.lead, slots[0]!.start);
    const lead2 = await h.lead(s.d);
    await withContact(s, lead2);
    const b = await bookedForSetup(lead2, slots[2]!.start);
    h.fake.setEventStatus(ALPHA, a.ghlEventId, 'cancelled');
    h.fake.deleteEvent(ALPHA, b.ghlEventId);
    await runBookingSweep(h.t.cloud);
    const rows = await appts(s.link.link_id);
    expect(rows.map((x) => [x.state, x.changed_externally])).toEqual([
      ['CANCELLED', true],
      ['CANCELLED', true],
    ]);
    expect((await h.attention(s.link.link_id, 'GHL_APPOINTMENT_CHANGED')).filter((x) => x.resolved_at === null)).toHaveLength(2);
  });

  /** Staff move our event in GHL: both its times shift by `byMs`. Returns its new times. */
  function moveEvent(eventId: string, byMs: number): { start: number; end: number } {
    const e = h.fake.location(ALPHA).events.get(eventId)!;
    e['startTime'] = new Date(Date.parse(String(e['startTime'])) + byMs).toISOString();
    e['endTime'] = new Date(Date.parse(String(e['endTime'])) + byMs).toISOString();
    return { start: Date.parse(String(e['startTime'])), end: Date.parse(String(e['endTime'])) };
  }
  const openChanged = async (linkId: string) => (await h.attention(linkId, 'GHL_APPOINTMENT_CHANGED')).filter((x) => x.resolved_at === null);

  it('an event staff moved to a later time is not closed at the old slot end: the sweep keeps it BOOKED with the new times and attention, and a rebook gives ALREADY_BOOKED with no create', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    const moved = moveEvent(eventId, 12 * DAY);
    expect(await runBookingSweep(h.t.cloud)).toBeGreaterThan(0);
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', changed_externally: true, closed_at: null });
    expect([ms(row!.external_starts_at), ms(row!.external_ends_at)]).toEqual([moved.start, moved.end]);
    expect(await openChanged(s.link.link_id)).toHaveLength(1);
    const [next] = await slotsOf(s);
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, next!.start))).toBe('ALREADY_BOOKED');
    expect(since(from)).toHaveLength(0);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });

  it('a rebook reads the old event first: one staff moved to a later time still stands, so ALREADY_BOOKED, the move is recorded and nothing is created', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    const moved = moveEvent(eventId, 12 * DAY);
    const [next] = await slotsOf(s);
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, next!.start))).toBe('ALREADY_BOOKED');
    expect(since(from).filter((x) => x.endpoint === 'E-23' && x.path.endsWith(eventId))).toHaveLength(1);
    expect(since(from, 'E-22')).toHaveLength(0);
    const rows = await appts(s.link.link_id);
    expect(rows.map((x) => [x.state, x.changed_externally, ms(x.external_ends_at)])).toEqual([['BOOKED', true, moved.end]]);
    expect(await openChanged(s.link.link_id)).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });

  it('an event staff moved to an earlier time stays BOOKED to its booked slot (never closed before it) with the move recorded; after that slot a rebook closes it and books again', async () => {
    const s = await setup();
    const slots = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slots[0]!.start);
    const moved = moveEvent(r.ghlEventId, -10 * DAY);
    await runBookingSweep(h.t.cloud);
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', changed_externally: true, closed_at: null });
    expect([ms(row!.external_starts_at), ms(row!.external_ends_at)]).toEqual([moved.start, moved.end]);
    expect(await openChanged(s.link.link_id)).toHaveLength(1);
    expect(codeOf(await book(s.lead, slots[3]!.start))).toBe('ALREADY_BOOKED');
    const after = ms(row!.slot_end) + HOUR;
    const [next] = await slotsOf(s, { now: after });
    await booked(await book(s.lead, next!.start, { now: after }));
    const rows = await appts(s.link.link_id);
    expect(rows.map((x) => [x.state, x.verified_status])).toEqual([['CLOSED', 'confirmed'], ['BOOKED', 'confirmed']]);
    expect(ms(rows[0]!.closed_at)).toBeGreaterThanOrEqual(ms(rows[0]!.slot_end));
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(2);
  });

  // A 404 for a booked event is a delete only when GHL still lists its calendar (E-19) and no longer lists the event
  // (E-21); a missing calendar or location is config drift.
  const openDrift = (linkId: string) =>
    h.db.query<{ appointment_id: string | null }>("SELECT appointment_id FROM ghl_attention WHERE link_id = $1 AND kind = 'GHL_CONFIG_DRIFT' AND resolved_at IS NULL", [linkId]);

  it('a 404 for a booked event GHL still lists among its calendar events is not a delete: the sweep keeps it BOOKED and opens nothing', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    h.fake.hiddenEvents.add(r.ghlEventId);
    const from = h.fake.requests.length;
    expect(await runBookingSweep(h.t.cloud)).toBeGreaterThan(0);
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', changed_externally: false, cancelled_at: null, verified_status: 'confirmed' });
    expect(await openChanged(s.link.link_id)).toHaveLength(0);
    expect(await openDrift(s.link.link_id)).toHaveLength(0);
    expect(since(from, 'E-21').filter((x) => x.query['calendarId'] === s.cal)).toHaveLength(1);
  });

  it('a 404 for a booked event whose calendar GHL no longer lists is config drift, never a cancel; with the calendar back and the event gone, the next sweep cancels it and resolves the drift', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    const cal = h.fake.removeCalendar(ALPHA, s.cal);
    h.fake.hiddenEvents.add(r.ghlEventId);
    await runBookingSweep(h.t.cloud);
    let [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', changed_externally: false, cancelled_at: null });
    expect((await openDrift(s.link.link_id)).map((x) => x.appointment_id)).toEqual([row!.appointment_id]);
    expect(await openChanged(s.link.link_id)).toHaveLength(0);

    h.fake.addCalendar(ALPHA, cal);
    h.fake.hiddenEvents.delete(r.ghlEventId);
    h.fake.purgeEvent(ALPHA, r.ghlEventId);
    await runBookingSweep(h.t.cloud);
    [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'CANCELLED', changed_externally: true, verified_status: 'deleted' });
    expect(await openDrift(s.link.link_id)).toHaveLength(0);
    expect(await openChanged(s.link.link_id)).toHaveLength(1);
  });

  it('a rebook whose old event answers 404 on a calendar GHL no longer lists is refused as retryable with drift open, before any slot read or create', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    const [next] = await slotsOf(s);
    h.fake.removeCalendar(ALPHA, s.cal);
    h.fake.hiddenEvents.add(eventId);
    const from = h.fake.requests.length;
    const r = await book(s.lead, next!.start);
    expect(r).toMatchObject({ ok: false, error: { code: 'PROVIDER_UNAVAILABLE', reason: 'PREVIOUS_APPOINTMENT_UNREADABLE', retryable: true } });
    expect(since(from, 'E-20')).toHaveLength(0);
    expect(since(from, 'E-22')).toHaveLength(0);
    expect((await appts(s.link.link_id)).map((x) => x.state)).toEqual(['BOOKED']);
    expect(await openDrift(s.link.link_id)).toHaveLength(1);
  });

  // ghl-6: a booking whose link is no longer ACTIVE (staff replaced the link; the old one is DISABLED) cannot be read:
  // nothing is ever sent through that link. A PAUSED old link cannot sit beside an ACTIVE one (one link that is not
  // DISABLED per dealership and per location), so the replaced link is the case a rebook meets.
  /** Staff replace the dealership's link: the old one becomes DISABLED, the new one gets its own calendar. */
  async function relink(s: Setup): Promise<Setup> {
    const created = await h.link(s.d);
    const cal = `calBk${String(++calSeq).padStart(3, '0')}`;
    h.fake.addCalendar(ALPHA, { id: cal, name: `Booking ${calSeq}` });
    await h.db.query(`UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1`, [
      created.link_id,
      cal,
      CHI,
      JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
    ]);
    const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
    const next = { ...s, link, cal };
    // The same GHL contact, now reached through the new link (a lead sync on the same location keeps its operation keys).
    await h.db.query(
      `INSERT INTO ghl_lead_sync (lead_id, link_id, tenant_id, dealership_id, ghl_location_id, environment, status, ghl_contact_id)
       SELECT lead_id, $2, tenant_id, dealership_id, ghl_location_id, environment, status, ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $3 AND link_id = $1`,
      [s.link.link_id, link.link_id, s.lead.leadId],
    );
    expect((await h.db.one<{ ghl_contact_id: string | null }>('SELECT ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [s.lead.leadId, link.link_id]))?.ghl_contact_id).toBeTruthy();
    expect((await h.db.one<{ state: string }>('SELECT state FROM ghl_location_links WHERE link_id = $1', [s.link.link_id]))!.state).toBe('DISABLED');
    return next;
  }

  it('a no-show on a replaced (DISABLED) link no longer blocks a rebook: the old row is CLOSED unverified with attention, never CANCELLED, nothing is read through the old link, and the new booking is made on the active link', async () => {
    const s = await setup();
    const { eventId } = await bookedInPast(s);
    const s2 = await relink(s);
    const [next] = await slotsOf(s2);
    const from = h.fake.requests.length;
    const r = await booked(await book(s.lead, next!.start));
    expect(since(from).filter((x) => x.path.includes(eventId))).toHaveLength(0);
    expect(since(from, 'E-22')).toHaveLength(1);
    const [old] = await appts(s.link.link_id);
    expect(old).toMatchObject({ state: 'CLOSED', verified_status: 'UNVERIFIED_LINK_INACTIVE', cancelled_at: null, ghl_event_id: eventId, changed_externally: false });
    expect(ms(old!.closed_at)).toBeGreaterThanOrEqual(ms(old!.slot_end));
    expect(await appts(s2.link.link_id)).toMatchObject([{ state: 'BOOKED', ghl_event_id: r.ghlEventId }]);
    // The old event in GHL is left as it was: never cancelled.
    expect(h.fake.location(ALPHA).events.get(eventId)!['appointmentStatus']).toBe('confirmed');
    // One open item, on the active link (where staff look), naming the old appointment. (Issue #363: the salesperson
    // text's own item, GHL_NOTIFY_NOT_CONFIGURED since this test has no salesperson route, is a separate concern.)
    const items = await h.db.query<{ link_id: string; kind: string; summary: string; details: Record<string, unknown> }>(
      "SELECT link_id, kind, summary, details FROM ghl_attention WHERE appointment_id = $1 AND resolved_at IS NULL AND kind NOT LIKE 'GHL_NOTIFY_%'",
      [old!.appointment_id],
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ link_id: s2.link.link_id, kind: 'GHL_CONFIG_DRIFT', details: { old_link_id: s.link.link_id, ghl_event_id: eventId } });
    expect(items[0]!.summary).toMatch(/could not be read/);
    const audits = await h.db.query<{ action: string }>("SELECT action FROM audit_events WHERE target = $1 AND action = 'GHL_APPOINTMENT_CLOSED_UNVERIFIED'", [old!.appointment_id]);
    expect(audits).toHaveLength(1);
    // The closed row is never read again, and the lead now has its one open booking.
    const again = h.fake.requests.length;
    await runBookingSweep(h.t.cloud);
    expect(since(again).filter((x) => x.path.includes(eventId))).toHaveLength(0);
  });

  it('a future booking on a replaced (DISABLED) link still answers ALREADY_BOOKED and sends nothing', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    await bookedForSetup(s.lead, slot!.start);
    const s2 = await relink(s);
    const slots = await slotsOf(s2);
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slots[3]!.start))).toBe('ALREADY_BOOKED');
    expect(since(from)).toHaveLength(0);
    expect((await appts(s.link.link_id)).map((x) => x.state)).toEqual(['BOOKED']);
    expect(await appts(s2.link.link_id)).toHaveLength(0);
  });

  it('GHL status words are read in any case: a future event "Cancelled" in GHL is CANCELLED by the sweep; a past "NoShow" closes with attention', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    h.fake.setEventStatus(ALPHA, r.ghlEventId, 'Cancelled');
    const lead2 = await h.lead(s.d);
    await withContact(s, lead2);
    const past2 = await bookedInPast(s, lead2);
    h.fake.setEventStatus(ALPHA, past2.eventId, 'NoShow');
    await runBookingSweep(h.t.cloud);
    const rows = await appts(s.link.link_id);
    expect(rows.find((x) => x.ghl_event_id === r.ghlEventId)).toMatchObject({ state: 'CANCELLED', changed_externally: true, verified_status: 'Cancelled' });
    expect(rows.find((x) => x.ghl_event_id === past2.eventId)).toMatchObject({ state: 'CLOSED', verified_status: 'NoShow' });
    expect(await openChanged(s.link.link_id)).toHaveLength(2);
  });
});

// ---- T-G20 / T-G35 cancel ----

describe('T-G20 and T-G35 cancel', () => {
  it('T-G20: cancels by status (PUT appointmentStatus cancelled) and verifies with a read', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    const from = h.fake.requests.length;
    const c = await cancelAppointment(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, ghlEventId: r.ghlEventId }, { runner: h.runner() });
    expect(c).toMatchObject({ ok: true, status: 'CANCELLED', appointmentId: r.appointmentId });
    expect(bodies.filter((b) => b.endpoint === 'E-24').map((b) => b.body)).toEqual([{ appointmentStatus: 'cancelled' }]);
    const reqs = since(from);
    const put = reqs.findIndex((x) => x.endpoint === 'E-24');
    expect(reqs.slice(put + 1).some((x) => x.endpoint === 'E-23' && x.path.endsWith(r.ghlEventId))).toBe(true);
    expect(h.fake.location(ALPHA).events.get(r.ghlEventId)!['appointmentStatus']).toBe('cancelled');
    expect((await appts(s.link.link_id))[0]!.state).toBe('CANCELLED');
    const [op] = await h.ops(s.link.link_id, 'APPOINTMENT_CANCEL');
    expect(op).toMatchObject({ state: 'CONFIRMED', operation_key: `ghl_appt_cancel:${r.appointmentId}` });
  });

  it('T-G20: an ambiguous cancel is resolved by a read, never sent again', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    h.fake.inject({ kind: 'status-after-apply', status: 502, body: { message: 'bad gateway' } }, { endpoint: 'E-24', times: 1 });
    const from = h.fake.requests.length;
    const c = await cancelAppointment(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, ghlEventId: r.ghlEventId }, { runner: h.runner() });
    expect(codeOf(c)).toBe('BOOKING_UNKNOWN');
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]!.state).toBe('CANCELLED');
    expect(since(from, 'E-24')).toHaveLength(1);
  });

  // ghl-6: a 404 for the event is a delete only when GHL still lists its calendar (E-19) and no longer lists the event
  // (E-21), the same probe the sweep uses; a missing calendar or location is config drift, never a confirmed cancel.
  const cancelOf = (s: Setup, eventId: string) =>
    cancelAppointment(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, ghlEventId: eventId }, { runner: h.runner() });
  const driftOf = (appointmentId: string) =>
    h.db.query("SELECT 1 FROM ghl_attention WHERE appointment_id = $1 AND kind = 'GHL_CONFIG_DRIFT' AND resolved_at IS NULL", [appointmentId]);

  it('a cancel whose event answers 404 on a calendar GHL no longer lists is config drift: nothing is sent, the cancel is not confirmed and the booking stays BOOKED', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    const cal = h.fake.removeCalendar(ALPHA, s.cal);
    h.fake.hiddenEvents.add(r.ghlEventId);
    const from = h.fake.requests.length;
    expect(codeOf(await cancelOf(s, r.ghlEventId))).toBe('IN_PROGRESS');
    await h.drain(h.runner(), 5);
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', cancelled_at: null });
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CANCEL'))[0]!.state).toBe('PREPARED');
    expect(await driftOf(r.appointmentId)).toHaveLength(1);
    expect(since(from, 'E-19').length).toBeGreaterThan(0);
    expect(since(from, 'E-24')).toHaveLength(0);
    // GHL lists the calendar and the event again: the cancel goes ahead, once, and the drift item is resolved.
    h.fake.addCalendar(ALPHA, cal);
    h.fake.hiddenEvents.delete(r.ghlEventId);
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]!.state).toBe('CANCELLED');
    expect(since(from, 'E-24')).toHaveLength(1);
    expect(await driftOf(r.appointmentId)).toHaveLength(0);
  });

  it('a cancel whose read-back answers 404 on a calendar GHL no longer lists is not confirmed: BOOKING_UNKNOWN, drift open, still BOOKED', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    let put = false;
    let removed: FakeCalendar | null = null;
    h.fake.onRequest = (x) => {
      if (x.endpoint === 'E-24') put = true;
      else if (put && !removed && x.endpoint === 'E-23') {
        removed = h.fake.removeCalendar(ALPHA, s.cal);
        h.fake.hiddenEvents.add(r.ghlEventId);
      }
    };
    expect(codeOf(await cancelOf(s, r.ghlEventId))).toBe('BOOKING_UNKNOWN');
    expect(removed).not.toBeNull();
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'BOOKED', cancelled_at: null });
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CANCEL'))[0]!.state).toBe('ACKNOWLEDGED');
    expect(await driftOf(r.appointmentId)).toHaveLength(1);
    h.fake.onRequest = undefined;
    h.fake.addCalendar(ALPHA, removed!);
    h.fake.hiddenEvents.delete(r.ghlEventId);
    await h.drain(h.runner());
    expect((await appts(s.link.link_id))[0]!.state).toBe('CANCELLED');
    expect(await driftOf(r.appointmentId)).toHaveLength(0);
  });

  it('an event GHL already calls "Cancelled" (any case) is a done cancel: CANCELLED with no PUT', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    h.fake.setEventStatus(ALPHA, r.ghlEventId, 'Cancelled');
    const from = h.fake.requests.length;
    expect(await cancelOf(s, r.ghlEventId)).toMatchObject({ ok: true, status: 'CANCELLED' });
    expect(since(from, 'E-24')).toHaveLength(0);
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'CANCELLED', verified_status: 'Cancelled' });
  });

  it("T-G35: dealership A with B's event id finds no row and sends nothing", async () => {
    const a = await setup();
    const t2 = await h.tenant();
    const dB = await h.dealer(undefined, t2.tenantId);
    const b = await setup({ d: dB, loc: BRAVO });
    const [slot] = await slotsOf(b);
    const rb = await bookedForSetup(b.lead, slot!.start);
    const from = h.fake.requests.length;
    await expect(cancelAppointment(h.t.cloud, staffActor(), { tenantId: a.d.tenantId, dealershipId: a.d.dealershipId, ghlEventId: rb.ghlEventId }, { runner: h.runner() })).rejects.toMatchObject({ status: 404 });
    expect(since(from)).toHaveLength(0);
    expect((await appts(b.link.link_id))[0]!.state).toBe('BOOKED');
    expect(await h.ops(a.link.link_id, 'APPOINTMENT_CANCEL')).toHaveLength(0);
    expect(await h.ops(b.link.link_id, 'APPOINTMENT_CANCEL')).toHaveLength(0);
  });

  it("T-G35, system actor: a cancel names its tenant; another tenant with B's dealership and event ids gives 404 and sends nothing, B's own tenant cancels", async () => {
    const other = await h.dealer();
    const t2 = await h.tenant();
    const dB = await h.dealer(undefined, t2.tenantId);
    expect(other.tenantId).not.toBe(t2.tenantId);
    const b = await setup({ d: dB, loc: BRAVO });
    const [slot] = await slotsOf(b);
    const rb = await bookedForSetup(b.lead, slot!.start);
    const ai: LeadSyncActor = { type: 'system', id: 'ai-agent' };
    const from = h.fake.requests.length;
    await expect(
      cancelAppointment(h.t.cloud, ai, { tenantId: other.tenantId, dealershipId: dB.dealershipId, ghlEventId: rb.ghlEventId }, { runner: h.runner() }),
    ).rejects.toMatchObject({ status: 404 });
    expect(since(from)).toHaveLength(0);
    expect((await appts(b.link.link_id)).map((x) => x.state)).toEqual(['BOOKED']);
    expect(await h.ops(b.link.link_id, 'APPOINTMENT_CANCEL')).toHaveLength(0);
    expect(await cancelAppointment(h.t.cloud, ai, { tenantId: t2.tenantId, dealershipId: dB.dealershipId, ghlEventId: rb.ghlEventId }, { runner: h.runner() })).toMatchObject({
      ok: true,
      status: 'CANCELLED',
    });
  });

  it('T-G35, one tenant: dealership A sees none of dealership B in availability, book, bookings, status or cancel', async () => {
    const a = await setup();
    const dB = await h.dealer();
    expect(dB.tenantId).toBe(a.d.tenantId);
    const b = await setup({ d: dB, loc: BRAVO });
    const [slot] = await slotsOf(b);
    const requestId = `bk-same-tenant-${++reqSeq}`;
    const rb = await bookedForSetup(b.lead, slot!.start, { requestId });
    const asA = { tenantId: a.d.tenantId, dealershipId: a.d.dealershipId };
    const from = h.fake.requests.length;

    await expect(availability(h.t.cloud, staffActor(), { ...asA, leadId: b.lead.leadId })).rejects.toMatchObject({ status: 404 });
    await expect(
      bookAppointment(h.t.cloud, staffActor(), { ...asA, leadId: b.lead.leadId, slotStart: slot!.start, requestId: `bk-cross-${++reqSeq}`, approvedBy: 'operator', approvalRef: 'x' }, { runner: h.runner() }),
    ).rejects.toMatchObject({ status: 404 });
    for (const filter of [{ leadId: b.lead.leadId }, { requestId }, {}]) {
      const st = await getBookingStatus(h.t.cloud, staffActor(), { ...asA, ...filter });
      expect(st.bookings.filter((x) => x.leadId === b.lead.leadId || x.appointmentId === rb.appointmentId)).toEqual([]);
    }
    await expect(cancelAppointment(h.t.cloud, staffActor(), { tenantId: a.d.tenantId, dealershipId: a.d.dealershipId, ghlEventId: rb.ghlEventId }, { runner: h.runner() })).rejects.toMatchObject({ status: 404 });
    expect((await getGhlStatus(h.t.cloud, h.t.admin, a.d.dealershipId)).operations.bookings).toEqual({});

    expect(since(from)).toHaveLength(0);
    expect((await appts(b.link.link_id)).map((x) => x.state)).toEqual(['BOOKED']);
    expect(await apptsOfLead(b.lead.leadId)).toHaveLength(1);
    expect(await h.ops(b.link.link_id, 'APPOINTMENT_CANCEL')).toHaveLength(0);
  });

  it('after a cancel, the same lead can book the same slot again: a new key, one more POST, two events', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const first = await bookedForSetup(s.lead, slot!.start);
    expect(await cancelAppointment(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, ghlEventId: first.ghlEventId }, { runner: h.runner() })).toMatchObject({ ok: true, status: 'CANCELLED' });
    expect((await slotsOf(s)).map((x) => x.slotId)).toContain(slot!.slotId);
    const from = h.fake.requests.length;
    const again = await booked(await book(s.lead, slot!.start));
    expect(again.status).toBe('BOOKED');
    expect(again.appointmentId).not.toBe(first.appointmentId);
    expect(again.ghlEventId).not.toBe(first.ghlEventId);
    expect(since(from, 'E-22')).toHaveLength(1);
    const ops = await h.ops(s.link.link_id, 'APPOINTMENT_CREATE');
    expect(ops.map((o) => [o.operation_key, o.state])).toEqual([
      [`book:${s.lead.leadId}:${slot!.slotId}`, 'CONFIRMED'],
      [`book:${s.lead.leadId}:${slot!.slotId}:2`, 'CONFIRMED'],
    ]);
    const rows = await appts(s.link.link_id);
    expect(rows.map((x) => x.state)).toEqual(['CANCELLED', 'BOOKED']);
    expect(rows[0]!.marker).not.toBe(rows[1]!.marker);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(2);
  });
});

// ---- status and the admin routes ----

describe('getGhlStatus and the admin routes', () => {
  let server: CloudServer;
  beforeAll(async () => {
    server = await startCloudServer({ cloud: h.t.cloud, reaperIntervalMs: 0, logger: createLogger({ svc: 'test' }, () => undefined) });
  });
  afterAll(async () => {
    await server?.close();
  });

  async function call(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(server.url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  }
  async function login(email: string, password: string): Promise<string> {
    const res = await fetch(server.url + '/v1/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const json = (await res.json()) as { token: string };
    return json.token;
  }

  it('getGhlStatus summarizes connection, configuration and operations, read-only', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    await bookedForSetup(s.lead, slot!.start);
    const from = h.fake.requests.length;
    const st = await getGhlStatus(h.t.cloud, h.t.admin, s.d.dealershipId);
    expect(since(from)).toHaveLength(0);
    expect(st).toMatchObject({
      contractVersion: 1,
      dealershipId: s.d.dealershipId,
      connection: { locationId: ALPHA, timezone: CHI, state: 'ACTIVE', writeMode: 'TESTMARKET' },
      configuration: { calendarId: s.cal, pipelineId: 'pipeAlphaSales', missing: [] },
      operations: { bookings: { BOOKED: 1 } },
    });
    expect(st.operations.leadSync.synced).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(st.attention)).toBe(true);
    for (const a of st.attention) expect(typeof a.reason).toBe('string');
  });

  it('routes work for the dealership; another tenant gets 404 on availability, booking, bookings, status and cancel, and nothing changes', async () => {
    const s = await setup();
    const t2 = await h.tenant();
    await createStaffUser(h.t.cloud, { tenantId: s.d.tenantId, email: 'booking-admin-a@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-a1' });
    await createStaffUser(h.t.cloud, { tenantId: t2.tenantId, email: 'booking-admin-b@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-b1' });
    const tokA = await login('booking-admin-a@synthetic.test', 'synthetic-pass-a1');
    const tokB = await login('booking-admin-b@synthetic.test', 'synthetic-pass-b1');
    const base = `/v1/admin/ghl/dealerships/${s.d.dealershipId}`;

    const av = await call('GET', `${base}/availability?lead_id=${s.lead.leadId}`, tokA);
    expect(av.status).toBe(200);
    const slot = (av.json['slots'] as GhlSlot[])[0]!;
    expect((await call('POST', `${base}/slots/check`, tokA, { slot_start: slot.start })).json).toMatchObject({ ok: true, status: 'AVAILABLE' });
    // A slot_start without Z or an offset (or epoch digits) is a 400: nothing is read or stored.
    const fromBad = h.fake.requests.length;
    for (const bad of [slot.start.slice(0, 19), String(Date.parse(slot.start))]) {
      expect((await call('POST', `${base}/slots/check`, tokA, { slot_start: bad })).status).toBe(400);
      expect((await call('POST', `${base}/leads/${s.lead.leadId}/bookings`, tokA, { request_id: `bk-http-bad-${++reqSeq}`, slot_start: bad, approval_ref: 'x' })).status).toBe(400);
    }
    expect(since(fromBad)).toHaveLength(0);
    expect(await appts(s.link.link_id)).toHaveLength(0);

    // B first: every route answers 404, no request leaves and no row appears.
    const fromB = h.fake.requests.length;
    const rowsBefore = (await appts(s.link.link_id)).length;
    expect((await call('GET', `${base}/availability`, tokB)).status).toBe(404);
    expect((await call('POST', `${base}/slots/check`, tokB, { slot_start: slot.start })).status).toBe(404);
    expect((await call('POST', `${base}/leads/${s.lead.leadId}/bookings`, tokB, { request_id: 'bk-http-b', slot_start: slot.start, approval_ref: 'x' })).status).toBe(404);
    expect((await call('GET', `${base}/bookings?lead_id=${s.lead.leadId}`, tokB)).status).toBe(404);
    expect((await call('GET', `${base}/status`, tokB)).status).toBe(404);
    expect((await call('POST', `${base}/appointments/evtNoSuch/cancel`, tokB, {})).status).toBe(404);
    expect(since(fromB)).toHaveLength(0);
    expect((await appts(s.link.link_id)).length).toBe(rowsBefore);

    const bk = await call('POST', `${base}/leads/${s.lead.leadId}/bookings`, tokA, { request_id: 'bk-http-a', slot_start: slot.start, approval_ref: 'staff-ok' });
    expect(bk.status).toBe(200);
    expect(bk.json).toMatchObject({ ok: true, status: 'BOOKED', verified: true });
    const list = await call('GET', `${base}/bookings?request_id=bk-http-a`, tokA);
    expect(list.json).toMatchObject({ bookings: [{ state: 'BOOKED', requestId: 'bk-http-a' }] });
    expect((await call('GET', `${base}/status`, tokA)).json).toMatchObject({ operations: { bookings: { BOOKED: 1 } } });

    // B cannot cancel A's real event either.
    const fromCancel = h.fake.requests.length;
    expect((await call('POST', `${base}/appointments/${String(bk.json['ghlEventId'])}/cancel`, tokB, {})).status).toBe(404);
    expect(since(fromCancel)).toHaveLength(0);
    const cancel = await call('POST', `${base}/appointments/${String(bk.json['ghlEventId'])}/cancel`, tokA, {});
    expect(cancel.json).toMatchObject({ ok: true, status: 'CANCELLED' });
    await expect(getGhlStatus(h.t.cloud, t2.admin, s.d.dealershipId)).rejects.toMatchObject({ status: 404 });
  });

  it("one tenant, two dealerships: A's routes give 404 or nothing for B's lead, request and event, and nothing is sent", async () => {
    const a = await setup();
    const dB = await h.dealer();
    expect(dB.tenantId).toBe(a.d.tenantId);
    const b = await setup({ d: dB, loc: BRAVO });
    const [slot] = await slotsOf(b);
    const requestId = `bk-same-routes-${++reqSeq}`;
    const rb = await bookedForSetup(b.lead, slot!.start, { requestId });
    await createStaffUser(h.t.cloud, { tenantId: a.d.tenantId, email: 'booking-admin-same@synthetic.test', role: 'tenant_admin', password: 'synthetic-pass-s1' });
    const tok = await login('booking-admin-same@synthetic.test', 'synthetic-pass-s1');
    const base = `/v1/admin/ghl/dealerships/${a.d.dealershipId}`;
    const from = h.fake.requests.length;

    expect((await call('GET', `${base}/availability?lead_id=${b.lead.leadId}`, tok)).status).toBe(404);
    expect((await call('POST', `${base}/leads/${b.lead.leadId}/bookings`, tok, { request_id: `bk-cross-http-${++reqSeq}`, slot_start: slot!.start, approval_ref: 'x' })).status).toBe(404);
    for (const q of [`lead_id=${b.lead.leadId}`, `request_id=${requestId}`]) {
      const list = await call('GET', `${base}/bookings?${q}`, tok);
      expect(list.status).toBe(200);
      expect(list.json['bookings']).toEqual([]);
    }
    expect((await call('POST', `${base}/appointments/${rb.ghlEventId}/cancel`, tok, {})).status).toBe(404);
    const st = await call('GET', `${base}/status`, tok);
    expect(st.status).toBe(200);
    expect(st.json).toMatchObject({ dealershipId: a.d.dealershipId, operations: { bookings: {} } });

    expect(since(from)).toHaveLength(0);
    expect((await appts(b.link.link_id)).map((x) => x.state)).toEqual(['BOOKED']);
    expect(await h.ops(b.link.link_id, 'APPOINTMENT_CANCEL')).toHaveLength(0);
  });
});

// ---- ghl-8: the live E-23 and E-21 shapes (LIVE-verified 2026-11-14) ----

describe('ghl-8 live appointment shape', () => {
  const LIVE_KEYS = ['id', 'calendarId', 'locationId', 'contactId', 'title', 'startTime', 'endTime', 'appointmentStatus', 'appoinmentStatus', 'statusId', 'state', 'address', 'notes', 'description', 'assignedResources', 'isRecurring', 'createdBy', 'appointmentMeta', 'deleted', 'dateAdded', 'dateUpdated'];
  const get = async (path: string) => {
    const res = await fetch(`${h.fake.url}${path}`, { headers: { authorization: `Bearer ${ALPHA_TOKEN}`, version: '2021-04-15' } });
    return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  /** The live E-23 body of the Stage 3 appointment (2026-11-14), the misspelled duplicate included. */
  const liveBody = (over: Record<string, unknown> = {}) => ({
    appointment: {
      id: 'apptExamplePilot0001',
      calendarId: 'calLive',
      locationId: 'locLive',
      contactId: 'ctcLive',
      title: 'Dreidas TEST ML-AAAAAA',
      startTime: '2026-11-16T10:00:00-06:00',
      endTime: '2026-11-16T10:30:00-06:00',
      appointmentStatus: 'confirmed',
      appoinmentStatus: 'confirmed',
      statusId: 's1',
      state: 'booked',
      address: '',
      notes: '',
      description: 'Dreidas TEST synthetic booking',
      assignedResources: [],
      isRecurring: false,
      createdBy: { source: 'third_party', userId: null },
      appointmentMeta: { slotType: 'default' },
      deleted: false,
      dateAdded: '2026-11-14T15:00:00.000Z',
      dateUpdated: '2026-11-14T15:00:00.000Z',
      ...over,
    },
    traceId: 'trace-live',
  });

  it('production timing: the create read-back makes at most 5 reads and its waits end well inside the settle window', () => {
    expect(bookingHandlers.APPOINTMENT_CREATE!.readBackReads).toBe(5);
    const d = DEFAULT_TIMING.readBackDelaysMs;
    const waits = Array.from({ length: 4 }, (_, i) => d[Math.min(i, d.length - 1)]!);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThan(DEFAULT_TIMING.settleMs / 2);
  });

  it('readingOf parses the live {appointment} wrapper with offset times, ignores the misspelled duplicate, and treats deleted true as gone', () => {
    expect(readingOf(liveBody())).toEqual({ status: 'confirmed', gone: false, startMs: Date.parse('2026-11-16T16:00:00Z'), endMs: Date.parse('2026-11-16T16:30:00Z') });
    expect(readingOf(liveBody({ appointmentStatus: 'confirmed', appoinmentStatus: 'cancelled' }))).toMatchObject({ status: 'confirmed', gone: false });
    expect(readingOf(liveBody({ appointmentStatus: 'cancelled', appoinmentStatus: 'confirmed' }))).toMatchObject({ status: 'cancelled', gone: true });
    expect(readingOf(liveBody({ deleted: true }))).toMatchObject({ status: 'deleted', gone: true });
    // The documented `event` wrapper is not what GHL sends (CA21 vs CA41): never read as an appointment.
    expect(readingOf({ event: liveBody().appointment })).toBeNull();
    expect(readingOf({ traceId: 'x' })).toBeNull();
  });

  it('the fake serves exactly the live E-23 {appointment, traceId} and E-21 {events, traceId} shapes, times with the location offset', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const r = await bookedForSetup(s.lead, slot!.start);
    const one = await get(`/calendars/events/appointments/${r.ghlEventId}`);
    expect(one.status).toBe(200);
    expect(Object.keys(one.body).sort()).toEqual(['appointment', 'traceId']);
    expect(Object.keys(one.body['appointment']).sort()).toEqual([...LIVE_KEYS].sort());
    expect(one.body['appointment']).toMatchObject({ id: r.ghlEventId, calendarId: s.cal, appointmentStatus: 'confirmed', deleted: false, assignedResources: [], isRecurring: false });
    expect(one.body['appointment'].startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[56]:00$/);
    expect(Date.parse(one.body['appointment'].startTime)).toBe(Date.parse(slot!.start));
    const start = Date.parse(slot!.start);
    const list = await get(`/calendars/events?locationId=${ALPHA}&calendarId=${s.cal}&startTime=${start - HOUR}&endTime=${start + 2 * HOUR}`);
    expect(Object.keys(list.body).sort()).toEqual(['events', 'traceId']);
    expect(list.body['events']).toHaveLength(1);
    expect(Object.keys(list.body['events'][0]).sort()).toEqual([...LIVE_KEYS].sort());
    expect(list.body['events'][0].endTime).toMatch(/-0[56]:00$/);
  });

  it('an acknowledged create whose read-back is unreadable makes at most 5 E-23 reads, then stays UNKNOWN; a later read makes it BOOKED, verified, with one event and no second E-22', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    // GHL stored the booking and answers every read 200, in a shape the parser does not know (the Stage 3 defect).
    h.fake.inject({ kind: 'status-before-apply', status: 200, body: { traceId: 'trace-unreadable' } }, { endpoint: 'E-23', times: 1000 });
    const requestId = `bk-live-shape-${++reqSeq}`;
    const from = h.fake.requests.length;
    expect(codeOf(await book(s.lead, slot!.start, { requestId }))).toBe('BOOKING_UNKNOWN');
    const [event] = eventsOn(ALPHA, s.cal);
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(since(from, 'E-23').filter((x) => x.path.endsWith(String(event!['id'])))).toHaveLength(5);
    expect((await appts(s.link.link_id))[0]).toMatchObject({ state: 'UNKNOWN', verified_at: null });
    expect((await h.ops(s.link.link_id, 'APPOINTMENT_CREATE'))[0]!.state).toBe('ACKNOWLEDGED');

    h.fake.clearFaults();
    const reads = h.fake.requests.length;
    await h.drain(h.runner());
    expect(since(reads, 'E-23').length).toBeGreaterThan(0);
    const [row] = await appts(s.link.link_id);
    expect(row).toMatchObject({ state: 'BOOKED', ghl_event_id: event!['id'] });
    expect(row!.verified_at).not.toBeNull();
    const again = await booked(await book(s.lead, slot!.start, { requestId }));
    expect(again).toMatchObject({ status: 'BOOKED', verified: true, ghlEventId: event!['id'] });
    expect(since(from, 'E-22')).toHaveLength(1);
    expect(eventsOn(ALPHA, s.cal)).toHaveLength(1);
  });
});

// ---- ghl-9: a setup step GHL refuses explains itself; a loaded PC does not fail setup ----

describe('ghl-9 harness: setup refusals explain themselves and survive a loaded PC', () => {
  const failureOf = (p: Promise<unknown>): Promise<Error> =>
    p.then(
      () => {
        throw new Error('expected the setup step to fail');
      },
      (e: unknown) => e as Error,
    );

  it('a GHL 503 on the token probe names the probe code, its outcome and the client outcome with the elapsed time', async () => {
    const d = await h.dealer();
    h.fake.inject({ kind: 'status-before-apply', status: 503 }, { endpoint: 'E-04' });
    const err = await failureOf(h.link(d));
    expect(err.message).toContain('h.link');
    expect(err.message).toContain('HttpError 503 GHL_UNAVAILABLE');
    expect(err.message).toContain('probe code GHL_UNAVAILABLE, outcome AMBIGUOUS');
    expect(err.message).toMatch(/E-04 -> AMBIGUOUS SERVER_ERROR \(HTTP 503\) after \d+ ms/);
    expect(err.cause).toMatchObject({ status: 503, code: 'GHL_UNAVAILABLE' });
  });

  it('a hang on the token probe still times out at the strict 300 ms, and the message says RESPONSE_TIMEOUT with the elapsed time', async () => {
    const d = await h.dealer();
    h.fake.inject({ kind: 'hang' }, { endpoint: 'E-04' });
    const err = await failureOf(h.link(d));
    expect(err.message).toContain('probe code GHL_UNAVAILABLE, outcome AMBIGUOUS');
    const m = /E-04 -> AMBIGUOUS RESPONSE_TIMEOUT after (\d+) ms \(response timeout (\d+) ms/.exec(err.message);
    expect(m, err.message).not.toBeNull();
    expect(Number(m![2])).toBe(STRICT_RESPONSE_TIMEOUT_MS);
    expect(Number(m![1])).toBeGreaterThanOrEqual(STRICT_RESPONSE_TIMEOUT_MS - 5);
    expect(Number(m![1])).toBeLessThan(SETUP_RESPONSE_TIMEOUT_MS);
  });

  it('a fake answer delayed past 300 ms by a stalled event loop (a loaded PC) does not fail setup', async () => {
    const d = await h.dealer();
    let stalled = 0;
    h.fake.onRequest = (e) => {
      if (stalled > 0 || e.endpoint !== 'E-04') return;
      const until = performance.now() + 2 * STRICT_RESPONSE_TIMEOUT_MS;
      while (performance.now() < until) stalled += 1; // a synchronous stall, as a starved process sees it
    };
    const mark = h.callMark();
    const link = await h.link(d);
    expect(stalled).toBeGreaterThan(0);
    expect(link.state).toBe('ACTIVE');
    const probe = h.calls.filter((c) => c.seq > mark && c.endpoint === 'E-04');
    expect(probe).toHaveLength(1);
    expect(probe[0]).toMatchObject({ outcome: 'OK 200', responseTimeoutMs: SETUP_RESPONSE_TIMEOUT_MS });
    expect(probe[0]!.elapsedMs).toBeGreaterThanOrEqual(2 * STRICT_RESPONSE_TIMEOUT_MS - 5);
  });
});

// ---- ghl-10: a slot the tests book or check is listed well clear of the lead-time cutoff ----

describe('ghl-10 slot pick: clear of the lead-time cutoff, so the time between listing and checking does not matter', () => {
  it('a slot listed just before the cutoff drops out a moment later (the race); the pick skips it and its slot stays AVAILABLE', async () => {
    const s = await setup({ contact: false });
    const ask = { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId };
    const target = Date.parse((await slotsOf(s, { now: Date.now() }))[5]!.start);
    // Listed one second before the cutoff passes the target slot (min lead 120 minutes), checked two seconds later.
    const listedAt = target - 120 * 60_000 - 1_000;
    const raw = await slotsOf(s, { now: listedAt });
    expect(Date.parse(raw[0]!.start)).toBe(target);
    expect(await checkSlot(h.t.cloud, staffActor(), { ...ask, slotStart: raw[0]!.start }, { now: listedAt + 2_000 })).toMatchObject({ ok: true, status: 'NOT_AVAILABLE' });
    // The tests' pick drops it: every picked slot starts at least the margin after the cutoff of its listing.
    const picked = clearOfCutoff(raw, listedAt, 120);
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.map((x) => x.slotId)).not.toContain(raw[0]!.slotId);
    expect(picked).toEqual(raw.filter((x) => Date.parse(x.start) >= listedAt + 120 * 60_000 + CUTOFF_MARGIN_MS));
    // Checked as late as the margin allows, the picked slot is still the same AVAILABLE slot.
    const late = listedAt + CUTOFF_MARGIN_MS - 1_000;
    expect(await checkSlot(h.t.cloud, staffActor(), { ...ask, slotStart: picked[0]!.start }, { now: late })).toMatchObject({ ok: true, status: 'AVAILABLE', slot: { slotId: picked[0]!.slotId } });
  });

  it('slotsOf on the real clock returns only slots clear of the cutoff of the link its listing used', async () => {
    const s = await setup({ contact: false, booking: { min_lead_minutes: 90 } });
    const before = Date.now();
    const slots = await slotsOf(s);
    expect(slots.length).toBeGreaterThan(0);
    for (const x of slots) expect(Date.parse(x.start)).toBeGreaterThanOrEqual(before + 90 * 60_000 + CUTOFF_MARGIN_MS);
  });
});

// ---- ghl-11: a harness setup step runs again only when the OS refused a socket (NOT_SENT, local resource code) ----

let restoreSockets: () => void = () => undefined;
/**
 * The next n connections to the fake fail as they do when the OS cannot open a socket: the socket errors with code
 * before it connects, so the product client's own path reports NOT_SENT <code> and the fake never sees the request.
 */
function exhaustSockets(n: number, code = 'ENOBUFS'): void {
  const proto = http.Agent.prototype as unknown as { createConnection: (...args: unknown[]) => Socket };
  const original = proto.createConnection;
  let left = n;
  proto.createConnection = function (this: unknown, ...args: unknown[]): Socket {
    const o = args[0] as { port?: number | string } | undefined;
    if (left > 0 && Number(o?.port) === h.fake.port) {
      left -= 1;
      const socket = new Socket();
      process.nextTick(() => socket.destroy(Object.assign(new Error(`connect ${code} 127.0.0.1:${h.fake.port} (simulated by the test)`), { code, syscall: 'connect' })));
      return socket;
    }
    return original.apply(this, args);
  };
  restoreSockets = () => {
    proto.createConnection = original;
    restoreSockets = () => undefined;
  };
}

describe('ghl-11 harness: a setup step runs again only when the OS refused a socket', () => {
  const call = (outcome: string, o: { stubbed?: boolean; fakeReceivedMs?: number | null } = {}) => ({ outcome, stubbed: o.stubbed ?? false, fakeReceivedMs: o.fakeReceivedMs ?? null });
  const failureOf = (p: Promise<unknown>): Promise<Error> =>
    p.then(
      () => {
        throw new Error('expected the setup step to fail');
      },
      (e: unknown) => e as Error,
    );
  /** Runs fn, then drops the simulated re-runs it recorded, so the file's count shows only real ones. */
  const simulated = async (fn: (from: number) => Promise<void>) => {
    const from = h.setupReruns.length;
    try {
      await fn(from);
    } finally {
      h.setupReruns.splice(from);
    }
  };

  it('the predicate accepts NOT_SENT with each local socket-resource code the fake never received', () => {
    expect(LOCAL_SOCKET_RESOURCE_CODES).toEqual(['ENOBUFS', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EMFILE', 'ENFILE']);
    for (const code of LOCAL_SOCKET_RESOURCE_CODES) expect(socketExhaustionOnly([call('OK 200'), call(`NOT_SENT ${code}`)], false)).toEqual([code]);
    expect(socketExhaustionOnly([call('NOT_SENT ENOBUFS'), call('OK 200'), call('NOT_SENT EMFILE'), call('NOT_SENT ENOBUFS')], false)).toEqual(['ENOBUFS', 'EMFILE']);
  });

  it('the predicate rejects ECONNREFUSED, a timeout, an HTTP refusal, a 429, a received call, a stub, an armed fault and a step with no failed call', () => {
    const reject = [
      [call('NOT_SENT ECONNREFUSED')],
      [call('NOT_SENT CONNECT_TIMEOUT')],
      [call('NOT_SENT BEFORE_SEND_REFUSED')],
      [call('AMBIGUOUS RESPONSE_TIMEOUT', { fakeReceivedMs: 2 })],
      [call('AMBIGUOUS ENOBUFS')],
      [call('AMBIGUOUS SERVER_ERROR (HTTP 503)', { fakeReceivedMs: 1 })],
      [call('AUTH (HTTP 401)', { fakeReceivedMs: 1 })],
      [call('REJECTED (HTTP 400)', { fakeReceivedMs: 1 })],
      [call('RATE_LIMITED remote wait 1 ms', { fakeReceivedMs: 1 })],
      [call('THREW Error')],
      [call('NOT_SENT ENOBUFS', { fakeReceivedMs: 3 })],
      [call('NOT_SENT ENOBUFS', { stubbed: true })],
      [call('NOT_SENT ENOBUFS'), call('AMBIGUOUS RESPONSE_TIMEOUT', { fakeReceivedMs: 2 })],
      [call('OK 200')],
      [],
    ];
    for (const calls of reject) expect(socketExhaustionOnly(calls, false), JSON.stringify(calls)).toBeNull();
    // An armed fault (hang, 429, 5xx, a stub ...) rejects even a clean ENOBUFS.
    expect(socketExhaustionOnly([call('NOT_SENT ENOBUFS')], true)).toBeNull();
  });

  it('h.link absorbs a token probe the OS refused a socket for: the step runs again, the attempt is recorded, the link is ACTIVE', async () => {
    await simulated(async (from) => {
      const d = await h.dealer();
      const mark = h.callMark();
      exhaustSockets(1);
      // The probe's first call (E-04) is refused by the OS; the step runs again and every probe answers.
      const link = await h.link(d);
      expect(link.state).toBe('ACTIVE');
      expect(h.setupReruns.slice(from)).toEqual([{ step: `h.link(${ALPHA}) setCredential`, attempt: 1, codes: ['ENOBUFS'] }]);
      const step = h.calls.filter((c) => c.seq > mark);
      expect(step[0]).toMatchObject({ endpoint: 'E-04', outcome: 'NOT_SENT ENOBUFS', fakeReceivedMs: null });
      expect(step.slice(1).every((c) => c.outcome === 'OK 200')).toBe(true);
      expect(step.filter((c) => c.endpoint === 'E-04')).toHaveLength(2);
    });
  });

  it('h.link gives up after two re-runs; its message names the probe code, the client outcome with elapsed ms and every absorbed attempt', async () => {
    await simulated(async (from) => {
      const d = await h.dealer();
      exhaustSockets(SETUP_RERUNS_MAX + 1);
      const err = await failureOf(h.link(d));
      expect(h.setupReruns.slice(from).map((r) => r.attempt)).toEqual([1, 2]);
      expect(err.message).toContain('HttpError 503 GHL_UNAVAILABLE');
      expect(err.message).toContain('probe code GHL_UNAVAILABLE, outcome NOT_SENT');
      expect(err.message).toMatch(/E-04 -> NOT_SENT ENOBUFS after \d+ ms \(response timeout \d+ ms; the fake never received it\)/);
      expect(err.message).toContain(
        `setup re-runs absorbed before this failure: h.link(${ALPHA}) setCredential attempt 1 NOT_SENT ENOBUFS; h.link(${ALPHA}) setCredential attempt 2 NOT_SENT ENOBUFS`,
      );
    });
  });

  it('NOT_SENT ECONNREFUSED fails h.link at once, with no re-run', async () => {
    await simulated(async (from) => {
      const d = await h.dealer();
      const mark = h.callMark();
      exhaustSockets(1, 'ECONNREFUSED');
      const err = await failureOf(h.link(d));
      expect(h.setupReruns.slice(from)).toEqual([]);
      expect(err.message).toContain('probe code GHL_UNAVAILABLE, outcome NOT_SENT');
      expect(err.message).toMatch(/E-04 -> NOT_SENT ECONNREFUSED after \d+ ms/);
      expect(err.message).not.toContain('setup re-runs absorbed');
      expect(h.calls.filter((c) => c.seq > mark)).toHaveLength(1);
    });
  });

  it('ENOBUFS while a fault is armed (a 429 on another endpoint) fails h.link at once, with no re-run', async () => {
    await simulated(async (from) => {
      const d = await h.dealer();
      const mark = h.callMark();
      h.fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-20' });
      expect(h.fake.faultArmed()).toBe(true);
      exhaustSockets(1);
      const err = await failureOf(h.link(d));
      expect(h.setupReruns.slice(from)).toEqual([]);
      expect(err.message).toMatch(/E-04 -> NOT_SENT ENOBUFS after \d+ ms/);
      expect(h.calls.filter((c) => c.seq > mark)).toHaveLength(1);
    });
  });

  it('the call a test acts on is never re-run: availability refused a socket answers its error and no re-run is recorded', async () => {
    await simulated(async (from) => {
      const s = await setup({ contact: false });
      const mark = h.callMark();
      exhaustSockets(1);
      const r = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, leadId: s.lead.leadId });
      expect(r.ok).toBe(false);
      expect(h.setupReruns.slice(from)).toEqual([]);
      expect(h.calls.filter((c) => c.seq > mark).map((c) => c.outcome)).toEqual(['NOT_SENT ENOBUFS']);
    });
  });
});

// ---- ghl-12: an arrange booking that answers IN_PROGRESS is replayed only for a loaded PC's causes ----

/**
 * For the duration of fn, the next n calls of endpoint have their connection refused by the OS with code (as
 * exhaustSockets does), whoever makes them (the booking's drive or a later drain); other endpoints connect normally.
 */
async function withRefusedSocketsOf<T>(endpoint: string, n: number, code: string, fn: () => Promise<T>): Promise<T> {
  const client = h.t.cloud.ghl!.client;
  const call = client.call;
  let left = n;
  client.call = async (id, input, ctx, options) => {
    if (id !== endpoint || left <= 0) return call(id, input, ctx, options);
    left -= 1;
    exhaustSockets(1, code);
    try {
      return await call(id, input, ctx, options);
    } finally {
      restoreSockets();
    }
  };
  try {
    return await fn();
  } finally {
    client.call = call;
  }
}

/**
 * For the duration of fn, a 'hang' fault is armed on the fake just before the first call of endpoint is made, so that
 * call alone gets the strict response timeout and goes unanswered (the calls before it keep the harness timeout). When
 * fn's helper decides, the hang is used up and nothing is armed: the answer, the op state and the step's calls stop a replay.
 */
async function withHangOf<T>(endpoint: string, fn: () => Promise<T>): Promise<T> {
  const client = h.t.cloud.ghl!.client;
  const call = client.call;
  let armed = false;
  client.call = async (id, input, ctx, options) => {
    if (id === endpoint && !armed) {
      armed = true;
      h.fake.inject({ kind: 'hang' }, { endpoint });
    }
    return call(id, input, ctx, options);
  };
  try {
    return await fn();
  } finally {
    client.call = call;
  }
}

const failureOfPromise = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => new Error('expected a failure, the promise resolved'),
    (e: unknown) => e as Error,
  );

describe('ghl-12 harness: an arrange booking replays IN_PROGRESS only when the create is PREPARED and was not refused', () => {
  const IN_PROGRESS = { ok: false, error: { code: 'IN_PROGRESS', retryable: true } };
  const call = (outcome: string, o: { stubbed?: boolean; fakeReceivedMs?: number | null } = {}) => ({ outcome, stubbed: o.stubbed ?? false, fakeReceivedMs: o.fakeReceivedMs ?? null });
  const op = (state: string, failure_reason: string | null = null) => ({ state, failure_reason });
  /** Runs fn, then drops the simulated replays it recorded, so the file's count shows only real ones. */
  const simulated = async (fn: (from: number) => Promise<void>) => {
    const from = h.arrangeReplays.length;
    try {
      await fn(from);
    } finally {
      h.arrangeReplays.splice(from);
    }
  };

  it('the predicate accepts a PREPARED create with no failure_reason, and one the OS refused a socket for (NOT_SENT ENOBUFS)', () => {
    expect(arrangeReplayable(IN_PROGRESS, op('PREPARED'), [], false)).toBe('PREPARED, no failure_reason');
    expect(arrangeReplayable(IN_PROGRESS, op('PREPARED', ''), [call('OK 200')], false)).toBe('PREPARED, no failure_reason');
    for (const code of LOCAL_SOCKET_RESOURCE_CODES) {
      expect(arrangeReplayable(IN_PROGRESS, op('PREPARED', `NOT_SENT:${code}`), [call('OK 200'), call(`NOT_SENT ${code}`)], false)).toBe(`PREPARED, NOT_SENT:${code}`);
    }
  });

  it('the predicate rejects ECONNREFUSED, a response timeout, a refusal, an armed fault or stub, an op not PREPARED and any other answer', () => {
    const reject: [string, Parameters<typeof arrangeReplayable>][] = [
      ['NOT_SENT ECONNREFUSED', [IN_PROGRESS, op('PREPARED', 'NOT_SENT:ECONNREFUSED'), [call('NOT_SENT ECONNREFUSED')], false]],
      ['AMBIGUOUS RESPONSE_TIMEOUT, op UNKNOWN', [IN_PROGRESS, op('UNKNOWN', 'AMBIGUOUS:RESPONSE_TIMEOUT'), [call('AMBIGUOUS RESPONSE_TIMEOUT', { fakeReceivedMs: 2 })], false]],
      ['AMBIGUOUS RESPONSE_TIMEOUT in the step, op PREPARED', [IN_PROGRESS, op('PREPARED'), [call('AMBIGUOUS RESPONSE_TIMEOUT', { fakeReceivedMs: 2 })], false]],
      ['REFUSED', [IN_PROGRESS, op('PREPARED', 'REFUSED:HTTP_503'), [call('AMBIGUOUS SERVER_ERROR (HTTP 503)', { fakeReceivedMs: 1 })], false]],
      ['READ_FAILED', [IN_PROGRESS, op('PREPARED', 'READ_FAILED:NOT_SENT:ENOBUFS'), [call('NOT_SENT ENOBUFS')], false]],
      ['RATE_LIMITED', [IN_PROGRESS, op('PREPARED', 'RATE_LIMITED'), [call('RATE_LIMITED remote wait 1 ms', { fakeReceivedMs: 1 })], false]],
      ['FENCE_WAIT', [IN_PROGRESS, op('PREPARED', 'FENCE_WAIT:op-1'), [], false]],
      ['NOT_SENT ENOBUFS the fake received', [IN_PROGRESS, op('PREPARED', 'NOT_SENT:ENOBUFS'), [call('NOT_SENT ENOBUFS', { fakeReceivedMs: 3 })], false]],
      ['a stubbed NOT_SENT ENOBUFS', [IN_PROGRESS, op('PREPARED', 'NOT_SENT:ENOBUFS'), [call('NOT_SENT ENOBUFS', { stubbed: true })], false]],
      ['NOT_SENT ENOBUFS with no such call in the step', [IN_PROGRESS, op('PREPARED', 'NOT_SENT:ENOBUFS'), [], false]],
      ['an armed fault or stub, empty reason', [IN_PROGRESS, op('PREPARED'), [], true]],
      ['an armed fault or stub, ENOBUFS', [IN_PROGRESS, op('PREPARED', 'NOT_SENT:ENOBUFS'), [call('NOT_SENT ENOBUFS')], true]],
      ['op SENT', [IN_PROGRESS, op('SENT'), [], false]],
      ['op ACKNOWLEDGED', [IN_PROGRESS, op('ACKNOWLEDGED'), [], false]],
      ['op CONFIRMED', [IN_PROGRESS, op('CONFIRMED'), [], false]],
      ['no op (the lead has another open appointment)', [IN_PROGRESS, null, [], false]],
      ['IN_PROGRESS not retryable', [{ ok: false, error: { code: 'IN_PROGRESS' } }, op('PREPARED'), [], false]],
      ['BOOKING_UNKNOWN', [{ ok: false, error: { code: 'BOOKING_UNKNOWN', retryable: true } }, op('PREPARED'), [], false]],
      ['RATE_LIMITED answer', [{ ok: false, error: { code: 'RATE_LIMITED', retryable: true } }, op('PREPARED'), [], false]],
      ['SLOT_NOT_AVAILABLE', [{ ok: false, error: { code: 'SLOT_NOT_AVAILABLE' } }, op('PREPARED'), [], false]],
      ['booked', [{ ok: true }, op('CONFIRMED'), [], false]],
    ];
    for (const [name, args] of reject) expect(arrangeReplayable(...args), name).toBeNull();
  });

  it('a replay after a refused socket sends no second E-22 and leaves one appointment row for the request id', async () => {
    await simulated(async (from) => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      const requestId = `bk-ghl12-${++reqSeq}`;
      const fakeFrom = h.fake.requests.length;
      const r = await withRefusedSocketsOf('E-22', 1, 'ENOBUFS', () => bookedForSetup(s.lead, slot!.start, { requestId }));
      expect(r.status).toBe('BOOKED');
      expect(h.arrangeReplays.slice(from)).toEqual([{ helper: 'bookedForSetup', requestId, attempt: 1, opState: 'PREPARED', failureReason: 'NOT_SENT:ENOBUFS' }]);
      // The refused create never reached the fake; the drain sent it once; the replay only read the stored outcome.
      expect(since(fakeFrom, 'E-22')).toHaveLength(1);
      expect(eventsOn(s.loc, s.cal)).toHaveLength(1);
      const rows = await h.db.query<{ n: number }>('SELECT count(*)::int AS n FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2', [s.lead.tenantId, requestId]);
      expect(rows[0]!.n).toBe(1);
      expect((await apptsOfLead(s.lead.leadId)).map((a) => a.state)).toEqual(['BOOKED']);
    });
  });

  it('NOT_SENT ECONNREFUSED fails the arrange booking at once; the message names the code, the states, the reason and the calls', async () => {
    await simulated(async (from) => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      const err = await failureOfPromise(withRefusedSocketsOf('E-22', 1, 'ECONNREFUSED', () => bookedForSetup(s.lead, slot!.start)));
      expect(h.arrangeReplays.slice(from)).toEqual([]);
      expect(err.message).toContain('bookedForSetup: not booked: IN_PROGRESS (retryable)');
      expect(err.message).toContain('appointment BOOKING');
      expect(err.message).toContain('op PREPARED, failure_reason NOT_SENT:ECONNREFUSED');
      expect(err.message).toContain('attempt 1 of 3');
      expect(err.message).toMatch(/E-22 -> NOT_SENT ECONNREFUSED after \d+ ms \(response timeout \d+ ms; the fake never received it\)/);
      expect(err.message).not.toContain('arrange replays absorbed');
      await h.drain(h.runner());
    });
  });

  it('a create that timed out (the fake received it, never answered) is BOOKING_UNKNOWN and fails the arrange booking at once: no replay, one E-22', async () => {
    await simulated(async (from) => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      const fakeFrom = h.fake.requests.length;
      const err = await failureOfPromise(withHangOf('E-22', () => bookedForSetup(s.lead, slot!.start)));
      // The hang is used up when the helper decides, so nothing armed stops the replay: the answer and the op do.
      expect(h.fake.faultArmed()).toBe(false);
      expect(h.arrangeReplays.slice(from)).toEqual([]);
      expect(err.message).toMatch(/^bookedForSetup: not booked: BOOKING_UNKNOWN \(retryable\); request \S+; appointment UNKNOWN; op UNKNOWN, failure_reason RESPONSE_TIMEOUT, attempt_no 1, not_sent_retries 0; attempt 1 of 3; /);
      expect(err.message).toMatch(new RegExp(`E-22 -> AMBIGUOUS RESPONSE_TIMEOUT after \\d+ ms \\(response timeout ${STRICT_RESPONSE_TIMEOUT_MS} ms; the fake received it at \\+\\d+ ms and did not answer\\)`));
      expect(err.message).not.toContain('arrange replays absorbed');
      expect(since(fakeFrom, 'E-22')).toHaveLength(1);
      await h.drain(h.runner());
    });
  });

  it('ENOBUFS on the create while a fault is armed elsewhere (a 429 on E-25) fails the arrange booking at once, with no replay', async () => {
    await simulated(async (from) => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      h.fake.inject({ kind: 'rate-limit' }, { endpoint: 'E-25' });
      expect(h.faultArmed()).toBe(true);
      const fakeFrom = h.fake.requests.length;
      const err = await failureOfPromise(withRefusedSocketsOf('E-22', 1, 'ENOBUFS', () => bookedForSetup(s.lead, slot!.start)));
      expect(h.arrangeReplays.slice(from)).toEqual([]);
      expect(err.message).toContain('bookedForSetup: not booked: IN_PROGRESS (retryable)');
      expect(err.message).toContain('op PREPARED, failure_reason NOT_SENT:ENOBUFS');
      expect(err.message).toContain('attempt 1 of 3');
      expect(err.message).toMatch(/E-22 -> NOT_SENT ENOBUFS after \d+ ms \(response timeout \d+ ms; the fake never received it\)/);
      expect(err.message).not.toContain('arrange replays absorbed');
      expect(since(fakeFrom, 'E-22')).toHaveLength(0);
      h.fake.clearFaults();
      await h.drain(h.runner());
    });
  });

  it('a replay that does not end booked fails with every absorbed replay named (the drain exhausted the NOT_SENT retries)', async () => {
    await simulated(async (from) => {
      const s = await setup();
      const [slot] = await slotsOf(s);
      const err = await failureOfPromise(withRefusedSocketsOf('E-22', 100, 'ENOBUFS', () => bookedForSetup(s.lead, slot!.start)));
      expect(h.arrangeReplays.slice(from).map((r) => [r.attempt, r.opState, r.failureReason])).toEqual([[1, 'PREPARED', 'NOT_SENT:ENOBUFS']]);
      expect(err.message).toMatch(/bookedForSetup: not booked: REJECTED/);
      expect(err.message).toContain('op REJECTED, failure_reason NOT_SENT_EXHAUSTED');
      expect(err.message).toContain('attempt 2 of 3');
      expect(err.message).toContain('arrange replays absorbed before this failure: bookedForSetup attempt 1 op PREPARED NOT_SENT:ENOBUFS');
    });
  });

  it('booked() explains a strict not-booked answer: code, appointment and op state, reason, attempts and the calls', async () => {
    const s = await setup();
    const [slot] = await slotsOf(s);
    const err = await failureOfPromise(withRefusedSocketsOf('E-22', 1, 'ECONNREFUSED', async () => booked(await book(s.lead, slot!.start))));
    expect(err.message).toContain('not booked: IN_PROGRESS (retryable)');
    expect(err.message).toContain('appointment BOOKING');
    expect(err.message).toMatch(/op PREPARED, failure_reason NOT_SENT:ECONNREFUSED, attempt_no \d+, not_sent_retries 1/);
    expect(err.message).toMatch(/E-22 -> NOT_SENT ECONNREFUSED after \d+ ms/);
    await h.drain(h.runner());
  });
});
