// The booking operations of the GHL ledger (task ghl-3, spec 11 and 12). SIMULATED, testmarket only.
//
// APPOINTMENT_CREATE books one ghl_appointments row on its link's calendar (E-22) and APPOINTMENT_CANCEL cancels one by
// status (E-24, never a delete). The runner owns the operation's states; these handlers own the appointment row:
//   - reconcile first: before every send, a window read (E-21) looks for our marker, and a fresh free-slots read (E-20)
//     proves the slot is still listed; a 400 or a 422 is read again before it is called SLOT_TAKEN;
//   - BOOKED only after a read found the event and matched it (MARKER, or the natural key);
//   - an unknown outcome makes the appointment UNKNOWN; only a read resolves it, nothing is sent again.
// runBookingSweep reads booked events back (spec 12.2 V2 to V4): CLOSED after the slot, CANCELLED when staff cancelled
// or deleted it before the slot. A 404 is a delete only when GHL still lists the calendar and no longer lists the event;
// a missing calendar or location is config drift (GHL_CONFIG_DRIFT), never a cancel; the cancel's own reads use the
// same probe. GHL's status words are compared in any case ("Cancelled" is cancelled). Every read runs outside any
// transaction.
// Every result, event description and audit carries the runtime's target (SIMULATED or LIVE_GHL), never an assumed one;
// an appointment keeps the target that booked it (details.target), so a replay answers with the label it was made with.
// This module must not import runner.ts or booking.ts (runner.ts imports it).
import type { Cloud } from '../context.js';
import type { Db } from '../db/db.js';
import { audit } from '../services/util.js';
import { openAppointmentAttention, resolveAppointmentAttention, type AttentionScope } from './attention.js';
import { isoInZone, parseFreeSlots } from './calendar.js';
import { GhlRefusedError, type EndpointId, type RequestInput } from './endpoints.js';
import { afterVerifiedBooking } from './after-booking.js';
import { callForLink } from './gateway.js';
import { ReadFailed, isObj, type HandlerCtx, type OpHandler } from './handlers.js';
import type { OpKind } from './ledger.js';
import type { LinkRow } from './links.js';
import { recordStageEvent } from './opportunities.js';
import type { GhlTarget } from './runtime.js';

const HOUR = 3_600_000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface AppointmentRow {
  appointment_id: string;
  tenant_id: string;
  dealership_id: string;
  link_id: string;
  ghl_location_id: string;
  environment: string;
  subject_kind: 'LEAD' | 'SYNTHETIC';
  subject_ref: string;
  lead_id: string | null;
  ghl_contact_id: string | null;
  calendar_id: string;
  slot_start: Date | string;
  slot_end: Date | string;
  location_timezone: string;
  request_id: string;
  state: 'REQUESTED' | 'BOOKING' | 'BOOKED' | 'SLOT_TAKEN' | 'FAILED' | 'UNKNOWN' | 'CANCELLED' | 'CLOSED';
  ghl_event_id: string | null;
  marker: string | null;
  match_basis: string | null;
  verified_at: unknown;
  verified_status: string | null;
  external_starts_at: unknown;
  external_ends_at: unknown;
  last_checked_at: unknown;
  changed_externally: boolean;
  approved_by: string;
  approval_ref: string;
  failure_code: string | null;
  cancelled_at: unknown;
  closed_at: unknown;
  details: Record<string, unknown>;
  created_at: unknown;
  updated_at: unknown;
}

export const toMs = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

/** Where this process sends GHL requests. Without a runtime nothing is sent; it is never labelled LIVE GHL. */
export const targetOf = (cloud: Cloud): GhlTarget => (cloud.ghl?.target === 'LIVE_GHL' ? 'LIVE_GHL' : 'SIMULATED');
/** The target that booked an appointment (details.target); a row without one is SIMULATED, never LIVE GHL. */
export const targetOfRow = (a: Pick<AppointmentRow, 'details'>): GhlTarget => (a.details?.['target'] === 'LIVE_GHL' ? 'LIVE_GHL' : 'SIMULATED');

/** The booking settings of a link (details.booking; there is no column for them). */
export interface BookingConfig {
  minLeadMinutes: number;
  maxDaysAhead: number;
  durationMin: number;
  addressText: string | null;
}

export function bookingConfig(link: Pick<LinkRow, 'details'>): BookingConfig {
  const b = isObj(link.details?.['booking']) ? (link.details['booking'] as Record<string, unknown>) : {};
  const num = (v: unknown, dflt: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : dflt);
  const address = typeof b['address_text'] === 'string' && b['address_text'].trim() ? b['address_text'].trim().slice(0, 300) : null;
  return {
    minLeadMinutes: num(b['min_lead_minutes'], 120, 0, 30 * 24 * 60),
    maxDaysAhead: num(b['max_days_ahead'], 7, 1, 30),
    durationMin: num(b['slot_duration_min'], 60, 5, 8 * 60),
    addressText: address,
  };
}

export const scopeOf = (a: Pick<AppointmentRow, 'tenant_id' | 'dealership_id' | 'link_id'>): AttentionScope => ({ tenantId: a.tenant_id, dealershipId: a.dealership_id, linkId: a.link_id });

export async function loadAppointment(db: Db, appointmentId: string | null, lock = false): Promise<AppointmentRow | null> {
  if (!appointmentId) return null;
  return (await db.one<AppointmentRow>(`SELECT * FROM ghl_appointments WHERE appointment_id = $1${lock ? ' FOR UPDATE' : ''}`, [appointmentId])) ?? null;
}

// ---- reads ----

type GhlEvent = Record<string, unknown> & { id: string };
const asEvent = (v: unknown): GhlEvent | null => (isObj(v) && typeof v['id'] === 'string' && SAFE_ID.test(v['id']) ? (v as GhlEvent) : null);

/**
 * The event in an E-23 body. GHL answers `{ appointment: {...}, traceId }` (LIVE-verified 2026-11-14, CA41; the same
 * for Version v3 and 2021-04-15); no `event` wrapper exists, so any other shape is UNEXPECTED_SHAPE. Its status is
 * `appointmentStatus`; GHL's misspelled duplicate `appoinmentStatus` is never read.
 */
export const appointmentOf = (body: unknown): Record<string, unknown> | null => (isObj(body) && isObj(body['appointment']) ? body['appointment'] : null);
const isAppointmentBody = (b: unknown): boolean => appointmentOf(b) !== null;

/** The events of the appointment's calendar from an hour before its slot to an hour after (E-21). */
async function windowEvents(ctx: HandlerCtx, a: AppointmentRow): Promise<GhlEvent[]> {
  const body = await ctx.read(
    'E-21',
    { query: { locationId: ctx.link.ghl_location_id, calendarId: a.calendar_id, startTime: String(toMs(a.slot_start) - HOUR), endTime: String(toMs(a.slot_end) + HOUR) } },
    (b) => isObj(b) && Array.isArray(b['events']),
  );
  if (body === null) return [];
  return ((body as { events: unknown[] }).events ?? []).map(asEvent).filter((e): e is GhlEvent => e !== null);
}

const hasMarker = (e: Record<string, unknown>, marker: string | null) => !!marker && (String(e['title'] ?? '').includes(marker) || String(e['description'] ?? '').includes(marker));
/** Rule M (3): a deleted event, or one GHL calls cancelled or invalid, is never our booking. */
const isExcluded = (e: Record<string, unknown>) => e['deleted'] === true || ['cancelled', 'invalid'].includes(String(e['appointmentStatus'] ?? '').toLowerCase());

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/;
/**
 * An instant as GHL gives it (rule M, 2): ISO 8601 with an offset, or epoch milliseconds (a number or a string of
 * digits). Anything else is null, a parse failure and never a different time. A local time without an offset is not an
 * instant, so it does not parse either.
 */
export function parseInstant(v: unknown): number | null {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (/^\d{1,15}$/.test(t)) return Number(t);
  if (!ISO_INSTANT.test(t)) return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A time a caller asks for (a slot start from staff or the AI): ISO 8601 with Z or an offset, on a real calendar date,
 * and nothing else. A time without a zone (Date.parse would read it in the host's zone), a date alone, epoch digits or
 * a date Date.parse rolls over (2026-02-30 to March, T24:00 to the next day) is null.
 */
export function parseRequestedInstant(v: unknown): number | null {
  if (typeof v !== 'string' || !ISO_INSTANT.test(v)) return null;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return null;
  // The date and clock fields must come back as given once the offset is applied again.
  const zone = /(?:Z|([+-])(\d{2}):?(\d{2}))$/.exec(v)!;
  const offsetMin = zone[1] ? (zone[1] === '-' ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) : 0;
  return new Date(ms + offsetMin * 60_000).toISOString().startsWith(v.slice(0, v[16] === ':' ? 19 : 16)) ? ms : null;
}

const UNPARSEABLE = 'EVENT_TIME_UNPARSEABLE';
/**
 * Rule M (1, 2): where an event differs from the appointment (calendar, contact, start, end; empty when it matches).
 * A start or end that does not parse throws ReadFailed: that is not a non-match, the read has not told us yet.
 */
function differences(e: Record<string, unknown>, a: AppointmentRow): string[] {
  const start = parseInstant(e['startTime']);
  const end = parseInstant(e['endTime']);
  if (start === null || end === null) throw new ReadFailed(UNPARSEABLE);
  const d: string[] = [];
  if (e['calendarId'] !== a.calendar_id) d.push('calendar');
  if (!a.ghl_contact_id || e['contactId'] !== a.ghl_contact_id) d.push('contact');
  if (start !== toMs(a.slot_start)) d.push('start');
  if (end !== toMs(a.slot_end)) d.push('end');
  // The salesperson the booking was assigned to (#362): another user on our event is a divergence, never a match. The
  // read-back name assignedUserId is UNVERIFIED against live GHL.
  const assigned = a.details?.['assigned_user_id'];
  if (typeof assigned === 'string' && e['assignedUserId'] !== assigned) d.push('assigned_user');
  return d;
}

/** What we keep of an event (no contact data): stored on the operation's result and copied to the appointment. */
function eventInfo(e: Record<string, unknown>, matchBasis: 'MARKER' | 'NATURAL_KEY'): Record<string, unknown> {
  const start = parseInstant(e['startTime']);
  const end = parseInstant(e['endTime']);
  const times = start !== null && end !== null ? { external_starts_at: new Date(start).toISOString(), external_ends_at: new Date(end).toISOString() } : {};
  const status = typeof e['appointmentStatus'] === 'string' ? e['appointmentStatus'].slice(0, 40) : null;
  return { match_basis: matchBasis, verified_status: status, ...times };
}

interface WindowMatch {
  event: GhlEvent;
  /** MARKER and NATURAL_KEY are ours by rule M; DIFFERS is our marked event at another calendar, contact or time. */
  basis: 'MARKER' | 'NATURAL_KEY' | 'DIFFERS';
}

/**
 * Our event in the window by rule M: the same calendar, contact, start and end, with our marker (MARKER) or without it
 * (NATURAL_KEY). Our marked event that differs is DIFFERS: not ours to confirm, and not absent either. Deleted,
 * cancelled and invalid events never count. A time that does not parse fails the read unless a MARKER match decides.
 */
async function findOurs(ctx: HandlerCtx, a: AppointmentRow): Promise<WindowMatch | null> {
  let unparseable = false;
  let natural: GhlEvent | null = null;
  let differs: GhlEvent | null = null;
  for (const e of await windowEvents(ctx, a)) {
    if (isExcluded(e)) continue;
    const marked = hasMarker(e, a.marker);
    if (!marked && (e['calendarId'] !== a.calendar_id || !a.ghl_contact_id || e['contactId'] !== a.ghl_contact_id)) continue;
    let d: string[];
    try {
      d = differences(e, a);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      unparseable = true;
      continue;
    }
    if (d.length === 0 && marked) return { event: e, basis: 'MARKER' };
    if (d.length === 0) natural ??= e;
    else if (marked) differs ??= e;
  }
  if (unparseable) throw new ReadFailed(UNPARSEABLE);
  if (natural) return { event: natural, basis: 'NATURAL_KEY' };
  if (differs) return { event: differs, basis: 'DIFFERS' };
  return null;
}

/** True while GHL's free slots (E-20, in the location zone) still list the appointment's start. */
async function slotStillListed(ctx: HandlerCtx, a: AppointmentRow): Promise<boolean> {
  const startMs = toMs(a.slot_start);
  const body = await ctx.read('E-20', {
    path: { calendarId: a.calendar_id },
    query: { startDate: String(startMs - HOUR), endDate: String(toMs(a.slot_end) + HOUR), timezone: a.location_timezone },
  });
  if (body === null) throw new ReadFailed('CALENDAR_NOT_FOUND');
  const parsed = parseFreeSlots(body, a.location_timezone);
  if (!parsed.ok) throw new ReadFailed(parsed.code);
  return parsed.startsMs.includes(startMs);
}

async function readEvent(ctx: HandlerCtx, eventId: string): Promise<Record<string, unknown> | null> {
  const body = await ctx.read('E-23', { path: { eventId } }, isAppointmentBody);
  if (body === null) return null;
  return appointmentOf(body);
}

// ---- the create ----

const OPEN_STATES = ['REQUESTED', 'BOOKING', 'UNKNOWN'];

const createHandler: OpHandler = {
  endpoint: 'E-22',

  async find(ctx) {
    const a = await loadAppointment(ctx.cloud.db, ctx.op.appointment_id);
    if (!a) return { kind: 'STOP', state: 'REJECTED', reason: 'APPOINTMENT_MISSING' };
    if (!OPEN_STATES.includes(a.state)) return { kind: 'STOP', state: 'CANCELLED', reason: `APPOINTMENT_${a.state}`, attention: null };
    const ours = await findOurs(ctx, a);
    // Before a send, a window match is read back by id (E-23) before BOOKED; the runner does it (verifyFirst).
    if (ours && ours.basis !== 'DIFFERS') return { kind: 'FOUND', externalId: ours.event.id, info: eventInfo(ours.event, ours.basis), ...(ctx.mode === 'send' ? { verifyFirst: true } : {}) };
    // Our marked event at another calendar, contact or time: never confirmed, and never a reason to send again.
    if (ours) return { kind: 'DEFER', reason: 'OUR_EVENT_DIFFERS', delayMs: 5 * 60_000 };
    // Before a send: the slot must still be free in GHL (another booking or staff may have taken it).
    if (ctx.mode === 'send' && !(await slotStillListed(ctx, a))) return { kind: 'STOP', state: 'REJECTED', reason: 'SLOT_TAKEN', attention: null };
    return { kind: 'ABSENT' };
  },

  async build(ctx) {
    const a = await loadAppointment(ctx.cloud.db, ctx.op.appointment_id);
    if (!a || !a.ghl_contact_id || !a.marker) return { refuse: 'APPOINTMENT_INCOMPLETE' };
    const cfg = bookingConfig(ctx.link);
    const tz = a.location_timezone;
    const target = targetOf(ctx.cloud) === 'LIVE_GHL' ? `LIVE GHL ${ctx.link.environment}` : 'SIMULATED';
    // A synthetic verification subject (owner decision D33) is labelled as a Dreidas TEST record, never a customer's.
    const synthetic = a.subject_kind === 'SYNTHETIC';
    // A real buyer's appointment (#362) names the vehicle and the salesperson, kept at prepare from system rows.
    const labels = !synthetic && isObj(a.details?.['attribution']) ? (a.details['attribution'] as Record<string, unknown>) : null;
    const salesperson = labels && typeof labels['salesperson'] === 'string' ? labels['salesperson'] : null;
    const vehicle = labels && typeof labels['vehicle'] === 'string' ? labels['vehicle'] : null;
    return {
      endpoint: 'E-22',
      input: {
        body: {
          calendarId: a.calendar_id,
          locationId: ctx.link.ghl_location_id,
          contactId: a.ghl_contact_id,
          startTime: isoInZone(toMs(a.slot_start), tz),
          endTime: isoInZone(toMs(a.slot_end), tz),
          title: synthetic
            ? `Dreidas TEST ${a.marker}`
            : salesperson
              ? `Test drive: ${[vehicle ?? 'vehicle', salesperson, a.marker].join(' · ')}`
              : `Appointment ${a.marker}`,
          description: synthetic
            ? `Dreidas TEST synthetic booking ${a.marker}. ${target}. Not a real customer.`
            : salesperson
              ? `Facebook Marketplace lead booked by Meta Lister with ${salesperson}${vehicle ? ` about the ${vehicle}` : ''}. Booking reference ${a.marker}. ${target}.`
              : `Booking reference ${a.marker}. ${target}, testmarket only.`,
          toNotify: false,
          appointmentStatus: ctx.link.appointment_status_on_create,
          ...(cfg.addressText ? { address: cfg.addressText } : {}),
          // The salesperson of the account's calendar mapping (ghl-13). The field name is UNVERIFIED live.
          ...(typeof a.details?.['assigned_user_id'] === 'string' && SAFE_ID.test(a.details['assigned_user_id']) ? { assignedUserId: a.details['assigned_user_id'] } : {}),
        },
      },
    };
  },

  extractId(body) {
    if (!isObj(body)) return null;
    return asEvent(body)?.id ?? asEvent(body['event'])?.id ?? null;
  },

  // ghl-8: at most 5 E-23 reads with backoff right after E-22 (timing.readBackDelaysMs, inside settleMs); then the
  // booking stays UNKNOWN and reconciliation (the runner, the booking sweep) resolves it by reads only.
  readBackReads: 5,

  async verify(ctx, externalId) {
    const a = await loadAppointment(ctx.cloud.db, ctx.op.appointment_id);
    if (!a) return { kind: 'RETRY', reason: 'APPOINTMENT_MISSING' };
    const e = await readEvent(ctx, externalId);
    if (!e || isExcluded(e)) return { kind: 'ABSENT' };
    // Rule M in full, the marker included: the calendar, the contact, the start and the end must all match.
    let d: string[];
    try {
      d = differences(e, a);
    } catch (err) {
      if (!(err instanceof ReadFailed)) throw err;
      return { kind: 'RETRY', reason: err.code }; // not a non-match: read again later
    }
    if (d.length === 0) return { kind: 'CONFIRMED', info: eventInfo(e, hasMarker(e, a.marker) ? 'MARKER' : 'NATURAL_KEY') };
    // V1: the event at the id GHL gave us is not the booking we asked for. A human decides; nothing is cancelled.
    return { kind: 'DIVERGED', reason: `EVENT_DIFFERS:${d.join(',')}` };
  },

  async onRefusal(ctx, outcome) {
    const a = await loadAppointment(ctx.cloud.db, ctx.op.appointment_id);
    if (!a) return { kind: 'STOP', state: 'REJECTED', reason: 'APPOINTMENT_MISSING' };
    if (outcome.kind !== 'REJECTED' && outcome.kind !== 'FORBIDDEN' && outcome.kind !== 'NOT_FOUND') return { kind: 'UNKNOWN' };
    // Did it land after all? Our marker in the window means the write happened.
    const ours = await findOurs(ctx, a);
    if (ours && ours.basis !== 'DIFFERS') return { kind: 'FOUND', externalId: ours.event.id, info: eventInfo(ours.event, ours.basis) };
    // Our marked event, but at another calendar, contact or time: the write may have landed; reads decide.
    if (ours) return { kind: 'UNKNOWN' };
    if (outcome.kind === 'FORBIDDEN') return { kind: 'STOP', state: 'REJECTED', reason: 'FORBIDDEN', attention: 'GHL_SCOPE_MISSING' };
    if (outcome.kind === 'NOT_FOUND') return { kind: 'STOP', state: 'REJECTED', reason: 'NOT_FOUND', attention: 'GHL_CONFIG_DRIFT' };
    // GHL answers a taken slot with a 400 or a 422; only a fresh free-slots read calls it SLOT_TAKEN.
    const validation = outcome.status === 400 || outcome.status === 422;
    if (validation && !(await slotStillListed(ctx, a))) return { kind: 'STOP', state: 'REJECTED', reason: 'SLOT_TAKEN' };
    return { kind: 'STOP', state: 'REJECTED', reason: validation ? 'PROVIDER_REJECTED' : `HTTP_${outcome.status}`, attention: 'GHL_OP_REJECTED' };
  },

  async onUnknown(db, op) {
    if (!op.appointment_id) return;
    const moved = await db.one<AppointmentRow>(
      `UPDATE ghl_appointments SET state = 'UNKNOWN', updated_at = now() WHERE appointment_id = $1 AND state IN ('REQUESTED', 'BOOKING') RETURNING *`,
      [op.appointment_id],
    );
    if (!moved) return;
    await openAppointmentAttention(db, scopeOf(moved), 'GHL_BOOKING_UNKNOWN', moved.appointment_id, moved.lead_id, 'A booking was sent but its outcome is not known yet; reads will resolve it (nothing is sent again).', {
      ghl_op_id: op.ghl_op_id,
      reason: op.failure_reason ?? null,
    });
  },

  async onStopped(tx, ctx, state, reason) {
    if (!ctx.op.appointment_id) return;
    if (state === 'DIVERGED') {
      // The appointment has no DIVERGED state: it stays UNKNOWN (never BOOKED) with the reason, and the event id is kept
      // aside for the human who decides (GHL_DIVERGED is open, critical). Nothing is cancelled or sent.
      const held = await tx.one<AppointmentRow>(
        `UPDATE ghl_appointments SET state = 'UNKNOWN', failure_code = $2, details = details || jsonb_build_object('diverged_event_id', $3::text), updated_at = now()
          WHERE appointment_id = $1 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN') RETURNING *`,
        [ctx.op.appointment_id, reason.slice(0, 100), ctx.op.external_id],
      );
      if (!held) return;
      await resolveAppointmentAttention(tx, scopeOf(held), 'GHL_BOOKING_UNKNOWN', held.appointment_id, 'diverged: a human decides (GHL_DIVERGED)');
      await audit(tx, { tenantId: held.tenant_id, actorType: 'system', actorId: 'ghl-runner', action: 'GHL_APPOINTMENT_DIVERGED', target: held.appointment_id, data: { reason, ghl_event_id: ctx.op.external_id, target: targetOf(ctx.cloud) } });
      return;
    }
    const next = reason === 'SLOT_TAKEN' || reason === 'SLOT_HELD' ? 'SLOT_TAKEN' : state === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
    const moved = await tx.one<AppointmentRow>(
      `UPDATE ghl_appointments SET state = $2, failure_code = $3, cancelled_at = CASE WHEN $2 = 'CANCELLED' THEN now() ELSE cancelled_at END, updated_at = now()
        WHERE appointment_id = $1 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN') RETURNING *`,
      [ctx.op.appointment_id, next, reason.slice(0, 100)],
    );
    if (!moved) return;
    await resolveAppointmentAttention(tx, scopeOf(moved), 'GHL_BOOKING_UNKNOWN', moved.appointment_id, `stopped: ${reason}`.slice(0, 100));
    await audit(tx, { tenantId: moved.tenant_id, actorType: 'system', actorId: 'ghl-runner', action: 'GHL_APPOINTMENT_STOPPED', target: moved.appointment_id, data: { state: next, reason } });
  },

  async onConfirmed(tx, ctx, externalId, info) {
    if (!ctx.op.appointment_id) return;
    const matchBasis = info['match_basis'] === 'NATURAL_KEY' ? 'NATURAL_KEY' : 'MARKER';
    const status = typeof info['verified_status'] === 'string' ? info['verified_status'] : null;
    const starts = typeof info['external_starts_at'] === 'string' && typeof info['external_ends_at'] === 'string';
    // The target whose read confirmed the event is the one the booking is labelled with from now on.
    const target = targetOf(ctx.cloud);
    const moved = await tx.one<AppointmentRow>(
      `UPDATE ghl_appointments SET state = 'BOOKED', ghl_event_id = $2, verified_at = now(), last_checked_at = now(), match_basis = $3,
              verified_status = $4, external_starts_at = $5, external_ends_at = $6, failure_code = NULL,
              details = details || jsonb_build_object('target', $7::text), updated_at = now()
        WHERE appointment_id = $1 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN') RETURNING *`,
      [ctx.op.appointment_id, externalId, matchBasis, status, starts ? info['external_starts_at'] : null, starts ? info['external_ends_at'] : null, target],
    );
    if (!moved) return;
    await resolveAppointmentAttention(tx, scopeOf(moved), 'GHL_BOOKING_UNKNOWN', moved.appointment_id, 'booked: the event was read back');
    if (moved.lead_id) await recordStageEvent(tx, ctx.link, moved.lead_id, 'APPOINTMENT_BOOKED', `appt:${moved.appointment_id}`);
    // Issue #363: the salesperson text and a late buyer confirmation, each once (after-booking.ts; never throws).
    await afterVerifiedBooking(tx, ctx.cloud, ctx.link, moved);
    await audit(tx, {
      tenantId: moved.tenant_id,
      actorType: 'system',
      actorId: 'ghl-runner',
      action: 'GHL_APPOINTMENT_BOOKED',
      target: moved.appointment_id,
      data: { link_id: moved.link_id, ghl_event_id: externalId, match_basis: matchBasis, target },
    });
  },
};

// ---- the cancel ----

const cancelEventId = (ctx: HandlerCtx): string | null => {
  const id = ctx.op.payload['eventId'];
  return typeof id === 'string' && SAFE_ID.test(id) ? id : null;
};

/**
 * The cancel's reading of its event, through the handler's reads (ReadFailed when a read failed). The event's own read
 * (E-23) decides when GHL answers it. A 404 goes through the sweep's probe (probeAfterNotFound): it is a delete only
 * when GHL still lists the calendar and no longer lists the event; config drift opens GHL_CONFIG_DRIFT and is a
 * ReadFailed, so the cancel is never confirmed by it (find: the op waits PREPARED; verify: it stays ACKNOWLEDGED).
 */
async function cancelReading(ctx: HandlerCtx, eventId: string): Promise<EventReading> {
  const body = await ctx.read('E-23', { path: { eventId } }, isAppointmentBody);
  if (body !== null) {
    const r = readingOf(body);
    if (!r) throw new ReadFailed('UNEXPECTED_BODY');
    return r;
  }
  const a = await loadAppointment(ctx.cloud.db, ctx.op.appointment_id);
  if (!a) throw new ReadFailed('APPOINTMENT_MISSING');
  const probe: Probe = async (endpoint, input, expect) => {
    const b = await ctx.read(endpoint, input, expect);
    return b === null ? 'NOT_FOUND' : { body: b };
  };
  const r = await probeAfterNotFound(ctx.cloud.db, probe, ctx.link, a, eventId);
  if (!r) throw new ReadFailed('CONFIG_DRIFT');
  return r;
}

const cancelHandler: OpHandler = {
  endpoint: 'E-24',

  async find(ctx) {
    const eventId = cancelEventId(ctx);
    if (!eventId) return { kind: 'STOP', state: 'REJECTED', reason: 'NO_EVENT_ID' };
    const r = await cancelReading(ctx, eventId);
    if (r.gone) return { kind: 'FOUND', externalId: eventId, info: { verified_status: r.status } };
    return { kind: 'ABSENT' };
  },

  async build(ctx) {
    const eventId = cancelEventId(ctx);
    if (!eventId) return { refuse: 'NO_EVENT_ID' };
    return { endpoint: 'E-24', input: { path: { eventId }, body: { appointmentStatus: 'cancelled' } } };
  },

  extractId(_body, op) {
    const id = op.payload['eventId'];
    return typeof id === 'string' ? id : null;
  },

  async verify(ctx, externalId) {
    const r = await cancelReading(ctx, externalId);
    if (r.gone) return { kind: 'CONFIRMED', info: { verified_status: r.status } };
    return { kind: 'RETRY', reason: 'NOT_CANCELLED_YET' };
  },

  async onConfirmed(tx, ctx, externalId, info) {
    if (!ctx.op.appointment_id) return;
    const moved = await tx.one<AppointmentRow>(
      `UPDATE ghl_appointments SET state = 'CANCELLED', cancelled_at = now(), last_checked_at = now(), verified_status = $3, updated_at = now()
        WHERE appointment_id = $1 AND ghl_event_id = $2 AND state = 'BOOKED' RETURNING *`,
      [ctx.op.appointment_id, externalId, typeof info['verified_status'] === 'string' ? info['verified_status'] : 'cancelled'],
    );
    if (!moved) return;
    await resolveAppointmentAttention(tx, scopeOf(moved), 'GHL_CONFIG_DRIFT', moved.appointment_id, 'the cancel was read back in GHL');
    await audit(tx, { tenantId: moved.tenant_id, actorType: 'system', actorId: 'ghl-runner', action: 'GHL_APPOINTMENT_CANCELLED', target: moved.appointment_id, data: { ghl_event_id: externalId, target: targetOf(ctx.cloud) } });
  },
};

export const bookingHandlers: Partial<Record<OpKind, OpHandler>> = {
  APPOINTMENT_CREATE: createHandler,
  APPOINTMENT_CANCEL: cancelHandler,
};

// ---- closing and the sweep ----

/** What one read of a booked event said: its status ('deleted' when GHL no longer has it) and its times. */
export interface EventReading {
  status: string;
  gone: boolean;
  startMs: number | null;
  endMs: number | null;
}

/** The reading of an E-23 body (`{ appointment }`); null is GHL's 404 (deleted); any other shape gives null. */
export function readingOf(body: unknown): EventReading | null {
  if (body === null) return { status: 'deleted', gone: true, startMs: null, endMs: null };
  const e = appointmentOf(body);
  return e ? readingOfEvent(e) : null;
}

/** The reading of one event object (an E-23 `appointment`, or an E-21 `events` entry: the same fields). */
function readingOfEvent(e: Record<string, unknown>): EventReading {
  const deleted = e['deleted'] === true;
  // The status is stored as GHL gave it and compared in any case ("Cancelled" is cancelled, as in isExcluded).
  const status = deleted ? 'deleted' : typeof e['appointmentStatus'] === 'string' ? e['appointmentStatus'].slice(0, 40) : 'unknown';
  return { status, gone: deleted || status.toLowerCase() === 'cancelled', startMs: parseInstant(e['startTime']), endMs: parseInstant(e['endTime']) };
}

/** One read for the sweep, outside any transaction: the body, NOT_FOUND, or null when it failed or was refused. */
async function sweepRead(cloud: Cloud, link: LinkRow, endpoint: EndpointId, input: RequestInput, expect: (b: unknown) => boolean): Promise<{ body: unknown } | 'NOT_FOUND' | null> {
  try {
    const out = await callForLink(cloud, link, endpoint, input, { priority: 3, expect });
    if (out.kind === 'OK') return { body: out.body };
    return out.kind === 'NOT_FOUND' ? 'NOT_FOUND' : null;
  } catch (err) {
    if (err instanceof GhlRefusedError) return null;
    throw err;
  }
}

/**
 * Reads a booked event outside any transaction: the reading, or null when nothing may change (a read failed, or GHL's
 * configuration drifted). A 404 for the event is a delete only when two more reads agree: the location still lists
 * the appointment's calendar (E-19), and that calendar's events around the event's last known times no longer list it
 * (E-21; when they do, that listing is the reading). A missing location or calendar is config drift: GHL_CONFIG_DRIFT
 * opens on the appointment, which stays as it is (a later reading resolves the item).
 */
export async function readBookedEvent(cloud: Cloud, link: LinkRow, a: AppointmentRow): Promise<EventReading | null> {
  const eventId = a.ghl_event_id;
  if (!eventId) return null;
  const read = await sweepRead(cloud, link, 'E-23', { path: { eventId } }, isAppointmentBody);
  if (read !== 'NOT_FOUND') return read && readingOf(read.body);
  return probeAfterNotFound(cloud.db, (endpoint, input, expect) => sweepRead(cloud, link, endpoint, input, expect), link, a, eventId);
}

/** What the independent read of a booking said (#482 requirement 3): a match, or why not. */
export type IndependentReading = { match: true } | { match: false; reason: string };

/**
 * #482 requirement 3: before a confirmation a person approved is queued, the booked appointment is read again by its
 * GHL event id (E-23), outside any transaction, independently of the ledger's own verification. A match needs the
 * appointment BOOKED with an event id, booked at the expected calendar and start, and the event standing (not deleted,
 * cancelled or invalid) at that calendar, contact and start (and end and assigned user, as the ledger matched it).
 * Anything else is no match with a reason: NOT_BOOKED, NOT_THE_PROPOSAL, NO_LINK, READ_FAILED, EVENT_ABSENT,
 * EVENT_CANCELLED or EVENT_DIFFERS_<fields>. Reads only; nothing is changed (the sweep owns the appointment's state).
 */
export async function readBookingIndependently(cloud: Cloud, appointmentId: string, expected: { calendarId: string | null; slotStart: string }): Promise<IndependentReading> {
  const a = await loadAppointment(cloud.db, appointmentId);
  if (!a || a.state !== 'BOOKED' || !a.ghl_event_id) return { match: false, reason: 'NOT_BOOKED' };
  if ((expected.calendarId !== null && a.calendar_id !== expected.calendarId) || toMs(a.slot_start) !== Date.parse(expected.slotStart)) {
    return { match: false, reason: 'NOT_THE_PROPOSAL' };
  }
  const link = await cloud.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1 AND tenant_id = $2', [a.link_id, a.tenant_id]);
  if (!link) return { match: false, reason: 'NO_LINK' };
  const read = await sweepRead(cloud, link, 'E-23', { path: { eventId: a.ghl_event_id } }, isAppointmentBody);
  if (read === null) return { match: false, reason: 'READ_FAILED' };
  if (read === 'NOT_FOUND') return { match: false, reason: 'EVENT_ABSENT' };
  const e = appointmentOf(read.body)!;
  if (isExcluded(e) || String(e['appointmentStatus'] ?? '').toLowerCase() === 'cancelled') return { match: false, reason: 'EVENT_CANCELLED' };
  if (e['id'] !== undefined && e['id'] !== a.ghl_event_id) return { match: false, reason: 'EVENT_DIFFERS_ID' };
  let diff: string[];
  try {
    diff = differences(e, a);
  } catch {
    return { match: false, reason: 'READ_FAILED' };
  }
  return diff.length === 0 ? { match: true } : { match: false, reason: `EVENT_DIFFERS_${diff.join('_').toUpperCase()}` };
}

/** One read: the body, NOT_FOUND for a 404, or null when it failed (a handler's read throws ReadFailed instead). */
type Probe = (endpoint: EndpointId, input: RequestInput, expect: (b: unknown) => boolean) => Promise<{ body: unknown } | 'NOT_FOUND' | null>;

/**
 * After a 404 for a booked event (E-23): E-19 must still list the appointment's calendar, else GHL_CONFIG_DRIFT opens
 * and the answer is null; then E-21 around the event's last known times decides: listed, that listing is the reading;
 * not listed, the event is deleted. Null when a read failed or GHL drifted (nothing may change).
 */
async function probeAfterNotFound(db: Db, probe: Probe, link: LinkRow, a: AppointmentRow, eventId: string): Promise<EventReading | null> {
  const cals = await probe('E-19', { query: { locationId: link.ghl_location_id } }, (b) => isObj(b) && Array.isArray(b['calendars']));
  if (cals === null) return null;
  const listed = cals !== 'NOT_FOUND' && (cals.body as { calendars: unknown[] }).calendars.some((c) => isObj(c) && c['id'] === a.calendar_id);
  if (!listed) {
    const missing = cals === 'NOT_FOUND' ? 'location' : 'calendar';
    await openAppointmentAttention(db, scopeOf(a), 'GHL_CONFIG_DRIFT', a.appointment_id, a.lead_id, `GHL no longer finds the ${missing} of this appointment; it stays as it is until staff check.`, {
      missing,
      calendar_id: a.calendar_id,
      ghl_event_id: eventId,
    });
    return null;
  }

  const startMs = toMs(a.external_starts_at ?? a.slot_start);
  const endMs = toMs(a.external_ends_at ?? a.slot_end);
  const win = await probe(
    'E-21',
    { query: { locationId: link.ghl_location_id, calendarId: a.calendar_id, startTime: String(startMs - HOUR), endTime: String(endMs + HOUR) } },
    (b) => isObj(b) && Array.isArray(b['events']),
  );
  if (win === null || win === 'NOT_FOUND') return null;
  const still = (win.body as { events: unknown[] }).events.map(asEvent).find((e) => e?.id === eventId);
  return still ? readingOfEvent(still) : readingOf(null);
}

const CHANGED_STATUSES = ['noshow', 'cancelled', 'deleted'];

/** GHL's times of the event when the reading has both, else null. */
const timesOf = (r: EventReading): { startMs: number; endMs: number } | null => (r.startMs !== null && r.endMs !== null ? { startMs: r.startMs, endMs: r.endMs } : null);

/** True when GHL holds the event at other times than the booked slot (staff moved it). */
const movedIn = (a: AppointmentRow, r: EventReading): boolean => {
  const t = timesOf(r);
  return t !== null && (t.startMs !== toMs(a.slot_start) || t.endMs !== toMs(a.slot_end));
};

/**
 * When a BOOKED appointment ends: the later of the booked slot's end and GHL's end (from the reading when it has the
 * event's times, else the last end GHL gave). Staff may move the event in GHL: one moved later stands until GHL's end;
 * one moved earlier stays booked to its slot, as an appointment is never closed before its slot ends (the schema's
 * closed_after_slot check).
 */
export function endOfBooked(a: AppointmentRow, reading?: EventReading | null): number {
  const slotEnd = toMs(a.slot_end);
  const t = reading ? timesOf(reading) : null;
  const ghlEnd = t ? t.endMs : a.external_ends_at ? toMs(a.external_ends_at) : Number.NaN;
  return Number.isFinite(ghlEnd) ? Math.max(slotEnd, ghlEnd) : slotEnd;
}

/**
 * Closes a BOOKED appointment whose event has ended (in the caller's transaction): CLOSED with the status and the times
 * GHL reported, closed_at at or after the slot's end. showed moves the stage to APPOINTMENT_COMPLETED; a no-show, a
 * cancel or a delete opens GHL_APPOINTMENT_CHANGED. Returns false when the row was no longer BOOKED.
 */
async function closeAppointment(tx: Db, link: LinkRow, a: AppointmentRow, reading: EventReading): Promise<boolean> {
  const t = timesOf(reading);
  const closed = await tx.one<AppointmentRow>(
    `UPDATE ghl_appointments SET state = 'CLOSED', closed_at = greatest(now(), slot_end), verified_status = $2,
            external_starts_at = COALESCE($3::timestamptz, external_starts_at), external_ends_at = COALESCE($4::timestamptz, external_ends_at),
            changed_externally = changed_externally OR $5, last_checked_at = now(), updated_at = now()
      WHERE appointment_id = $1 AND state = 'BOOKED' RETURNING *`,
    [a.appointment_id, reading.status, t ? new Date(t.startMs).toISOString() : null, t ? new Date(t.endMs).toISOString() : null, movedIn(a, reading)],
  );
  if (!closed) return false;
  const word = reading.status.toLowerCase();
  if (word === 'showed' && closed.lead_id) {
    await recordStageEvent(tx, link, closed.lead_id, 'APPOINTMENT_COMPLETED', `appt:${closed.appointment_id}:completed`);
  } else if (CHANGED_STATUSES.includes(word)) {
    await openAppointmentAttention(tx, scopeOf(closed), 'GHL_APPOINTMENT_CHANGED', closed.appointment_id, closed.lead_id, `The appointment ended as "${reading.status}" in GHL.`, {
      status: reading.status,
      ghl_event_id: closed.ghl_event_id,
    });
  }
  await audit(tx, { tenantId: closed.tenant_id, actorType: 'system', actorId: 'ghl-booking-sweep', action: 'GHL_APPOINTMENT_CLOSED', target: closed.appointment_id, data: { status: reading.status } });
  return true;
}

/**
 * Closes, in the caller's transaction, a BOOKED appointment that has ended by its last known times while its link is no
 * longer ACTIVE (replaced or paused) or no longer exists. GHL is never asked through such a link, so nothing is known of
 * how it went: CLOSED with verified_status UNVERIFIED_LINK_INACTIVE (never CANCELLED), and an attention item on the
 * current link (where the dashboard counts it) saying the old appointment could not be read. Returns false when the row
 * was no longer BOOKED.
 */
export async function closeUnverifiedLinkInactive(tx: Db, current: LinkRow, a: AppointmentRow, oldLinkState: string | null): Promise<boolean> {
  const closed = await tx.one<AppointmentRow>(
    `UPDATE ghl_appointments SET state = 'CLOSED', closed_at = greatest(now(), slot_end), verified_status = 'UNVERIFIED_LINK_INACTIVE',
            last_checked_at = now(), updated_at = now()
      WHERE appointment_id = $1 AND state = 'BOOKED' RETURNING *`,
    [a.appointment_id],
  );
  if (!closed) return false;
  const linkState = oldLinkState ?? 'MISSING';
  await openAppointmentAttention(
    tx,
    { tenantId: current.tenant_id, dealershipId: current.dealership_id, linkId: current.link_id },
    'GHL_CONFIG_DRIFT',
    closed.appointment_id,
    closed.lead_id,
    'An earlier appointment could not be read because its GHL connection is no longer active. It was closed without a check; look in GHL whether it happened.',
    { old_link_id: closed.link_id, link_state: linkState, ghl_event_id: closed.ghl_event_id },
  );
  await audit(tx, {
    tenantId: closed.tenant_id,
    actorType: 'system',
    actorId: 'ghl-booking',
    action: 'GHL_APPOINTMENT_CLOSED_UNVERIFIED',
    target: closed.appointment_id,
    data: { old_link_id: closed.link_id, link_state: linkState, ghl_event_id: closed.ghl_event_id, target: targetOfRow(closed) },
  });
  return true;
}

/**
 * Applies one reading of a BOOKED appointment (in the caller's transaction). Whether it has ended at `now` is decided
 * by endOfBooked (an event staff moved later still stands). Ended: CLOSED. Gone before its end: CANCELLED, changed
 * externally. Otherwise its times are recorded, with attention once when it moved. A reading resolves the appointment's
 * GHL_CONFIG_DRIFT item, if one is open (GHL answered for it again).
 */
export async function applyReading(tx: Db, link: LinkRow, a: AppointmentRow, reading: EventReading, now = Date.now()): Promise<void> {
  await resolveAppointmentAttention(tx, scopeOf(a), 'GHL_CONFIG_DRIFT', a.appointment_id, 'a read of the event worked again');
  if (endOfBooked(a, reading) < now) {
    await closeAppointment(tx, link, a, reading);
    return;
  }
  if (reading.gone) {
    const moved = await tx.one<AppointmentRow>(
      `UPDATE ghl_appointments SET state = 'CANCELLED', changed_externally = true, cancelled_at = now(), verified_status = $2, last_checked_at = now(), updated_at = now()
        WHERE appointment_id = $1 AND state = 'BOOKED' RETURNING *`,
      [a.appointment_id, reading.status],
    );
    if (!moved) return;
    await openAppointmentAttention(tx, scopeOf(moved), 'GHL_APPOINTMENT_CHANGED', moved.appointment_id, moved.lead_id, `The appointment was ${reading.status} in GHL before its time.`, {
      status: reading.status,
      ghl_event_id: moved.ghl_event_id,
    });
    await audit(tx, { tenantId: moved.tenant_id, actorType: 'system', actorId: 'ghl-booking-sweep', action: 'GHL_APPOINTMENT_CHANGED', target: moved.appointment_id, data: { status: reading.status } });
    return;
  }
  const t = timesOf(reading);
  const moved = movedIn(a, reading);
  const row = await tx.one<AppointmentRow>(
    `UPDATE ghl_appointments SET last_checked_at = now(), verified_status = $2,
            external_starts_at = COALESCE($3::timestamptz, external_starts_at), external_ends_at = COALESCE($4::timestamptz, external_ends_at),
            changed_externally = changed_externally OR $5, updated_at = now()
      WHERE appointment_id = $1 AND state = 'BOOKED' RETURNING *`,
    [a.appointment_id, reading.status, t ? new Date(t.startMs).toISOString() : null, t ? new Date(t.endMs).toISOString() : null, moved],
  );
  if (row && moved && !a.changed_externally) {
    await openAppointmentAttention(tx, scopeOf(row), 'GHL_APPOINTMENT_CHANGED', row.appointment_id, row.lead_id, 'The appointment was moved in GHL.', { ghl_event_id: row.ghl_event_id });
  }
}

/**
 * Reads booked appointments back (spec 12.2 V2 to V4). Without recheckMs every BOOKED row on an ACTIVE link; with it,
 * only rows not read for that long. A failed read is skipped (nothing changes). Returns the number of rows read; 0
 * without cloud GHL. CLOSED and CANCELLED rows are never read again.
 */
export async function runBookingSweep(cloud: Cloud, options: { recheckMs?: number } = {}): Promise<number> {
  if (!cloud.ghl) return 0;
  const db = cloud.db;
  const rows = await db.query<AppointmentRow>(
    `SELECT a.* FROM ghl_appointments a JOIN ghl_location_links l ON l.link_id = a.link_id
      WHERE a.state = 'BOOKED' AND a.ghl_event_id IS NOT NULL AND l.state = 'ACTIVE'
        AND ($1::bigint IS NULL OR a.last_checked_at IS NULL OR a.last_checked_at < now() - ($1::bigint * interval '1 millisecond'))
      ORDER BY a.slot_start, a.appointment_id LIMIT 200`,
    [options.recheckMs ?? null],
  );
  const links = new Map<string, LinkRow | null>();
  let read = 0;
  for (const a of rows) {
    if (!links.has(a.link_id)) links.set(a.link_id, (await db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [a.link_id])) ?? null);
    const link = links.get(a.link_id);
    if (!link) continue;
    const reading = await readBookedEvent(cloud, link, a);
    if (!reading) continue;
    read += 1;
    await db.tx((tx) => applyReading(tx, link, a, reading));
  }
  return read;
}
