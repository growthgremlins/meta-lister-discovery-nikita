// What happens after a verified booking (issue #363). SIMULATED against the fake GHL; no live SMS has been sent.
//
// booking-ops.ts calls afterVerifiedBooking once, in the transaction where an appointment becomes BOOKED after its event
// was read back. That is the same point for a booking verified inline and for one verified late (UNKNOWN, then a
// reconciliation read found it). Two things follow, each exactly once:
//
// 1. The salesperson text. One SALESPERSON_NOTIFY operation per appointment, key notify:<appointment_id>, so a replayed
//    booking, a second reconcile or a restarted cloud finds the same row and never sends a second text. The recipient is
//    the phone on the account's enabled salesperson route (salespersonRouteFor in routes.ts, issue #362), only with
//    recorded consent; without them no text is prepared and GHL_NOTIFY_NOT_CONFIGURED opens. A real-buyer (pilot) lead
//    without a route never gets this far: booking refuses it NOT_CONFIGURED. The text is built when it is sent and is
//    never stored: the operation holds ids only. It goes to a Dreidas Staff contact (staff-contacts.ts) through the
//    dealership's own link, or the link its notify setting names. SENT, then CONFIRMED when GHL reports it delivered; failed or undelivered is
//    REJECTED with a critical GHL_NOTIFY_FAILED (the alert webhook carries critical items); a timeout is UNKNOWN and is
//    never sent again. A failed text never changes the appointment or the opportunity.
// 2. The late buyer confirmation. When the lead was paused for the booking (a BOOKING_* pause after this appointment was
//    asked for), the confirmation reply is queued once through the inbox reply queue and the pause is lifted. A newer
//    buyer message, a staff answer, a GHL takeover or an account that takes no automatic reply holds it instead and
//    opens GHL_LATE_CONFIRMATION_HELD for a person.
//
// Both run under a savepoint: a failure here never undoes the booking's confirmation.
//
// The needs-action list, resume, retry text and the notify-link setting for the dashboard are here too.
import { sha256Hex } from '../../shared/crypto.js';
import { HttpError } from '../../shared/http.js';
import { CALL_REQUEST_DONE, CALL_REQUESTED } from '../assistant/runtime/call-request.js';
import { resumeConversation } from '../assistant/runtime/pause.js';
import { phoneIn } from '../assistant/runtime/phone.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { assertTenantAccess, audit, notFound } from '../services/util.js';
import { listingTitle } from '../services/vehicles.js';
import { openAppointmentAttention, resolveAppointmentAttention, type AttentionKind, type AttentionScope } from './attention.js';
import type { AppointmentRow } from './booking-ops.js';
import { displaySlot } from './calendar.js';
import { GhlRefusedError } from './endpoints.js';
import { callForLink } from './gateway.js';
import { isObj, ReadFailed, type BuiltWrite, type FindResult, type HandlerCtx, type OpHandler, type RefusalResult, type VerifyResult } from './handlers.js';
import { opKey, prepareOp, type OpKind, type OpRow } from './ledger.js';
import { requireAdmin, type LinkRow } from './links.js';
import { salespersonRouteFor, type SalespersonRoute } from './routes.js';
import { isLeadContact, LEAD_TAG, recordStaffContact, staffContactFor, STAFF_TAG } from './staff-contacts.js';

const ACTOR = 'ghl-after-booking';

// ---- the text ----

export interface SalespersonTextFacts {
  customer: string | null;
  phoneE164: string | null;
  vehicle: string | null;
  /** The appointment in the dealership's words and timezone (calendar.ts displaySlot). */
  appointment: string;
  account: string;
}

/** A US number as (555) 123-4567; any other number stays in E.164. */
function phoneWords(e164: string | null): string {
  if (!e164) return 'Not given';
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : e164;
}

/** The owner's format (issue #363), line for line. Built when it is sent; never stored. */
export function buildSalespersonText(f: SalespersonTextFacts): string {
  return [
    'NEW MARKETPLACE APPOINTMENT',
    '',
    `Customer: ${f.customer?.trim() || 'Not given'}`,
    `Phone: ${phoneWords(f.phoneE164)}`,
    `Vehicle: ${f.vehicle?.trim() || 'Not matched'}`,
    `Appointment: ${f.appointment}`,
    'Source: Facebook Marketplace',
    `Account: ${f.account}`,
  ].join('\n');
}

/** The buyer confirmation of a booking verified late. True: the appointment is BOOKED and read back. */
export function lateConfirmationText(appointment: string): string {
  return `Good news, you're all set for ${appointment}. See you then!`;
}

// ---- the hook ----

type BookedAppointment = Pick<
  AppointmentRow,
  'appointment_id' | 'tenant_id' | 'dealership_id' | 'link_id' | 'subject_kind' | 'lead_id' | 'slot_start' | 'location_timezone' | 'state' | 'details' | 'created_at'
>;

const apptScope = (a: Pick<AppointmentRow, 'tenant_id' | 'dealership_id' | 'link_id'>): AttentionScope => ({ tenantId: a.tenant_id, dealershipId: a.dealership_id, linkId: a.link_id });
const slotWords = (a: Pick<AppointmentRow, 'slot_start' | 'location_timezone'>): string => displaySlot(new Date(a.slot_start as string).getTime(), a.location_timezone);

/**
 * Called by booking-ops.ts in the transaction where the appointment became BOOKED and verified. Prepares the
 * salesperson text and queues a late buyer confirmation, each once; never throws (a savepoint keeps the booking).
 */
export async function afterVerifiedBooking(tx: Db, cloud: Cloud, link: LinkRow, appt: BookedAppointment): Promise<void> {
  if (appt.state !== 'BOOKED' || appt.subject_kind !== 'LEAD' || !appt.lead_id) return;
  const leadId = appt.lead_id;
  // Each step under its own savepoint: an error in one undoes neither the booking nor the other step.
  const step = async (name: string, run: () => Promise<void>, failed: () => Promise<void>): Promise<void> => {
    await tx.query(`SAVEPOINT ${name}`);
    try {
      await run();
      await tx.query(`RELEASE SAVEPOINT ${name}`);
    } catch (err) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
      await tx.query(`RELEASE SAVEPOINT ${name}`);
      cloud.ghl?.logger?.log('error', `after-booking step ${name} failed; the booking stands`, { appointmentId: appt.appointment_id, error: err instanceof Error ? err.name : 'unknown' });
      await failed();
    }
  };
  await step('ghl_after_booking_text', () => prepareSalespersonText(tx, link, appt), () =>
    openAppointmentAttention(tx, apptScope(appt), 'GHL_NOTIFY_FAILED', appt.appointment_id, leadId, 'The booking stands, but the salesperson text could not be prepared.', {
      appointment_id: appt.appointment_id,
      reason: 'AFTER_BOOKING_ERROR',
    }, 'critical').then(() => undefined),
  );
  await step('ghl_after_booking_confirm', () => confirmLate(tx, cloud, appt), () =>
    openAppointmentAttention(tx, apptScope(appt), 'GHL_LATE_CONFIRMATION_HELD', appt.appointment_id, leadId, 'The visit is booked, but the buyer was not told: confirm it in the conversation.', {
      appointment_id: appt.appointment_id,
      reason: 'AFTER_BOOKING_ERROR',
    }).then(() => undefined),
  );
}

/** The link the dealership's texts go through: its notify setting, or the booking's own link. */
async function notifyLinkFor(db: Db, dealershipId: string, fallback: LinkRow): Promise<LinkRow> {
  const set = await db.one<LinkRow>(
    `SELECT l.* FROM ghl_notify_settings s JOIN ghl_location_links l ON l.link_id = s.notify_link_id AND l.tenant_id = s.tenant_id
      WHERE s.dealership_id = $1`,
    [dealershipId],
  );
  return set ?? fallback;
}

const canSend = (l: Pick<LinkRow, 'environment' | 'write_mode'>): boolean => l.environment === 'sandbox' && l.write_mode === 'TESTMARKET';

async function prepareSalespersonText(tx: Db, link: LinkRow, appt: BookedAppointment): Promise<void> {
  const lead = await tx.one<{ account_id: string }>('SELECT account_id FROM leads WHERE lead_id = $1', [appt.lead_id]);
  if (!lead) return;
  const notConfigured = (reason: string) =>
    openAppointmentAttention(tx, apptScope(appt), 'GHL_NOTIFY_NOT_CONFIGURED', appt.appointment_id, appt.lead_id, `No text went to the salesperson about a booked appointment (${reason}).`, {
      appointment_id: appt.appointment_id,
      reason,
    });
  const route = await salespersonRouteFor(tx, { linkId: appt.link_id, accountId: lead.account_id });
  if (!route) return notConfigured('NO_ROUTE');
  if (!route.notify_phone_e164) return notConfigured('NO_PHONE');
  if (!route.notify_consent_at) return notConfigured('NO_CONSENT');
  const sendLink = await notifyLinkFor(tx, appt.dealership_id, link);
  if (!canSend(sendLink)) return notConfigured('LINK_CANNOT_SEND');
  await prepareOp(tx, sendLink, {
    subjectKind: 'STAFF',
    subjectRef: route.route_id,
    kind: 'SALESPERSON_NOTIFY',
    key: opKey.notify(appt.appointment_id),
    // Ids only: the text and the phones are read when it is sent (0020 refuses contacts in payloads anyway).
    payload: { appointment_id: appt.appointment_id, route_id: route.route_id, account_id: lead.account_id },
    details: { appointment_id: appt.appointment_id, appointment_link_id: appt.link_id, appointment_dealership_id: appt.dealership_id, lead_id: appt.lead_id },
    priority: 2,
    actor: { type: 'system', id: ACTOR },
  });
}

// ---- the late buyer confirmation ----

async function latestPause(db: Db, tenantId: string, leadId: string): Promise<{ action: string; reason: string; at: Date } | null> {
  const row = await db.one<{ action: string; data: Record<string, unknown>; at: unknown }>(
    `SELECT action, data, at FROM audit_events WHERE tenant_id = $1 AND target = $2
       AND action IN ('ASSISTANT_CONVERSATION_PAUSED', 'ASSISTANT_CONVERSATION_RESUMED')
     ORDER BY at DESC, audit_id DESC LIMIT 1`,
    [tenantId, leadId],
  );
  if (!row) return null;
  return { action: row.action, reason: typeof row.data['reason'] === 'string' ? row.data['reason'] : '', at: new Date(row.at as string) };
}

async function confirmLate(tx: Db, cloud: Cloud, appt: BookedAppointment): Promise<void> {
  const lead = await tx.one<Row>('SELECT * FROM leads WHERE lead_id = $1 FOR UPDATE', [appt.lead_id]);
  if (!lead || lead['status'] !== 'NEEDS_REVIEW') return;
  const pause = await latestPause(tx, appt.tenant_id, appt.lead_id!);
  // Only a pause for this booking (asked for before the pause was written) is lifted here.
  if (!pause || pause.action !== 'ASSISTANT_CONVERSATION_PAUSED' || !pause.reason.startsWith('BOOKING_')) return;
  if (pause.at.getTime() < new Date(appt.created_at as string).getTime()) return;

  const held = (reason: string) =>
    openAppointmentAttention(tx, apptScope(appt), 'GHL_LATE_CONFIRMATION_HELD', appt.appointment_id, appt.lead_id, `The booking was confirmed late and the buyer was not told yet (${reason}).`, {
      appointment_id: appt.appointment_id,
      reason,
    });
  const agreement = isObj(appt.details['agreement']) ? appt.details['agreement']['message_id'] : null;
  const anchor = await tx.one<{ message_id: string; external_message_id: string; observed_at: unknown }>(
    typeof agreement === 'string'
      ? `SELECT message_id, external_message_id, observed_at FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND (message_id = $3 OR external_message_id = $3)`
      : `SELECT message_id, external_message_id, observed_at FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND direction = 'IN' AND observed_at <= $3::timestamptz
          ORDER BY observed_at DESC LIMIT 1`,
    [lead['account_id'], lead['external_thread_id'], typeof agreement === 'string' ? agreement : new Date(appt.created_at as string).toISOString()],
  );
  if (!anchor) return held('NO_BUYER_MESSAGE');
  const newer = await tx.query<{ direction: string }>(
    `SELECT direction FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND observed_at > $3::timestamptz AND message_id <> $4`,
    [lead['account_id'], lead['external_thread_id'], new Date(anchor.observed_at as string).toISOString(), anchor.message_id],
  );
  if (newer.some((m) => m.direction === 'IN')) return held('NEWER_BUYER_MESSAGE');
  if (newer.length > 0) return held('STAFF_ANSWERED');
  const takeover = await tx.one(`SELECT 1 AS x FROM ghl_lead_sync WHERE lead_id = $1 AND status = 'STAFF_OWNED'`, [appt.lead_id]);
  if (takeover) return held('STAFF_TOOK_OVER');

  // Lift the pause, then queue the reply; a refusal undoes both and holds it for a person.
  await tx.query('SAVEPOINT ghl_late_confirmation');
  const previous = await tx.one<{ data: Record<string, unknown> }>(
    `SELECT data FROM audit_events WHERE tenant_id = $1 AND target = $2 AND action = 'ASSISTANT_CONVERSATION_PAUSED' ORDER BY at DESC, audit_id DESC LIMIT 1`,
    [appt.tenant_id, appt.lead_id],
  );
  const was = previous?.data['previous_status'];
  const status = was === 'NEW' || was === 'REPLIED' ? was : 'NEW';
  await tx.query('UPDATE leads SET status = $2, updated_at = now() WHERE lead_id = $1', [appt.lead_id, status]);
  // Loaded when used: inbox.ts reaches the assistant runtime, which reaches the booking code that calls this module.
  const { queueBookingConfirmation } = await import('../services/inbox.js');
  const queued = await queueBookingConfirmation(tx, cloud, appt.lead_id!, anchor.external_message_id, lateConfirmationText(slotWords(appt)));
  if ('refused' in queued) {
    await tx.query('ROLLBACK TO SAVEPOINT ghl_late_confirmation');
    await tx.query('RELEASE SAVEPOINT ghl_late_confirmation');
    return held(queued.refused);
  }
  await tx.query('RELEASE SAVEPOINT ghl_late_confirmation');
  await audit(tx, {
    tenantId: appt.tenant_id,
    actorType: 'system',
    actorId: ACTOR,
    action: 'ASSISTANT_CONVERSATION_RESUMED',
    target: appt.lead_id!,
    data: { dealership_id: appt.dealership_id, status, reason: 'BOOKING_VERIFIED_LATE', appointment_id: appt.appointment_id },
  });
  await audit(tx, {
    tenantId: appt.tenant_id,
    actorType: 'system',
    actorId: ACTOR,
    action: 'GHL_LATE_CONFIRMATION_QUEUED',
    target: appt.lead_id!,
    data: { dealership_id: appt.dealership_id, appointment_id: appt.appointment_id, job_id: queued.jobId },
  });
}

// ---- the SALESPERSON_NOTIFY handler ----

interface NotifyFacts {
  appt: AppointmentRow;
  lead: Row;
  route: SalespersonRoute | null;
}

async function notifyFacts(db: Db, op: OpRow): Promise<NotifyFacts | null> {
  const appt = await db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE appointment_id = $1 AND tenant_id = $2', [op.payload['appointment_id'], op.tenant_id]);
  if (!appt?.lead_id) return null;
  const lead = await db.one<Row>('SELECT * FROM leads WHERE lead_id = $1 AND tenant_id = $2', [appt.lead_id, op.tenant_id]);
  if (!lead) return null;
  const route = await salespersonRouteFor(db, { linkId: appt.link_id, accountId: String(op.payload['account_id']) });
  return { appt, lead, route };
}

const readyRoute = (r: SalespersonRoute | null): r is SalespersonRoute & { notify_phone_e164: string } => Boolean(r?.notify_phone_e164 && r.notify_consent_at);

/** Finds or creates the salesperson's Dreidas Staff contact on the sending link (search by phone first, E-06/E-09). */
async function ensureStaffContact(ctx: HandlerCtx, f: NotifyFacts & { route: SalespersonRoute & { notify_phone_e164: string } }): Promise<FindResult> {
  const { cloud, link } = ctx;
  const db = cloud.db;
  const phone = f.route.notify_phone_e164;
  const accountId = f.route.account_id;
  const existing = await staffContactFor(db, link.link_id, f.appt.link_id, accountId);
  if (existing && existing.phone_sha256 === sha256Hex(phone)) return { kind: 'ABSENT' };

  const usable = async (contactId: string, tags: unknown): Promise<boolean> =>
    !(Array.isArray(tags) && tags.includes(LEAD_TAG)) && !(await isLeadContact(db, link.link_id, contactId));
  const isLead: FindResult = { kind: 'STOP', state: 'REJECTED', reason: 'STAFF_PHONE_IS_A_LEAD', attention: null };

  const found = await ctx.read('E-06', { query: { locationId: link.ghl_location_id, number: phone } }, (b) => isObj(b));
  const match = isObj(found) && isObj(found['contact']) ? found['contact'] : null;
  if (match && typeof match['id'] === 'string') {
    if (!(await usable(match['id'], match['tags']))) return isLead;
    await recordStaffContact(db, link, f.appt.link_id, accountId, match['id'], phone, 'DUPLICATE_PHONE');
    return { kind: 'ABSENT' };
  }
  let out;
  try {
    out = await callForLink(
      cloud,
      link,
      'E-09',
      { body: { locationId: link.ghl_location_id, name: f.route.salesperson_name, phone, tags: [STAFF_TAG], source: 'Meta Lister' } },
      { write: { subject: 'staff' }, priority: 2, expect: (b) => isObj(b) },
    );
  } catch (err) {
    if (!(err instanceof GhlRefusedError)) throw err;
    return { kind: 'DEFER', reason: `STAFF_CONTACT_REFUSED:${err.code}`, delayMs: ctx.timing.refusedDelayMs };
  }
  if (out.kind === 'OK') {
    const contact = isObj(out.body) && isObj(out.body['contact']) ? out.body['contact'] : null;
    if (!contact || typeof contact['id'] !== 'string') return { kind: 'DEFER', reason: 'STAFF_CONTACT_NO_ID', delayMs: ctx.timing.refusedDelayMs };
    await recordStaffContact(db, link, f.appt.link_id, accountId, contact['id'], phone, 'CREATED');
    return { kind: 'ABSENT' };
  }
  if (out.kind === 'REJECTED' && out.code?.startsWith('CONTACT_DUPLICATE') && out.duplicateOf) {
    if (!(await usable(out.duplicateOf, null))) return isLead;
    await recordStaffContact(db, link, f.appt.link_id, accountId, out.duplicateOf, phone, 'DUPLICATE_PHONE');
    return { kind: 'ABSENT' };
  }
  if (out.kind === 'REJECTED' || out.kind === 'FORBIDDEN' || out.kind === 'NOT_FOUND') {
    return { kind: 'STOP', state: 'REJECTED', reason: `STAFF_CONTACT_${out.kind}`, attention: out.kind === 'FORBIDDEN' ? 'GHL_SCOPE_MISSING' : null };
  }
  // Not sent, rate limited, an auth failure or an unclear answer: the next attempt searches by phone first again.
  return { kind: 'DEFER', reason: `STAFF_CONTACT_${out.kind}`, delayMs: ctx.timing.refusedDelayMs };
}

function notifyScope(op: OpRow): { scope: AttentionScope; appointmentId: string; leadId: string | null } {
  const d = op.details ?? {};
  return {
    scope: { tenantId: op.tenant_id, dealershipId: String(d['appointment_dealership_id'] ?? op.dealership_id), linkId: String(d['appointment_link_id'] ?? op.link_id) },
    appointmentId: String(d['appointment_id'] ?? op.payload['appointment_id']),
    leadId: typeof d['lead_id'] === 'string' ? d['lead_id'] : null,
  };
}

const DELIVERED = new Set(['delivered', 'read', 'opened']);
const NOT_DELIVERED = new Set(['failed', 'undelivered']);

/** The text, built when it is sent (never stored), to the salesperson's recorded staff contact. */
async function buildText(ctx: HandlerCtx): Promise<BuiltWrite | { refuse: string }> {
  const db = ctx.cloud.db;
  const f = await notifyFacts(db, ctx.op);
  if (!f || !readyRoute(f.route)) return { refuse: 'NOT_CONFIGURED' };
  const contact = await staffContactFor(db, ctx.link.link_id, f.appt.link_id, f.route.account_id);
  if (!contact || contact.phone_sha256 !== sha256Hex(f.route.notify_phone_e164)) return { refuse: 'STAFF_CONTACT_CHANGED' };
  const sync = await db.one<{ buyer_display_name: string | null; buyer_phone_e164: string | null }>(
    'SELECT buyer_display_name, buyer_phone_e164 FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2',
    [f.appt.lead_id, f.appt.link_id],
  );
  const vehicle = f.lead['vehicle_id']
    ? await db.one<{ year: number | null; make: string | null; model: string | null }>('SELECT year, make, model FROM vehicles WHERE vehicle_id = $1', [f.lead['vehicle_id']])
    : null;
  const message = buildSalespersonText({
    customer: sync?.buyer_display_name ?? (f.lead['buyer_handle'] as string | null),
    phoneE164: sync?.buyer_phone_e164 ?? null,
    vehicle: vehicle ? [vehicle.year, vehicle.make, vehicle.model].filter((x) => x !== null && x !== '').join(' ') : null,
    appointment: slotWords(f.appt),
    account: f.route.salesperson_name,
  });
  return { endpoint: 'E-26', input: { body: { type: 'SMS', contactId: contact.ghl_contact_id, message } }, expect: (b) => isObj(b) };
}

/**
 * An unexpected error before the text is sent (a database error, a bug) ends the text REJECTED, which opens the critical
 * GHL_NOTIFY_FAILED item (onStopped), instead of leaving it PREPARED to fail again every lease (review B1 on PR #366).
 * Nothing was sent at that point; Retry text searches for the staff contact again. A failed GHL read is not one of
 * these: the runner waits and reads again.
 */
function notifyError(ctx: HandlerCtx, step: 'find' | 'build', err: unknown): string {
  if (err instanceof ReadFailed) throw err;
  const name = err instanceof Error ? err.name : 'unknown';
  ctx.cloud.ghl?.logger?.log('error', `salesperson text ${step} failed; the text is stopped`, { ghlOpId: ctx.op.ghl_op_id, error: name });
  return `NOTIFY_ERROR:${step}:${name}`;
}

const notifyHandler: OpHandler = {
  endpoint: 'E-26',

  async find(ctx): Promise<FindResult> {
    // There is no message search (only E-26 and E-27 are allowed): an UNKNOWN text without an id stays UNKNOWN until a
    // person settles it, and is never sent again.
    if (ctx.mode === 'reconcile') return { kind: 'ABSENT' };
    try {
      const f = await notifyFacts(ctx.cloud.db, ctx.op);
      if (!f) return { kind: 'STOP', state: 'CANCELLED', reason: 'APPOINTMENT_GONE', attention: null };
      if (f.appt.state !== 'BOOKED') return { kind: 'STOP', state: 'CANCELLED', reason: 'APPOINTMENT_NOT_BOOKED', attention: null };
      if (!readyRoute(f.route)) return { kind: 'STOP', state: 'REJECTED', reason: 'NOT_CONFIGURED', attention: null };
      return await ensureStaffContact(ctx, { ...f, route: f.route });
    } catch (err) {
      return { kind: 'STOP', state: 'REJECTED', reason: notifyError(ctx, 'find', err), attention: null };
    }
  },

  async build(ctx): Promise<BuiltWrite | { refuse: string }> {
    try {
      return await buildText(ctx);
    } catch (err) {
      return { refuse: notifyError(ctx, 'build', err) };
    }
  },

  extractId(body): string | null {
    return isObj(body) && typeof body['messageId'] === 'string' ? body['messageId'] : null;
  },

  async verify(ctx, externalId): Promise<VerifyResult> {
    const body = await ctx.read('E-27', { path: { messageId: externalId } }, (b) => isObj(b));
    if (body === null) return { kind: 'RETRY', reason: 'MESSAGE_NOT_FOUND' };
    const m = isObj(body) && isObj(body['message']) ? body['message'] : isObj(body) ? body : {};
    const status = typeof m['status'] === 'string' ? m['status'].toLowerCase() : '';
    if (DELIVERED.has(status)) return { kind: 'CONFIRMED', info: { delivery: status } };
    if (NOT_DELIVERED.has(status)) return { kind: 'FAILED', reason: 'SMS_UNDELIVERED' };
    return { kind: 'RETRY', reason: status ? `SMS_${status.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 40)}` : 'SMS_NO_STATUS' };
  },

  async onRefusal(_ctx, outcome): Promise<RefusalResult> {
    if (outcome.kind === 'FORBIDDEN') return { kind: 'STOP', state: 'REJECTED', reason: 'SMS_FORBIDDEN', attention: 'GHL_SCOPE_MISSING' };
    const status = 'status' in outcome && typeof outcome.status === 'number' ? outcome.status : 0;
    return { kind: 'STOP', state: 'REJECTED', reason: `SMS_REFUSED_${status}` };
  },

  async onConfirmed(tx, ctx): Promise<void> {
    const { scope, appointmentId, leadId } = notifyScope(ctx.op);
    await resolveAppointmentAttention(tx, scope, 'GHL_NOTIFY_FAILED', appointmentId, 'the text was delivered');
    await audit(tx, {
      tenantId: ctx.op.tenant_id,
      actorType: 'system',
      actorId: ACTOR,
      action: 'GHL_SALESPERSON_TEXT_DELIVERED',
      target: appointmentId,
      data: { ghl_op_id: ctx.op.ghl_op_id, lead_id: leadId },
    });
  },

  async onStopped(tx, ctx, state, reason): Promise<void> {
    if (state === 'CANCELLED') return;
    const { scope, appointmentId, leadId } = notifyScope(ctx.op);
    if (reason === 'NOT_CONFIGURED') {
      await openAppointmentAttention(tx, scope, 'GHL_NOTIFY_NOT_CONFIGURED', appointmentId, leadId, 'No text went to the salesperson: the phone or consent was removed.', {
        appointment_id: appointmentId,
        reason: 'NOT_CONFIGURED',
        ghl_op_id: ctx.op.ghl_op_id,
      });
      return;
    }
    await openAppointmentAttention(
      tx,
      scope,
      'GHL_NOTIFY_FAILED',
      appointmentId,
      leadId,
      `The text to the salesperson about a booked appointment was not delivered (${reason}). The appointment stands.`,
      { appointment_id: appointmentId, reason, ghl_op_id: ctx.op.ghl_op_id },
      'critical',
    );
  },
};

export const notifyHandlers: Partial<Record<OpKind, OpHandler>> = { SALESPERSON_NOTIFY: notifyHandler };

// ---- staff actions ----

/** Retry text: re-arms a REJECTED text (no text was delivered); a delivered, sending or UNKNOWN text is refused. */
export async function retrySalespersonText(cloud: Cloud, staff: StaffPrincipal, opId: string): Promise<{ opId: string; state: string }> {
  requireAdmin(staff);
  return cloud.db.tx(async (tx) => {
    const op = await tx.one<OpRow>(`SELECT * FROM ghl_operations WHERE ghl_op_id = $1 AND kind = 'SALESPERSON_NOTIFY' FOR UPDATE`, [opId]);
    if (!op) throw notFound('NO_SUCH_TEXT');
    assertTenantAccess(staff, op.tenant_id);
    if (op.state !== 'REJECTED') throw new HttpError(409, 'TEXT_NOT_FAILED', `the text is ${op.state}; only a failed text is sent again`);
    const link = await tx.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [op.link_id]);
    if (!link) throw notFound('NO_SUCH_LINK');
    const row = await prepareOp(tx, link, {
      subjectKind: 'STAFF',
      subjectRef: op.subject_ref,
      kind: 'SALESPERSON_NOTIFY',
      key: op.operation_key,
      payload: op.payload,
      rearm: true,
      actor: { type: 'staff', id: staff.userId },
    });
    const { scope, appointmentId } = notifyScope(op);
    await resolveAppointmentAttention(tx, scope, 'GHL_NOTIFY_FAILED', appointmentId, 'staff asked to send the text again', staff.userId);
    await resolveAppointmentAttention(tx, scope, 'GHL_NOTIFY_NOT_CONFIGURED', appointmentId, 'staff asked to send the text again', staff.userId);
    await audit(tx, { tenantId: op.tenant_id, actorType: 'staff', actorId: staff.userId, action: 'GHL_SALESPERSON_TEXT_RETRIED', target: op.ghl_op_id, data: { appointment_id: appointmentId } });
    return { opId: row.ghl_op_id, state: row.state };
  });
}

/** Resume conversation: lifts the pause (resumeConversation) and closes a held late confirmation of the lead. */
export async function resumeFromNeedsAction(cloud: Cloud, staff: StaffPrincipal, leadId: string): Promise<{ leadId: string; status: string }> {
  const held = await cloud.db.tx(async (tx) => {
    const lead = await tx.one<{ tenant_id: string; dealership_id: string; status: string }>('SELECT tenant_id, dealership_id, status FROM leads WHERE lead_id = $1', [leadId]);
    if (!lead) throw notFound('NO_SUCH_LEAD');
    assertTenantAccess(staff, lead.tenant_id);
    const closed = await tx.query(
      `UPDATE ghl_attention SET resolved_at = now(), resolved_by = $3, resolution = 'staff resumed the conversation'
        WHERE tenant_id = $1 AND lead_id = $2 AND kind = 'GHL_LATE_CONFIRMATION_HELD' AND resolved_at IS NULL RETURNING attention_id`,
      [lead.tenant_id, leadId, staff.userId],
    );
    return { closed: closed.length, status: lead.status };
  });
  if (held.closed > 0 && held.status !== 'NEEDS_REVIEW') return { leadId, status: held.status };
  return resumeConversation(cloud, staff, leadId);
}

/** Check booking again: makes an UNKNOWN booking's reconciliation read due now. A read only; nothing is sent. */
export async function checkBookingAgain(cloud: Cloud, staff: StaffPrincipal, opId: string): Promise<void> {
  requireAdmin(staff);
  const op = await cloud.db.one<{ tenant_id: string; state: string }>(`SELECT tenant_id, state FROM ghl_operations WHERE ghl_op_id = $1 AND kind = 'APPOINTMENT_CREATE'`, [opId]);
  if (!op) throw notFound('NO_SUCH_BOOKING');
  assertTenantAccess(staff, op.tenant_id);
  if (op.state !== 'UNKNOWN' && op.state !== 'ACKNOWLEDGED') throw new HttpError(409, 'NOT_UNKNOWN', `the booking is ${op.state}`);
  await cloud.db.query(`UPDATE ghl_operations SET next_reconcile_at = now(), updated_at = now() WHERE ghl_op_id = $1 AND state IN ('UNKNOWN', 'ACKNOWLEDGED')`, [opId]);
  await audit(cloud.db, { tenantId: op.tenant_id, actorType: 'staff', actorId: staff.userId, action: 'GHL_BOOKING_CHECK_REQUESTED', target: opId, data: {} });
}

export interface NotifySetting {
  dealership_id: string;
  notify_link_id: string | null;
}

/** The dealership's notify link: texts go through it instead of the booking's own link (null: the own link). */
export async function setNotifyLink(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, linkId: string | null): Promise<NotifySetting> {
  requireAdmin(staff);
  return cloud.db.tx(async (tx) => {
    const dealer = await tx.one<{ tenant_id: string }>('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
    if (!dealer) throw notFound('NO_SUCH_DEALERSHIP');
    assertTenantAccess(staff, dealer.tenant_id);
    if (linkId) {
      const link = await tx.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1 AND tenant_id = $2', [linkId, dealer.tenant_id]);
      if (!link) throw notFound('NO_SUCH_LINK');
      if (!canSend(link)) throw new HttpError(409, 'LINK_CANNOT_SEND', 'texts go only through a sandbox link in TESTMARKET mode');
    }
    // No setting row means the booking's own link; clearing the setting removes the row.
    if (linkId) {
      await tx.query(
        `INSERT INTO ghl_notify_settings (dealership_id, tenant_id, notify_link_id, updated_by, updated_at) VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (dealership_id) DO UPDATE SET notify_link_id = EXCLUDED.notify_link_id, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [dealershipId, dealer.tenant_id, linkId, staff.userId],
      );
    } else {
      await tx.query('DELETE FROM ghl_notify_settings WHERE dealership_id = $1 AND tenant_id = $2', [dealershipId, dealer.tenant_id]);
    }
    await audit(tx, { tenantId: dealer.tenant_id, actorType: 'staff', actorId: staff.userId, action: 'GHL_NOTIFY_LINK_SET', target: dealershipId, data: { notify_link_id: linkId } });
    return { dealership_id: dealershipId, notify_link_id: linkId };
  });
}

// ---- the needs-action list ----

export type NeedsActionReason =
  | 'BOOKING_PAUSED'
  | 'BOOKED_NOT_TOLD'
  | 'VISIT_AGREED'
  | 'CALL_REQUESTED'
  | 'BOOKING_UNKNOWN'
  | 'BOOKING_FAILED'
  | 'TEXT_FAILED'
  | 'TEXT_UNKNOWN'
  | 'TEXT_NOT_SET_UP'
  | 'LATE_CONFIRMATION_HELD';

export type NeedsActionButton = 'resume' | 'retry_text' | 'check_booking' | 'resolve_booking' | 'mark_called';

export interface NeedsActionItem {
  reason: NeedsActionReason;
  /** The reason in dealership words. */
  words: string;
  leadId: string;
  leadLink: string;
  buyer: string;
  account: string | null;
  /** The agreed or booked time in the dealership's words, when there is one. */
  agreedTime: string | null;
  /** The operation a button acts on (retry text; check booking with linkId). */
  opId: string | null;
  linkId: string | null;
  actions: NeedsActionButton[];
  since: string;
}

const WORDS: Record<NeedsActionReason, string> = {
  BOOKING_PAUSED: 'The assistant stopped while booking this visit. Check the booking, then resume the conversation.',
  BOOKED_NOT_TOLD: 'The visit is booked, but the buyer was not told. Reply to the buyer, then resume the conversation.',
  VISIT_AGREED: 'The buyer agreed to a visit time, but nothing was booked (no calendar). Book it by hand.',
  CALL_REQUESTED: 'The buyer asked for a call.',
  BOOKING_UNKNOWN: 'We do not know yet whether the visit was booked. Check the booking again.',
  BOOKING_FAILED: 'The visit was not booked. Contact the buyer, then resume the conversation.',
  TEXT_FAILED: 'The text to the salesperson about this visit was not delivered. Send it again.',
  TEXT_UNKNOWN: 'GHL did not answer when the text to the salesperson went out. Ask the salesperson whether it arrived.',
  TEXT_NOT_SET_UP: "No text went to the salesperson: add the salesperson's phone and consent on the GHL page.",
  LATE_CONFIRMATION_HELD: 'The visit was confirmed late and the buyer was not told, because the conversation moved on. Reply to the buyer, then resume.',
};

const BOOKING_WORDS: Record<string, string> = {
  BOOKING_SLOT_NOT_AVAILABLE: 'The time the buyer picked was taken.',
  BOOKING_BOOKING_UNKNOWN: 'GHL did not confirm the booking in time.',
  BOOKING_IN_PROGRESS: 'Another booking for this buyer was still going on.',
};

/** Every lead of the dealership (or of the staff member's tenant) that needs a person after a booking step or to be called. */
export async function listNeedsAction(cloud: Cloud, staff: StaffPrincipal, filter: { dealershipId?: string } = {}): Promise<NeedsActionItem[]> {
  const db = cloud.db;
  let tenantId: string | null = staff.role === 'platform_admin' ? null : staff.tenantId;
  if (filter.dealershipId) {
    const dealer = await db.one<{ tenant_id: string }>('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [filter.dealershipId]);
    if (!dealer) throw notFound('NO_SUCH_DEALERSHIP');
    assertTenantAccess(staff, dealer.tenant_id);
    tenantId = dealer.tenant_id;
  }
  const params = [tenantId, filter.dealershipId ?? null];
  const where = (alias: string) => `($1::text IS NULL OR ${alias}.tenant_id = $1) AND ($2::text IS NULL OR ${alias}.dealership_id = $2)`;
  const items: NeedsActionItem[] = [];
  const leadFacts = new Map<string, { buyer: string; account: string | null; status: string; agreed: string | null }>();
  const factsOf = async (leadId: string) => {
    const known = leadFacts.get(leadId);
    if (known) return known;
    const row = await db.one<{ buyer_handle: string; display_name: string | null; status: string; slot_start: unknown; location_timezone: string | null }>(
      `SELECT l.buyer_handle, a.display_name, l.status, ap.slot_start, ap.location_timezone
         FROM leads l LEFT JOIN accounts a ON a.account_id = l.account_id
         LEFT JOIN LATERAL (SELECT slot_start, location_timezone FROM ghl_appointments WHERE lead_id = l.lead_id ORDER BY created_at DESC LIMIT 1) ap ON true
        WHERE l.lead_id = $1`,
      [leadId],
    );
    const facts = {
      buyer: row?.buyer_handle ?? '',
      account: row?.display_name ?? null,
      status: row?.status ?? '',
      agreed: row?.slot_start && row.location_timezone ? displaySlot(new Date(row.slot_start as string).getTime(), row.location_timezone) : null,
    };
    leadFacts.set(leadId, facts);
    return facts;
  };
  const push = async (reason: NeedsActionReason, leadId: string, since: unknown, extra: Partial<NeedsActionItem> = {}, detail?: string) => {
    const f = await factsOf(leadId);
    items.push({
      reason,
      words: detail ? `${WORDS[reason]} ${detail}` : WORDS[reason],
      leadId,
      leadLink: `/admin/leads/${leadId}`,
      buyer: f.buyer,
      account: f.account,
      agreedTime: f.agreed,
      opId: null,
      linkId: null,
      actions: [],
      since: new Date(since as string).toISOString(),
      ...extra,
    });
  };

  // Paused for a booking step (BOOKING_* or a booked visit the buyer was not told about).
  const paused = await db.query<{ lead_id: string; reason: string; at: unknown }>(
    `SELECT l.lead_id, p.data->>'reason' AS reason, p.at FROM leads l
       JOIN LATERAL (SELECT action, data, at FROM audit_events e WHERE e.tenant_id = l.tenant_id AND e.target = l.lead_id
                       AND e.action IN ('ASSISTANT_CONVERSATION_PAUSED', 'ASSISTANT_CONVERSATION_RESUMED')
                     ORDER BY e.at DESC, e.audit_id DESC LIMIT 1) p ON p.action = 'ASSISTANT_CONVERSATION_PAUSED'
      WHERE l.status = 'NEEDS_REVIEW' AND ${where('l')}
        AND (p.data->>'reason' LIKE 'BOOKING\\_%' OR p.data->>'reason' = 'BOOKED_REPLY_NOT_QUEUED')`,
    params,
  );
  for (const p of paused) {
    const booked = p.reason === 'BOOKED_REPLY_NOT_QUEUED';
    await push(booked ? 'BOOKED_NOT_TOLD' : 'BOOKING_PAUSED', p.lead_id, p.at, { actions: ['resume'] }, booked ? undefined : BOOKING_WORDS[p.reason]);
  }

  // A visit agreed without a calendar in the last three days, with no appointment asked for since.
  const visits = await db.query<{ lead_id: string; at: unknown; visit_time: string | null }>(
    `SELECT DISTINCT ON (e.target) e.target AS lead_id, e.at, e.data->>'visit_time' AS visit_time FROM audit_events e JOIN leads l ON l.lead_id = e.target
      WHERE e.action = 'ASSISTANT_VISIT_AGREED' AND e.at > now() - interval '3 days' AND ${where('l')}
        AND NOT EXISTS (SELECT 1 FROM ghl_appointments ap WHERE ap.lead_id = l.lead_id AND ap.created_at > e.at)
      ORDER BY e.target, e.at DESC`,
    params,
  );
  for (const v of visits) await push('VISIT_AGREED', v.lead_id, v.at, v.visit_time ? { agreedTime: v.visit_time.slice(0, 80) } : {});

  // The buyer asked for a call (#408): listed until a person marks it as called. The number itself is never shown here.
  const calls = await db.query<Row & { lead_id: string; at: unknown; account_id: string; external_thread_id: string }>(
    `SELECT e.target AS lead_id, min(e.at) AS at, l.account_id, l.external_thread_id, v.year, v.make, v.model, v.trim
       FROM audit_events e JOIN leads l ON l.lead_id = e.target AND l.tenant_id = e.tenant_id
       LEFT JOIN vehicles v ON v.vehicle_id = l.vehicle_id AND v.tenant_id = l.tenant_id
      WHERE e.action = '${CALL_REQUESTED}' AND ${where('l')}
        AND NOT EXISTS (SELECT 1 FROM audit_events d WHERE d.tenant_id = e.tenant_id AND d.target = e.target AND d.action = '${CALL_REQUEST_DONE}' AND d.at >= e.at)
      GROUP BY e.target, l.account_id, l.external_thread_id, v.year, v.make, v.model, v.trim`,
    params,
  );
  for (const c of calls) {
    const said = await db.query<{ body: string | null }>(
      `SELECT m.body FROM messages m JOIN leads l ON l.lead_id = $1 AND l.tenant_id = m.tenant_id AND l.dealership_id = m.dealership_id
        WHERE m.account_id = $2 AND m.external_thread_id = $3 AND m.direction = 'IN'`,
      [c.lead_id, c.account_id, c.external_thread_id],
    );
    const car = listingTitle(c);
    const number = said.some((m) => phoneIn(m.body ?? '').phone !== null) ? 'The number is in the chat.' : 'There is no number in the chat yet.';
    await push('CALL_REQUESTED', c.lead_id, c.at, {
      words: `The buyer asked for a call${car ? ` about the ${car}` : ''}. ${number} Call the buyer, then mark it as called.`,
      agreedTime: null,
      actions: ['mark_called'],
    });
  }

  // The lead's latest booking: UNKNOWN always; FAILED or taken while the conversation is still paused.
  const bookings = await db.query<{ lead_id: string; state: string; updated_at: unknown; link_id: string; op_id: string | null; op_state: string | null }>(
    `SELECT ap.lead_id, ap.state, ap.updated_at, ap.link_id, o.ghl_op_id AS op_id, o.state AS op_state FROM ghl_appointments ap
       JOIN leads l ON l.lead_id = ap.lead_id
       LEFT JOIN ghl_operations o ON o.appointment_id = ap.appointment_id AND o.kind = 'APPOINTMENT_CREATE'
      WHERE ap.state IN ('UNKNOWN', 'FAILED', 'SLOT_TAKEN') AND ${where('ap')}
        AND NOT EXISTS (SELECT 1 FROM ghl_appointments b WHERE b.lead_id = ap.lead_id AND b.created_at > ap.created_at)
        AND (ap.state = 'UNKNOWN' OR l.status = 'NEEDS_REVIEW')`,
    params,
  );
  for (const b of bookings) {
    if (b.state === 'UNKNOWN') {
      const checkable = b.op_id && (b.op_state === 'UNKNOWN' || b.op_state === 'ACKNOWLEDGED');
      // Not in GHL / give up (the resolve route) only for an UNKNOWN operation: it answers 409 for ACKNOWLEDGED.
      const actions: NeedsActionButton[] = b.op_state === 'UNKNOWN' ? ['check_booking', 'resolve_booking'] : ['check_booking'];
      await push('BOOKING_UNKNOWN', b.lead_id, b.updated_at, checkable ? { opId: b.op_id, linkId: b.link_id, actions } : {});
    } else {
      await push('BOOKING_FAILED', b.lead_id, b.updated_at, { actions: [] });
    }
  }

  // Texts that failed, or whose outcome is not known, for visits not long past.
  const texts = await db.query<{ ghl_op_id: string; state: string; failure_reason: string | null; updated_at: unknown; lead_id: string }>(
    `SELECT o.ghl_op_id, o.state, o.failure_reason, o.updated_at, o.details->>'lead_id' AS lead_id FROM ghl_operations o
       JOIN ghl_appointments ap ON ap.appointment_id = o.details->>'appointment_id'
      WHERE o.kind = 'SALESPERSON_NOTIFY' AND o.state IN ('REJECTED', 'UNKNOWN') AND ${where('ap')}
        AND ap.slot_start > now() - interval '1 day'`,
    params,
  );
  for (const t of texts) {
    if (t.state === 'UNKNOWN') await push('TEXT_UNKNOWN', t.lead_id, t.updated_at, { opId: t.ghl_op_id });
    else if (t.failure_reason === 'NOT_CONFIGURED') await push('TEXT_NOT_SET_UP', t.lead_id, t.updated_at, { opId: t.ghl_op_id, actions: ['retry_text'] });
    else await push('TEXT_FAILED', t.lead_id, t.updated_at, { opId: t.ghl_op_id, actions: ['retry_text'] });
  }

  // Open items: no phone or consent when the visit was booked; a late confirmation held for a person.
  const open = await db.query<{ kind: AttentionKind; lead_id: string; opened_at: unknown }>(
    `SELECT a.kind, a.lead_id, a.opened_at FROM ghl_attention a
      WHERE a.kind IN ('GHL_NOTIFY_NOT_CONFIGURED', 'GHL_LATE_CONFIRMATION_HELD') AND a.resolved_at IS NULL AND a.lead_id IS NOT NULL AND ${where('a')}
        AND NOT EXISTS (SELECT 1 FROM ghl_operations o WHERE o.kind = 'SALESPERSON_NOTIFY' AND o.details->>'appointment_id' = a.appointment_id AND o.state IN ('REJECTED', 'UNKNOWN'))`,
    params,
  );
  for (const a of open) {
    if (a.kind === 'GHL_LATE_CONFIRMATION_HELD') await push('LATE_CONFIRMATION_HELD', a.lead_id, a.opened_at, { actions: ['resume'] });
    else await push('TEXT_NOT_SET_UP', a.lead_id, a.opened_at);
  }
  return items.sort((x, y) => (x.since < y.since ? 1 : x.since > y.since ? -1 : 0));
}

/** The lead page's GHL lines: sync, booking and text status, in dealership words. */
export async function leadGhlStatus(db: Db, leadId: string): Promise<{ sync: string | null; booking: string | null; text: string | null }> {
  const sync = await db.one<{ status: string }>('SELECT status FROM ghl_lead_sync WHERE lead_id = $1 ORDER BY updated_at DESC LIMIT 1', [leadId]);
  const appt = await db.one<{ appointment_id: string; state: string; slot_start: unknown; location_timezone: string }>(
    'SELECT appointment_id, state, slot_start, location_timezone FROM ghl_appointments WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1',
    [leadId],
  );
  const text = appt
    ? await db.one<{ state: string }>(`SELECT state FROM ghl_operations WHERE kind = 'SALESPERSON_NOTIFY' AND operation_key = $1`, [opKey.notify(appt.appointment_id)])
    : null;
  const SYNC: Record<string, string> = {
    NOT_REQUESTED: 'Not sent to GHL',
    QUEUED: 'Waiting to go to GHL',
    IN_PROGRESS: 'Going to GHL',
    SYNCED: 'In GHL',
    NEEDS_CONTACT_INFO: 'Needs a phone or email',
    NEEDS_CONFIGURATION: 'GHL setup incomplete',
    UNKNOWN: 'Not sure it reached GHL',
    FAILED: 'Did not reach GHL',
    STAFF_OWNED: 'Staff handle it in GHL',
  };
  const BOOKING: Record<string, string> = {
    REQUESTED: 'Booking', BOOKING: 'Booking', BOOKED: 'Booked', SLOT_TAKEN: 'Time was taken', FAILED: 'Not booked',
    UNKNOWN: 'Not sure it was booked', CANCELLED: 'Cancelled', CLOSED: 'Closed',
  };
  const TEXT: Record<string, string> = {
    PREPARED: 'Waiting to send', SENT: 'Sending', ACKNOWLEDGED: 'Sent, waiting for delivery', CONFIRMED: 'Delivered', REJECTED: 'Not delivered',
    UNKNOWN: 'Not sure it was sent', CANCELLED: 'Not sent (the visit changed)', DIVERGED: 'Not delivered',
  };
  return {
    sync: sync ? (SYNC[sync.status] ?? sync.status) : null,
    booking: appt ? `${BOOKING[appt.state] ?? appt.state}, ${displaySlot(new Date(appt.slot_start as string).getTime(), appt.location_timezone)}` : null,
    text: text ? (TEXT[text.state] ?? text.state) : appt ? 'No text (no salesperson phone)' : null,
  };
}
