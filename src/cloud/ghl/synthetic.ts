// The synthetic verification subject (task ghl-5, owner decision D33). A platform admin, through the operator tool,
// proves the write path on a location with one clearly labelled "Dreidas TEST <run id>" contact (no phone; no address
// or an example.com one), one opportunity in the mapped pipeline at its New Lead stage, one booking of an explicit
// slot (BOOKED only after a read-back, a repeated request sends nothing), and the cancel of that booking only.
//
// Walls, all before any request: a platform admin; a link of the caller's scope (404 otherwise); cloud GHL on; the
// link ACTIVE; its write mode SYNTHETIC_ONLY. There is no lead here and no code path takes one: every row is a
// SYNTHETIC subject with no lead id, and the gateway still holds a production link to synthetic writes only.
// D33 (6) and (8): an existing contact that is not ours is never linked or changed (the contact handler stops), and
// only an appointment this run's own create operation made, with its marker, may be cancelled. Nothing is deleted.
// Every request runs outside a transaction (G1); an unknown outcome is resolved only by reads (G2).
import type { Cloud, StaffPrincipal } from '../context.js';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { audit } from '../services/util.js';
import {
  bookingKey,
  checkCalendar,
  DAY,
  drive,
  fail,
  heldRanges,
  HOUR,
  isErr,
  isUniqueViolation,
  loadDealership,
  MAX_SLOTS,
  MINUTE,
  offerable,
  opOfAppointment,
  overlaps,
  readFreeStarts,
  resultOfRow,
  type Err,
} from './booking.js';
import { bookingConfig, loadAppointment, parseRequestedInstant, readBookedEvent, targetOf, toMs, type AppointmentRow } from './booking-ops.js';
import { slotOf } from './calendar.js';
import { contactCreatePayload, contactOf, normalizeEmail, splitName, type ContactRow } from './contacts.js';
import { GHL_CONTRACT_VERSION, type GhlAvailabilityResult, type GhlBookingResult } from './contracts.js';
import { markerFor, opKey, OpRearmRefused, prepareOp, type OpRow } from './ledger.js';
import { loadLinkFor, type LinkRow } from './links.js';
import type { OppRow } from './opportunities.js';
import type { GhlRunner } from './runner.js';

export type SyntheticLabel = 'LIVE GHL' | 'SIMULATED';
export const labelOf = (cloud: Cloud): SyntheticLabel => (targetOf(cloud) === 'LIVE_GHL' ? 'LIVE GHL' : 'SIMULATED');

/** Letters, digits and dashes, 4 to 40 long; the tool makes them from letters only (a digit run reads as a phone). */
export const RUN_ID = /^[A-Za-z0-9-]{4,40}$/;
/** The reserved example domains only (RFC 2606), the same rule the operations table holds synthetic payloads to. */
export const SYNTHETIC_EMAIL = /^[A-Za-z0-9._-]{1,64}@example[.](com|net|org)$/i;

export const syntheticSubjectRef = (runId: string): string => `dreidas-test-${runId}`;
export const syntheticDisplayName = (runId: string): string => `Dreidas TEST ${runId}`;

export interface SyntheticOpts {
  runner: GhlRunner;
  now?: number;
}

interface Walled {
  link: LinkRow;
}

/** The walls of every synthetic call, in order, with no request. The 403 and 404 are thrown; the rest are typed. */
async function walls(cloud: Cloud, staff: StaffPrincipal, linkId: string): Promise<Walled | Err> {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const link = await loadLinkFor(cloud.db, staff, linkId);
  if (!cloud.ghl) return fail('DISABLED', { reason: 'GHL_DISABLED' });
  if (link.state !== 'ACTIVE') return fail('DISABLED', { reason: 'LINK_NOT_ACTIVE' });
  if (link.write_mode !== 'SYNTHETIC_ONLY') return fail('DISABLED', { reason: `WRITE_MODE_${link.write_mode}` });
  return { link };
}

function runSubject(runId: string): { subjectRef: string; displayName: string } | Err {
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) return fail('REJECTED', { reason: 'BAD_RUN_ID' });
  const displayName = syntheticDisplayName(runId);
  // The contact name must survive the phone-like scrub, or GHL would get a nameless contact.
  if (!splitName(displayName).firstName) return fail('REJECTED', { reason: 'BAD_RUN_ID' });
  return { subjectRef: syntheticSubjectRef(runId), displayName };
}

const who = (staff: StaffPrincipal) => ({ actorType: 'staff', actorId: staff.userId });

/** Runs one operation of the run until it leaves PREPARED, then reads once if its outcome is still open. */
async function settle(cloud: Cloud, runner: GhlRunner, opId: string): Promise<OpRow> {
  await drive(cloud, runner, opId);
  let op = (await cloud.db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [opId]))!;
  if (op.state === 'UNKNOWN' || op.state === 'ACKNOWLEDGED') {
    await runner.runOne(opId);
    op = (await cloud.db.one<OpRow>('SELECT * FROM ghl_operations WHERE ghl_op_id = $1', [opId]))!;
  }
  return op;
}

function opError(op: OpRow): Err {
  if (op.state === 'UNKNOWN' || op.state === 'ACKNOWLEDGED' || op.state === 'SENT') return fail('BOOKING_UNKNOWN', { reason: `${op.kind}_UNKNOWN`, retryable: true });
  if (op.state === 'PREPARED') return fail('IN_PROGRESS', { ...(op.failure_reason ? { reason: op.failure_reason } : {}), retryable: true });
  return fail('REJECTED', { reason: op.failure_reason ?? op.state });
}

// ---- the contact ----

export interface SyntheticContactResult {
  contractVersion: 1;
  ok: true;
  status: 'CONFIRMED';
  contactId: string;
  matchBasis: string;
  subjectRef: string;
  displayName: string;
  label: SyntheticLabel;
}

export async function ensureSyntheticContact(
  cloud: Cloud,
  staff: StaffPrincipal,
  req: { linkId: string; runId: string; email?: string | null },
  opts: SyntheticOpts,
): Promise<SyntheticContactResult | Err> {
  const w = await walls(cloud, staff, req.linkId);
  if (isErr(w)) return w;
  const subject = runSubject(req.runId);
  if (isErr(subject)) return subject;
  let email: string | null = null;
  if (req.email !== undefined && req.email !== null && req.email !== '') {
    email = normalizeEmail(req.email);
    if (!SYNTHETIC_EMAIL.test(email)) return fail('REJECTED', { reason: 'EMAIL_NOT_EXAMPLE_DOMAIN' });
  }
  const { link } = w;
  if (!link.lead_ref_custom_field_id) return fail('NOT_CONFIGURED', { reason: 'NO_LEAD_REF_FIELD' });
  const done = (c: ContactRow): SyntheticContactResult => ({
    contractVersion: GHL_CONTRACT_VERSION,
    ok: true,
    status: 'CONFIRMED',
    contactId: c.ghl_contact_id,
    matchBasis: c.match_basis,
    subjectRef: subject.subjectRef,
    displayName: subject.displayName,
    label: labelOf(cloud),
  });
  const mapped = await contactOf(cloud.db, link, 'SYNTHETIC', subject.subjectRef);
  if (mapped) return done(mapped);

  const payload = {
    ...contactCreatePayload(link, 'SYNTHETIC', subject.subjectRef, { displayName: subject.displayName, phone: null, email }),
    ...(email ? { synthetic_email: email } : {}),
  };
  let op: OpRow;
  try {
    op = await cloud.db.tx(async (tx) => {
      const row = await prepareOp(tx, link, {
        subjectKind: 'SYNTHETIC',
        subjectRef: subject.subjectRef,
        kind: 'CONTACT_CREATE',
        key: opKey.contact(subject.subjectRef),
        marker: subject.subjectRef,
        payload,
        priority: 1,
        rearm: true,
        actor: { type: 'staff', id: staff.userId },
      });
      await audit(tx, {
        tenantId: link.tenant_id,
        ...who(staff),
        action: 'GHL_SYNTHETIC_CONTACT_REQUESTED',
        target: row.ghl_op_id,
        data: { link_id: link.link_id, subject_ref: subject.subjectRef, with_email: email !== null, target: targetOf(cloud) },
      });
      return row;
    });
  } catch (err) {
    if (!(err instanceof OpRearmRefused)) throw err;
    return fail('BOOKING_UNKNOWN', { reason: `CONTACT_${err.state}`, attention: 'GHL_OP_UNKNOWN' });
  }
  const after = await settle(cloud, opts.runner, op.ghl_op_id);
  const row = await contactOf(cloud.db, link, 'SYNTHETIC', subject.subjectRef);
  if (row) return done(row);
  return opError(after);
}

// ---- the opportunity ----

export interface SyntheticOpportunityResult {
  contractVersion: 1;
  ok: true;
  status: 'CONFIRMED';
  opportunityId: string;
  contactId: string;
  pipelineId: string;
  stageId: string | null;
  origin: string;
  label: SyntheticLabel;
}

export async function ensureSyntheticOpportunity(
  cloud: Cloud,
  staff: StaffPrincipal,
  req: { linkId: string; runId: string },
  opts: SyntheticOpts,
): Promise<SyntheticOpportunityResult | Err> {
  const w = await walls(cloud, staff, req.linkId);
  if (isErr(w)) return w;
  const subject = runSubject(req.runId);
  if (isErr(subject)) return subject;
  const { link } = w;
  const contact = await contactOf(cloud.db, link, 'SYNTHETIC', subject.subjectRef);
  if (!contact) return fail('NEEDS_CONTACT_INFO', { reason: 'NO_SYNTHETIC_CONTACT' });
  if (!link.pipeline_id || !link.stage_new_lead_id) return fail('NOT_CONFIGURED', { reason: 'PIPELINE_NOT_MAPPED' });
  const pipelineId = link.pipeline_id;
  const find = () =>
    cloud.db.one<OppRow>('SELECT * FROM ghl_opportunities WHERE link_id = $1 AND ghl_contact_id = $2 AND pipeline_id = $3', [link.link_id, contact.ghl_contact_id, pipelineId]);
  const done = (o: OppRow): SyntheticOpportunityResult => ({
    contractVersion: GHL_CONTRACT_VERSION,
    ok: true,
    status: 'CONFIRMED',
    opportunityId: o.ghl_opportunity_id,
    contactId: o.ghl_contact_id,
    pipelineId: o.pipeline_id,
    stageId: o.last_read_stage_id,
    origin: o.origin,
    label: labelOf(cloud),
  });
  const existing = await find();
  if (existing) return done(existing);

  let op: OpRow;
  try {
    op = await cloud.db.tx(async (tx) => {
      const row = await prepareOp(tx, link, {
        subjectKind: 'SYNTHETIC',
        subjectRef: subject.subjectRef,
        kind: 'OPPORTUNITY_CREATE',
        key: opKey.opportunity(link.ghl_location_id, contact.ghl_contact_id, pipelineId),
        scope: `opp-create:${link.ghl_location_id}:${contact.ghl_contact_id}:${pipelineId}`,
        payload: {
          pipelineId,
          locationId: link.ghl_location_id,
          name: subject.displayName,
          status: 'open',
          pipelineStageId: link.stage_new_lead_id,
          contactId: contact.ghl_contact_id,
        },
        priority: 1,
        details: { member_leads: [], contact_id: contact.ghl_contact_id },
        rearm: true,
        actor: { type: 'staff', id: staff.userId },
      });
      await audit(tx, {
        tenantId: link.tenant_id,
        ...who(staff),
        action: 'GHL_SYNTHETIC_OPPORTUNITY_REQUESTED',
        target: row.ghl_op_id,
        data: { link_id: link.link_id, subject_ref: subject.subjectRef, pipeline_id: pipelineId, target: targetOf(cloud) },
      });
      return row;
    });
  } catch (err) {
    if (!(err instanceof OpRearmRefused)) throw err;
    return fail('BOOKING_UNKNOWN', { reason: `OPPORTUNITY_${err.state}`, attention: 'GHL_OP_UNKNOWN' });
  }
  const after = await settle(cloud, opts.runner, op.ghl_op_id);
  const row = await find();
  if (row) return done(row);
  return opError(after);
}

// ---- the calendar ----

async function calendarOf(cloud: Cloud, staff: StaffPrincipal, link: LinkRow) {
  const dealership = await loadDealership(cloud.db, { type: 'staff', staff }, link.tenant_id, link.dealership_id);
  return checkCalendar(dealership, null, link);
}

/** The free slots of the link's mapped calendar (lead time, horizon and our own holds applied). A read only. */
export async function syntheticSlots(cloud: Cloud, staff: StaffPrincipal, req: { linkId: string }, opts: { now?: number } = {}): Promise<GhlAvailabilityResult> {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const link = await loadLinkFor(cloud.db, staff, req.linkId);
  if (!cloud.ghl) return fail('DISABLED', { reason: 'GHL_DISABLED' });
  if (link.state !== 'ACTIVE') return fail('DISABLED', { reason: 'LINK_NOT_ACTIVE' });
  const c = await calendarOf(cloud, staff, link);
  if (isErr(c)) return c;
  const slots = await offerable(cloud, c, opts.now ?? Date.now());
  if (isErr(slots)) return slots;
  return { contractVersion: GHL_CONTRACT_VERSION, ok: true, timezone: c.tz, slots: slots.slice(0, MAX_SLOTS) };
}

// ---- the booking ----

export async function bookSynthetic(
  cloud: Cloud,
  staff: StaffPrincipal,
  req: { linkId: string; runId: string; slotStart: string; requestId: string },
  opts: SyntheticOpts,
): Promise<GhlBookingResult> {
  const db = cloud.db;
  const now = opts.now ?? Date.now();
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const subject = runSubject(req.runId);
  if (isErr(subject)) return subject;
  if (typeof req.requestId !== 'string' || !/^[A-Za-z0-9._:-]{4,80}$/.test(req.requestId)) return fail('REJECTED', { reason: 'BAD_REQUEST_ID' });
  const startMs = parseRequestedInstant(req.slotStart);
  if (startMs === null) return fail('SLOT_NOT_AVAILABLE', { reason: 'TIME_NOT_ISO_WITH_OFFSET' });
  const scoped = await loadLinkFor(db, staff, req.linkId);

  // A replay of a request id returns the stored outcome and sends nothing new (an open outcome is only read).
  const prior = await db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2', [scoped.tenant_id, req.requestId]);
  if (prior) {
    const same = prior.subject_kind === 'SYNTHETIC' && prior.subject_ref === subject.subjectRef && prior.link_id === scoped.link_id && toMs(prior.slot_start) === startMs;
    if (!same) return fail('REJECTED', { reason: 'REQUEST_ID_REUSED' });
    const op = await opOfAppointment(db, prior.appointment_id, 'APPOINTMENT_CREATE');
    const w = await walls(cloud, staff, req.linkId);
    if (op && !isErr(w)) {
      if (op.state === 'PREPARED') await drive(cloud, opts.runner, op.ghl_op_id);
      else if (op.state === 'UNKNOWN' || op.state === 'ACKNOWLEDGED') await opts.runner.runOne(op.ghl_op_id);
    }
    return resultOfRow((await loadAppointment(db, prior.appointment_id))!);
  }

  const w = await walls(cloud, staff, req.linkId);
  if (isErr(w)) return w;
  const { link } = w;
  const c = await calendarOf(cloud, staff, link);
  if (isErr(c)) return c;

  // One open appointment per synthetic subject.
  const open = await db.query<AppointmentRow>(
    `SELECT * FROM ghl_appointments WHERE dealership_id = $1 AND subject_kind = 'SYNTHETIC' AND subject_ref = $2 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN', 'BOOKED')`,
    [link.dealership_id, subject.subjectRef],
  );
  if (open.some((a) => a.state !== 'BOOKED')) return fail('IN_PROGRESS', { retryable: true });
  if (open.length > 0) return fail('ALREADY_BOOKED');

  const contact = await contactOf(db, link, 'SYNTHETIC', subject.subjectRef);
  if (!contact) return fail('NEEDS_CONTACT_INFO', { reason: 'NO_SYNTHETIC_CONTACT' });

  const cfg = bookingConfig(link);
  const endMs = startMs + cfg.durationMin * MINUTE;
  if (startMs < now + cfg.minLeadMinutes * MINUTE || startMs > now + cfg.maxDaysAhead * DAY + MINUTE) return fail('SLOT_NOT_AVAILABLE', { reason: 'OUTSIDE_BOOKING_WINDOW' });
  const starts = await readFreeStarts(cloud, c, startMs - HOUR, endMs + HOUR);
  if (isErr(starts)) return starts;
  if (!starts.includes(startMs) && !overlaps(await heldRanges(db, c, startMs, endMs), startMs, endMs)) return fail('SLOT_NOT_AVAILABLE', { reason: 'NOT_LISTED' });

  const slot = slotOf(c.calendarId, startMs, cfg.durationMin, c.tz);
  const baseKey = `book:${subject.subjectRef}:${slot.slotId}`;
  let prepared: { appt: AppointmentRow; opId: string | null } | Err;
  try {
    prepared = await db.tx(async (tx) => {
      await tx.query('SELECT link_id FROM ghl_location_links WHERE link_id = $1 FOR UPDATE', [link.link_id]);
      const stillOpen = await tx.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM ghl_appointments WHERE dealership_id = $1 AND subject_kind = 'SYNTHETIC' AND subject_ref = $2 AND state IN ('REQUESTED', 'BOOKING', 'UNKNOWN', 'BOOKED')`,
        [link.dealership_id, subject.subjectRef],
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
         VALUES ($1, $2, $3, $4, $5, $6, 'SYNTHETIC', $7, NULL, $8, $9, $10, $11, $12, $13, $14, $15, 'operator', $16, $17, $18::jsonb) RETURNING *`,
        [
          appointmentId,
          link.tenant_id,
          link.dealership_id,
          link.link_id,
          link.ghl_location_id,
          link.environment,
          subject.subjectRef,
          contact.ghl_contact_id,
          c.calendarId,
          new Date(startMs).toISOString(),
          new Date(endMs).toISOString(),
          c.tz,
          req.requestId,
          taken ? 'SLOT_TAKEN' : 'BOOKING',
          taken ? null : markerFor(key),
          `live-verify:${req.runId}:${staff.userId}`,
          taken ? 'SLOT_HELD' : null,
          JSON.stringify({ target: targetOf(cloud), synthetic_run: req.runId }),
        ],
      ))!;
      let opId: string | null = null;
      if (!taken) {
        if (existingOp) await tx.query('UPDATE ghl_operations SET appointment_id = $2, updated_at = now() WHERE ghl_op_id = $1', [existingOp.ghl_op_id, appointmentId]);
        const op = await prepareOp(tx, link, {
          subjectKind: 'SYNTHETIC',
          subjectRef: subject.subjectRef,
          kind: 'APPOINTMENT_CREATE',
          key,
          scope: `cal:${c.calendarId}`,
          marker: appt.marker,
          appointmentId,
          rearm: true,
          payload: { calendarId: c.calendarId, slotId: slot.slotId, startTime: new Date(startMs).toISOString(), durationMin: cfg.durationMin },
          actor: { type: 'staff', id: staff.userId },
        });
        opId = op.ghl_op_id;
      }
      await audit(tx, {
        tenantId: link.tenant_id,
        ...who(staff),
        action: taken ? 'GHL_SYNTHETIC_APPOINTMENT_SLOT_TAKEN' : 'GHL_SYNTHETIC_APPOINTMENT_REQUESTED',
        target: appointmentId,
        data: { link_id: link.link_id, request_id: req.requestId, slot_id: slot.slotId, subject_ref: subject.subjectRef, ghl_op_id: opId, target: targetOf(cloud) },
      });
      return { appt, opId };
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const raced = await db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2', [link.tenant_id, req.requestId]);
    if (!raced) return fail('IN_PROGRESS', { retryable: true });
    const same = raced.subject_kind === 'SYNTHETIC' && raced.subject_ref === subject.subjectRef && toMs(raced.slot_start) === startMs;
    return same ? resultOfRow(raced) : fail('REJECTED', { reason: 'REQUEST_ID_REUSED' });
  }
  if (isErr(prepared)) return prepared;
  if (prepared.opId) await drive(cloud, opts.runner, prepared.opId);
  return resultOfRow((await loadAppointment(db, prepared.appt.appointment_id))!);
}

// ---- the cancel ----

export interface SyntheticCancelResult {
  contractVersion: 1;
  ok: true;
  status: 'CANCELLED';
  appointmentId: string;
  ghlEventId: string;
  /** One read of the event after the cancel: its status in GHL, and whether it still exists (a cancel never deletes it). */
  readBack: { status: string; exists: boolean } | null;
  label: SyntheticLabel;
}

/**
 * Cancels by status (E-24) the one appointment this run booked: a SYNTHETIC row of this link and run, BOOKED, whose
 * marker is the one its own create operation wrote. Anything else is refused as NOT_THIS_RUN and sends nothing.
 */
export async function cancelSynthetic(
  cloud: Cloud,
  staff: StaffPrincipal,
  req: { linkId: string; runId: string; appointmentId: string },
  opts: SyntheticOpts,
): Promise<SyntheticCancelResult | Err> {
  const db = cloud.db;
  const w = await walls(cloud, staff, req.linkId);
  if (isErr(w)) return w;
  const subject = runSubject(req.runId);
  if (isErr(subject)) return subject;
  const { link } = w;
  const notThisRun = fail('REJECTED', { reason: 'NOT_THIS_RUN' });
  const a = await db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE appointment_id = $1 AND link_id = $2 AND tenant_id = $3', [req.appointmentId, link.link_id, link.tenant_id]);
  if (!a || a.subject_kind !== 'SYNTHETIC' || a.lead_id !== null || a.subject_ref !== subject.subjectRef || a.state !== 'BOOKED' || !a.ghl_event_id) return notThisRun;
  const create = await opOfAppointment(db, a.appointment_id, 'APPOINTMENT_CREATE');
  if (!create || create.state !== 'CONFIRMED' || create.subject_kind !== 'SYNTHETIC' || create.subject_ref !== subject.subjectRef) return notThisRun;
  if (!a.marker || a.marker !== markerFor(create.operation_key) || create.marker !== a.marker || create.external_id !== a.ghl_event_id) return notThisRun;
  const eventId = a.ghl_event_id;

  let op: OpRow;
  try {
    op = await db.tx(async (tx) => {
      const row = await prepareOp(tx, link, {
        subjectKind: 'SYNTHETIC',
        subjectRef: subject.subjectRef,
        kind: 'APPOINTMENT_CANCEL',
        key: `ghl_appt_cancel:${a.appointment_id}`,
        appointmentId: a.appointment_id,
        rearm: true,
        payload: { eventId },
        actor: { type: 'staff', id: staff.userId },
      });
      await audit(tx, {
        tenantId: link.tenant_id,
        ...who(staff),
        action: 'GHL_SYNTHETIC_CANCEL_REQUESTED',
        target: a.appointment_id,
        data: { link_id: link.link_id, ghl_op_id: row.ghl_op_id, subject_ref: subject.subjectRef, target: targetOf(cloud) },
      });
      return row;
    });
  } catch (err) {
    if (!(err instanceof OpRearmRefused)) throw err;
    return fail('BOOKING_UNKNOWN', { reason: `CANCEL_${err.state}`, attention: 'GHL_OP_UNKNOWN' });
  }
  const after = await settle(cloud, opts.runner, op.ghl_op_id);
  const row = (await loadAppointment(db, a.appointment_id))!;
  if (row.state !== 'CANCELLED') return opError(after);
  // The read-back runs after the transaction: what GHL says the event is now.
  const reading = await readBookedEvent(cloud, link, row);
  return {
    contractVersion: GHL_CONTRACT_VERSION,
    ok: true,
    status: 'CANCELLED',
    appointmentId: a.appointment_id,
    ghlEventId: eventId,
    readBack: reading ? { status: reading.status, exists: reading.status !== 'deleted' } : null,
    label: labelOf(cloud),
  };
}

// ---- the run's rows ----

export interface SyntheticRunStatus {
  subjectRef: string;
  contact: ContactRow | null;
  opportunity: OppRow | null;
  appointments: AppointmentRow[];
  operations: Pick<OpRow, 'ghl_op_id' | 'kind' | 'state' | 'failure_reason' | 'external_id'>[];
  label: SyntheticLabel;
}

/** Our rows of one run on one link (no request). */
export async function syntheticRunStatus(cloud: Cloud, staff: StaffPrincipal, req: { linkId: string; runId: string }): Promise<SyntheticRunStatus> {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const link = await loadLinkFor(cloud.db, staff, req.linkId);
  const subjectRef = syntheticSubjectRef(req.runId);
  const contact = await contactOf(cloud.db, link, 'SYNTHETIC', subjectRef);
  const opportunity =
    (contact && link.pipeline_id
      ? await cloud.db.one<OppRow>('SELECT * FROM ghl_opportunities WHERE link_id = $1 AND ghl_contact_id = $2 AND pipeline_id = $3', [link.link_id, contact.ghl_contact_id, link.pipeline_id])
      : null) ?? null;
  const appointments = await cloud.db.query<AppointmentRow>(
    "SELECT * FROM ghl_appointments WHERE link_id = $1 AND subject_kind = 'SYNTHETIC' AND subject_ref = $2 ORDER BY created_at",
    [link.link_id, subjectRef],
  );
  const operations = await cloud.db.query<Pick<OpRow, 'ghl_op_id' | 'kind' | 'state' | 'failure_reason' | 'external_id'>>(
    "SELECT ghl_op_id, kind, state, failure_reason, external_id FROM ghl_operations WHERE link_id = $1 AND subject_kind = 'SYNTHETIC' AND subject_ref = $2 ORDER BY created_at",
    [link.link_id, subjectRef],
  );
  return { subjectRef, contact, opportunity, appointments, operations, label: labelOf(cloud) };
}

/** Runs the run's remaining operations (the contact's follow-ups) until none is open or the time is up. */
export async function settleSyntheticRun(cloud: Cloud, staff: StaffPrincipal, req: { linkId: string; runId: string }, opts: { runner: GhlRunner; timeoutMs?: number }): Promise<number> {
  const w = await walls(cloud, staff, req.linkId);
  if (isErr(w)) return 0;
  const subjectRef = syntheticSubjectRef(req.runId);
  const until = Date.now() + (opts.timeoutMs ?? 10_000);
  for (;;) {
    const open = await cloud.db.query<{ ghl_op_id: string; state: string; due: boolean }>(
      `SELECT ghl_op_id, state, (next_reconcile_at IS NULL OR next_reconcile_at <= now()) AS due FROM ghl_operations
        WHERE link_id = $1 AND subject_kind = 'SYNTHETIC' AND subject_ref = $2 AND state IN ('PREPARED', 'ACKNOWLEDGED', 'UNKNOWN') ORDER BY created_at`,
      [w.link.link_id, subjectRef],
    );
    if (open.length === 0 || Date.now() > until) return open.length;
    for (const o of open) await drive(cloud, opts.runner, o.ghl_op_id);
    // An open outcome is read only when its reconciliation is due (ghl-8: never a read every 50 ms).
    for (const o of open) if (o.state === 'PREPARED' || o.due) await opts.runner.runOne(o.ghl_op_id);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
