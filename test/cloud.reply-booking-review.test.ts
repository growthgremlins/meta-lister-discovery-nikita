// Book and send in REVIEW (issue #482, D98). SIMULATED, test database only: the fake GHL (test/tools/fake-ghl.ts) and an
// in-process fake model; no live GHL, Facebook or cloud call. The migration 0055 part first, then the workflow: a
// proposal writes nothing to GHL; Book and send validates the text and rechecks the thread and the calendar before any
// write, books once as the operator, reads the event again by its id, and only then queues one SEND_REPLY through the
// ordinary approval gate; every failure is BOOKING_FAILED with no send; a second press never books again.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { createModelAdapter } from '../src/cloud/assistant/runtime/adapters.js';
import { attachConversationRuntime } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { availability } from '../src/cloud/ghl/booking.js';
import { dealershipLink, type GhlSlot } from '../src/cloud/ghl/contracts.js';
import { resolveUnknownOp } from '../src/cloud/ghl/ledger.js';
import { setSalespersonRoute } from '../src/cloud/ghl/routes.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { healthReport } from '../src/cloud/services/health.js';
import { listAlerts } from '../src/cloud/services/alerts.js';
import { AUDIT_ACTION_WORDS, HEALTH_SIGNAL_WORDS } from '../src/cloud/dashboard/words.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob, requestReconcile } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { bookAndSendDraft, reasonWords, sendReplyDraft, setReplyMode, setReviewBooking } from '../src/cloud/services/reply-drafts.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestVehicle, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';
import { ALPHA, openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';
import { startFakeModel, systemOf, type FakeModel } from './tools/fake-model.js';

const CHI = 'America/Chicago';
const KEY = 'sk-fake-482-KEY-5c1d9e7a3b20';
const RUNTIME_ONLY = { META_LISTER_REPLY_PROVIDER: 'model' };
const SALESPERSON_PHONE = '+15125550148';

let h: CrmHarness;
let t: TestCloud;
let fake: FakeModel;
let seq = 0;

const content = (): ConfigContent => ({
  instructions: 'Be friendly and short. Offer a visit.',
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
  exampleSets: [],
  replays: [],
});

beforeAll(async () => {
  h = await openCrmHarness();
  t = h.t;
  fake = await startFakeModel();
  const credentialDir = join(process.env['TEMP'] ?? tmpdir(), `bk482-cred-${process.pid}-${Date.now()}`);
  mkdirSync(credentialDir, { recursive: true });
  writeFileSync(join(credentialDir, 'model.key'), `${KEY}\n`);
  const adapter = createModelAdapter({ api: 'anthropic', baseUrl: fake.baseUrl, credentialDir, allowLoopbackHttp: true });
  attachConversationRuntime(t.cloud, { adapter, runner: h.runner() });
  // D66: both cloud switches on, as main.ts sets them from the environment: the harshest case for "nothing is written".
  t.cloud.ghl!.pilotLeads = true;
  t.cloud.ghl!.assistantRealWrites = true;
  const g = await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content() });
  await activateConfigVersion(t.cloud, t.admin, g.version_id, { reviewNote: '#482 book and send test configuration.' });
});
afterEach(() => {
  h.fake.clearFaults();
  h.clearStubs();
  expect(h.txCalls).toEqual([]);
});
afterAll(async () => {
  attachConversationRuntime(t?.cloud, null);
  await fake?.close();
  await h?.close();
});

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return String((err as Error).message);
  }
  throw new Error('expected a refusal');
}
async function httpRefusal(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (err) {
    const e = err as { status?: number; code?: string };
    return { status: e.status ?? 0, code: e.code ?? String(err) };
  }
  throw new Error('expected a refusal');
}

// ---- the setup ----

interface Setup {
  device: DevicePrincipal;
  accountId: string;
  dealershipId: string;
  tenantId: string;
  owner: StaffPrincipal;
  externalId: string;
  cal: string;
  slots: GhlSlot[];
}

async function adminOf(tenantId: string, role: 'tenant_admin' | 'operator' = 'tenant_admin'): Promise<StaffPrincipal> {
  return principalForUser(await createStaffUser(t.cloud, { tenantId, email: `bk482-${++seq}@review.test`, role, password: 'bk482-pass-REVIEW-1' }));
}

/**
 * A READY Facebook pilot account (posting on, one live SIMULATED listing, unattended off) in REVIEW, its dealership on a
 * sandbox ALPHA link with a 60-minute calendar, and the account's salesperson route on it with a consented notify phone.
 */
async function reviewAccount(opts: { reviewBooking?: boolean } = {}): Promise<Setup> {
  const tenantId = t.tenantId;
  const owner = await adminOf(tenantId);
  const d = (await createDealership(t.cloud, tenantId, `Book Motors ${newId('x')}`, CHI))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Book Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `book.seller.${++seq}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  const accountId = account['account_id'] as string;
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), accountId]);
  t.cloud.config.pilotUnattended = true;
  const now = new Date();
  await setPilotPolicy(t.cloud, owner, accountId, { allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'], daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }], active_hours: '00:00-24:00', replies_per_hour: 10 });
  await setPilotUnattended(t.cloud, t.admin, accountId, { on: true, acceptanceRef: '#482 SIMULATED' }, now);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, owner, { accountId, vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(t.cloud, d, now)).queued).toHaveLength(1);
  const externalId = `fb_sim_bk_${++seq}`;
  const envelope = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, {
    attempt_no: envelope.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
  await setPilotUnattended(t.cloud, t.admin, accountId, { on: false, reason: 'supervised (test)' }, now);
  t.cloud.config.pilotUnattended = false;

  const link = await h.link({ dealershipId: d }, { loc: ALPHA });
  const cal = `cal482${String(++seq).padStart(3, '0')}`;
  h.fake.addCalendar(ALPHA, { id: cal, name: `Book and send ${seq}` });
  await h.db.query('UPDATE ghl_location_links SET calendar_id = $2, location_timezone = $3, details = details || $4::jsonb WHERE link_id = $1', [
    link.link_id,
    cal,
    CHI,
    JSON.stringify({ booking: { min_lead_minutes: 120, max_days_ahead: 7, slot_duration_min: 60 } }),
  ]);
  await setSalespersonRoute(t.cloud, t.admin, link.link_id, accountId, {
    salesperson_name: 'Pat Seller',
    calendar_id: cal,
    ghl_user_id: 'usrPatSeller01',
    appointment_minutes: 60,
    notify_phone_e164: SALESPERSON_PHONE,
    notify_consent: true,
  });
  await setReplyMode(t.cloud, owner, accountId, 'REVIEW');
  if (opts.reviewBooking !== false) await setReviewBooking(t.cloud, owner, accountId, true);
  const a = await availability(t.cloud, { type: 'staff', staff: t.admin }, { tenantId, dealershipId: d });
  if (!a.ok) throw new Error(JSON.stringify(a));
  expect(a.slots.length).toBeGreaterThan(3);
  return { device, accountId, dealershipId: d, tenantId, owner, externalId, cal, slots: a.slots };
}

// ---- the conversation ----

const T0 = Date.now() - 3 * 3_600_000;
type Msg = InboxThread['messages'][number];
const msg = (s: Setup, n: number, m: number, body: string, direction: 'IN' | 'OUT' = 'IN'): Msg => ({
  external_message_id: `fbm_${s.externalId}_${n}_${m}`,
  direction,
  body,
  sent_at: new Date(T0 + m * 60_000).toISOString(),
});
const thread = (s: Setup, n: number, messages: Msg[]): InboxThread => ({ external_thread_id: `fbt_${s.externalId}_${n}`, external_listing_id: s.externalId, buyer_handle: `Pat Buyer${n}`, messages });
const ingest = (s: Setup, ...threads: InboxThread[]) => ingestInbox(t.cloud, s.device, { account_id: s.accountId, threads }, { now: () => new Date(), env: RUNTIME_ONLY });
const answer = (o: Record<string, unknown>) => fake.answerJson({ intent: 'appointment_request', confidence: 0.8, ...o });
const newestDraft = async (s: Setup, n: number) =>
  (await h.db.one<Row>('SELECT * FROM reply_drafts WHERE account_id = $1 AND external_thread_id = $2 ORDER BY created_at DESC, draft_id DESC LIMIT 1', [s.accountId, `fbt_${s.externalId}_${n}`]))!;
const draftById = async (draftId: string) => (await h.db.one<Row>('SELECT * FROM reply_drafts WHERE draft_id = $1', [draftId]))!;
const leadOf = async (s: Setup, n: number) => (await h.db.one<Row>('SELECT * FROM leads WHERE account_id = $1 AND external_thread_id = $2', [s.accountId, `fbt_${s.externalId}_${n}`]))!;
const messageId = async (s: Setup, n: number, m: number) =>
  (await h.db.one<{ message_id: string }>('SELECT message_id FROM messages WHERE account_id = $1 AND external_message_id = $2', [s.accountId, `fbm_${s.externalId}_${n}_${m}`]))!.message_id;
const replies = (s: Setup) => h.db.query<Row>("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SEND_REPLY' ORDER BY created_at, job_id", [s.accountId]);
const appointments = (leadId: string) => h.db.query<Row>('SELECT * FROM ghl_appointments WHERE lead_id = $1 ORDER BY created_at', [leadId]);
const writes = () => h.fake.writes().length;
const creates = () => h.fake.writes({ endpoint: 'E-22' }).length;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** "+15551000001" as the buyer would type it: "555-100-0001". */
const national = (e164: string) => `${e164.slice(2, 5)}-${e164.slice(5, 8)}-${e164.slice(8)}`;
/** "Tue Nov 24, 2:00 PM" as the buyer says it: "Tue at 2:00 PM". */
const saidAs = (sl: GhlSlot) => {
  const m = /^(\w+)\b.*?(\d{1,2}:\d{2}\s?[AP]M)/i.exec(sl.display);
  if (!m) throw new Error(`unexpected slot display ${sl.display}`);
  return `${m[1]} at ${m[2]}`;
};
const offerOf = (s: Setup) => `Sure! I have ${s.slots[0]!.display} or ${s.slots[1]!.display}. Which one works for you?`;
const confirmOf = (sl: GhlSlot) => `Thanks John, you're booked for ${sl.display}. See you then!`;

/**
 * The buyer wrote his name and cell, was offered two times and agrees to the second: the draft is a booking proposal.
 * Returns the draft, the slot, the AI's text and the ids of the agreeing message and the phone's message.
 */
async function propose(s: Setup, n = 1): Promise<{ draft: Row; slot: GhlSlot; text: string; phone: string; agreeId: string; phoneMsgId: string; leadId: string }> {
  const slot = s.slots[1]!;
  const phone = h.phone();
  const text = confirmOf(slot);
  answer({ reply: text, bookSlotStart: slot.start, buyerName: 'John Smith' });
  await ingest(s, thread(s, n, [msg(s, n, 1, `Can I come see it this week? John Smith, ${national(phone)}`), msg(s, n, 2, offerOf(s), 'OUT'), msg(s, n, 3, `${saidAs(slot)} works`)]));
  const draft = await newestDraft(s, n);
  return { draft, slot, text, phone, agreeId: await messageId(s, n, 3), phoneMsgId: await messageId(s, n, 1), leadId: draft['lead_id'] as string };
}

const book = (s: Setup, draftId: string, text: string, staff: StaffPrincipal = s.owner, hooks?: Parameters<typeof bookAndSendDraft>[3]['hooks']) =>
  bookAndSendDraft(t.cloud, staff, { draftId, text }, { runner: h.runner(), ...(hooks ? { hooks } : {}) });

// ---- migration 0055 ----

describe('migration 0055: the review booking switch and the proposal columns', () => {
  it('is applied; accounts.review_booking is false by default', async () => {
    expect((await t.cloud.db.one<{ id: string }>("SELECT id FROM schema_migrations WHERE id = '0055_review_booking'"))?.id).toBe('0055_review_booking');
    const col = await t.cloud.db.one<{ column_default: string; is_nullable: string }>(
      "SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'accounts' AND column_name = 'review_booking'",
    );
    expect(col).toMatchObject({ column_default: 'false', is_nullable: 'NO' });
  });

  it('the constraints exist with the new states', async () => {
    const rows = await t.cloud.db.query<{ conname: string; def: string }>(
      "SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'reply_drafts'::regclass AND conname LIKE 'reply_drafts_%'",
    );
    const byName = new Map(rows.map((r) => [r.conname, r.def]));
    for (const st of ['BOOKING', 'BOOKED', 'BOOKING_FAILED', 'PENDING', 'SENT']) expect(byName.get('reply_drafts_state')).toContain(`'${st}'`);
    expect(byName.has('reply_drafts_proposal_complete')).toBe(true);
    expect(byName.has('reply_drafts_booking_needs_approval')).toBe(true);
    expect(byName.has('reply_drafts_booked_has_appointment')).toBe(true);
  });

  it('reply_drafts takes the booking states only with a proposal and an approval, and BOOKED only with a verified appointment', async () => {
    const s = await reviewAccount({ reviewBooking: false });
    answer({ reply: 'Hi! Yes, it is still here.' });
    await ingest(s, thread(s, 1, [msg(s, 1, 1, 'Is this still available?')]));
    const lead = await leadOf(s, 1);
    const insert = (state: string, extra: Record<string, unknown> = {}) => {
      const cols = ['draft_id', 'tenant_id', 'dealership_id', 'account_id', 'lead_id', 'external_thread_id', 'in_reply_to_external_message_id', 'state', ...Object.keys(extra)];
      const vals = [newId('rdr'), lead['tenant_id'], lead['dealership_id'], lead['account_id'], lead['lead_id'], lead['external_thread_id'], newId('m'), state, ...Object.values(extra)];
      return t.cloud.db.query(`INSERT INTO reply_drafts (${cols.join(', ')}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
    };
    expect(await refusal(insert('BOOKING'))).toMatch(/reply_drafts_booking_needs_approval/);
    expect(await refusal(insert('PENDING', { proposal_slot_start: '2026-11-24T14:00:00-06:00' }))).toMatch(/reply_drafts_proposal_complete/);
    const proposal = { proposal_slot_start: '2026-11-24T14:00:00-06:00', proposal_agreement_message_id: 'msg_x', approved_sha256: 'a'.repeat(64) };
    expect(await refusal(insert('BOOKED', proposal))).toMatch(/reply_drafts_booked_has_appointment/);
    await insert('BOOKING_FAILED', { ...proposal, reason_code: 'BOOKING_SLOT_TAKEN' });
  });
});

// ---- drafting ----

describe('drafting in REVIEW with the switch (#482: D-a, design call 1)', () => {
  it('switch off: exactly as on main, no calendar read and a draft that books is refused BOOKING_NOT_IN_REVIEW', async () => {
    const s = await reviewAccount({ reviewBooking: false });
    const reads = h.fake.calls('E-20').length;
    const before = writes();
    const slot = s.slots[1]!;
    answer({ reply: confirmOf(slot), bookSlotStart: slot.start, buyerName: 'John Smith' });
    await ingest(s, thread(s, 1, [msg(s, 1, 1, `Can I come see it? John Smith, ${national(h.phone())}`), msg(s, 1, 2, offerOf(s), 'OUT'), msg(s, 1, 3, `${saidAs(slot)} works`)]));
    expect(await newestDraft(s, 1)).toMatchObject({ state: 'FAILED', reason_code: 'BOOKING_NOT_IN_REVIEW', proposal_slot_start: null });
    expect(h.fake.calls('E-20').length).toBe(reads);
    expect(writes()).toBe(before);
    expect(systemOf(fake.requests.at(-1)!)).not.toContain(slot.display);
  });

  it('switch on: the draft offers real free times read from the calendar (a read, no write), as a plain reply', async () => {
    const s = await reviewAccount();
    const reads = h.fake.calls('E-20').length;
    const before = writes();
    answer({ reply: offerOf(s) });
    await ingest(s, thread(s, 1, [msg(s, 1, 1, 'Can I come see it this week?')]));
    expect(await newestDraft(s, 1)).toMatchObject({ state: 'PENDING', text: offerOf(s), proposal_slot_start: null, proposal_agreement_message_id: null });
    expect(h.fake.calls('E-20').length).toBeGreaterThan(reads);
    expect(systemOf(fake.requests.at(-1)!)).toContain(s.slots[0]!.display);
    expect(writes()).toBe(before);
  });

  it('the buyer agrees with a phone in the thread: a proposal with the slot and the agreement; nothing written to GHL, no contact, no hold', async () => {
    const s = await reviewAccount();
    const before = writes();
    const p = await propose(s);
    expect(p.draft).toMatchObject({
      state: 'PENDING',
      text: p.text,
      proposal_slot_start: p.slot.start,
      proposal_slot_display: p.slot.display,
      proposal_calendar_id: s.cal,
      proposal_agreement_message_id: p.agreeId,
      proposal_contact_message_id: p.phoneMsgId,
      proposal_buyer_name: 'John Smith',
      approved_sha256: null,
      appointment_id: null,
    });
    expect(writes()).toBe(before);
    expect(await appointments(p.leadId)).toHaveLength(0);
    expect(Number((await h.db.one<{ n: number }>('SELECT count(*)::int AS n FROM ghl_lead_sync WHERE lead_id = $1', [p.leadId]))!.n)).toBe(0);
    expect(await leadOf(s, 1)).toMatchObject({ booking_hold_slot_start: null, status: 'NEW' });
  });

  it('agreed without a phone: an ordinary reply that says the time and asks for name and cell; the number sent next makes the proposal', async () => {
    const s = await reviewAccount();
    const slot = s.slots[1]!;
    const before = writes();
    const ask = `Great, ${slot.display} it is. Can I get your full name and cell number so I can hold it for you?`;
    answer({ reply: ask, bookSlotStart: slot.start });
    const first = [msg(s, 1, 1, 'Can I come see it this week?'), msg(s, 1, 2, offerOf(s), 'OUT'), msg(s, 1, 3, `${saidAs(slot)} works`)];
    await ingest(s, thread(s, 1, first));
    expect(await newestDraft(s, 1)).toMatchObject({ state: 'PENDING', text: ask, proposal_slot_start: null });
    expect(await leadOf(s, 1)).toMatchObject({ booking_hold_slot_start: null });
    // Owner 2026-12-12: the draft turn was told what is on file and to ask only for what is missing, saying why, once.
    const system = systemOf(fake.requests.at(-1)!);
    expect(system).toContain('Buyer contact details: none on file');
    expect(system).toContain('ask for their full name and cell number (only what the buyer has not given yet), saying briefly that you need it to hold the time and set up the appointment.');
    expect(system).toContain('Never ask again for a name or a cell number the buyer has already given in this conversation');

    const phone = h.phone();
    answer({ reply: confirmOf(slot), bookSlotStart: slot.start, buyerName: 'John Smith' });
    await ingest(s, thread(s, 1, [...first, msg(s, 1, 4, ask, 'OUT'), msg(s, 1, 5, `John Smith ${national(phone)}`)]));
    const numberId = await messageId(s, 1, 5);
    expect(await newestDraft(s, 1)).toMatchObject({ state: 'PENDING', proposal_slot_start: slot.start, proposal_agreement_message_id: numberId, proposal_contact_message_id: numberId });
    expect(writes()).toBe(before);
  });

  it('no phone known: a reply written as booked is no proposal (refused as a booking claim); nothing is written', async () => {
    const s = await reviewAccount();
    const slot = s.slots[1]!;
    const before = writes();
    answer({ reply: confirmOf(slot), bookSlotStart: slot.start, buyerName: 'John Smith' });
    await ingest(s, thread(s, 1, [msg(s, 1, 1, 'Can I come see it this week? I am John Smith.'), msg(s, 1, 2, offerOf(s), 'OUT'), msg(s, 1, 3, `${saidAs(slot)} works`)]));
    expect(await newestDraft(s, 1)).toMatchObject({ state: 'FAILED', reason_code: 'BOOKING_CLAIM_WITHOUT_BOOKING', proposal_slot_start: null, proposal_agreement_message_id: null });
    expect(systemOf(fake.requests.at(-1)!)).toContain('Buyer contact details: none on file');
    expect(writes()).toBe(before);
    expect(await leadOf(s, 1)).toMatchObject({ booking_hold_slot_start: null });
  });

  it('a proposal whose text does not name the weekday, the date and the time is not shown as one', async () => {
    const s = await reviewAccount();
    const slot = s.slots[1]!;
    answer({ reply: `Thanks John, you're booked for ${saidAs(slot)}!`, bookSlotStart: slot.start, buyerName: 'John Smith' });
    await ingest(s, thread(s, 1, [msg(s, 1, 1, `Can I come? John Smith, ${national(h.phone())}`), msg(s, 1, 2, offerOf(s), 'OUT'), msg(s, 1, 3, `${saidAs(slot)} works`)]));
    const d = await newestDraft(s, 1);
    expect(d).toMatchObject({ state: 'FAILED', reason_code: 'PROPOSAL_TIME_NOT_NAMED', proposal_slot_start: null });
    expect(reasonWords(d['reason_code'])).toMatch(/day, date and time/);
  });
});

// ---- Book and send ----

describe('Book and send (#482 step 4 and requirements 1-5)', () => {
  it('books once as the operator, reads the event again, then sends once through the gate; the salesperson gets a text', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const createsBefore = creates();
    const reads = h.fake.calls('E-23').length;
    const r = await book(s, p.draft['draft_id'], p.text);
    expect(r).toMatchObject({ draft_id: p.draft['draft_id'], state: 'SENT', created: true });

    const [appt, ...more] = await appointments(p.leadId);
    expect(more).toHaveLength(0);
    expect(appt).toMatchObject({ state: 'BOOKED', approved_by: 'operator', approval_ref: `draft:${p.draft['draft_id']}`, request_id: p.draft['draft_id'], calendar_id: s.cal });
    expect(Date.parse(String(appt!['slot_start'] instanceof Date ? (appt!['slot_start'] as Date).toISOString() : appt!['slot_start']))).toBe(Date.parse(p.slot.start));
    expect(creates()).toBe(createsBefore + 1);
    // The independent read by event id (E-23) after the ledger's own.
    expect(h.fake.calls('E-23').length).toBeGreaterThanOrEqual(reads + 2);

    const d = await draftById(p.draft['draft_id']);
    expect(d).toMatchObject({ state: 'SENT', appointment_id: appt!['appointment_id'], approved_text: p.text, approved_sha256: sha256(p.text), decided_by: s.owner.userId, edited: false, job_id: r.state === 'SENT' ? r.job_id : null });
    expect(d['booking_verified_at']).not.toBeNull();
    const [job, ...others] = await replies(s);
    expect(others).toHaveLength(0);
    expect(job!['job_id']).toBe(d['job_id']);
    expect((job!['payload'] as Record<string, unknown>)['text']).toBe(p.text);
    // The reply was queued after the booking was verified.
    expect(new Date(job!['created_at'] as string).getTime()).toBeGreaterThanOrEqual(new Date(d['booking_verified_at'] as string).getTime());
    const approval = await h.db.one<Row>('SELECT * FROM pilot_approvals WHERE account_id = $1 AND kind = $2 AND used_job_id = $3', [s.accountId, 'SEND_REPLY', job!['job_id']]);
    expect(approval?.['approved_by_actor']).toBe(s.owner.userId);

    // Requirement 5: the salesperson text, once, for this appointment.
    const notify = await h.db.query<Row>("SELECT * FROM ghl_operations WHERE kind = 'SALESPERSON_NOTIFY' AND operation_key = $1", [`notify:${appt!['appointment_id']}`]);
    expect(notify).toHaveLength(1);
    // The contact was made from the buyer's own message, with the name.
    const contacts = [...h.fake.location(ALPHA).contacts.values()].filter((c) => c['phone'] === p.phone);
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ firstName: 'John', lastName: 'Smith' });

    // A later press returns the stored outcome: nothing booked or sent again.
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'SENT', job_id: job!['job_id'], created: false });
    expect(creates()).toBe(createsBefore + 1);
    expect(await replies(s)).toHaveLength(1);
  });

  it('a double click books once and sends once', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const createsBefore = creates();
    const both = await Promise.all([book(s, p.draft['draft_id'], p.text), book(s, p.draft['draft_id'], p.text)]);
    expect(both.some((r) => r.state === 'SENT')).toBe(true);
    expect(creates()).toBe(createsBefore + 1);
    expect(await appointments(p.leadId)).toHaveLength(1);
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'SENT', created: false });
    expect(await replies(s)).toHaveLength(1);
  });

  it('requirement 1: an edited text that names another time, or not the whole slot, is refused before any write', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const before = writes();
    const other = s.slots[0]!;
    for (const [text, code] of [
      [`Thanks John, you're booked for ${other.display}.`, 'BOOKING_TEXT_WRONG_BOOKED_TIME'],
      [`Thanks John, you're booked for ${p.slot.display}, or ${other.display} if you prefer.`, 'BOOKING_TEXT_WRONG_BOOKED_TIME'],
      [`Thanks John, see you ${saidAs(p.slot)}!`, 'BOOKING_TEXT_SLOT_NOT_NAMED'],
      [`Thanks John, you're booked for ${p.slot.display}. See you tomorrow!`, 'BOOKING_TEXT_WRONG_BOOKED_TIME'],
    ] as const) {
      expect(await httpRefusal(book(s, p.draft['draft_id'], text))).toEqual({ status: 409, code });
    }
    expect(writes()).toBe(before);
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'PENDING', approved_sha256: null, decided_by: null });
    expect(await replies(s)).toHaveLength(0);
  });

  it('requirement 2: a buyer message newer than the agreement makes the proposal STALE, with no write', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const before = writes();
    await h.db.query(
      `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'Actually, can we do Friday?', $7)`,
      [newId('msg'), s.tenantId, s.dealershipId, s.accountId, `fbt_${s.externalId}_1`, `fbm_${s.externalId}_1_9`, new Date().toISOString()],
    );
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'STALE' });
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'STALE', approved_sha256: null, appointment_id: null });
    expect(writes()).toBe(before);
    expect(await replies(s)).toHaveLength(0);
    expect(await httpRefusal(book(s, p.draft['draft_id'], p.text))).toEqual({ status: 409, code: 'DRAFT_NOT_WAITING' });
  });

  it('requirement 2: a slot no longer free is BOOKING_FAILED (slot taken) with no write and no reply', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    const before = writes();
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_SLOT_TAKEN' });
    const d = await draftById(p.draft['draft_id']);
    expect(d).toMatchObject({ state: 'BOOKING_FAILED', reason_code: 'BOOKING_SLOT_TAKEN', approved_sha256: sha256(p.text), appointment_id: null });
    expect(reasonWords(d['reason_code'])).toMatch(/no longer free/);
    expect(writes()).toBe(before);
    expect(await appointments(p.leadId)).toHaveLength(0);
    expect(await replies(s)).toHaveLength(0);
  });

  for (const [label, arm] of [
    ['GHL answers 500 to the create', () => h.fake.inject({ kind: 'status-before-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-22', times: 1 })],
    ['the create gets no answer (UNKNOWN)', () => h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }))],
  ] as const) {
    it(`${label}: BOOKING_FAILED, no reply; a second press books nothing new and still sends nothing`, async () => {
      const s = await reviewAccount();
      const p = await propose(s);
      arm();
      const r = await book(s, p.draft['draft_id'], p.text);
      expect(r).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_BOOKING_UNKNOWN' });
      expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'BOOKING_FAILED', reason_code: 'BOOKING_BOOKING_UNKNOWN' });
      expect(await replies(s)).toHaveLength(0);
      const createsAfter = creates();
      expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_BOOKING_UNKNOWN' });
      expect(creates()).toBe(createsAfter);
      expect(await appointments(p.leadId)).toHaveLength(1);
      expect(await replies(s)).toHaveLength(0);
    });
  }

  it('requirement 3: an event the independent read does not match (cancelled after the booking) sends nothing', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const r = await book(s, p.draft['draft_id'], p.text, s.owner, {
      afterBooked: async (appointmentId) => {
        const a = (await h.db.one<{ ghl_event_id: string }>('SELECT ghl_event_id FROM ghl_appointments WHERE appointment_id = $1', [appointmentId]))!;
        h.fake.setEventStatus(ALPHA, a.ghl_event_id, 'cancelled');
      },
    });
    expect(r).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_NOT_VERIFIED' });
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'BOOKING_FAILED', reason_code: 'BOOKING_NOT_VERIFIED', booking_verified_at: null });
    expect(await replies(s)).toHaveLength(0);
  });

  it('requirement 4: booked but the process stopped before the send: the draft stays BOOKED; the next press sends without booking again', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const err = await refusal(book(s, p.draft['draft_id'], p.text, s.owner, { beforeSend: async () => Promise.reject(new Error('process stopped')) }));
    expect(err).toBe('process stopped');
    const [appt] = await appointments(p.leadId);
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'BOOKED', appointment_id: appt!['appointment_id'] });
    expect(await replies(s)).toHaveLength(0);
    const createsBefore = creates();
    // The person's text this time is not used: the approved one is sent.
    expect(await book(s, p.draft['draft_id'], `Edited later, ${p.slot.display}`)).toMatchObject({ state: 'SENT', created: true });
    expect(creates()).toBe(createsBefore);
    expect(await appointments(p.leadId)).toHaveLength(1);
    const [job] = await replies(s);
    expect((job!['payload'] as Record<string, unknown>)['text']).toBe(p.text);
  });

  it('requirement 4: booked, then the send ends UNKNOWN: the appointment stays, a second press books nothing, the reply recovers by reconcile', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const r = await book(s, p.draft['draft_id'], p.text);
    expect(r.state).toBe('SENT');
    await h.db.query("UPDATE jobs SET state = 'CANCELLED' WHERE account_id = $1 AND kind = 'SYNC_INBOX' AND state = 'QUEUED'", [s.accountId]);
    const envelope = (await claimJob(t.cloud, s.device))!;
    expect(envelope.kind).toBe('SEND_REPLY');
    await beginSend(t.cloud, s.device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, s.device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
    const createsBefore = creates();
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'SENT', job_id: envelope.job_id, created: false });
    expect(creates()).toBe(createsBefore);
    expect(await appointments(p.leadId)).toMatchObject([{ state: 'BOOKED' }]);
    // The ordinary reconcile path (the definitely-absent re-queue is PR #483's).
    await requestReconcile(t.cloud, t.admin, envelope.job_id);
    const look = (await claimJob(t.cloud, s.device))!;
    expect(look.kind).not.toBe('SEND_REPLY');
    expect(await replies(s)).toHaveLength(1);
  });

  it('requirement 6: training keeps the AI proposal and text, the person final text, the change and the outcome', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const edited = `John, you're all set for ${p.slot.display}. Bring your license!`;
    expect((await book(s, p.draft['draft_id'], edited)).state).toBe('SENT');
    expect(await draftById(p.draft['draft_id'])).toMatchObject({
      state: 'SENT',
      text: p.text,
      approved_text: edited,
      approved_sha256: sha256(edited),
      edited: true,
      proposal_slot_start: p.slot.start,
      proposal_agreement_message_id: p.agreeId,
    });
    const [job] = await replies(s);
    expect((job!['payload'] as Record<string, unknown>)['text']).toBe(edited);
  });
});

// ---- the buyer writes again after Book and send ----

/** A proposal Book and send has not settled: an appointment may stand under its id, so nothing ever makes it STALE. */
const NOT_SETTLED = [
  [
    'unresolved (the create got no answer)',
    (s: Setup, p: { draft: Row; text: string }) => {
      h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
      return book(s, p.draft['draft_id'], p.text);
    },
    { state: 'BOOKING_FAILED', reason_code: 'BOOKING_BOOKING_UNKNOWN' },
  ],
  [
    'still booking (stopped after the create)',
    (s: Setup, p: { draft: Row; text: string }) => refusal(book(s, p.draft['draft_id'], p.text, s.owner, { afterBooked: async () => Promise.reject(new Error('process stopped')) })),
    { state: 'BOOKING' },
  ],
  [
    'booked (stopped before the send)',
    (s: Setup, p: { draft: Row; text: string }) => refusal(book(s, p.draft['draft_id'], p.text, s.owner, { beforeSend: async () => Promise.reject(new Error('process stopped')) })),
    { state: 'BOOKED' },
  ],
] as const;

describe('a newer buyer message after Book and send (#482: STALE, but never over a booking that may stand)', () => {
  /** The buyer's thread as before (name and cell, the offer, the agreement) plus a newer message 4. */
  const writesAgain = (s: Setup, p: { slot: GhlSlot; phone: string }, body: string) => {
    answer({ reply: 'Let me check what else is open for you.' });
    return ingest(
      s,
      thread(s, 1, [
        msg(s, 1, 1, `Can I come see it this week? John Smith, ${national(p.phone)}`),
        msg(s, 1, 2, offerOf(s), 'OUT'),
        msg(s, 1, 3, `${saidAs(p.slot)} works`),
        msg(s, 1, 4, body),
      ]),
    );
  };

  it('a proposal not booked for good (slot taken) becomes STALE at ingest; the hand-written Send is refused and nothing is written', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_SLOT_TAKEN' });
    const before = writes();
    await writesAgain(s, p, 'Is Friday open instead?');
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'STALE', appointment_id: null });
    expect(await httpRefusal(sendReplyDraft(t.cloud, s.owner, { draftId: p.draft['draft_id'], text: 'That time just went. Which other day suits you?' }))).toEqual({
      status: 409,
      code: 'DRAFT_NOT_WAITING',
    });
    expect(writes()).toBe(before);
    expect(await appointments(p.leadId)).toHaveLength(0);
    expect(await replies(s)).toHaveLength(0);
  });

  for (const [label, arrive, expected] of NOT_SETTLED) {
    it(`a proposal ${label} is not made STALE by a newer message: an appointment may stand under its id`, async () => {
      const s = await reviewAccount();
      const p = await propose(s);
      await arrive(s, p);
      const was = await draftById(p.draft['draft_id']);
      expect(was).toMatchObject(expected);
      await writesAgain(s, p, 'Thanks! Can I bring my wife?');
      const now = await draftById(p.draft['draft_id']);
      expect(now).toMatchObject({ ...expected, approved_sha256: sha256(p.text), appointment_id: was['appointment_id'] });
      expect(await replies(s)).toHaveLength(0);
    });
  }

  it('the hand-written Send of a not-booked proposal is refused STALE when a newer message is stored; nothing is sent', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_SLOT_TAKEN' });
    // Stored without the ingest's marking (a message that came in while the person was writing).
    await h.db.query(
      `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'Is Friday open instead?', $7)`,
      [newId('msg'), s.tenantId, s.dealershipId, s.accountId, `fbt_${s.externalId}_1`, `fbm_${s.externalId}_1_9`, new Date().toISOString()],
    );
    const before = writes();
    expect(await httpRefusal(sendReplyDraft(t.cloud, s.owner, { draftId: p.draft['draft_id'], text: 'That time just went. Which other day suits you?' }))).toEqual({
      status: 409,
      code: 'DRAFT_STALE',
    });
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'STALE', appointment_id: null });
    expect(writes()).toBe(before);
    expect(await replies(s)).toHaveLength(0);
  });

  // Review of #487, finding 1: a second press, or this press after a GHL hiccup, that finds the buyer's contact still
  // being created must not end the proposal for good. Otherwise the press that is creating it books right after, while
  // a newer message has made the draft STALE: an appointment would stand with no reply and nothing on the health page.
  it('the buyer\'s CRM contact is not there yet: the draft stays BOOKING, a newer message does not make it STALE, and the next press books once and sends once', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const id = p.draft['draft_id'] as string;
    const createsBefore = creates();
    h.fake.inject({ kind: 'status-before-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-09', times: 1 });
    expect(await book(s, id, p.text)).toMatchObject({ draft_id: id, state: 'BOOKING' });
    expect(await draftById(id)).toMatchObject({ state: 'BOOKING', approved_sha256: sha256(p.text), appointment_id: null });
    expect(creates()).toBe(createsBefore);
    expect(await replies(s)).toHaveLength(0);

    await writesAgain(s, p, 'Thanks! Can I bring my wife?');
    expect(await draftById(id)).toMatchObject({ state: 'BOOKING' });
    expect(await replies(s)).toHaveLength(0);

    // The 500 left the contact create UNKNOWN (GHL may have made it). The background runner's reconcile reads GHL, finds
    // no such contact and never sends it again on its own (spec 16.2): the create stays UNKNOWN and so does the draft.
    const contactOp = async () =>
      (await h.db.one(
        "SELECT ghl_op_id, state, failure_reason FROM ghl_operations WHERE kind = 'CONTACT_CREATE' AND subject_kind = 'LEAD' AND subject_ref = $1",
        [p.leadId],
      ))!;
    expect(await contactOp()).toMatchObject({ state: 'UNKNOWN', failure_reason: 'SERVER_ERROR' });
    await h.runner().runOne((await contactOp())['ghl_op_id'] as string);
    expect(await contactOp()).toMatchObject({ state: 'UNKNOWN' });
    expect(await book(s, id, p.text)).toMatchObject({ draft_id: id, state: 'BOOKING' });
    expect(creates()).toBe(createsBefore);
    expect(await replies(s)).toHaveLength(0);

    // A person answers the GHL operation ("not in GHL"): it is PREPARED again. The background runner makes the contact,
    // and the next press books once and sends the approved text once.
    const link = (await dealershipLink(h.db, { tenant_id: s.tenantId, dealership_id: s.dealershipId }))!;
    await resolveUnknownOp(h.db, t.admin, link, (await contactOp())['ghl_op_id'] as string, 'confirm_absent', 'checked in GHL: nothing there');
    expect(await contactOp()).toMatchObject({ state: 'PREPARED' });
    await h.drain(h.runner());
    expect(await contactOp()).toMatchObject({ state: 'CONFIRMED' });
    expect(await book(s, id, p.text)).toMatchObject({ draft_id: id, state: 'SENT', created: true });
    expect(creates()).toBe(createsBefore + 1);
    expect(await appointments(p.leadId)).toHaveLength(1);
    const [job, ...others] = await replies(s);
    expect(others).toHaveLength(0);
    expect((job!['payload'] as Record<string, unknown>)['text']).toBe(p.text);
  });
});

// ---- the health page ----

describe('health: Book and send needs a look (#482 design 7)', () => {
  const bookingSignals = async (s: Setup, staff: StaffPrincipal = s.owner) =>
    (await healthReport(t.cloud, staff)).dealerships.find((d) => d.dealership_id === s.dealershipId)?.signals.filter((g) => g.code === 'REPLY_BOOKING') ?? [];
  const age = (draftId: string, interval: string) => h.db.query(`UPDATE reply_drafts SET updated_at = now() - interval '${interval}' WHERE draft_id = $1`, [draftId]);

  it('has a title in dealership words', () => {
    expect(HEALTH_SIGNAL_WORDS['REPLY_BOOKING']).toBe('Book and send needs a look');
  });

  it('a visit not booked for good is a warning for 24 h; a waiting proposal is nothing; another dealership group never sees it', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    expect(await bookingSignals(s)).toEqual([]);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_SLOT_TAKEN' });
    const [g, ...more] = await bookingSignals(s);
    expect(more).toEqual([]);
    expect(g).toMatchObject({ severity: 'warning', code: 'REPLY_BOOKING', link: '/admin/replies', account_id: s.accountId });
    expect(g!.reason).toBe('1 visit was not booked in the last 24 h, so nothing was sent to that buyer. The Replies page says why.');
    const other = await h.tenant();
    expect(JSON.stringify(await healthReport(t.cloud, other.admin))).not.toContain(s.dealershipId);
    await age(p.draft['draft_id'], '25 hours');
    expect(await bookingSignals(s)).toEqual([]);
  });

  for (const [label, arrive] of [
    ['booked, the reply not sent', (s: Setup, p: { draft: Row; text: string }) => refusal(book(s, p.draft['draft_id'], p.text, s.owner, { beforeSend: async () => Promise.reject(new Error('process stopped')) }))],
    ['still booking', (s: Setup, p: { draft: Row; text: string }) => refusal(book(s, p.draft['draft_id'], p.text, s.owner, { afterBooked: async () => Promise.reject(new Error('process stopped')) }))],
    [
      'a booking still being checked',
      (s: Setup, p: { draft: Row; text: string }) => {
        h.stub((e) => e === 'E-22', (e) => ({ kind: 'AMBIGUOUS', endpoint: e, attempts: 1, status: null, code: 'RESPONSE_TIMEOUT' }));
        return book(s, p.draft['draft_id'], p.text);
      },
    ],
  ] as const) {
    it(`${label}: nothing for 10 minutes, then critical`, async () => {
      const s = await reviewAccount();
      const p = await propose(s);
      await arrive(s, p);
      expect(await bookingSignals(s)).toEqual([]);
      await age(p.draft['draft_id'], '11 minutes');
      const [g, ...more] = await bookingSignals(s);
      expect(more).toEqual([]);
      expect(g).toMatchObject({ severity: 'critical', code: 'REPLY_BOOKING', link: '/admin/replies', account_id: s.accountId });
      expect(g!.reason).toBe(
        '1 reply with Book and send has not finished for over 10 min: a visit may be booked with no reply to the buyer yet. Open it on the Replies page and press Check again or Send the reply; it never books twice.',
      );
    });
  }

  it('a critical one is alerted with its own sentence, not the generic one', async () => {
    const d = (await createDealership(t.cloud, t.tenantId, `Alert Motors ${newId('x')}`, CHI))['dealership_id'] as string;
    await h.db.query("INSERT INTO alert_state (alert_id, tenant_id, dealership_id, signal_code, subject_id, since) VALUES ($1, $2, $3, 'REPLY_BOOKING', '', now())", [
      newId('alr'),
      t.tenantId,
      d,
    ]);
    const { alerts } = await listAlerts(t.cloud, t.admin);
    expect(alerts.find((a) => a.dealership_id === d)).toMatchObject({
      code: 'REPLY_BOOKING',
      reason: 'A Book and send at this dealership has not finished: a visit may be booked with no reply to the buyer yet.',
    });
  });

  it('booked over 10 minutes ago, then sent by the next press: nothing left to report', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    await refusal(book(s, p.draft['draft_id'], p.text, s.owner, { beforeSend: async () => Promise.reject(new Error('process stopped')) }));
    await age(p.draft['draft_id'], '11 minutes');
    expect(await bookingSignals(s)).toHaveLength(1);
    expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'SENT' });
    expect(await bookingSignals(s)).toEqual([]);
  });
});

// ---- the audit words ----

describe('audit words (#482, D53: no codes on screen)', () => {
  it('every audit action Book and send and its switch write has plain words', async () => {
    const s = await reviewAccount({ reviewBooking: false });
    await setReviewBooking(t.cloud, s.owner, s.accountId, true);
    const ok = await propose(s);
    expect(await book(s, ok.draft['draft_id'], ok.text)).toMatchObject({ state: 'SENT' });
    // Another salesperson's buyer: GHL answers 500 to the create, after the approval.
    const s2 = await reviewAccount();
    const failed = await propose(s2);
    h.fake.inject({ kind: 'status-before-apply', status: 500, body: { message: 'Internal' } }, { endpoint: 'E-22', times: 1 });
    expect(await book(s2, failed.draft['draft_id'], failed.text)).toMatchObject({ state: 'BOOKING_FAILED' });
    const written = await h.db.query<{ action: string }>(
      "SELECT DISTINCT action FROM audit_events WHERE target = ANY($1::text[]) AND action LIKE '%BOOKING%' ORDER BY action",
      [[s.accountId, ok.draft['draft_id'], failed.draft['draft_id']]],
    );
    expect(written.map((r) => r.action)).toEqual(['ACCOUNT_REVIEW_BOOKING_SET', 'REPLY_BOOKING_APPROVED', 'REPLY_BOOKING_FAILED', 'REPLY_BOOKING_VERIFIED']);
    for (const { action } of written) {
      const words = AUDIT_ACTION_WORDS[action];
      expect(words, action).toBeTruthy();
      expect(words, action).not.toMatch(/\b[A-Z]+_[A-Z_]+\b/);
    }
  });
});

// ---- boundaries ----

describe('who and where (#482 step 6, tenant isolation, #441)', () => {
  it('another tenant is a 404, an operator a 403; nothing is written', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const before = writes();
    const other = await h.tenant();
    expect(await httpRefusal(book(s, p.draft['draft_id'], p.text, other.admin))).toMatchObject({ status: 404 });
    expect(await httpRefusal(book(s, p.draft['draft_id'], p.text, await adminOf(s.tenantId, 'operator')))).toEqual({ status: 403, code: 'ADMIN_ONLY' });
    expect(await httpRefusal(setReviewBooking(t.cloud, other.admin, s.accountId, false))).toMatchObject({ status: 404 });
    expect(writes()).toBe(before);
    expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'PENDING', approved_sha256: null });
  });

  it('only a lead tied to one of our listings (#441): an unlinked lead is refused before any write', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    const before = writes();
    await h.db.query('UPDATE leads SET listing_id = NULL WHERE lead_id = $1', [p.leadId]);
    expect(await httpRefusal(book(s, p.draft['draft_id'], p.text))).toEqual({ status: 409, code: 'LEAD_NOT_LINKED' });
    expect(writes()).toBe(before);
  });

  it('the switch turned off refuses Book and send; it is audited and admin-only', async () => {
    const s = await reviewAccount();
    const p = await propose(s);
    expect(await setReviewBooking(t.cloud, s.owner, s.accountId, false)).toMatchObject({ account_id: s.accountId, review_booking: false, previous: true });
    expect(await httpRefusal(book(s, p.draft['draft_id'], p.text))).toEqual({ status: 409, code: 'REVIEW_BOOKING_OFF' });
    expect(await httpRefusal(setReviewBooking(t.cloud, await adminOf(s.tenantId, 'operator'), s.accountId, true))).toEqual({ status: 403, code: 'ADMIN_ONLY' });
    const audits = await h.db.query<Row>("SELECT data FROM audit_events WHERE action = 'ACCOUNT_REVIEW_BOOKING_SET' AND target = $1 ORDER BY at", [s.accountId]);
    expect(audits.map((a) => (a['data'] as Record<string, unknown>)['to'])).toEqual([true, false]);
  });

  for (const mode of ['AUTO', 'OFF'] as const) {
    it(`leaving REVIEW for ${mode} marks a waiting proposal STALE; Book and send is refused and nothing is written`, async () => {
      const s = await reviewAccount();
      const p = await propose(s);
      const before = writes();
      await setReplyMode(t.cloud, s.owner, s.accountId, mode);
      expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'STALE' });
      expect(await httpRefusal(book(s, p.draft['draft_id'], p.text))).toMatchObject({ status: 409 });
      expect(writes()).toBe(before);
      expect(await replies(s)).toHaveLength(0);
    });
  }

  // #482 design 6: a proposal not booked for good (nothingBooked) waits like a draft, so it goes STALE the same way.
  for (const [label, leave] of [
    ['leaving REVIEW for AUTO', (s: Setup) => setReplyMode(t.cloud, s.owner, s.accountId, 'AUTO')],
    ['leaving REVIEW for OFF', (s: Setup) => setReplyMode(t.cloud, s.owner, s.accountId, 'OFF')],
    ['turning the Book and send switch off', (s: Setup) => setReviewBooking(t.cloud, s.owner, s.accountId, false)],
  ] as const) {
    it(`${label} marks a proposal not booked for good (slot taken) STALE; nothing is written or sent`, async () => {
      const s = await reviewAccount();
      const p = await propose(s);
      h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
      expect(await book(s, p.draft['draft_id'], p.text)).toMatchObject({ state: 'BOOKING_FAILED', reason: 'BOOKING_SLOT_TAKEN' });
      const before = writes();
      await leave(s);
      expect(await draftById(p.draft['draft_id'])).toMatchObject({ state: 'STALE', appointment_id: null });
      expect(await httpRefusal(sendReplyDraft(t.cloud, s.owner, { draftId: p.draft['draft_id'], text: 'That time just went. Which other day suits you?' }))).toMatchObject({
        status: 409,
      });
      expect(await httpRefusal(book(s, p.draft['draft_id'], p.text))).toMatchObject({ status: 409 });
      expect(writes()).toBe(before);
      expect(await appointments(p.leadId)).toHaveLength(0);
      expect(await replies(s)).toHaveLength(0);
    });
  }

  for (const [label, arrive, expected] of NOT_SETTLED) {
    it(`a proposal ${label} is never made STALE by the switch turned off or by leaving REVIEW`, async () => {
      const s = await reviewAccount();
      const p = await propose(s);
      await arrive(s, p);
      const was = await draftById(p.draft['draft_id']);
      expect(was).toMatchObject(expected);
      const kept = { ...expected, approved_sha256: sha256(p.text), appointment_id: was['appointment_id'] };
      await setReviewBooking(t.cloud, s.owner, s.accountId, false);
      expect(await draftById(p.draft['draft_id'])).toMatchObject(kept);
      await setReplyMode(t.cloud, s.owner, s.accountId, 'AUTO');
      expect(await draftById(p.draft['draft_id'])).toMatchObject(kept);
      await setReplyMode(t.cloud, s.owner, s.accountId, 'REVIEW');
      await setReplyMode(t.cloud, s.owner, s.accountId, 'OFF');
      expect(await draftById(p.draft['draft_id'])).toMatchObject(kept);
      expect(await replies(s)).toHaveLength(0);
    });
  }
});

// ---- The Replies page (#482 item 1): the proposal card, Book and send, and the outcomes, in dealership words ----

describe('Replies page: Book and send (#482)', () => {
  let server: CloudServer;
  const PAGE_PASSWORD = 'bk482-page-PASS-1';
  beforeAll(async () => {
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  });
  afterAll(async () => {
    await server?.close();
  });

  async function signedIn(tenantId: string, role: 'tenant_admin' | 'operator' = 'tenant_admin'): Promise<CookieClient> {
    const email = `bk482-page${++seq}@review.test`;
    await createStaffUser(t.cloud, { tenantId, email, role, password: PAGE_PASSWORD });
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    expect((await client.postForm('/admin/login', { email, password: PAGE_PASSWORD, csrf, next: '' })).status).toBe(303);
    return client;
  }
  const html = async (c: CookieClient, path = '/admin/replies') => (await c.request(path)).text();
  async function press(c: CookieClient, path: string, fields: Record<string, string> = {}) {
    const csrf = /name="csrf" value="([^"]+)"/.exec(await html(c))![1]!;
    const res = await c.postForm(path, { csrf, ...fields });
    return { status: res.status, location: res.headers.get('location') ?? '', body: await res.text() };
  }
  function cardIn(body: string, draftId: string): string {
    const start = body.indexOf(`data-draft="${draftId}"`);
    expect(start, `card ${draftId}`).toBeGreaterThan(-1);
    return body.slice(start, body.indexOf('</article>', start));
  }
  const noCodes = (text: string) => expect(text).not.toMatch(/\b(BOOKING_[A-Z_]+|BOOK_AND_SEND_ONLY|REVIEW_BOOKING_OFF|WRONG_BOOKED_TIME|SLOT_NOT_NAMED)\b/);

  it('shows the proposal as "Book <slot> for <name> and send this reply" with the editable reply, Book and send and Skip', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    const admin = await signedIn(s.tenantId);
    const card = cardIn(await html(admin), p.draft['draft_id']);
    expect(card).toContain(`Book ${p.slot.display} for John and send this reply`);
    expect(card).toMatch(/<textarea[^>]*name="text"[^>]*required>/);
    expect(card).not.toMatch(/<textarea[^>]*readonly/);
    expect(card).toContain('>Book and send</button>');
    expect(card).toContain('>Skip</button>');
    expect(card).toContain(`/admin/replies/${p.draft['draft_id']}/book-and-send`);
    noCodes(card);
    const operator = await signedIn(s.tenantId, 'operator');
    const seen = cardIn(await html(operator), p.draft['draft_id']);
    expect(seen).toMatch(/<textarea[^>]*readonly/);
    expect(seen).not.toContain('>Book and send</button>');
  });

  it('Book and send books once and sends once; the reply shows the booked visit under Approved today', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    const admin = await signedIn(s.tenantId);
    const r = await press(admin, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text });
    expect(r.status).toBe(303);
    expect(r.location).toBe('/admin/replies?done=booked');
    expect((await draftById(p.draft['draft_id']))['state']).toBe('SENT');
    expect(await appointments(p.leadId)).toHaveLength(1);
    expect(await replies(s)).toHaveLength(1);
    const body = await html(admin, r.location);
    expect(body).toContain('Visit booked and checked on the calendar.');
    expect(body).toContain(`Visit booked: ${p.slot.display}`);
    // A second press of the same form books nothing more and sends nothing more.
    const again = await press(admin, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text });
    expect(again.location).toBe('/admin/replies?done=already');
    expect(await appointments(p.leadId)).toHaveLength(1);
    expect(await replies(s)).toHaveLength(1);
  });

  it('a refusal (another time in the reply) shows plain words and writes nothing', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    const admin = await signedIn(s.tenantId);
    const r = await press(admin, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: `${p.text} Or Friday at 9 AM works too.` });
    expect(r.body).toContain('The reply names another day or time than the visit.');
    noCodes(r.body);
    expect((await draftById(p.draft['draft_id']))['state']).toBe('PENDING');
    expect(await appointments(p.leadId)).toHaveLength(0);
    expect(await replies(s)).toHaveLength(0);
  });

  it('slot taken: Not booked with the reason; the existing Draft again, a hand-written Send and Skip are offered', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    const admin = await signedIn(s.tenantId);
    const r = await press(admin, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text });
    expect(r.location).toBe('/admin/replies?done=notbooked');
    const card = cardIn(await html(admin, r.location), p.draft['draft_id']);
    expect(card).toContain(`Not booked: ${p.slot.display} for John`);
    expect(card).toContain(reasonWords('BOOKING_SLOT_TAKEN'));
    expect(card).toContain(`/admin/replies/${p.draft['draft_id']}/send`);
    expect(card).toContain('>Draft again</button>');
    expect(card).toContain('>Skip</button>');
    expect(card).not.toContain('>Book and send</button>');
    noCodes(card);
    // The hand-written reply goes through the ordinary Send, with nothing booked.
    const sent = await press(admin, `/admin/replies/${p.draft['draft_id']}/send`, { text: 'That time just went. Which other day suits you?' });
    expect(sent.status).toBe(303);
    expect((await draftById(p.draft['draft_id']))['state']).toBe('SENT');
    expect(await appointments(p.leadId)).toHaveLength(0);
    expect(await replies(s)).toHaveLength(1);
  });

  it('slot taken, the buyer writes again while a person writes: the hand-written Send says so in plain words and sends nothing', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    const admin = await signedIn(s.tenantId);
    await press(admin, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text });
    await h.db.query(
      `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'IN', 'Is Friday open instead?', $7)`,
      [newId('msg'), s.tenantId, s.dealershipId, s.accountId, `fbt_${s.externalId}_1`, `fbm_${s.externalId}_1_9`, new Date().toISOString()],
    );
    const r = await press(admin, `/admin/replies/${p.draft['draft_id']}/send`, { text: 'That time just went. Which other day suits you?' });
    expect(r.status).toBe(409);
    expect(r.body).toContain('The buyer wrote again, so your reply was not sent.');
    expect(r.body).not.toContain('DRAFT_STALE');
    noCodes(r.body);
    expect((await draftById(p.draft['draft_id']))['state']).toBe('STALE');
    expect(await replies(s)).toHaveLength(0);
  });

  it('slot taken, then Draft again: an ordinary draft again, no longer a proposal', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    h.fake.addStaffEvent(ALPHA, s.cal, Date.parse(p.slot.start), Date.parse(p.slot.end));
    const admin = await signedIn(s.tenantId);
    await press(admin, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text });
    answer({ reply: 'Sorry, that time just went. Would Saturday morning suit you instead?' });
    // The page drafts with the process environment, as the cloud does: the model provider on for this press only.
    const before = process.env['META_LISTER_REPLY_PROVIDER'];
    process.env['META_LISTER_REPLY_PROVIDER'] = RUNTIME_ONLY.META_LISTER_REPLY_PROVIDER;
    const r = await press(admin, `/admin/replies/${p.draft['draft_id']}/draft-again`).finally(() => {
      if (before === undefined) delete process.env['META_LISTER_REPLY_PROVIDER'];
      else process.env['META_LISTER_REPLY_PROVIDER'] = before;
    });
    expect(r.status, /class="problem"[^>]*>([^<]*)/.exec(r.body)?.[1] ?? r.body.slice(-800)).toBe(303);
    const d = await draftById(p.draft['draft_id']);
    expect(d['proposal_slot_start']).toBeNull();
    expect(d['approved_sha256']).toBeNull();
    expect(d['state'], String(d['reason_code'])).toBe('PENDING');
    expect(d['text']).toContain('Saturday morning');
  });

  describe('the Accounts page switch (#482, owner decision D-c: per account, off by default, admins only)', () => {
    const switchPath = (accountId: string) => `/admin/accounts/${accountId}/review-booking`;
    const reviewBookingOf = async (accountId: string) => (await h.db.one<Row>('SELECT review_booking FROM accounts WHERE account_id = $1', [accountId]))!['review_booking'];
    const switchButton = (accountId: string, state: 'On' | 'Off') => new RegExp(`<button[^>]*data-review-booking="${accountId}"[^>]*>Book and send: ${state}</button>`);
    const switchAudits = (accountId: string) =>
      h.db.query<Row>("SELECT data FROM audit_events WHERE action = 'ACCOUNT_REVIEW_BOOKING_SET' AND target = $1 ORDER BY at", [accountId]);

    it('a REVIEW account shows it off with the words; an admin switches it on and off (audited); anything else is a 400', async () => {
      const s = await reviewAccount({ reviewBooking: false });
      const admin = await signedIn(s.tenantId);
      const page = await html(admin, '/admin/accounts');
      expect(page).toContain(`action="${switchPath(s.accountId)}"`);
      expect(page).toMatch(switchButton(s.accountId, 'Off'));
      expect(page).toContain(
        "When on, a person&#39;s Book and send books the visit on the dealership&#39;s GHL calendar, and the reply goes out only after the booking is checked.",
      );
      const on = await press(admin, switchPath(s.accountId), { enabled: 'on' });
      expect(on.status).toBe(303);
      expect(on.location).toBe('/admin/accounts');
      expect(await reviewBookingOf(s.accountId)).toBe(true);
      expect(await html(admin, '/admin/accounts')).toMatch(switchButton(s.accountId, 'On'));
      const off = await press(admin, switchPath(s.accountId), { enabled: 'off' });
      expect(off.status).toBe(303);
      expect(await reviewBookingOf(s.accountId)).toBe(false);
      expect((await press(admin, switchPath(s.accountId), { enabled: 'yes' })).status).toBe(400);
      expect(await reviewBookingOf(s.accountId)).toBe(false);
      expect((await switchAudits(s.accountId)).map((a) => (a['data'] as Record<string, unknown>)['to'])).toEqual([true, false]);
    });

    it('an operator sees no switch and gets 403; another dealership group gets 404; nothing changes', async () => {
      const s = await reviewAccount({ reviewBooking: false });
      const operator = await signedIn(s.tenantId, 'operator');
      const seen = await html(operator, '/admin/accounts');
      expect(seen).not.toContain(switchPath(s.accountId));
      expect(seen).not.toMatch(switchButton(s.accountId, 'Off'));
      expect((await press(operator, switchPath(s.accountId), { enabled: 'on' })).status).toBe(403);
      const other = await h.tenant();
      const stranger = await signedIn(other.tenantId);
      expect(await html(stranger, '/admin/accounts')).not.toContain(switchPath(s.accountId));
      expect((await press(stranger, switchPath(s.accountId), { enabled: 'on' })).status).toBe(404);
      expect(await reviewBookingOf(s.accountId)).toBe(false);
      expect(await switchAudits(s.accountId)).toHaveLength(0);
    });

    for (const mode of ['AUTO', 'OFF'] as const) {
      it(`is not shown for an account whose replies are ${mode}`, async () => {
        const s = await reviewAccount({ reviewBooking: false });
        await setReplyMode(t.cloud, s.owner, s.accountId, mode);
        const page = await html(await signedIn(s.tenantId), '/admin/accounts');
        expect(page).toContain(`/admin/accounts/${s.accountId}/reply-mode`);
        expect(page).not.toContain(switchPath(s.accountId));
        expect(page).not.toContain(`data-review-booking="${s.accountId}"`);
      });
    }
  });

  it('an operator gets 403 and another tenant 404 on Book and send; nothing is written', async () => {
    const s = await reviewAccount({ reviewBooking: true });
    const p = await propose(s);
    const operator = await signedIn(s.tenantId, 'operator');
    expect((await press(operator, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text })).status).toBe(403);
    const other = await h.tenant();
    const stranger = await signedIn(other.tenantId);
    expect((await press(stranger, `/admin/replies/${p.draft['draft_id']}/book-and-send`, { text: p.text })).status).toBe(404);
    expect((await draftById(p.draft['draft_id']))['state']).toBe('PENDING');
    expect(await appointments(p.leadId)).toHaveLength(0);
  });
});
