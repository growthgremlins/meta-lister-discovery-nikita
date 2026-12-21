// SIMULATED, testmarket only (issue #363): what happens after a verified booking, against the localhost fake GHL.
// The salesperson text (SALESPERSON_NOTIFY) exactly once, its failures and retry, the gateway's conversations wall, the
// buyer confirmation after a late verification, the needs-action list and resume. No live GHL call and no SMS is sent.
//
// Routes are #362's (migration 0048): set here with its setSalespersonRoute and read with its salespersonRouteFor, as
// staff and the booking code do.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Db } from '../src/cloud/db/db.js';
import { ATTENTION_WORDS, OP_CHECK_WORDS, OP_KIND_WORDS } from '../src/cloud/dashboard/ghl-words.js';
import type { AttentionKind } from '../src/cloud/ghl/attention.js';
import {
  afterVerifiedBooking,
  buildSalespersonText,
  lateConfirmationText,
  listNeedsAction,
  resumeFromNeedsAction,
  retrySalespersonText,
  setNotifyLink,
} from '../src/cloud/ghl/after-booking.js';
import { availability, bookAppointment } from '../src/cloud/ghl/booking.js';
import { bookingConfig, type AppointmentRow } from '../src/cloud/ghl/booking-ops.js';
import { displaySlot } from '../src/cloud/ghl/calendar.js';
import type { GhlBookingResult, GhlSlot, LeadSyncActor } from '../src/cloud/ghl/contracts.js';
import { GhlRefusedError } from '../src/cloud/ghl/endpoints.js';
import { callForLink } from '../src/cloud/ghl/gateway.js';
import { resolveUnknownOp, type OpRow } from '../src/cloud/ghl/ledger.js';
import type { LinkRow } from '../src/cloud/ghl/links.js';
import { salespersonRouteFor, setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import { GhlRunner } from '../src/cloud/ghl/runner.js';
import { pauseConversation } from '../src/cloud/assistant/runtime/pause.js';
import { ALPHA, BRAVO, openCrmHarness, type CrmHarness, type Dealer, type Lead } from './tools/fake-ghl-crm.js';
import { addTestAccount } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import type { DevicePrincipal } from '../src/cloud/context.js';

const CHI = 'America/Chicago';

let h: CrmHarness;
beforeAll(async () => {
  h = await openCrmHarness();
});
afterEach(async () => {
  delete h.t.cloud.ghl!.pilotLeads;
  await setFacebookPostingList(h.t.cloud, []);
  h.fake.clearFaults();
  h.clearStubs();
  h.fake.hideNewEvents = false;
  h.fake.hiddenEvents.clear();
  h.fake.messageStatusOnSend = 'delivered';
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  await h?.close();
});

// ---- helpers ----

interface Setup {
  d: Dealer;
  link: LinkRow;
  lead: Lead;
  cal: string;
  buyerPhone: string;
  /** The salesperson's phone on the route (unique per setup, so texts are counted per test). */
  salesPhone: string;
}
let calSeq = 0;
let reqSeq = 0;
const staffActor = (staff: StaffPrincipal = h.t.admin): LeadSyncActor => ({ type: 'staff', staff });

/**
 * One account's salesperson route through #362's own setSalespersonRoute (as staff set it): the link calendar, a GHL user,
 * and the link's 60-minute length so the slots stay the link's. Consent is recorded only with a phone (the route refuses
 * consent without one).
 */
function putRoute(link: LinkRow, accountId: string, cal: string, r: { phone: string | null; consent?: boolean; name?: string }) {
  return setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, accountId, {
    salesperson_name: r.name ?? 'Pat Seller',
    calendar_id: cal,
    ghl_user_id: 'usrPatSeller01',
    appointment_minutes: 60,
    notify_phone_e164: r.phone,
    notify_consent: r.phone !== null && r.consent !== false,
  });
}

async function setup(opts: { route?: false | { phone?: string | null; consent?: boolean; name?: string }; pilot?: boolean } = {}): Promise<Setup> {
  const d = await h.dealer();
  const created = await h.link(d, { loc: ALPHA });
  const cal = `calAb${String(++calSeq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `After booking ${calSeq}` });
  await h.db.query(`UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1`, [
    created.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  const link = (await h.db.one<LinkRow>('SELECT * FROM ghl_location_links WHERE link_id = $1', [created.link_id]))!;
  if (opts.pilot) {
    // A real-buyer (pilot) lead: the D66 wall admits it (pilot leads on, the account's Facebook posting switch on).
    h.t.cloud.ghl!.pilotLeads = true;
    await setFacebookPostingList(h.t.cloud, [d.facebookAccountId]);
  }
  const lead = await h.lead(d, opts.pilot ? { platform: 'facebook_marketplace' } : {});
  const buyerPhone = h.phone();
  await h.sync(lead, { displayName: 'Jamie Buyer', phoneE164: buyerPhone });
  await h.drain(h.runner());
  const salesPhone = h.phone();
  if (opts.route !== false) {
    const r = opts.route ?? {};
    await putRoute(link, lead.accountId, cal, { phone: r.phone === undefined ? salesPhone : r.phone, ...(r.consent === undefined ? {} : { consent: r.consent }), ...(r.name ? { name: r.name } : {}) });
  }
  return { d, link, lead, cal, buyerPhone, salesPhone };
}

async function firstSlot(s: Setup): Promise<GhlSlot> {
  const r = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, leadId: s.lead.leadId });
  if (!r.ok) throw new Error(`availability failed: ${JSON.stringify(r.error)}`);
  const link = (await h.db.one<Pick<LinkRow, 'details'>>('SELECT details FROM ghl_location_links WHERE link_id = $1', [s.link.link_id]))!;
  const cutoff = Date.now() + bookingConfig(link).minLeadMinutes * 60_000 + 15 * 60_000;
  const slot = r.slots.find((x) => Date.parse(x.start) >= cutoff);
  if (!slot) throw new Error('no slot clear of the cutoff');
  return slot;
}

function book(s: Setup, slot: GhlSlot, o: { requestId?: string; agreementMessageId?: string; runner?: GhlRunner } = {}): Promise<GhlBookingResult> {
  return bookAppointment(
    h.t.cloud,
    { type: 'system', id: 'ai-agent' },
    {
      tenantId: s.lead.tenantId,
      dealershipId: s.lead.dealershipId,
      leadId: s.lead.leadId,
      slotStart: slot.start,
      requestId: o.requestId ?? `ab-${++reqSeq}`,
      approvedBy: 'ai',
      approvalRef: 'synthetic-approval-1',
      ...(o.agreementMessageId ? { agreementMessageId: o.agreementMessageId } : {}),
    },
    { runner: o.runner ?? h.runner() },
  );
}

const notifyOps = (appointmentId: string) =>
  h.db.query<OpRow>(`SELECT * FROM ghl_operations WHERE kind = 'SALESPERSON_NOTIFY' AND operation_key = $1`, [`notify:${appointmentId}`]);
const allNotifyOpsOf = (s: Pick<Setup, 'lead'>) =>
  h.db.query<OpRow>(`SELECT * FROM ghl_operations WHERE kind = 'SALESPERSON_NOTIFY' AND details->>'lead_id' = $1`, [s.lead.leadId]);
const apptOf = async (leadId: string) => (await h.db.one<AppointmentRow>('SELECT * FROM ghl_appointments WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1', [leadId]))!;
const textsTo = (phone: string) => {
  const contact = [...h.fake.location(ALPHA).contacts.values()].find((c) => c['phone'] === phone);
  return contact ? h.fake.messagesOf(ALPHA).filter((m) => m['contactId'] === contact['id']) : [];
};
const replyOpsOf = (leadId: string) =>
  h.db.query<{ operation_key: string; payload: { text: string; in_reply_to_external_message_id: string } }>(
    `SELECT operation_key, payload FROM business_operations WHERE kind = 'SEND_REPLY' AND payload->>'lead_id' = $1`,
    [leadId],
  );
const openAttention = async (kind: string, leadId?: string) =>
  (await h.db.query<{ kind: string; severity: string; lead_id: string | null; details: Record<string, unknown> }>(
    `SELECT kind, severity, lead_id, details FROM ghl_attention WHERE kind = $1 AND resolved_at IS NULL AND ($2::text IS NULL OR lead_id = $2)`,
    [kind, leadId ?? null],
  ));
/** Makes every waiting reconciliation due now (instead of the 30 s backoff), then drains. */
async function reconcileNow(runner = h.runner()): Promise<void> {
  await h.db.query(`UPDATE ghl_operations SET next_reconcile_at = now() WHERE state IN ('UNKNOWN', 'ACKNOWLEDGED')`);
  await h.drain(runner);
}

function expectedText(s: Setup, slot: GhlSlot, name = 'Pat Seller'): string {
  const digits = s.buyerPhone.slice(2);
  return [
    'NEW MARKETPLACE APPOINTMENT',
    '',
    'Customer: Jamie Buyer',
    `Phone: (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
    'Vehicle: 2021 Toyota Camry',
    `Appointment: ${displaySlot(Date.parse(slot.start), CHI)}`,
    'Source: Facebook Marketplace',
    `Account: ${name}`,
  ].join('\n');
}

// ---- the text ----

describe('the salesperson text format', () => {
  it('is the owner\'s format, line for line', () => {
    expect(
      buildSalespersonText({ customer: 'Jamie Buyer', phoneE164: '+15551234567', vehicle: '2021 Toyota Camry', appointment: 'Tuesday, December 8 at 2:00 PM CST', account: 'Pat Seller' }),
    ).toBe('NEW MARKETPLACE APPOINTMENT\n\nCustomer: Jamie Buyer\nPhone: (555) 123-4567\nVehicle: 2021 Toyota Camry\nAppointment: Tuesday, December 8 at 2:00 PM CST\nSource: Facebook Marketplace\nAccount: Pat Seller');
    // A number outside +1 stays in E.164; a missing phone or vehicle says so plainly.
    expect(buildSalespersonText({ customer: 'A', phoneE164: '+442071234567', vehicle: null, appointment: 'x', account: 'y' })).toContain('Phone: +442071234567\nVehicle: Not matched');
    expect(buildSalespersonText({ customer: 'A', phoneE164: null, vehicle: 'v', appointment: 'x', account: 'y' })).toContain('Phone: Not given');
  });
});

describe('dealership words on the GHL page', () => {
  it('names the text operation and the three new attention items without a raw code', () => {
    expect(OP_KIND_WORDS['SALESPERSON_NOTIFY']).toBe('Text the salesperson about a booked visit');
    expect(OP_CHECK_WORDS['SALESPERSON']).toMatch(/Dreidas Staff contact/);
    const kinds: AttentionKind[] = ['GHL_NOTIFY_NOT_CONFIGURED', 'GHL_NOTIFY_FAILED', 'GHL_LATE_CONFIRMATION_HELD'];
    for (const k of kinds) {
      expect(ATTENTION_WORDS[k]?.what, k).toBeTruthy();
      expect(ATTENTION_WORDS[k]!.what + ATTENTION_WORDS[k]!.check).not.toMatch(/[A-Z]{2,}_[A-Z]/);
    }
  });
});

describe('AC1: a verified booking sends exactly one text', () => {
  it('one SALESPERSON_NOTIFY with the exact text to a Dreidas Staff contact; SENT, then CONFIRMED when delivered', async () => {
    const s = await setup();
    const slot = await firstSlot(s);
    h.fake.messageStatusOnSend = 'sent';
    const r = await book(s, slot);
    expect(r).toMatchObject({ ok: true, status: 'BOOKED' });
    const appt = await apptOf(s.lead.leadId);
    const [op] = await notifyOps(appt.appointment_id);
    expect(op).toMatchObject({ subject_kind: 'STAFF', lead_id: null, link_id: s.link.link_id });

    await h.drain(h.runner());
    const texts = textsTo(s.salesPhone);
    expect(texts).toHaveLength(1);
    expect(texts[0]!['type']).toBe('SMS');
    expect(texts[0]!['body']).toBe(expectedText(s, slot));
    // The staff contact is tagged Dreidas Staff, never Dreidas Marketplace, and is not the buyer's contact.
    const staff = [...h.fake.location(ALPHA).contacts.values()].find((c) => c['phone'] === s.salesPhone)!;
    expect(staff['tags']).toEqual(['Dreidas Staff']);
    const row = await h.db.one<{ ghl_contact_id: string }>('SELECT ghl_contact_id FROM ghl_staff_contacts WHERE link_id = $1', [s.link.link_id]);
    expect(row?.ghl_contact_id).toBe(staff['id']);
    expect((await notifyOps(appt.appointment_id))[0]).toMatchObject({ state: 'ACKNOWLEDGED', external_id: texts[0]!['id'] });

    h.fake.setMessageStatus(ALPHA, String(texts[0]!['id']), 'delivered');
    await reconcileNow();
    const done = (await notifyOps(appt.appointment_id))[0]!;
    expect(done.state).toBe('CONFIRMED');
    // Neither the text nor any phone is stored in the operation.
    const stored = JSON.stringify([done.payload, done.result, done.details, done.failure_reason]);
    expect(stored).not.toContain(s.salesPhone.slice(2));
    expect(stored).not.toContain(s.buyerPhone.slice(2));
    expect(stored).not.toContain('NEW MARKETPLACE');
  });

  it('a replay of the booking, a second prepare and a restarted cloud send no second text', async () => {
    const s = await setup();
    const slot = await firstSlot(s);
    const requestId = `ab-replay-${++reqSeq}`;
    await book(s, slot, { requestId });
    await h.drain(h.runner());
    expect(textsTo(s.salesPhone)).toHaveLength(1);

    // The same request again answers from the stored appointment and prepares nothing.
    expect(await book(s, slot, { requestId })).toMatchObject({ ok: true, status: 'BOOKED' });
    // Calling the hook again for the same appointment returns the existing operation.
    const appt = await apptOf(s.lead.leadId);
    await h.db.tx((tx) => afterVerifiedBooking(tx, h.t.cloud, s.link, appt));
    // A restarted process (its own client, limiter and runner) finds nothing left to send.
    const fresh = h.freshCloud();
    await h.drain(new GhlRunner(fresh, { timing: h.runner().timing }));
    await reconcileNow();
    expect(await allNotifyOpsOf(s)).toHaveLength(1);
    expect(textsTo(s.salesPhone)).toHaveLength(1);
  });

  it('a send that times out is UNKNOWN and is never sent again by the runner', async () => {
    const s = await setup();
    const slot = await firstSlot(s);
    h.fake.inject({ kind: 'reset-after-apply' }, { endpoint: 'E-26', times: 1 });
    await book(s, slot);
    await h.drain(h.runner());
    const appt = await apptOf(s.lead.leadId);
    expect((await notifyOps(appt.appointment_id))[0]!.state).toBe('UNKNOWN');
    await reconcileNow();
    await reconcileNow();
    expect((await notifyOps(appt.appointment_id))[0]!.state).toBe('UNKNOWN');
    expect(h.fake.messagesOf(ALPHA).filter((m) => m['body'] === expectedText(s, slot))).toHaveLength(1);
    // Retry text refuses an UNKNOWN text (it may have been delivered).
    await expect(retrySalespersonText(h.t.cloud, h.t.admin, (await notifyOps(appt.appointment_id))[0]!.ghl_op_id)).rejects.toMatchObject({ status: 409 });
  });
});

describe('review B1: two salespeople with one notify phone, and an unexpected error while finding the contact', () => {
  it('two routes on one link sharing a phone each get exactly one text, to the same staff contact', async () => {
    const s1 = await setup();
    // A second salesperson (account) in the same dealership, on the same link, whose route has the same phone.
    const device = (await h.db.one<{ device_id: string }>('SELECT device_id FROM accounts WHERE account_id = $1', [s1.lead.accountId]))!;
    const second = await addTestAccount(h.t, { deviceId: device.device_id } as DevicePrincipal);
    const lead2 = await h.lead({ ...s1.d, accountId: second.account_id });
    await h.sync(lead2, { displayName: 'Jamie Buyer', phoneE164: h.phone() });
    await h.drain(h.runner());
    await putRoute(s1.link, second.account_id, s1.cal, { phone: s1.salesPhone, name: 'Sam Second' });
    const s2: Setup = { ...s1, lead: lead2 };

    const slot1 = await firstSlot(s1);
    expect(await book(s1, slot1)).toMatchObject({ ok: true, status: 'BOOKED' });
    await h.drain(h.runner());
    const r2 = await availability(h.t.cloud, staffActor(), { tenantId: s2.d.tenantId, dealershipId: s2.d.dealershipId, leadId: lead2.leadId });
    if (!r2.ok) throw new Error('availability failed');
    const slot2 = r2.slots.find((x) => x.start !== slot1.start && Date.parse(x.start) >= Date.parse(slot1.start))!;
    expect(await book(s2, slot2)).toMatchObject({ ok: true, status: 'BOOKED' });
    await h.drain(h.runner());

    const texts = textsTo(s1.salesPhone);
    expect(texts).toHaveLength(2);
    expect(texts.map((t) => String(t['body']).split('\n').at(-1)).sort()).toEqual(['Account: Pat Seller', 'Account: Sam Second']);
    expect(new Set(texts.map((t) => t['contactId'])).size).toBe(1);
    const rows = await h.db.query<{ account_id: string; ghl_contact_id: string }>('SELECT account_id, ghl_contact_id FROM ghl_staff_contacts WHERE link_id = $1', [s1.link.link_id]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.ghl_contact_id))).toEqual(new Set([texts[0]!['contactId']]));
    for (const s of [s1, s2]) {
      const ops = await allNotifyOpsOf(s);
      expect(ops.map((o) => o.state)).toEqual(['CONFIRMED']);
    }
    expect(await openAttention('GHL_NOTIFY_FAILED', s1.lead.leadId)).toEqual([]);
  });

  it('an unexpected error while finding the staff contact ends the text REJECTED with a critical item; it never loops', async () => {
    const s = await setup();
    const slot = await firstSlot(s);
    // GHL answers the phone search with a contact id our table refuses: recording it throws (not a GHL refusal).
    h.stub((e) => e === 'E-06', (e) => ({ kind: 'OK', endpoint: e, attempts: 1, status: 200, body: { contact: { id: 'not a ghl id!', tags: [] } }, rate: null }), 100);
    expect(await book(s, slot)).toMatchObject({ ok: true, status: 'BOOKED' });
    await h.drain(h.runner());
    const [op] = await allNotifyOpsOf(s);
    expect(op).toMatchObject({ state: 'REJECTED' });
    expect(op!.failure_reason).toMatch(/^NOTIFY_ERROR/);
    expect(textsTo(s.salesPhone)).toHaveLength(0);
    const items = await openAttention('GHL_NOTIFY_FAILED', s.lead.leadId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ severity: 'critical' });
    // The booking stands.
    expect((await apptOf(s.lead.leadId)).state).toBe('BOOKED');
  });
});

describe('review on PR #366: the text and the late confirmation are separate steps', () => {
  it('an error in the late confirmation does not undo the prepared text, and opens an item for the buyer', async () => {
    const s = await setup({ route: false });
    const slot = await firstSlot(s);
    expect(await book(s, slot)).toMatchObject({ ok: true, status: 'BOOKED' });
    const appt = await apptOf(s.lead.leadId);
    expect(await notifyOps(appt.appointment_id)).toHaveLength(0);
    await putRoute(s.link, s.lead.accountId, s.cal, { phone: s.salesPhone });
    // The late-confirmation step's first read fails; the text step before it succeeded.
    const failing = (tx: Db): Db =>
      ({
        kind: tx.kind,
        query: tx.query.bind(tx),
        exec: tx.exec.bind(tx),
        tx: tx.tx.bind(tx),
        close: tx.close.bind(tx),
        one: (sql: string, params?: unknown[]) => (sql.includes('FROM leads WHERE lead_id = $1 FOR UPDATE') ? Promise.reject(new Error('synthetic failure')) : tx.one(sql, params)),
      }) as Db;
    await h.db.tx((tx) => afterVerifiedBooking(failing(tx), h.t.cloud, s.link, appt));
    expect((await notifyOps(appt.appointment_id)).map((o) => o.state)).toEqual(['PREPARED']);
    expect(await openAttention('GHL_NOTIFY_FAILED', s.lead.leadId)).toEqual([]);
    const held = await openAttention('GHL_LATE_CONFIRMATION_HELD', s.lead.leadId);
    expect(held.map((i) => i.details['reason'])).toEqual(['AFTER_BOOKING_ERROR']);
    await h.drain(h.runner());
    expect(textsTo(s.salesPhone)).toHaveLength(1);
  });
});

describe('AC2: no text without a phone and consent; a failed text changes nothing else', () => {
  it('a missing consent or phone sends no text and opens GHL_NOTIFY_NOT_CONFIGURED', async () => {
    for (const route of [{ consent: false }, { phone: null, consent: false }] as const) {
      const s = await setup({ route });
      await book(s, await firstSlot(s));
      await h.drain(h.runner());
      expect(await allNotifyOpsOf(s)).toHaveLength(0);
      expect(await openAttention('GHL_NOTIFY_NOT_CONFIGURED', s.lead.leadId)).toHaveLength(1);
    }
    const none = await setup({ route: false });
    await book(none, await firstSlot(none));
    expect(await allNotifyOpsOf(none)).toHaveLength(0);
    expect((await openAttention('GHL_NOTIFY_NOT_CONFIGURED', none.lead.leadId))[0]!.details['reason']).toBe('NO_ROUTE');
  });

  it('a refused send and an undelivered text are FAILED with a critical attention item; the booking and opportunity are unchanged', async () => {
    const s = await setup();
    h.fake.inject({ kind: 'status-before-apply', status: 400, body: { message: 'The number is not valid' } }, { endpoint: 'E-26', times: 1 });
    await book(s, await firstSlot(s));
    await h.drain(h.runner());
    const appt = await apptOf(s.lead.leadId);
    const [op] = await notifyOps(appt.appointment_id);
    expect(op!.state).toBe('REJECTED');
    const items = (await openAttention('GHL_NOTIFY_FAILED')).filter((a) => a.details['appointment_id'] === appt.appointment_id);
    expect(items).toHaveLength(1);
    expect(items[0]!.severity).toBe('critical'); // critical: the health rollup alerts through the webhook
    expect((await apptOf(s.lead.leadId)).state).toBe('BOOKED');
    const opp = await h.db.one<{ last_written_stage_key: string | null }>('SELECT last_written_stage_key FROM ghl_opportunities WHERE link_id = $1', [s.link.link_id]);
    expect(opp?.last_written_stage_key).toBe('APPOINTMENT_BOOKED');

    const u = await setup();
    h.fake.messageStatusOnSend = 'undelivered';
    await book(u, await firstSlot(u));
    await h.drain(h.runner());
    const uAppt = await apptOf(u.lead.leadId);
    expect((await notifyOps(uAppt.appointment_id))[0]).toMatchObject({ state: 'REJECTED', failure_reason: 'SMS_UNDELIVERED' });
    expect((await openAttention('GHL_NOTIFY_FAILED')).filter((a) => a.details['appointment_id'] === uAppt.appointment_id)).toHaveLength(1);
    expect((await apptOf(u.lead.leadId)).state).toBe('BOOKED');
  });
});

describe('AC3: the gateway sends a message only to a recorded staff contact, only as SMS', () => {
  it('refuses a lead\'s contact, an unrecorded contact, a non-SMS type, a lead subject and a message that is not ours, before any I/O', async () => {
    const s = await setup();
    await book(s, await firstSlot(s));
    await h.drain(h.runner());
    const leadContact = (await h.db.one<{ ghl_contact_id: string }>('SELECT ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $1', [s.lead.leadId]))!.ghl_contact_id;
    const staffContact = (await h.db.one<{ ghl_contact_id: string }>('SELECT ghl_contact_id FROM ghl_staff_contacts WHERE link_id = $1', [s.link.link_id]))!.ghl_contact_id;
    const before = h.fake.requests.length;
    const send = (body: Record<string, unknown>, subject: 'staff' | 'testmarket' = 'staff') => callForLink(h.t.cloud, s.link, 'E-26', { body }, { write: { subject } });
    await expect(send({ type: 'SMS', contactId: leadContact, message: 'x' })).rejects.toMatchObject({ code: 'LEAD_CONTACT' });
    await expect(send({ type: 'SMS', contactId: 'ctcSomebodyElse', message: 'x' })).rejects.toMatchObject({ code: 'NOT_STAFF_CONTACT' });
    await expect(send({ type: 'Email', contactId: staffContact, message: 'x' })).rejects.toMatchObject({ code: 'NOT_SMS' });
    await expect(send({ type: 'SMS', contactId: staffContact, message: 'x' }, 'testmarket')).rejects.toMatchObject({ code: 'WRITE_NOT_ALLOWED' });
    await expect(callForLink(h.t.cloud, s.link, 'E-27', { path: { messageId: 'msgNotOurs1' } })).rejects.toBeInstanceOf(GhlRefusedError);
    // A staff write may only send the text or create the staff contact (no notes, tags or opportunities).
    await expect(callForLink(h.t.cloud, s.link, 'E-12', { path: { contactId: staffContact }, body: { body: 'x' } }, { write: { subject: 'staff' } })).rejects.toMatchObject({
      code: 'WRITE_NOT_ALLOWED',
    });
    expect(h.fake.requests.length).toBe(before);
  });
});

describe('AC4: the buyer confirmation after a late verification', () => {
  async function pausedUnknownBooking(s: Setup, how: 'hidden' | 'not-stored' = 'hidden') {
    const agreement = await h.message(s.lead, 'IN', 'Tomorrow at that time works', new Date(Date.now() - 60_000).toISOString());
    const slot = await firstSlot(s);
    if (how === 'hidden') h.fake.hideNewEvents = true;
    else h.fake.inject({ kind: 'status-before-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-22', times: 1 });
    const r = await book(s, slot, { agreementMessageId: agreement });
    expect(r).toMatchObject({ ok: false, error: { code: 'BOOKING_UNKNOWN' } });
    // The conversation runtime pauses the lead with the booking's code (conversation.ts: BOOKING_<code>).
    await pauseConversation(h.t.cloud, { tenantId: s.lead.tenantId, dealershipId: s.lead.dealershipId, leadId: s.lead.leadId, reason: 'BOOKING_BOOKING_UNKNOWN' });
    return { slot, agreement };
  }

  it('a booking GHL answered but we could not read back (ACKNOWLEDGED) offers only "check booking again"', async () => {
    const s = await setup();
    await pausedUnknownBooking(s, 'hidden');
    const appt = await apptOf(s.lead.leadId);
    const op = (await h.db.one<OpRow>(`SELECT * FROM ghl_operations WHERE appointment_id = $1 AND kind = 'APPOINTMENT_CREATE'`, [appt.appointment_id]))!;
    expect(op.state).toBe('ACKNOWLEDGED');
    const items = (await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId })).filter((i) => i.reason === 'BOOKING_UNKNOWN' && i.leadId === s.lead.leadId);
    expect(items.map((i) => i.actions)).toEqual([['check_booking']]);
  });

  it('UNKNOWN then BOOKED queues the confirmation once and the text once, and resumes the lead', async () => {
    const s = await setup();
    const { slot, agreement } = await pausedUnknownBooking(s);
    expect(await allNotifyOpsOf(s)).toHaveLength(0);
    h.fake.hideNewEvents = false;
    h.fake.hiddenEvents.clear();
    await reconcileNow();
    await reconcileNow();
    expect((await apptOf(s.lead.leadId)).state).toBe('BOOKED');
    const replies = await replyOpsOf(s.lead.leadId);
    expect(replies).toHaveLength(1);
    const ext = (await h.db.one<{ external_message_id: string }>('SELECT external_message_id FROM messages WHERE message_id = $1', [agreement]))!.external_message_id;
    expect(replies[0]!.payload.in_reply_to_external_message_id).toBe(ext);
    expect(replies[0]!.payload.text).toBe(lateConfirmationText(displaySlot(Date.parse(slot.start), CHI)));
    expect(textsTo(s.salesPhone)).toHaveLength(1);
    expect((await h.db.one<{ status: string }>('SELECT status FROM leads WHERE lead_id = $1', [s.lead.leadId]))!.status).not.toBe('NEEDS_REVIEW');
    expect(await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId })).toEqual([]);
  });

  it('a newer buyer message holds the confirmation and opens a needs-action item; the text still goes', async () => {
    const s = await setup();
    await pausedUnknownBooking(s);
    await h.message(s.lead, 'IN', 'Actually can we do later?', new Date().toISOString());
    h.fake.hideNewEvents = false;
    h.fake.hiddenEvents.clear();
    await reconcileNow();
    await reconcileNow();
    expect((await apptOf(s.lead.leadId)).state).toBe('BOOKED');
    expect(await replyOpsOf(s.lead.leadId)).toHaveLength(0);
    expect(await openAttention('GHL_LATE_CONFIRMATION_HELD', s.lead.leadId)).toHaveLength(1);
    expect(textsTo(s.salesPhone)).toHaveLength(1);
    const items = await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId });
    expect(items.map((i) => i.reason)).toContain('LATE_CONFIRMATION_HELD');
  });

  it('UNKNOWN then not booked queues nothing and shows on the needs-action list', async () => {
    const s = await setup();
    await pausedUnknownBooking(s, 'not-stored');
    await h.drain(h.runner());
    const appt = await apptOf(s.lead.leadId);
    expect(appt.state).toBe('UNKNOWN');
    const op = (await h.db.one<OpRow>(`SELECT * FROM ghl_operations WHERE appointment_id = $1 AND kind = 'APPOINTMENT_CREATE'`, [appt.appointment_id]))!;
    expect(op.state).toBe('UNKNOWN');
    // While it is UNKNOWN: "check booking again" and the resolve route's two answers act on that operation.
    const during = (await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId })).filter((i) => i.leadId === s.lead.leadId);
    expect(during.map((i) => [i.reason, i.actions]).sort()).toEqual([['BOOKING_PAUSED', ['resume']], ['BOOKING_UNKNOWN', ['check_booking', 'resolve_booking']]]);
    expect(during.find((i) => i.reason === 'BOOKING_UNKNOWN')).toMatchObject({ opId: op.ghl_op_id, linkId: s.link.link_id });
    await resolveUnknownOp(h.db, h.t.admin, s.link, op.ghl_op_id, 'abandon');
    await h.drain(h.runner());
    expect((await apptOf(s.lead.leadId)).state).toBe('FAILED');
    expect(await replyOpsOf(s.lead.leadId)).toHaveLength(0);
    expect(await allNotifyOpsOf(s)).toHaveLength(0);
    const items = await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId });
    const mine = items.filter((i) => i.leadId === s.lead.leadId);
    expect(mine.map((i) => i.reason).sort()).toEqual(['BOOKING_FAILED', 'BOOKING_PAUSED']);
    expect(mine[0]!.words.length).toBeGreaterThan(10);
    expect(mine[0]).toMatchObject({ leadLink: `/admin/leads/${s.lead.leadId}` });
  });
});

describe('AC5: resume and retry text', () => {
  it('resume clears the pause (the next inbox read drafts again without a new buyer message)', async () => {
    const s = await setup();
    await pauseConversation(h.t.cloud, { tenantId: s.lead.tenantId, dealershipId: s.lead.dealershipId, leadId: s.lead.leadId, reason: 'BOOKING_SLOT_NOT_AVAILABLE' });
    const before = await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId });
    expect(before.filter((i) => i.leadId === s.lead.leadId).map((i) => [i.reason, i.actions])).toEqual([['BOOKING_PAUSED', ['resume']]]);
    const r = await resumeFromNeedsAction(h.t.cloud, h.t.admin, s.lead.leadId);
    expect(r.status).toBe('NEW');
    expect(await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId })).toEqual([]);
    // A second resume is refused: there is no pause left.
    await expect(resumeFromNeedsAction(h.t.cloud, h.t.admin, s.lead.leadId)).rejects.toMatchObject({ status: 409 });
  });

  it('retry text re-sends a FAILED text once, never a delivered one', async () => {
    const s = await setup();
    h.fake.inject({ kind: 'status-before-apply', status: 400, body: { message: 'Carrier refused' } }, { endpoint: 'E-26', times: 1 });
    await book(s, await firstSlot(s));
    await h.drain(h.runner());
    const appt = await apptOf(s.lead.leadId);
    const [op] = await notifyOps(appt.appointment_id);
    expect(op!.state).toBe('REJECTED');
    const listed = (await listNeedsAction(h.t.cloud, h.t.admin, { dealershipId: s.d.dealershipId })).filter((i) => i.reason === 'TEXT_FAILED');
    expect(listed).toHaveLength(1);
    expect(listed[0]!.actions).toEqual(['retry_text']);
    await retrySalespersonText(h.t.cloud, h.t.admin, op!.ghl_op_id);
    await h.drain(h.runner());
    expect((await notifyOps(appt.appointment_id))[0]!.state).toBe('CONFIRMED');
    expect(textsTo(s.salesPhone)).toHaveLength(1);
    expect((await openAttention('GHL_NOTIFY_FAILED')).filter((a) => a.details['appointment_id'] === appt.appointment_id)).toHaveLength(0);
    await expect(retrySalespersonText(h.t.cloud, h.t.admin, op!.ghl_op_id)).rejects.toMatchObject({ status: 409 });
    // Another tenant's staff cannot retry it.
    const other = await h.tenant();
    await expect(retrySalespersonText(h.t.cloud, other.admin, op!.ghl_op_id)).rejects.toMatchObject({ status: 404 });
  });
});

describe('the sending link and the route read', () => {
  it('reads the route through one function and sends through the dealership\'s notify link when one is set', async () => {
    const s = await setup();
    expect(await salespersonRouteFor(h.db, { linkId: s.link.link_id, accountId: s.lead.accountId })).toMatchObject({ notify_phone_e164: s.salesPhone, salesperson_name: 'Pat Seller' });
    expect(await salespersonRouteFor(h.db, { linkId: s.link.link_id, accountId: 'acct_nobody' })).toBeNull();
    // A link of another tenant is refused as the notify link.
    const other = await h.tenant();
    const foreign = await h.dealer('Foreign', other.tenantId);
    // (On Bravo: the harness disables every other link of a location it links again.)
    const foreignLink = await h.link(foreign, { loc: BRAVO });
    await expect(setNotifyLink(h.t.cloud, h.t.admin, s.d.dealershipId, foreignLink.link_id)).rejects.toMatchObject({ status: 404 });
    // A production link cannot send (the sandbox wall): refused when it is set.
    const prod = await h.link(await h.dealer('Office (production)', s.d.tenantId), { loc: BRAVO, environment: 'production', writeMode: 'SYNTHETIC_ONLY' });
    await expect(setNotifyLink(h.t.cloud, h.t.admin, s.d.dealershipId, prod.link_id)).rejects.toMatchObject({ status: 409, code: 'LINK_CANNOT_SEND' });

    // With a notify link set (here another location of the same tenant, such as a Dreidas office), the text goes
    // through it: the staff contact and the message are on that location.
    const via = await h.link(await h.dealer('Office', s.d.tenantId), { loc: BRAVO });
    expect(await setNotifyLink(h.t.cloud, h.t.admin, s.d.dealershipId, via.link_id)).toMatchObject({ notify_link_id: via.link_id });
    const slot = await firstSlot(s);
    await book(s, slot);
    await h.drain(h.runner());
    const appt = await apptOf(s.lead.leadId);
    expect((await notifyOps(appt.appointment_id))[0]).toMatchObject({ link_id: via.link_id, state: 'CONFIRMED' });
    const staff = [...h.fake.location(BRAVO).contacts.values()].find((c) => c['phone'] === s.salesPhone)!;
    expect(h.fake.messagesOf(BRAVO).filter((m) => m['contactId'] === staff['id']).map((m) => m['body'])).toEqual([expectedText(s, slot)]);
    expect(textsTo(s.salesPhone)).toHaveLength(0); // nothing through the booking's own location
    expect(await setNotifyLink(h.t.cloud, h.t.admin, s.d.dealershipId, null)).toMatchObject({ notify_link_id: null });
  });
});

describe('#362 with #363: a real-buyer (pilot) lead books and is texted only through its salesperson route', () => {
  it('an enabled route with a phone and consent: the verified booking is assigned to its GHL user and sends exactly one text', async () => {
    const s = await setup({ pilot: true });
    const slot = await firstSlot(s);
    expect(await book(s, slot)).toMatchObject({ ok: true, status: 'BOOKED' });
    const appt = await apptOf(s.lead.leadId);
    expect(h.fake.location(ALPHA).events.get(appt.ghl_event_id!)).toMatchObject({ calendarId: s.cal, assignedUserId: 'usrPatSeller01' });
    expect(await notifyOps(appt.appointment_id)).toHaveLength(1);
    await h.drain(h.runner());
    await h.drain(h.runner());
    expect(textsTo(s.salesPhone)).toHaveLength(1);
    expect(await allNotifyOpsOf(s)).toHaveLength(1);
  });

  it('no route: booking is refused NOT_CONFIGURED; no appointment, no text operation and no text', async () => {
    const s = await setup({ pilot: true, route: false });
    const from = h.fake.requests.length;
    const textsBefore = h.fake.messagesOf(ALPHA).length;
    const a = await availability(h.t.cloud, staffActor(), { tenantId: s.d.tenantId, dealershipId: s.d.dealershipId, leadId: s.lead.leadId });
    expect(a).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'NO_SALESPERSON_ROUTE' } });
    const r = await book(s, { start: '2030-01-08T10:00:00-06:00' } as GhlSlot);
    expect(r).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED', reason: 'NO_SALESPERSON_ROUTE' } });
    await h.drain(h.runner());
    expect(await h.db.one('SELECT 1 FROM ghl_appointments WHERE lead_id = $1', [s.lead.leadId])).toBeUndefined();
    expect(await allNotifyOpsOf(s)).toHaveLength(0);
    expect(h.fake.requests.slice(from).filter((q) => q.endpoint === 'E-22' || q.endpoint === 'E-26')).toHaveLength(0);
    expect(h.fake.messagesOf(ALPHA)).toHaveLength(textsBefore);
  });
});
