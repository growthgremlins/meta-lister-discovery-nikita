// The booking order of the conversation runtime (#361): agree on a time, then the buyer's name and cell number, then
// the contact, the booking and its verification in that turn. A facebook_marketplace pilot lead (READY, Facebook posting
// on) with both D66 switches on (META_LISTER_GHL_PILOT_LEADS, META_LISTER_ASSISTANT_REAL_CUSTOMER_WRITES), against the
// fake GHL and the fake model. No test here creates the GHL contact before the booking path: the turns do.
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ASSISTANT_CONTRACT_VERSION } from '../src/cloud/assistant/contracts.js';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { openConversationPrincipal, type ConversationPrincipal } from '../src/cloud/assistant/principal.js';
import { createModelAdapter, type ModelAdapter } from '../src/cloud/assistant/runtime/adapters.js';
import { draftConversationReply, type ConversationRuntime } from '../src/cloud/assistant/runtime/conversation.js';
import { pauseConversation, resumeConversation } from '../src/cloud/assistant/runtime/pause.js';
import { requestLeadSync, type GhlSlot } from '../src/cloud/ghl/contracts.js';
import { setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { ALPHA, openCrmHarness, type CrmHarness, type Lead } from './tools/fake-ghl-crm.js';
import { startFakeModel, systemOf, type FakeModel } from './tools/fake-model.js';

const V = ASSISTANT_CONTRACT_VERSION;
const CHI = 'America/Chicago';
const KEY = 'sk-fake-361-KEY-0b7e5d2c9a14';

let h: CrmHarness;
let fake: FakeModel;
let runtime: ConversationRuntime;
let adapter: ModelAdapter;
let seq = 0;
const pilotAccounts: string[] = [];

const content = (): ConfigContent => ({
  instructions: 'Be friendly and short. Offer a visit.',
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
  exampleSets: [],
  replays: [],
});

beforeAll(async () => {
  h = await openCrmHarness();
  fake = await startFakeModel();
  const credentialDir = join(process.env['TEMP'] ?? tmpdir(), `bk361-cred-${process.pid}-${Date.now()}`);
  mkdirSync(credentialDir, { recursive: true });
  writeFileSync(join(credentialDir, 'model.key'), `${KEY}\n`);
  adapter = createModelAdapter({ api: 'anthropic', baseUrl: fake.baseUrl, credentialDir, allowLoopbackHttp: true });
  runtime = { adapter, runner: h.runner() };
  // D66: both cloud switches on, as main.ts sets them from the environment.
  h.t.cloud.ghl!.pilotLeads = true;
  h.t.cloud.ghl!.assistantRealWrites = true;
  const g = await createConfigDraft(h.t.cloud, h.t.admin, { dealershipId: null, content: content() });
  await activateConfigVersion(h.t.cloud, h.t.admin, g.version_id, { reviewNote: '#361 booking order test configuration.' });
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  await fake?.close();
  await h?.close();
});

// ---- helpers ----

const binding = (l: Lead) => ({ tenantId: l.tenantId, dealershipId: l.dealershipId, accountId: l.accountId, externalThreadId: l.threadId });
const turn = (l: Lead) => draftConversationReply(h.t.cloud, runtime, binding(l));
const answer = (o: Record<string, unknown>) => fake.answerJson({ intent: 'appointment_request', confidence: 0.8, ...o });
const lastSystem = () => systemOf(fake.requests.at(-1)!);
const at = (n: number) => `2026-11-13T10:${String(n).padStart(2, '0')}:00Z`;
const statusOf = async (l: Lead) => (await h.db.one<{ status: string }>('SELECT status FROM leads WHERE lead_id = $1', [l.leadId]))!.status;
const count = async (sql: string, l: Lead) => Number((await h.db.one<{ n: number }>(sql, [l.leadId]))!.n);
const appointments = (l: Lead) => count('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1', l);
const syncRows = (l: Lead) => count('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1', l);
const hold = (l: Lead) =>
  h.db.one<{ booking_hold_slot_start: string | null; booking_hold_message_id: string | null; booking_name_asks: number; booking_phone_asks: number }>(
    'SELECT booking_hold_slot_start, booking_hold_message_id, booking_name_asks, booking_phone_asks FROM leads WHERE lead_id = $1',
    [l.leadId],
  );
/** The fake GHL contacts with this phone (E.164). */
const contactsWith = (phone: string) => [...h.fake.location(ALPHA).contacts.values()].filter((c) => c['phone'] === phone);
/** "+15551000001" as the buyer would type it: "555-100-0001". */
const national = (e164: string) => `${e164.slice(2, 5)}-${e164.slice(5, 8)}-${e164.slice(8)}`;
/** "Tue Nov 24, 2:00 PM" as the buyer says it: "Tue at 2:00 PM". */
const saidAs = (s: GhlSlot) => {
  const m = /^(\w+)\b.*?(\d{1,2}:\d{2}\s?[AP]M)/i.exec(s.display);
  if (!m) throw new Error(`unexpected slot display ${s.display}`);
  return `${m[1]} at ${m[2]}`;
};

/**
 * A dealership with a bookable sandbox ALPHA link and one Facebook pilot lead, its account READY with posting on, and the
 * account's salesperson route (#362: a pilot lead is booked only on its account's route, with a GHL user) on the link's
 * calendar with the link's 60-minute slots.
 */
async function pilotLead(buyer = `Fb Buyer ${++seq}`): Promise<{ lead: Lead; cal: string }> {
  const d = await h.dealer();
  const link = await h.link(d, { loc: ALPHA });
  const cal = `cal361${String(++seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Booking order ${seq}` });
  await h.db.query('UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1', [
    link.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  pilotAccounts.push(d.facebookAccountId);
  await setFacebookPostingList(h.t.cloud, pilotAccounts);
  const lead = await h.lead(d, { platform: 'facebook_marketplace', buyer });
  await setSalespersonRoute(h.t.cloud, h.t.admin, link.link_id, lead.accountId, {
    salesperson_name: 'Pat Seller',
    calendar_id: cal,
    ghl_user_id: 'usrPatSeller01',
    appointment_minutes: 60,
    notify_phone_e164: null,
    notify_consent: false,
  });
  return { lead, cal };
}

async function open(l: Lead): Promise<ConversationPrincipal> {
  const r = await openConversationPrincipal(h.t.cloud, binding(l), { runner: h.runner(), realCustomerWrites: true });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.principal;
}

async function slotsOf(l: Lead): Promise<GhlSlot[]> {
  const a = await (await open(l)).availability({ contractVersion: V });
  if (!a.ok) throw new Error(JSON.stringify(a));
  expect(a.slots.length).toBeGreaterThan(3);
  return a.slots;
}

/** Steps 1 and 2: the question gets two times, the buyer agrees to the second. Returns the agreement message id. */
async function agreeOn(l: Lead, s1: GhlSlot, s2: GhlSlot): Promise<string> {
  await h.message(l, 'IN', 'Can I come see it this week?', at(1));
  const offer = `Sure! I have ${s1.display} or ${s2.display}. Which one works for you?`;
  answer({ reply: offer });
  expect(await turn(l)).toMatchObject({ kind: 'draft', text: offer });
  await h.message(l, 'OUT', offer, at(2));
  const yes = await h.message(l, 'IN', `${saidAs(s2)} works`, at(3));
  const ask = `Great, ${s2.display} it is. Can I get your full name and cell number so I can hold it for you?`;
  answer({ reply: ask, bookSlotStart: s2.start });
  const r = await turn(l);
  expect(r).toMatchObject({ kind: 'draft', text: ask });
  expect(r.kind === 'draft' && r.booked).toBeUndefined();
  await h.message(l, 'OUT', ask, at(4));
  return yes;
}

describe('agree on a time, then name and phone, then book and verify in that turn (#361)', () => {
  it('question -> 2 times; "Tue at 2:00 PM works" -> asks for name and cell, nothing written; name and phone -> one contact, one verified booking, the exact time', async () => {
    const { lead } = await pilotLead();
    const [s1, s2] = await slotsOf(lead);
    const writesBefore = h.fake.writes().length;
    const yes = await agreeOn(lead, s1!, s2!);

    // The agreement turn: nothing booked, nothing written to GHL, nothing paused; the agreed time is held.
    expect(h.fake.writes().length).toBe(writesBefore);
    expect(await appointments(lead)).toBe(0);
    expect(await syncRows(lead)).toBe(0);
    expect(await statusOf(lead)).not.toBe('NEEDS_REVIEW');
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: s2!.start, booking_hold_message_id: yes });
    // The prompt of that turn told the model to ask for the name and cell (no phone on file) and never to say booked.
    expect(lastSystem()).toContain('full name and cell number');
    // #482, owner 2026-12-12: AUTO gets the same words: only what is missing, briefly why, never asked again.
    expect(lastSystem()).toContain('ask for their full name and cell number (only what the buyer has not given yet), saying briefly that you need it to hold the time and set up the appointment.');
    expect(lastSystem()).toContain('Never ask again for a name or a cell number the buyer has already given in this conversation');

    // Name and phone in one message: the contact is made within the turn, the held time booked and verified.
    const phone = h.phone();
    const info = await h.message(lead, 'IN', `John Smith, ${national(phone)}`, at(5));
    expect(info).toBeTruthy();
    const confirm = `Thanks John, you're booked for ${s2!.display}. See you then!`;
    answer({ reply: confirm, bookSlotStart: s2!.start, buyerName: 'John Smith' });
    const r = await turn(lead);
    expect(r).toMatchObject({ kind: 'draft', text: confirm, booked: { slotStart: s2!.start } });
    expect(lastSystem()).toContain(s2!.display);

    const contacts = contactsWith(phone);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ firstName: 'John', lastName: 'Smith' });
    const row = await h.db.one<{ state: string; verified: boolean; approval_ref: string; request_id: string; appointment_id: string }>(
      'SELECT state, verified_at IS NOT NULL AS verified, approval_ref, request_id, appointment_id FROM ghl_appointments WHERE lead_id = $1',
      [lead.leadId],
    );
    expect(row).toMatchObject({ state: 'BOOKED', verified: true, approval_ref: `msg:${yes}`, request_id: `ai-book:${yes}` });
    expect(r.kind === 'draft' && r.booked?.appointmentId).toBe(row!.appointment_id);
    expect(await statusOf(lead)).not.toBe('NEEDS_REVIEW');
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: null, booking_hold_message_id: null });

    // Replaying the same buyer message makes no second contact or appointment.
    answer({ reply: confirm, bookSlotStart: s2!.start, buyerName: 'John Smith' });
    await turn(lead);
    expect(contactsWith(phone)).toHaveLength(1);
    expect(await appointments(lead)).toBe(1);
  });

  it('name and phone in two messages: the phone first is kept, the name asked for once, then the booking carries both', async () => {
    const { lead } = await pilotLead();
    const [s1, s2] = await slotsOf(lead);
    const yes = await agreeOn(lead, s1!, s2!);
    const writesBefore = h.fake.writes().length;

    const phone = h.phone();
    await h.message(lead, 'IN', `my cell is ${national(phone)}`, at(5));
    const askName = 'Thanks! And what is your full name?';
    answer({ reply: askName });
    expect(await turn(lead)).toMatchObject({ kind: 'draft', text: askName });
    expect(lastSystem()).toContain('ask for their full name');
    // Not booked yet and nothing sent to GHL: the contact waits for the name.
    expect(await appointments(lead)).toBe(0);
    expect(h.fake.writes().length).toBe(writesBefore);
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: s2!.start, booking_name_asks: 1 });
    await h.message(lead, 'OUT', askName, at(6));

    await h.message(lead, 'IN', 'Maria Lopez', at(7));
    const confirm = `Thanks Maria, you're booked for ${s2!.display}.`;
    answer({ reply: confirm, buyerName: 'Maria Lopez' });
    const r = await turn(lead);
    expect(r).toMatchObject({ kind: 'draft', text: confirm, booked: { slotStart: s2!.start } });
    expect(contactsWith(phone)).toHaveLength(1);
    expect(contactsWith(phone)[0]).toMatchObject({ firstName: 'Maria', lastName: 'Lopez' });
    expect((await h.db.one<{ approval_ref: string }>('SELECT approval_ref FROM ghl_appointments WHERE lead_id = $1', [lead.leadId]))!.approval_ref).toBe(`msg:${yes}`);
  });

  it('a name the buyer never wrote is not stored; after one more ask the Facebook display name of the thread is used', async () => {
    const { lead } = await pilotLead('Kim Facebook');
    const [s1, s2] = await slotsOf(lead);
    await agreeOn(lead, s1!, s2!);
    const phone = h.phone();
    await h.message(lead, 'IN', national(phone), at(5));
    // The model invents a name: it is not in a buyer message, so it is not taken; the name is asked for once.
    const askName = 'Thanks! What name should I put it under?';
    answer({ reply: askName, buyerName: 'Robert Invented' });
    expect(await turn(lead)).toMatchObject({ kind: 'draft', text: askName });
    expect(await appointments(lead)).toBe(0);
    await h.message(lead, 'OUT', askName, at(6));

    await h.message(lead, 'IN', 'just book it please', at(7));
    const confirm = `Done, you're booked for ${s2!.display}.`;
    answer({ reply: confirm });
    expect(await turn(lead)).toMatchObject({ kind: 'draft', text: confirm, booked: { slotStart: s2!.start } });
    expect(contactsWith(phone)).toHaveLength(1);
    expect(contactsWith(phone)[0]).toMatchObject({ firstName: 'Kim', lastName: 'Facebook' });
  });

  it('the phone and the agreement in one message book in that turn', async () => {
    const { lead } = await pilotLead('Pat Facebook');
    const [s1, s2] = await slotsOf(lead);
    await h.message(lead, 'IN', 'Can I come see it this week?', at(1));
    const offer = `Sure! I have ${s1!.display} or ${s2!.display}. Which one works for you?`;
    answer({ reply: offer });
    await turn(lead);
    await h.message(lead, 'OUT', offer, at(2));
    const phone = h.phone();
    const yes = await h.message(lead, 'IN', `${saidAs(s2!)} works, text me at ${national(phone)}`, at(3));
    const confirm = `Great, you're booked for ${s2!.display}. See you then!`;
    answer({ reply: confirm, bookSlotStart: s2!.start });
    const r = await turn(lead);
    expect(r).toMatchObject({ kind: 'draft', text: confirm, booked: { slotStart: s2!.start } });
    expect(contactsWith(phone)).toHaveLength(1);
    expect(contactsWith(phone)[0]).toMatchObject({ firstName: 'Pat', lastName: 'Facebook' });
    expect((await h.db.one<{ request_id: string }>('SELECT request_id FROM ghl_appointments WHERE lead_id = $1', [lead.leadId]))!.request_id).toBe(`ai-book:${yes}`);
  });

  it('the held time taken before the phone arrives: two new times, no booking, the hold cleared', async () => {
    const { lead, cal } = await pilotLead();
    const [s1, s2, s3] = await slotsOf(lead);
    await agreeOn(lead, s1!, s2!);
    // Staff fill the held time in GHL.
    h.fake.addStaffEvent(ALPHA, cal, Date.parse(s2!.start), Date.parse(s2!.end));
    const phone = h.phone();
    await h.message(lead, 'IN', `John Smith, ${national(phone)}`, at(5));
    const reoffer = `Sorry, that time was just taken. I have ${s1!.display} or ${s3!.display}. Which one works for you?`;
    answer({ reply: reoffer, buyerName: 'John Smith' });
    const r = await turn(lead);
    expect(r).toMatchObject({ kind: 'draft', text: reoffer });
    expect(r.kind === 'draft' && r.booked).toBeUndefined();
    expect(lastSystem()).toContain('no longer free');
    expect(lastSystem()).not.toContain(`bookSlotStart: ${s2!.start}`);
    expect(await appointments(lead)).toBe(0);
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: null });
    expect(await statusOf(lead)).not.toBe('NEEDS_REVIEW');
  });

  it('an invalid phone is asked for again once; a second invalid one pauses with a reason staff can read', async () => {
    const { lead } = await pilotLead();
    const [s1, s2] = await slotsOf(lead);
    await agreeOn(lead, s1!, s2!);
    await h.message(lead, 'IN', 'John Smith, 555-12345', at(5));
    const again = 'Sorry, that number looks short. Could you send your full cell number?';
    answer({ reply: again, buyerName: 'John Smith' });
    expect(await turn(lead)).toMatchObject({ kind: 'draft', text: again });
    expect(lastSystem()).toContain('not a valid cell number');
    expect(await appointments(lead)).toBe(0);
    expect(await syncRows(lead)).toBe(0);
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: s2!.start, booking_phone_asks: 1 });
    await h.message(lead, 'OUT', again, at(6));

    await h.message(lead, 'IN', 'it is 555-98765', at(7));
    answer({ reply: again, buyerName: 'John Smith' });
    expect(await turn(lead)).toEqual({ kind: 'paused', reason: 'BOOKING_PHONE_INVALID' });
    expect(await appointments(lead)).toBe(0);
  });

  it('a booking that ends UNKNOWN sends no confirmation: the conversation pauses with the booking reason', async () => {
    const { lead } = await pilotLead();
    const [s1, s2] = await slotsOf(lead);
    await agreeOn(lead, s1!, s2!);
    const phone = h.phone();
    await h.message(lead, 'IN', `John Smith, ${national(phone)}`, at(5));
    h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
    answer({ reply: `Thanks John, you're booked for ${s2!.display}.`, buyerName: 'John Smith' });
    expect(await turn(lead)).toEqual({ kind: 'paused', reason: 'BOOKING_BOOKING_UNKNOWN' });
    expect(await statusOf(lead)).toBe('NEEDS_REVIEW');
    // The contact was made (within the turn); the appointment is UNKNOWN, never confirmed to the buyer.
    expect(contactsWith(phone)).toHaveLength(1);
    expect((await h.db.one<{ state: string }>('SELECT state FROM ghl_appointments WHERE lead_id = $1', [lead.leadId]))!.state).toBe('UNKNOWN');
  });

  it('a booking settled BOOKED after UNKNOWN is not "no longer free" on resume: paused while UNKNOWN, then the hold clears and the exact time is confirmed', async () => {
    const { lead } = await pilotLead();
    const [s1, s2] = await slotsOf(lead);
    const yes = await agreeOn(lead, s1!, s2!);
    const phone = h.phone();
    await h.message(lead, 'IN', `John Smith, ${national(phone)}`, at(5));
    // GHL takes the event but the read-back cannot see it: the booking ends UNKNOWN and nothing is confirmed.
    h.fake.hideNewEvents = true;
    try {
      answer({ reply: `Thanks John, you're booked for ${s2!.display}.`, buyerName: 'John Smith' });
      expect(await turn(lead)).toEqual({ kind: 'paused', reason: 'BOOKING_BOOKING_UNKNOWN' });
      expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: s2!.start, booking_hold_message_id: yes });

      // Staff resume while it is still UNKNOWN: our own booking fills the held time, so it is not listed. The turn
      // pauses again as before; the buyer is never told the time is gone and the hold stays.
      await resumeConversation(h.t.cloud, h.t.admin, lead.leadId);
      await h.message(lead, 'IN', 'Are we still on?', at(6));
      const requestsBefore = fake.requests.length;
      answer({ reply: `Sorry, that time was just taken. I have ${s1!.display}.` });
      expect(await turn(lead)).toEqual({ kind: 'paused', reason: 'BOOKING_BOOKING_UNKNOWN' });
      expect(fake.requests.length).toBe(requestsBefore);
      expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: s2!.start, booking_hold_message_id: yes });
    } finally {
      h.fake.hideNewEvents = false;
      h.fake.hiddenEvents.clear();
    }

    // The runner settles the row as BOOKED (one event in GHL); staff resume; the buyer writes again.
    await h.drain(h.runner());
    const row = await h.db.one<{ state: string; verified: boolean; appointment_id: string }>(
      'SELECT state, verified_at IS NOT NULL AS verified, appointment_id FROM ghl_appointments WHERE lead_id = $1',
      [lead.leadId],
    );
    expect(row).toMatchObject({ state: 'BOOKED', verified: true });
    await resumeConversation(h.t.cloud, h.t.admin, lead.leadId);
    await h.message(lead, 'IN', 'Hello? Are we still on?', at(7));
    // The confirm rules still hold: a reply naming another time is refused, and the hold stays for the next try.
    answer({ reply: `Yes, you're booked for ${s1!.display}. See you then!` });
    expect(await turn(lead)).toEqual({ kind: 'paused', reason: 'WRONG_BOOKED_TIME' });
    expect(lastSystem()).not.toContain('no longer free');
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: s2!.start });

    await resumeConversation(h.t.cloud, h.t.admin, lead.leadId);
    const confirm = `Yes, you're all set for ${s2!.display}. See you then!`;
    answer({ reply: confirm });
    const r = await turn(lead);
    expect(lastSystem()).not.toContain('no longer free');
    expect(lastSystem()).toContain(s2!.display);
    expect(r).toMatchObject({ kind: 'draft', text: confirm, booked: { slotStart: s2!.start, appointmentId: row!.appointment_id } });
    expect(await hold(lead)).toMatchObject({ booking_hold_slot_start: null, booking_hold_message_id: null });
    expect(await appointments(lead)).toBe(1);
    expect(await statusOf(lead)).not.toBe('NEEDS_REVIEW');
  });

  it('a lead paused earlier only because the booking had no contact still takes a contact sync', async () => {
    const { lead } = await pilotLead();
    const msg = await h.message(lead, 'IN', 'call me', at(1));
    await pauseConversation(h.t.cloud, { tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId, reason: 'BOOKING_NEEDS_CONTACT_INFO' });
    const actor = { type: 'system' as const, id: `assistant:ai:conv:${lead.leadId}` };
    const ref = { contractVersion: 1 as const, tenantId: lead.tenantId, dealershipId: lead.dealershipId, leadId: lead.leadId, trigger: 'MANUAL' as const };
    const ok = await requestLeadSync(h.t.cloud, actor, { ...ref, requestId: `r361-${++seq}`, contact: { phoneE164: h.phone(), provenance: { kind: 'message', messageId: msg } } });
    expect(ok.status).toBe('QUEUED');
    // Any other pause still refuses it.
    const other = await pilotLead();
    const msg2 = await h.message(other.lead, 'IN', 'call me', at(1));
    await pauseConversation(h.t.cloud, { tenantId: other.lead.tenantId, dealershipId: other.lead.dealershipId, leadId: other.lead.leadId, reason: 'WRONG_PRICE' });
    const refused = await requestLeadSync(h.t.cloud, actor, {
      ...ref,
      leadId: other.lead.leadId,
      dealershipId: other.lead.dealershipId,
      requestId: `r361-${++seq}`,
      contact: { phoneE164: h.phone(), provenance: { kind: 'message', messageId: msg2 } },
    });
    expect(refused).toMatchObject({ status: 'FAILED', reason: 'LEAD_NEEDS_REVIEW' });
  });

  it('migration 0047 adds the hold columns to leads, empty by default', async () => {
    const applied = await h.db.one<{ id: string }>("SELECT id FROM schema_migrations WHERE id = '0047_lead_booking_hold'");
    expect(applied?.id).toBe('0047_lead_booking_hold');
    const { lead } = await pilotLead();
    expect(await hold(lead)).toEqual({ booking_hold_slot_start: null, booking_hold_message_id: null, booking_name_asks: 0, booking_phone_asks: 0 });
  });
});
