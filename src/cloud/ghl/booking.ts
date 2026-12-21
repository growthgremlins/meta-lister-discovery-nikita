// GHL booking for staff and the AI (task ghl-3, spec 11 and 12). SIMULATED, testmarket only; with
// META_LISTER_GHL_PILOT_LEADS=enabled also a listed READY Facebook pilot lead (ghl-14, pilot-leads.ts), on the same
// sandbox link and the link's own calendar (D33). No real calendar (gate P7).
//
// availability and checkSlot read the mapped calendar's free slots (E-20, always in the location's zone); nothing is
// invented when GHL cannot be read. bookAppointment checks every wall before any request (the lead's platform, the
// link's environment and write mode, the calendar, the location and the zone), reads the slot again, then prepares
// one ghl_appointments row and one APPOINTMENT_CREATE operation in a transaction that holds the link, and drives the
// runner for a few seconds: BOOKED only after a read found and matched the event. A replay of a request id (the same
// lead and slot) returns the stored outcome whatever the link is now and never sends again; an unknown outcome is
// resolved only by reads.
// cancelAppointment cancels by status (E-24) through the ledger. getBookingStatus and getGhlStatus read our rows only.
// No request runs inside a transaction.
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db } from '../db/db.js';
import { newId } from '../../shared/ids.js';
import { assertTenantAccess, audit, notFound } from '../services/util.js';
import { openAttention, openAttentionFor, openRouteAttention } from './attention.js';
import {
  applyReading,
  bookingConfig,
  closeUnverifiedLinkInactive,
  endOfBooked,
  loadAppointment,
  parseRequestedInstant,
  readBookedEvent,
  targetOf,
  targetOfRow,
  toMs,
  type AppointmentRow,
  type EventReading,
} from './booking-ops.js';
import { isValidZone, parseFreeSlots, slotOf } from './calendar.js';
import {
  actorAudit,
  dealershipLink,
  GHL_CONTRACT_VERSION,
  loadLead,
  missingLeadConfig,
  type GhlAvailabilityRequest,
  type GhlAvailabilityResult,
  type GhlBookingError,
  type GhlBookingErrorCode,
  type GhlBookingRequest,
  type GhlBookingResult,
  type GhlBookingState,
  type GhlBookingStatus,
  type GhlCancelRequest,
  type GhlCancelResult,
  type GhlSlot,
  type GhlSlotCheckRequest,
  type GhlSlotCheckResult,
  type LeadRow,
  type LeadSyncActor,
  wallAccount,
} from './contracts.js';
import { GhlRefusedError } from './endpoints.js';
import { callForLink } from './gateway.js';
import { isObj } from './handlers.js';
import { ABANDONED_DIVERGED, markerFor, prepareOp, type OpRow } from './ledger.js';
import type { LinkRow } from './links.js';
import { scrubContactLike } from './contacts.js';
import { platformWallAdmits } from './pilot-leads.js';
import { salespersonRouteFor, type SalespersonRoute } from './routes.js';
import type { GhlRunner } from './runner.js';

export { runBookingSweep } from './booking-ops.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const MAX_SLOTS = 20;
const DRIVE_MS = 3_000;

export type Err = GhlBookingError;
export const fail = (code: GhlBookingErrorCode, extra: Omit<Err['error'], 'code'> = {}): Err => ({ contractVersion: GHL_CONTRACT_VERSION, ok: false, error: { code, ...extra } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const publicSlot = (cal: string, startMs: number, durMin: number, tz: string): GhlSlot => {
  const s = slotOf(cal, startMs, durMin, tz);
  return { slotId: s.slotId, start: s.start, end: s.end, display: s.display };
};

export interface DealershipRow {
  dealership_id: string;
  tenant_id: string;
  timezone: string;
}

/** The dealership, if the actor may see it; otherwise 404 (the same answer as for none). */
export async function loadDealership(db: Db, actor: LeadSyncActor, tenantId: string | null, dealershipId: string): Promise<DealershipRow> {
  const row = await db.one<DealershipRow>('SELECT dealership_id, tenant_id, timezone FROM dealerships WHERE dealership_id = $1 AND ($2::text IS NULL OR tenant_id = $2)', [
    dealershipId,
    tenantId,
  ]);
  if (!row) throw notFound();
  if (actor.type === 'staff') assertTenantAccess(actor.staff, row.tenant_id);
  return row;
}

// ---- the calendar context shared by availability, checkSlot and bookAppointment ----

export interface CalendarCtx {
  dealership: DealershipRow;
  lead: LeadRow | null;
  link: LinkRow;
  calendarId: string;
  tz: string;
  /** The GHL user the booking is assigned to, from the account's salesperson route (#362); null otherwise. */
  assignedUserId: string | null;
  /** The appointment length: the route's appointment_minutes, else the link's booking setting. */
  durationMin: number;
  /** The account's enabled salesperson route, when the calendar comes from one. */
  route: SalespersonRoute | null;
}

/**
 * The walls every calendar read passes, in order, with no request: the lead's platform, a link, cloud GHL and an
 * ACTIVE link, the named location, a calendar, and one zone for the dealership and the location.
 */
async function calendarCtx(cloud: Cloud, actor: LeadSyncActor, req: GhlAvailabilityRequest): Promise<CalendarCtx | Err> {
  const dealership = await loadDealership(cloud.db, actor, req.tenantId, req.dealershipId);
  let lead: LeadRow | null = null;
  let door: 'testmarket' | 'pilot' | null = null;
  if (req.leadId) {
    lead = await loadLead(cloud.db, actor, { tenantId: req.tenantId, dealershipId: req.dealershipId, leadId: req.leadId });
    door = platformWallAdmits(cloud, wallAccount(lead));
    if (door === null) return fail('REJECTED', { reason: 'PLATFORM_NOT_TESTMARKET' });
  }
  const link = await dealershipLink(cloud.db, dealership);
  if (!link) return fail('NOT_CONFIGURED', { reason: 'NO_LINK' });
  if (!cloud.ghl) return fail('DISABLED', { reason: 'GHL_DISABLED' });
  if (link.state !== 'ACTIVE') return fail('DISABLED', { reason: 'LINK_NOT_ACTIVE' });
  if (req.locationId !== undefined && req.locationId !== link.ghl_location_id) return fail('LOCATION_MISMATCH', { reason: 'ANOTHER_LOCATION' });
  const route = lead && door ? await routeForLead(cloud.db, lead, link, door) : null;
  if (isErr(route)) return route;
  return checkCalendar(dealership, lead, link, route);
}

/**
 * The lead's salesperson route (#362). A real-buyer (pilot) lead needs an enabled route with a GHL user; without one it
 * is refused NOT_CONFIGURED, with a GHL_CONFIG_MISSING item naming the account, and it never falls back to the link
 * calendar. A testmarket lead uses its account's enabled route when there is one, otherwise the link calendar (null).
 */
export async function routeForLead(db: Db, lead: LeadRow, link: LinkRow, door: 'testmarket' | 'pilot'): Promise<SalespersonRoute | null | Err> {
  const route = await salespersonRouteFor(db, { linkId: link.link_id, accountId: lead.account_id });
  if (door === 'testmarket') return route;
  const reason = !route ? 'NO_SALESPERSON_ROUTE' : !route.ghl_user_id ? 'ROUTE_HAS_NO_GHL_USER' : null;
  if (reason === null) return route;
  const account = await db.one<{ display_name: string }>('SELECT display_name FROM accounts WHERE account_id = $1 AND tenant_id = $2 AND dealership_id = $3', [
    lead.account_id,
    lead.tenant_id,
    lead.dealership_id,
  ]);
  // A staff-typed name never puts a phone or email into an attention row (ghl_attention_summary_no_contact).
  const who = `${scrubContactLike(account?.display_name ?? 'unknown')} (${lead.account_id})`;
  await openRouteAttention(
    db,
    { tenantId: link.tenant_id, dealershipId: link.dealership_id, linkId: link.link_id },
    lead.account_id,
    'GHL_CONFIG_MISSING',
    reason === 'NO_SALESPERSON_ROUTE'
      ? `Facebook account ${who} has no salesperson calendar set for GHL, so its buyers cannot be booked.`
      : `Facebook account ${who} has a salesperson calendar without a GHL user, so its buyers cannot be booked.`,
    { reason },
  );
  return fail('NOT_CONFIGURED', { reason });
}

/**
 * The calendar: the route's (a salesperson's calendar, user and appointment length, #362) when the caller found one,
 * otherwise the link calendar with the link's booking length. routeForLead decides whether a lead may go without a route.
 */
export function checkCalendar(dealership: DealershipRow, lead: LeadRow | null, link: LinkRow, route: SalespersonRoute | null = null): CalendarCtx | Err {
  const calendarId = route?.calendar_id ?? link.calendar_id;
  if (!calendarId) return fail('NOT_CONFIGURED', { reason: 'NO_CALENDAR' });
  if (!link.location_timezone) return fail('NOT_CONFIGURED', { reason: 'NO_LOCATION_TIMEZONE' });
  if (!isValidZone(link.location_timezone) || dealership.timezone !== link.location_timezone) return fail('TIMEZONE_MISMATCH', { reason: 'DEALERSHIP_AND_LOCATION_DIFFER' });
  return {
    dealership,
    lead,
    link,
    calendarId,
    tz: link.location_timezone,
    assignedUserId: route?.ghl_user_id ?? null,
    durationMin: route?.appointment_minutes ?? bookingConfig(link).durationMin,
    route,
  };
}

export const isErr = (v: unknown): v is Err => isObj(v) && v['ok'] === false;

/** One E-20 read of the calendar in the location zone: the free starts (epoch ms), or a typed error. */
export async function readFreeStarts(cloud: Cloud, c: CalendarCtx, startMs: number, endMs: number): Promise<number[] | Err> {
  let out;
  try {
    out = await callForLink(
      cloud,
      c.link,
      'E-20',
      { path: { calendarId: c.calendarId }, query: { startDate: String(startMs), endDate: String(endMs), timezone: c.tz } },
      { priority: 1, expect: (b) => isObj(b) },
    );
  } catch (err) {
    if (!(err instanceof GhlRefusedError)) throw err;
    if (err.code === 'GHL_DISABLED' || err.code === 'LINK_NOT_ACTIVE') return fail('DISABLED', { reason: err.code });
    return fail('PROVIDER_UNAVAILABLE', { reason: err.code, retryable: true });
  }
  if (out.kind === 'NOT_FOUND') return fail('LOCATION_MISMATCH', { reason: 'CALENDAR_NOT_FOUND' });
  if (out.kind !== 'OK') return fail('PROVIDER_UNAVAILABLE', { reason: out.kind, retryable: true });
  const parsed = parseFreeSlots(out.body, c.tz);
  if (parsed.ok) return parsed.startsMs;
  if (parsed.code === 'OFFSET_MISMATCH') {
    await openAttention(
      cloud.db,
      { tenantId: c.link.tenant_id, dealershipId: c.link.dealership_id, linkId: c.link.link_id },
      'GHL_TIMEZONE_MISMATCH',
      'GHL offered times whose offset is not the location zone; no time from that answer was offered.',
      { timezone: c.tz, detail: parsed.detail.slice(0, 200) },
    );
    return fail('TIMEZONE_MISMATCH', { reason: 'OFFSET_MISMATCH' });
  }
  return fail('PROVIDER_UNAVAILABLE', { reason: 'MALFORMED', retryable: true });
}

/** Our own appointments that hold time on the calendar (in flight, unknown or booked), as [start, end) ms. */
export async function heldRanges(db: Db, c: CalendarCtx, fromMs: number, toMsExclusive: number): Promise<[number, number][]> {
  const rows = await db.query<{ slot_start: unknown; slot_end: unknown }>(
    `SELECT slot_start, slot_end FROM ghl_appointments
      WHERE link_id = $1 AND calendar_id = $2 AND state IN ('BOOKING', 'UNKNOWN', 'BOOKED') AND slot_end > $3 AND slot_start < $4`,
    [c.link.link_id, c.calendarId, new Date(fromMs).toISOString(), new Date(toMsExclusive).toISOString()],
  );
  return rows.map((r) => [toMs(r.slot_start), toMs(r.slot_end)]);
}

export const overlaps = (ranges: [number, number][], s: number, e: number) => ranges.some(([a, b]) => a < e && b > s);

/** Every offerable slot of the window: lead time and horizon checked locally, our holds hidden. */
export async function offerable(cloud: Cloud, c: CalendarCtx, now: number): Promise<GhlSlot[] | Err> {
  const cfg = bookingConfig(c.link);
  const earliest = now + cfg.minLeadMinutes * MINUTE;
  const latest = now + cfg.maxDaysAhead * DAY + MINUTE;
  const starts = await readFreeStarts(cloud, c, earliest, now + cfg.maxDaysAhead * DAY + 60_001);
  if (isErr(starts)) return starts;
  const dur = c.durationMin * MINUTE;
  const held = await heldRanges(cloud.db, c, earliest, latest + dur);
  return starts.filter((s) => s >= earliest && s <= latest && !overlaps(held, s, s + dur)).map((s) => publicSlot(c.calendarId, s, c.durationMin, c.tz));
}

export async function availability(cloud: Cloud, actor: LeadSyncActor, req: GhlAvailabilityRequest, opts: { now?: number } = {}): Promise<GhlAvailabilityResult> {
  const c = await calendarCtx(cloud, actor, req);
  if (isErr(c)) return c;
  const slots = await offerable(cloud, c, opts.now ?? Date.now());
  if (isErr(slots)) return slots;
  return { contractVersion: GHL_CONTRACT_VERSION, ok: true, timezone: c.tz, slots: slots.slice(0, MAX_SLOTS) };
}

export async function checkSlot(cloud: Cloud, actor: LeadSyncActor, req: GhlSlotCheckRequest, opts: { now?: number } = {}): Promise<GhlSlotCheckResult> {
  const c = await calendarCtx(cloud, actor, { tenantId: req.tenantId, dealershipId: req.dealershipId, ...(req.leadId !== undefined ? { leadId: req.leadId } : {}) });
  if (isErr(c)) return c;
  const target = parseRequestedInstant(req.slotStart);
  if (target === null) return fail('SLOT_NOT_AVAILABLE', { reason: 'TIME_NOT_ISO_WITH_OFFSET' });
  const slots = await offerable(cloud, c, opts.now ?? Date.now());
  if (isErr(slots)) return slots;
  const hit = slots.find((s) => Date.parse(s.start) === target);
  if (hit) return { contractVersion: GHL_CONTRACT_VERSION, ok: true, status: 'AVAILABLE', slot: hit };
  // Array.prototype.sort is stable: of two equally near slots the earlier stays first.
  const alternatives = [...slots].sort((a, b) => Math.abs(Date.parse(a.start) - target) - Math.abs(Date.parse(b.start) - target)).slice(0, 3);
  return { contractVersion: GHL_CONTRACT_VERSION, ok: true, status: 'NOT_AVAILABLE', alternatives };
}

// ---- results ----

const REFUSAL_ATTENTION: Record<string, string> = { FORBIDDEN: 'GHL_SCOPE_MISSING', NOT_FOUND: 'GHL_CONFIG_DRIFT', PROVIDER_REJECTED: 'GHL_OP_REJECTED' };

function slotOfRow(a: AppointmentRow): GhlSlot {
  const start = toMs(a.slot_start);
  return publicSlot(a.calendar_id, start, Math.round((toMs(a.slot_end) - start) / MINUTE), a.location_timezone);
}

/** The caller's view of an appointment row; deterministic, so a replay of a request id deep-equals the first answer. */
export function resultOfRow(a: AppointmentRow): GhlBookingResult {
  switch (a.state) {
    case 'BOOKED':
    case 'CLOSED':
      return {
        contractVersion: GHL_CONTRACT_VERSION,
        ok: true,
        status: 'BOOKED',
        verified: true,
        slot: slotOfRow(a),
        matchBasis: a.match_basis ?? 'MARKER',
        simulated: targetOfRow(a) !== 'LIVE_GHL',
        appointmentId: a.appointment_id,
        ghlEventId: a.ghl_event_id!,
      };
    case 'REQUESTED':
    case 'BOOKING':
      return fail('IN_PROGRESS', { retryable: true });
    case 'UNKNOWN':
      // A diverged booking (V1: GHL holds our event at another calendar, contact or time) waits for a human, not a retry.
      return a.failure_code?.startsWith('EVENT_DIFFERS') ? fail('BOOKING_UNKNOWN', { reason: a.failure_code, attention: 'GHL_DIVERGED' }) : fail('BOOKING_UNKNOWN', { retryable: true });
    case 'SLOT_TAKEN':
      return fail('SLOT_TAKEN');
    case 'FAILED': {
      const reason = a.failure_code ?? 'FAILED';
      const attention = REFUSAL_ATTENTION[reason];
      return fail('REJECTED', { reason, ...(attention ? { attention } : {}) });
    }
    case 'CANCELLED':
      return fail('REJECTED', { reason: a.failure_code ?? 'CANCELLED' });
  }
}

/**
 * Runs one operation for a few seconds while it is PREPARED: a read failure, a gateway refusal, a send that did not
 * leave or an auth failure ends it (the runner retries later); a rate limit or a fence wait is waited out. Errors of
 * the runner propagate.
 */
export async function drive(cloud: Cloud, runner: GhlRunner, opId: string): Promise<void> {
  const until = Date.now() + DRIVE_MS;
  for (let i = 0; i < 40; i += 1) {
    const op = await cloud.db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [opId]);
    if (!op || op.state !== 'PREPARED') return;
    const reason = op.failure_reason ?? '';
    if (i > 0 && /^(READ_FAILED|REFUSED|NOT_SENT|NOT_CLAIMED|AUTH)/.test(reason)) return;
    if (i > 0) {
      const wait = toMs(op.available_at) - Date.now();
      if (Number.isFinite(wait) && wait > 0) {
        if (Date.now() + wait > until) return;
        await sleep(wait);
      }
    }
    if (Date.now() > until) return;
    await runner.runOne(opId);
  }
}

export async function opOfAppointment(db: Db, appointmentId: string, kind: 'APPOINTMENT_CREATE' | 'APPOINTMENT_CANCEL'): Promise<OpRow | null> {
  return (await db.one<OpRow>('SELECT * FROM ghl_operations WHERE appointment_id = $1 AND kind = $2 ORDER BY created_at DESC LIMIT 1', [appointmentId, kind])) ?? null;
}

export const isUniqueViolation = (err: unknown) => isObj(err) && (err as { code?: unknown }).code === '23505';

// ---- booking ----

const REBOOK_LIMIT = 20;

/**
 * The operation key of a booking of this lead and slot (in the prepare's transaction): `book:<lead>:<slotId>`, then
 * `:2`, `:3` and so on once an earlier booking of the same slot went through and was cancelled, or diverged and was
 * abandoned by staff (its event may still be in GHL with the old marker, so the key and marker must change). Any other
 * REJECTED or CANCELLED operation is re-armed under its own key; any other one (in flight, or a booking that still
 * stands) refuses the slot.
 */
export async function bookingKey(tx: Db, tenantId: string, base: string): Promise<{ key: string; rearm: OpRow | null } | Err> {
  for (let n = 1; n <= REBOOK_LIMIT; n += 1) {
    const key = n === 1 ? base : `${base}:${n}`;
    const op = await tx.one<OpRow>('SELECT * FROM ghl_operations WHERE tenant_id = $1 AND operation_key = $2 FOR UPDATE', [tenantId, key]);
    if (!op) return { key, rearm: null };
    if (op.state === 'CANCELLED' && op.failure_reason === ABANDONED_DIVERGED) continue;
    if (op.state === 'REJECTED' || op.state === 'CANCELLED') return { key, rearm: op };
    if (op.state !== 'CONFIRMED') return fail('REJECTED', { reason: 'SLOT_ALREADY_USED_BY_THIS_LEAD' });
    // A CONFIRMED create: only a booking that was cancelled since frees the slot for a new key.
    const booked = await tx.one<{ state: string }>('SELECT state FROM ghl_appointments WHERE appointment_id = $1', [op.appointment_id]);
    if (booked?.state !== 'CANCELLED') return fail('REJECTED', { reason: 'SLOT_ALREADY_USED_BY_THIS_LEAD' });
  }
  return fail('REJECTED', { reason: 'SLOT_REBOOK_LIMIT' });
}

/**
 * What a real buyer's appointment is titled with (#362): the salesperson of the account's route and the lead's vehicle
 * (year make model), from system rows only. Kept in the appointment's details, so the E-22 body is built from them.
 */
async function appointmentLabels(db: Db, lead: LeadRow, route: SalespersonRoute | null): Promise<{ salesperson: string; vehicle: string | null } | null> {
  if (!route) return null;
  const v = lead.vehicle_id
    ? await db.one<{ year: number | null; make: string | null; model: string | null }>('SELECT year, make, model FROM vehicles WHERE vehicle_id = $1 AND dealership_id = $2', [
        lead.vehicle_id,
        lead.dealership_id,
      ])
    : null;
  const parts = v?.make ? [v.year, v.make, v.model].filter((x) => x !== null && x !== undefined && String(x).trim() !== '').map((x) => String(x).trim()) : [];
  const line = (t: string) => scrubContactLike(t.replace(/\s+/g, ' ').trim()).slice(0, 80);
  return { salesperson: line(route.salesperson_name), vehicle: parts.length > 0 ? line(parts.join(' ')) : null };
}

export async function bookAppointment(cloud: Cloud, actor: LeadSyncActor, req: GhlBookingRequest, opts: { runner: GhlRunner; now?: number }): Promise<GhlBookingResult> {
  const db = cloud.db;
  const now = opts.now ?? Date.now();
  // 1. The platform wall, before anything else.
  const lead = await loadLead(db, actor, { tenantId: req.tenantId, dealershipId: req.dealershipId, leadId: req.leadId });
  const door = platformWallAdmits(cloud, wallAccount(lead));
  if (door === null) return fail('REJECTED', { reason: 'PLATFORM_NOT_TESTMARKET' });
  const dealership = await loadDealership(db, actor, req.tenantId, req.dealershipId);
  // 2. The slot time: ISO with Z or an offset only (a zone-less one would be read in the host's zone).
  const startMs = parseRequestedInstant(req.slotStart);
  if (startMs === null) return fail('SLOT_NOT_AVAILABLE', { reason: 'TIME_NOT_ISO_WITH_OFFSET' });
  // 3. A replay of a request id returns the stored outcome, whatever the link, its write mode or its zone is now.
  const prior = await db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2', [req.tenantId, req.requestId]);
  if (prior) return replay(cloud, opts.runner, prior, lead, startMs);

  // 4. The link: a sandbox link in TESTMARKET mode, with GHL on (no request, no row otherwise).
  const link = await dealershipLink(db, lead);
  if (!link) return fail('NOT_CONFIGURED', { reason: 'NO_LINK' });
  if (link.environment === 'production') return fail('REJECTED', { reason: 'PRODUCTION_LINK_TAKES_NO_LEADS' });
  if (!cloud.ghl) return fail('DISABLED', { reason: 'GHL_DISABLED' });
  if (link.state !== 'ACTIVE') return fail('DISABLED', { reason: 'LINK_NOT_ACTIVE' });
  if (link.write_mode !== 'TESTMARKET') return fail('DISABLED', { reason: `WRITE_MODE_${link.write_mode}` });
  // 5. The salesperson route (a pilot lead has no fallback), the calendar, the location and the zone.
  const route = await routeForLead(db, lead, link, door);
  if (isErr(route)) return route;
  const c = checkCalendar(dealership, lead, link, route);
  if (isErr(c)) return c;
  const labels = door === 'pilot' ? await appointmentLabels(db, lead, route) : null;

  // 6. The lead's open appointments.
  const open = await db.query<AppointmentRow>(
    `SELECT * FROM ghl_appointments WHERE dealership_id = $1 AND subject_kind = 'LEAD' AND subject_ref = $2 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN', 'BOOKED')`,
    [lead.dealership_id, lead.lead_id],
  );
  // A diverged booking (our event is in GHL at another calendar, contact or time) waits for a human, not a retry:
  // until staff abandon it (resolveUnknownOp) the lead's answer is that one.
  const diverged = open.find((a) => a.state === 'UNKNOWN' && a.failure_code?.startsWith('EVENT_DIFFERS'));
  if (diverged) return resultOfRow(diverged);
  if (open.some((a) => a.state !== 'BOOKED')) return fail('IN_PROGRESS', { retryable: true });
  const futureBooked = open.find((a) => a.state === 'BOOKED' && endOfBooked(a) >= now);
  if (futureBooked) return fail('ALREADY_BOOKED');
  // A booking that has ended by its last known times is read before a new one (a no-show rebook): GHL's times decide.
  // An event staff moved to a later time still stands, so the move is recorded and the lead is already booked.
  const pastBooked = open.find((a) => a.state === 'BOOKED') ?? null;
  let pastReading: { link: LinkRow; reading: EventReading } | null = null;
  // An ended booking on a link that is no longer ACTIVE (replaced, paused) or gone is never read through that link: it
  // is closed unverified in the prepare, with attention, and the new booking goes on the current link.
  let pastUnverified: { linkState: string | null } | null = null;
  const pastLink = !pastBooked
    ? null
    : pastBooked.link_id === link.link_id
      ? link
      : await db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1 AND tenant_id = $2', [pastBooked.link_id, pastBooked.tenant_id]);
  if (pastBooked && (!pastLink || pastLink.state !== 'ACTIVE')) {
    pastUnverified = { linkState: pastLink?.state ?? null };
  } else if (pastBooked && pastLink) {
    const reading = await readBookedEvent(cloud, pastLink, pastBooked);
    if (!reading) return fail('PROVIDER_UNAVAILABLE', { reason: 'PREVIOUS_APPOINTMENT_UNREADABLE', retryable: true });
    if (!reading.gone && endOfBooked(pastBooked, reading) >= now) {
      await db.tx((tx) => applyReading(tx, pastLink, pastBooked, reading, now));
      return fail('ALREADY_BOOKED');
    }
    pastReading = { link: pastLink, reading };
  }

  // 7. The buyer's GHL contact (ghl-2 made it).
  const sync = await db.one<{ ghl_contact_id: string | null }>('SELECT ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [lead.lead_id, link.link_id]);
  if (!sync?.ghl_contact_id) return fail('NEEDS_CONTACT_INFO', { reason: 'NO_GHL_CONTACT' });
  const contactId = sync.ghl_contact_id;

  // 8. The slot: inside lead time and horizon, and listed by a fresh read (or held by us, which the prepare refuses).
  const cfg = bookingConfig(link);
  const endMs = startMs + c.durationMin * MINUTE;
  if (startMs < now + cfg.minLeadMinutes * MINUTE || startMs > now + cfg.maxDaysAhead * DAY + MINUTE) return fail('SLOT_NOT_AVAILABLE', { reason: 'OUTSIDE_BOOKING_WINDOW' });
  const starts = await readFreeStarts(cloud, c, startMs - HOUR, endMs + HOUR);
  if (isErr(starts)) return starts;
  if (!starts.includes(startMs) && !overlaps(await heldRanges(db, c, startMs, endMs), startMs, endMs)) return fail('SLOT_NOT_AVAILABLE', { reason: 'NOT_LISTED' });

  // 9. The prepare: one transaction holding the link serializes bookings of its calendars.
  const slot = slotOf(c.calendarId, startMs, c.durationMin, c.tz);
  const baseKey = `book:${lead.lead_id}:${slot.slotId}`;
  const who = actorAudit(actor);
  let prepared: { appt: AppointmentRow; opId: string | null } | Err;
  try {
    prepared = await db.tx(async (tx) => {
      await tx.query('SELECT link_id FROM ghl_location_links WHERE link_id = $1 FOR UPDATE', [link.link_id]);
      // Ended: CLOSED; gone before its end (cancelled after a move): CANCELLED. Either way it no longer holds the lead.
      if (pastBooked && pastReading) await applyReading(tx, pastReading.link, pastBooked, pastReading.reading, now);
      // Ended on a link that is no longer active: CLOSED unverified (never CANCELLED), with attention on this link.
      if (pastBooked && pastUnverified) await closeUnverifiedLinkInactive(tx, link, pastBooked, pastUnverified.linkState);
      const stillOpen = await tx.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM ghl_appointments WHERE dealership_id = $1 AND subject_kind = 'LEAD' AND subject_ref = $2 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN', 'BOOKED')`,
        [lead.dealership_id, lead.lead_id],
      );
      if ((stillOpen?.n ?? 0) > 0) return fail('IN_PROGRESS', { retryable: true });
      const held = await tx.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM ghl_appointments WHERE link_id = $1 AND calendar_id = $2 AND state IN ('BOOKING', 'UNKNOWN', 'BOOKED') AND slot_start < $4 AND slot_end > $3`,
        [link.link_id, c.calendarId, new Date(startMs).toISOString(), new Date(endMs).toISOString()],
      );
      const taken = (held?.n ?? 0) > 0;
      const chosen = taken ? null : await bookingKey(tx, link.tenant_id, baseKey);
      if (isErr(chosen)) return chosen;
      const key = chosen?.key ?? baseKey;
      const existingOp = chosen?.rearm ?? null;
      const appointmentId = newId('gap');
      const appt = (await tx.one<AppointmentRow>(
        `INSERT INTO ghl_appointments (appointment_id, tenant_id, dealership_id, link_id, ghl_location_id, environment, subject_kind, subject_ref,
                                       lead_id, ghl_contact_id, calendar_id, slot_start, slot_end, location_timezone, request_id, state,
                                       marker, approved_by, approval_ref, failure_code, details)
         VALUES ($1, $2, $3, $4, $5, $6, 'LEAD', $7, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb) RETURNING *`,
        [
          appointmentId,
          link.tenant_id,
          link.dealership_id,
          link.link_id,
          link.ghl_location_id,
          link.environment,
          lead.lead_id,
          contactId,
          c.calendarId,
          new Date(startMs).toISOString(),
          new Date(endMs).toISOString(),
          c.tz,
          req.requestId,
          taken ? 'SLOT_TAKEN' : 'BOOKING',
          taken ? null : markerFor(key),
          req.approvedBy,
          req.approvalRef,
          taken ? 'SLOT_HELD' : null,
          JSON.stringify({
            target: targetOf(cloud),
            ...(c.assignedUserId ? { assigned_user_id: c.assignedUserId } : {}),
            ...(labels ? { attribution: labels } : {}),
            ...(req.agreementMessageId ? { agreement: { message_id: req.agreementMessageId, slot_start: new Date(startMs).toISOString() } } : {}),
          }),
        ],
      ))!;
      let opId: string | null = null;
      if (!taken) {
        // A re-armed key points at the new appointment (the old one is FAILED, SLOT_TAKEN or CANCELLED).
        if (existingOp) await tx.query('UPDATE ghl_operations SET appointment_id = $2, updated_at = now() WHERE ghl_op_id = $1', [existingOp.ghl_op_id, appointmentId]);
        const op = await prepareOp(tx, link, {
          subjectKind: 'LEAD',
          subjectRef: lead.lead_id,
          kind: 'APPOINTMENT_CREATE',
          key,
          scope: `cal:${c.calendarId}`,
          marker: appt.marker,
          appointmentId,
          rearm: true,
          payload: { calendarId: c.calendarId, slotId: slot.slotId, startTime: new Date(startMs).toISOString(), durationMin: c.durationMin },
          actor: { type: who.actorType, id: who.actorId },
        });
        opId = op.ghl_op_id;
      }
      await audit(tx, {
        tenantId: link.tenant_id,
        ...who,
        action: taken ? 'GHL_APPOINTMENT_SLOT_TAKEN' : 'GHL_APPOINTMENT_REQUESTED',
        target: appointmentId,
        data: { link_id: link.link_id, request_id: req.requestId, slot_id: slot.slotId, approved_by: req.approvedBy, ghl_op_id: opId, target: targetOf(cloud) },
      });
      return { appt, opId };
    });
  } catch (err) {
    // A concurrent request of the same id or lead won the race: answer with what it stored.
    if (!isUniqueViolation(err)) throw err;
    const raced = await db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2', [req.tenantId, req.requestId]);
    if (!raced) return fail('IN_PROGRESS', { retryable: true });
    const same = raced.lead_id === lead.lead_id && raced.dealership_id === lead.dealership_id && toMs(raced.slot_start) === startMs;
    return same ? resultOfRow(raced) : fail('REJECTED', { reason: 'REQUEST_ID_REUSED' });
  }
  if (isErr(prepared)) return prepared;
  if (prepared.opId) await drive(cloud, opts.runner, prepared.opId);
  return resultOfRow((await loadAppointment(db, prepared.appt.appointment_id))!);
}

/**
 * A request id seen before: the stored outcome, whatever the link, its write mode or its zone is now. The same id for
 * another lead, dealership or slot is a reuse. An in-flight booking is driven on only while cloud GHL is on and its
 * link is ACTIVE and still takes testmarket writes; an unknown one is read only while cloud GHL is on and the link is
 * ACTIVE. Otherwise the stored state is the answer and nothing is sent.
 */
async function replay(cloud: Cloud, runner: GhlRunner, prior: AppointmentRow, lead: LeadRow, startMs: number): Promise<GhlBookingResult> {
  if (prior.lead_id !== lead.lead_id || prior.dealership_id !== lead.dealership_id || toMs(prior.slot_start) !== startMs) {
    return fail('REJECTED', { reason: 'REQUEST_ID_REUSED' });
  }
  const op = await opOfAppointment(cloud.db, prior.appointment_id, 'APPOINTMENT_CREATE');
  const link = op && cloud.ghl ? await cloud.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [prior.link_id]) : null;
  if (op && link && link.state === 'ACTIVE') {
    if (op.state === 'PREPARED' && link.write_mode === 'TESTMARKET' && link.environment === 'sandbox') await drive(cloud, runner, op.ghl_op_id);
    else if (op.state === 'UNKNOWN' || op.state === 'ACKNOWLEDGED') await runner.runOne(op.ghl_op_id);
  }
  return resultOfRow((await loadAppointment(cloud.db, prior.appointment_id))!);
}

// ---- cancel ----

/** Cancels a BOOKED appointment by its GHL event id. The request names its tenant, so any actor (staff or system) is held
 * to it: another tenant's dealership or event is a 404 and sends nothing. */
export async function cancelAppointment(cloud: Cloud, actor: LeadSyncActor, req: GhlCancelRequest, opts: { runner: GhlRunner }): Promise<GhlCancelResult> {
  const db = cloud.db;
  const { ghlEventId } = req;
  const dealership = await loadDealership(db, actor, req.tenantId, req.dealershipId);
  const found = await db.one<AppointmentRow & { link_state: string }>(
    `SELECT a.*, l.state AS link_state FROM ghl_appointments a JOIN ghl_location_links l ON l.link_id = a.link_id
      WHERE a.tenant_id = $1 AND a.dealership_id = $2 AND a.ghl_event_id = $3 AND a.state = 'BOOKED' AND l.state = 'ACTIVE'
      ORDER BY a.created_at DESC LIMIT 1`,
    [dealership.tenant_id, dealership.dealership_id, ghlEventId],
  );
  if (!found) throw notFound();
  const link = (await db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [found.link_id]))!;
  if (!cloud.ghl) return fail('DISABLED', { reason: 'GHL_DISABLED' });
  if (link.write_mode !== 'TESTMARKET' || link.environment !== 'sandbox') return fail('DISABLED', { reason: `WRITE_MODE_${link.write_mode}` });
  const who = actorAudit(actor);
  const op = await db.tx(async (tx) => {
    const row = await prepareOp(tx, link, {
      subjectKind: found.subject_kind,
      subjectRef: found.subject_ref,
      kind: 'APPOINTMENT_CANCEL',
      key: `ghl_appt_cancel:${found.appointment_id}`,
      appointmentId: found.appointment_id,
      rearm: true,
      payload: { eventId: ghlEventId },
      actor: { type: who.actorType, id: who.actorId },
    });
    await audit(tx, { tenantId: link.tenant_id, ...who, action: 'GHL_APPOINTMENT_CANCEL_REQUESTED', target: found.appointment_id, data: { ghl_op_id: row.ghl_op_id, target: targetOf(cloud) } });
    return row;
  });
  if (op.state === 'PREPARED') await drive(cloud, opts.runner, op.ghl_op_id);
  const after = (await loadAppointment(db, found.appointment_id))!;
  if (after.state === 'CANCELLED') return { contractVersion: GHL_CONTRACT_VERSION, ok: true, status: 'CANCELLED', appointmentId: after.appointment_id };
  const now = (await db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [op.ghl_op_id]))!;
  if (now.state === 'UNKNOWN' || now.state === 'ACKNOWLEDGED' || now.state === 'SENT') return fail('BOOKING_UNKNOWN', { retryable: true });
  if (now.state === 'PREPARED') return fail('IN_PROGRESS', { retryable: true });
  return fail('REJECTED', { reason: now.failure_reason ?? now.state });
}

// ---- status ----

export async function getBookingStatus(
  cloud: Cloud,
  actor: LeadSyncActor,
  req: { tenantId: string; dealershipId: string; leadId?: string; requestId?: string },
): Promise<GhlBookingStatus> {
  await loadDealership(cloud.db, actor, req.tenantId, req.dealershipId);
  const rows = await cloud.db.query<AppointmentRow>(
    `SELECT * FROM ghl_appointments WHERE tenant_id = $1 AND dealership_id = $2 AND ($3::text IS NULL OR lead_id = $3) AND ($4::text IS NULL OR request_id = $4)
      ORDER BY created_at, appointment_id LIMIT 200`,
    [req.tenantId, req.dealershipId, req.leadId ?? null, req.requestId ?? null],
  );
  return {
    contractVersion: GHL_CONTRACT_VERSION,
    bookings: rows.map((a) => ({
      appointmentId: a.appointment_id,
      leadId: a.lead_id,
      state: a.state as GhlBookingState,
      verified: a.verified_at !== null && a.verified_at !== undefined,
      ghlEventId: a.ghl_event_id,
      requestId: a.request_id,
      slot: slotOfRow(a),
      failureCode: a.failure_code,
    })),
  };
}

export interface GhlStatus {
  contractVersion: 1;
  dealershipId: string;
  connection: { locationId: string; name: string | null; timezone: string | null; state: string; writeMode: string; lastVerification: Record<string, unknown> | null; authErrors: number } | null;
  configuration: { pipelineId: string | null; stages: Record<string, string | null>; calendarId: string | null; leadRefFieldId: string | null; missing: string[] } | null;
  operations: { leadSync: Record<string, number>; bookings: Record<string, number>; unknown: number; diverged: number; failed: number };
  attention: { reason: string; severity: string; summary: string; openedAt: string }[];
}

/** One read-only summary of a dealership's GHL link for staff; sends nothing. */
export async function getGhlStatus(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<GhlStatus> {
  const db = cloud.db;
  const dealership = await loadDealership(db, { type: 'staff', staff }, null, dealershipId);
  const link = await dealershipLink(db, dealership);
  const empty = { leadSync: {}, bookings: {}, unknown: 0, diverged: 0, failed: 0 };
  if (!link) return { contractVersion: GHL_CONTRACT_VERSION, dealershipId, connection: null, configuration: null, operations: empty, attention: [] };
  const counts = async (sql: string): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const r of await db.query<{ k: string; n: number }>(sql, [link.link_id])) out[r.k] = Number(r.n);
    return out;
  };
  const leadSync = await counts('SELECT lower(status) AS k, count(*)::int AS n FROM ghl_lead_sync WHERE link_id = $1 GROUP BY status');
  const bookings = await counts('SELECT state AS k, count(*)::int AS n FROM ghl_appointments WHERE link_id = $1 GROUP BY state');
  const ops = await counts("SELECT state AS k, count(*)::int AS n FROM ghl_operations WHERE link_id = $1 AND state IN ('UNKNOWN', 'DIVERGED', 'REJECTED') GROUP BY state");
  const auth = await db.one<{ n: number }>(
    "SELECT count(*)::int AS n FROM ghl_credentials WHERE link_id = $1 AND state <> 'REVOKED' AND (state = 'INVALID' OR last_auth_error IS NOT NULL)",
    [link.link_id],
  );
  const attention = await openAttentionFor(db, { tenantId: link.tenant_id, dealershipId: link.dealership_id, linkId: link.link_id });
  const authErrors = (auth?.n ?? 0) + attention.filter((a) => a.kind === 'GHL_AUTH_REQUIRED').length;
  return {
    contractVersion: GHL_CONTRACT_VERSION,
    dealershipId,
    connection: {
      locationId: link.ghl_location_id,
      name: link.location_name,
      timezone: link.location_timezone,
      state: link.state,
      writeMode: link.write_mode,
      lastVerification: link.last_verification,
      authErrors,
    },
    configuration: {
      pipelineId: link.pipeline_id,
      stages: {
        newLead: link.stage_new_lead_id,
        engaged: link.stage_engaged_id,
        appointmentBooked: link.stage_appointment_booked_id,
        appointmentCompleted: link.stage_appointment_completed_id,
      },
      calendarId: link.calendar_id,
      leadRefFieldId: link.lead_ref_custom_field_id,
      missing: [...missingLeadConfig(link), ...(link.calendar_id ? [] : ['calendar_id'])],
    },
    operations: { leadSync, bookings, unknown: ops['UNKNOWN'] ?? 0, diverged: ops['DIVERGED'] ?? 0, failed: ops['REJECTED'] ?? 0 },
    attention: attention.map((a) => ({ reason: a.kind, severity: a.severity, summary: a.summary, openedAt: a.opened_at })),
  };
}
