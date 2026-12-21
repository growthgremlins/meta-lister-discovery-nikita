// AI reply copy (#388): the assistant says a car is "still available", the way the GM (the GM) writes, never "in stock".
// Since 2026-12-09 (D93) it also writes shorter and stops offering two times in every reply (rule 6). The other booking
// rules (5, 7 and 8) are pinned here byte for byte: a copy change must not move them.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setDealershipFields } from '../src/cloud/assistant/dealership-fields.js';
import { activateConfigVersion, createConfigDraft } from '../src/cloud/assistant/config/index.js';
import { createModelAdapter } from '../src/cloud/assistant/runtime/adapters.js';
import { draftConversationReply, offerIn, type ConversationRuntime } from '../src/cloud/assistant/runtime/conversation.js';
import { visitTimes } from '../src/cloud/assistant/runtime/visit-times.js';
import { openCrmHarness, type CrmHarness } from './tools/fake-ghl-crm.js';
import { startFakeModel, type FakeModel } from './tools/fake-model.js';
import type { AssistantVehicle } from '../src/cloud/assistant/contracts.js';
import type { EffectiveConfig } from '../src/cloud/assistant/config/index.js';
import { agreesTo, buildSystemPrompt, checkDraft, firstFailure, resolveInstructions, type Grounding } from '../src/cloud/assistant/runtime/index.js';
import type { GhlSlot } from '../src/cloud/ghl/contracts.js';

const vehicle: AssistantVehicle = {
  vehicleId: 'veh_copy',
  title: '2027 Toyota Camry SE',
  year: 2027,
  make: 'Toyota',
  model: 'Camry',
  trim: 'SE',
  vin: '4T1DAACK0TU000388',
  stockNumber: 'T388',
  priceCents: 3_199_500,
  mileage: null,
  status: 'IN_STOCK',
  listingUrl: null,
};
const slots = [
  { slotId: 's1', start: '2026-12-09T10:00:00-06:00', end: '2026-12-09T11:00:00-06:00', display: 'Wed Dec 9, 10:00 AM' },
  { slotId: 's2', start: '2026-12-09T13:00:00-06:00', end: '2026-12-09T14:00:00-06:00', display: 'Wed Dec 9, 1:00 PM' },
] as GhlSlot[];
const grounding = (over: Partial<Grounding> = {}): Grounding => ({
  vehicle, timezone: 'America/Chicago', hours: 'Mon-Sat 9am to 7pm', slots, contact: { hasPhone: false, hasEmail: false }, ...over,
});
const config = {
  tenantId: 'ten_1',
  dealershipId: 'dlr_1',
  global: { versionId: 'acv_1', versionNumber: 1, contentSha256: 'x'.repeat(64), source: 'MANUAL' },
  override: null,
  instructions: 'Be friendly and short.',
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000 },
  exampleSets: [],
  replays: [],
  contentSha256: 'y'.repeat(64),
} as EffectiveConfig;

const factsOf = (system: string) => system.slice(system.indexOf('Verified facts'), system.indexOf('Dealership hours:'));
const rulesOf = (system: string) => system.slice(system.indexOf('Rules:'), system.indexOf('Answer with one JSON object'));
const ruleLines = (system: string) => rulesOf(system).split('\n').filter((l) => /^\d+\. /.test(l));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('the assistant says "still available", never "in stock" (#388)', () => {
  it('the verified facts call a car that is not sold "still available"', () => {
    const facts = factsOf(buildSystemPrompt(config, grounding()));
    expect(facts).toContain('Status: still available');
    expect(facts).not.toMatch(/in stock/i);
  });

  it('a sold car keeps its status line', () => {
    const facts = factsOf(buildSystemPrompt(config, grounding({ vehicle: { ...vehicle, status: 'SOLD' } })));
    expect(facts).toContain('Status: SOLD (no longer available)');
  });

  it('a rule tells the model to open with "Yes, it is still available." and never to write "in stock"', () => {
    const rule = ruleLines(buildSystemPrompt(config, grounding())).find((l) => l.includes('Yes, it is still available.'));
    expect(rule).toBeDefined();
    expect(rule).toMatch(/asks whether the vehicle is available/);
    expect(rule).toMatch(/start the reply with "Yes, it is still available\."/);
    expect(rule).toMatch(/Never write "in stock"/);
  });

  it('the same rule keeps the buyer\'s language: without it the real model answered a Spanish buyer in English', () => {
    const rule = ruleLines(buildSystemPrompt(config, grounding())).find((l) => l.includes('Yes, it is still available.'));
    expect(rule).toMatch(/Always write in the language of the buyer's latest message, this sentence included\.$/);
  });

  it('rules 12 and 13 come after rule 11, so rules 1 to 11 keep their numbers', () => {
    const lines = ruleLines(buildSystemPrompt(config, grounding()));
    expect(lines.map((l) => Number(l.split('.')[0]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(lines[11]).toContain('Yes, it is still available.');
  });

  it('booking rules 5, 7 and 8 are unchanged byte for byte', () => {
    const booking = ruleLines(buildSystemPrompt(config, grounding())).filter((l) => /^[578]\. /.test(l)).join('\n');
    // Pinned from #406: change it only in a booking-wording task with the owner's OK. Re-pinned for #482 (owner
    // 2026-12-12, D98: ask only for the name or cell number still missing, say briefly why, never ask again); was
    // 462a6814e30c2d347d459c686efe1401f4ad6dae839b9c558d29969830e4740d.
    expect(sha(booking)).toBe('3f6d390e0db247739e2966ab88895ca9e2c1ce7e278cfd7af86d44958791e4f4');
  });

  it('the checks let "Yes, it is still available." through for a car in stock and stop it for a sold one', () => {
    const ctx = { grounding: grounding(), instructions: 'Be friendly.', conversation: [{ from: 'buyer' as const, text: 'Hi, is this available?' }], booked: false, maxDraftChars: 600 };
    const reply = 'Yes, it is still available. Would Wednesday at 10:00 AM or 1:00 PM work to come see it?';
    expect(firstFailure(checkDraft(reply, ctx))).toBeNull();
    const sold = { ...ctx, grounding: grounding({ vehicle: { ...vehicle, status: 'SOLD' } }) };
    expect(firstFailure(checkDraft(reply, sold))?.name).toBe('SOLD_VEHICLE_AVAILABLE');
  });
});

describe('the assistant writes like the GM (D54, D93)', () => {
  const rule = (n: number) => ruleLines(buildSystemPrompt(config, grounding())).find((l) => l.startsWith(`${n}. `))!;

  it('rule 6 offers two times once, not in every reply, and none to a buyer who is not interested or complains', () => {
    expect(rule(6)).not.toMatch(/end every reply/);
    expect(rule(6)).toMatch(/offer two of the listed times/);
    expect(rule(6)).toMatch(/without listing them again/);
    expect(rule(6)).toMatch(/not interested.*offer no time/);
    // D65 still holds: the aim is a set time, never an open question.
    expect(rule(6)).toMatch(/Your aim is an agreed day and time/);
    expect(rule(6)).toMatch(/do not ask an open question/);
  });

  it('rule 6 stops once a time is agreed, and never asks about times that are no longer listed', () => {
    expect(rule(6)).toMatch(/Until the buyer has agreed to a time/);
    expect(rule(6)).toMatch(/offered are no longer listed above/);
    expect(rule(6)).toMatch(/offered are still listed above and the buyer only asked something else/);
    expect(rule(6)).toMatch(/Once the buyer has agreed to a time or has a booked visit, offer no time unless the buyer asks for another or the agreed-time line above tells you to offer other times/);
  });

  it('a listing that is not in our inventory gets no promise to check either', () => {
    const system = buildSystemPrompt(config, grounding({ vehicle: null, listed: { title: '2023 Cadillac Escalade', priceCents: 7_031_200 } }));
    expect(system).toMatch(/Do not state that it is available/);
    expect(system).not.toMatch(/will check/);
  });

  it('rule 1 promises nothing nobody does: no "I will check", send or call', () => {
    expect(rule(1)).not.toMatch(/say you will check/);
    expect(rule(1)).toMatch(/never promise to check, send something or call/);
  });

  it('an hour alone is matched to the times offered last, also after "Does one of those times work?"', () => {
    const offer = 'Can you come look Wednesday at 10:00 AM or 1:00 PM?';
    const pick = (buyer: string, previous: string, lastOffer?: string) => slots.filter((s) => agreesTo(buyer, previous, s, slots, lastOffer)).map((s) => s.slotId);
    const later = '$31,995. Does one of those times work?';
    expect(pick('1 works', later, offer)).toEqual(['s2']);
    expect(pick('1 works', later)).toEqual([]);
    expect(pick('Yes', later, offer)).toEqual([]);
    // A plain "ok" answers only the newest message, never an older single offer.
    expect(pick('ok', 'It has 42,115 miles.', 'Can you come Wednesday at 1:00 PM?')).toEqual([]);
  });

  it('the model is told which dates "today" and "tomorrow" are, in the dealership\'s time zone', () => {
    // 11:30 PM on Wednesday in Chicago is already Thursday in UTC.
    const at = (now: string) => buildSystemPrompt(config, grounding({ now: Date.parse(now) }));
    expect(at('2026-12-10T05:30:00Z')).toContain('Today is Wednesday, December 9. Tomorrow is Thursday, December 10.');
    expect(at('2026-12-31T18:00:00Z')).toContain('Today is Thursday, December 31. Tomorrow is Friday, January 1.');
    expect(buildSystemPrompt(config, grounding())).not.toContain('Today is');
  });

  it('"tomorrow" in a message from an earlier day is the day after that message', () => {
    // Written Wednesday 11:50 PM in Chicago, answered Thursday 8 AM.
    const system = buildSystemPrompt(config, grounding({ now: Date.parse('2026-12-10T14:00:00Z'), sentAt: '2026-12-10T05:50:00Z' }));
    expect(system).toContain('Today is Thursday, December 10.');
    expect(system).toContain('The buyer wrote the latest message on Wednesday, December 9: "today" in it means Wednesday, December 9 and "tomorrow" means Thursday, December 10.');
    expect(system).not.toContain('Friday, December 11');
    // Sent today, or a time that cannot be read: the plain line.
    for (const sentAt of ['2026-12-10T13:59:00Z', 'yesterday-ish']) expect(buildSystemPrompt(config, grounding({ now: Date.parse('2026-12-10T14:00:00Z'), sentAt }))).toContain('Tomorrow is Friday, December 11.');
  });

  it('the last offer is the newest message with a day and time, also when that time is gone by now', () => {
    const dealer = (text: string) => ({ from: 'dealer' as const, text });
    const older = dealer('Can you come Wednesday at 1:00 PM?');
    const offerOf = (thread: { from: 'dealer'; text: string }[]) => offerIn(thread, slots, 'Mon-Sat 9am to 7pm');
    expect(offerOf([older, dealer('It has 42,115 miles. Does one of those times work?')])).toBe(older.text);
    const gone = dealer('Can you come Friday at 1:00 PM?');
    expect(offerOf([older, gone, dealer('$31,995. Does that time work?')])).toBe(gone.text);
    expect(slots.filter((s) => agreesTo('1 works', '$31,995. Does that time work?', s, slots, gone.text))).toEqual([]);
    expect(offerOf([dealer('Hi.')])).toBeNull();
  });

  it.each([
    ['a Spanish offer', ['¿Le funciona el miércoles a las 10:00 AM o a la 1:00 PM?'], 'a la 1 está bien', 0],
    ['a Spanish offer whose time is gone, after an English one', ['Can you come Wednesday at 1:00 PM?', '¿Le funciona el viernes a la 1:00 PM?'], 'a la 1 está bien', 1],
    ['opening hours after the offer', ['Can you come Wednesday at 10:00 AM or 1:00 PM?', 'We are open Monday to Saturday, 9:00 AM to 7:00 PM. Does one of those times work?'], '1 works', 0],
    ['the weekday after the time', ['Would 10:00 AM or 1:00 PM on Wednesday work?'], '1 works', 0],
  ])('the last offer: %s', (_name, dealerTexts, buyer, offerAt) => {
    const offer = offerIn(dealerTexts.map((text) => ({ from: 'dealer' as const, text })), slots, 'Mon-Sat 9am to 7pm');
    expect(offer).toBe(dealerTexts[offerAt]);
    const picked = slots.filter((s) => agreesTo(buyer, dealerTexts.at(-1)!, s, slots, offer)).map((s) => s.display);
    expect(picked).toEqual(/viernes/.test(offer!) ? [] : [slots.find((s) => s.display.includes('1:00 PM'))!.display]);
  });

  it('the instructions on record fill in for a dealership and leave no placeholder', () => {
    const doc = readFileSync(new URL('../docs/specs/ASSISTANT_INSTRUCTIONS.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    const text = /```text\n([\s\S]*?)\n```/.exec(doc)![1]!;
    const filled = resolveInstructions(text, { dealership_name: 'Pilot Toyota', dealership_city: 'Fairview' });
    expect(filled.split('\n')).toHaveLength(text.split('\n').length);
    expect(filled).not.toMatch(/[{}]/);
    // Numbers in the instructions count as on file: an example "1:00 PM" or "$24,661" would let the model offer it.
    expect(filled).not.toMatch(/\d/);
    // D54: the two urgency lines stay, and an offer is never countered.
    expect(filled).toContain('We have a couple customers interested in this vehicle.');
    expect(filled).toContain("It won't be here long at this price.");
    expect(filled).toContain('Never counter with a number.');
  });
});

// #425, D95: the first real buyer (2026-12-10) wrote "Not sure yet. I will let you know" and was offered the same two
// times again. The owner's line for a buyer who is not sure yet, made true while sold cars stay up on Facebook.
const UNDECIDED_LINE = 'No worries. It is still available right now. If you have any questions, let me know.';
const UNDECIDED_SHORT = 'No worries. If you have any questions, let me know.';

describe('a buyer who is not sure yet gets no times (#425, D95)', () => {
  const rule = (n: number, g: Grounding = grounding()) => ruleLines(buildSystemPrompt(config, g)).find((l) => l.startsWith(`${n}. `))!;

  it('rule 13 gives the owner\'s line when the car is still available, and the line without it otherwise', () => {
    expect(rule(13)).toContain(`"${UNDECIDED_LINE}" when its status above is still available`);
    expect(rule(13)).toContain(`"${UNDECIDED_SHORT}" otherwise`);
  });

  it('rule 13 names the ways a buyer says it and asks for no time and no other question', () => {
    expect(rule(13)).toMatch(/not sure yet, will let you know, want to think about it or will get back to you/);
    expect(rule(13)).toMatch(/Offer no time and ask nothing more/);
  });

  it('rule 13 holds only until a time is agreed: "I will let you know if I am late" after one is no doubt', () => {
    expect(rule(13)).toMatch(/^13\. Until the buyer has agreed to a time,/);
  });

  it('a question in the same message is answered first, still with no time', () => {
    expect(rule(13)).toMatch(/When the message also asks something, answer that first and end with "If you have any questions, let me know\."/);
  });

  it('rule 13 keeps the buyer\'s language', () => {
    expect(rule(13)).toMatch(/in the language of the buyer's latest message/);
  });

  it('rule 6 lists the buyer who is not sure yet among those offered no time', () => {
    expect(rule(6)).toMatch(/When the buyer is not interested, already has one, is not sure yet \(rule 13\), tapped by accident, complains or only reports a problem, offer no time\./);
  });

  it('the checks let the line through for a car in stock and stop "still available" for a sold car or a listing not in inventory', () => {
    const ctx = (g: Grounding) => ({ grounding: g, instructions: 'Be friendly.', conversation: [{ from: 'buyer' as const, text: 'Not sure yet. I will let you know' }], booked: false, maxDraftChars: 600 });
    expect(firstFailure(checkDraft(UNDECIDED_LINE, ctx(grounding())))).toBeNull();
    const sold = grounding({ vehicle: { ...vehicle, status: 'SOLD' } });
    expect(firstFailure(checkDraft(UNDECIDED_LINE, ctx(sold)))?.name).toBe('SOLD_VEHICLE_AVAILABLE');
    expect(firstFailure(checkDraft(UNDECIDED_SHORT, ctx(sold)))).toBeNull();
    const listed = grounding({ vehicle: null, listed: { title: '2016 Toyota RAV4 LE', priceCents: 1_719_900 } });
    expect(firstFailure(checkDraft(UNDECIDED_LINE, ctx(listed)))?.name).toBe('UNVERIFIED_LISTING_CLAIM');
    expect(firstFailure(checkDraft(UNDECIDED_SHORT, ctx(listed)))).toBeNull();
  });

  it('the instructions on record (configuration version 2) carry the same line, with no times', () => {
    const doc = readFileSync(new URL('../docs/specs/ASSISTANT_INSTRUCTIONS.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    const text = /```text\n([\s\S]*?)\n```/.exec(doc)![1]!;
    const line = text.split('\n').find((l) => l.includes(UNDECIDED_LINE));
    expect(line).toMatch(/^- Not sure yet or will let you know: /);
    expect(line).toContain(`"${UNDECIDED_LINE}" when it is still available; "${UNDECIDED_SHORT}" when it is sold or not on file.`);
    expect(line).toMatch(/No invite and no times\./);
  });
});

// #482, owner 2026-12-12: "Ask naturally and only for information that is missing. Explain that it is needed to arrange
// the appointment. Do not repeatedly ask for details already provided."
describe('asking for the name and cell number (#482, owner 2026-12-12)', () => {
  const system = (over: Partial<Grounding> = {}) => buildSystemPrompt(config, grounding(over));
  const rule = (n: number, g: Grounding = grounding()) => ruleLines(buildSystemPrompt(config, g)).find((l) => l.startsWith(`${n}. `))!;
  const held = slots[1]!;

  it('rule 5, no phone on file: the full name and cell number, only what the buyer has not given yet, and briefly why', () => {
    expect(rule(5)).toContain(
      'When no phone is on file, nothing is booked yet: say the time back and ask for their full name and cell number (only what the buyer has not given yet), saying briefly that you need it to hold the time and set up the appointment.',
    );
  });

  it('rule 8: never asks again for a name or a cell number already given (a number that is not valid is asked for once more)', () => {
    expect(rule(8)).toContain('Once a time is agreed, ask for the full name and cell number as rule 5 and the agreed time above say.');
    expect(rule(8)).toMatch(/Never ask again for a name or a cell number the buyer has already given in this conversation, unless the agreed time above says the number is not valid\.$/);
  });

  it('the held time (AUTO): only what is missing, with the reason; once the cell number is in, the name only; an invalid number once more', () => {
    expect(system({ booking: { stage: 'need_contact', held, phoneInvalid: false } })).toContain(
      'Ask for their full name and cell number (only what they have not given yet), saying briefly that you need it to hold the time and set up the appointment. Do not say it is booked.',
    );
    expect(system({ booking: { stage: 'need_name', held } })).toContain(
      'If they have not, ask for their full name only (not the cell number again), saying briefly that you need it to set up the appointment, and do not say it is booked.',
    );
    expect(system({ booking: { stage: 'need_contact', held, phoneInvalid: true } })).toContain('Ask once more for their cell number.');
  });

  it('the prompt says what is on file, and the rules are one text for every mode (AUTO and REVIEW alike)', () => {
    expect(system()).toContain('Buyer contact details: none on file');
    expect(system({ contact: { hasPhone: true, hasEmail: false } })).toContain('Buyer contact details: on file (phone)');
    // The rules do not depend on the mode or on what is on file: the model reads the contact line and the conversation.
    expect(rulesOf(system({ contact: { hasPhone: true, hasEmail: false } }))).toBe(rulesOf(system()));
  });
});

describe('a dealership without a calendar (whole turns)', () => {
  let h: CrmHarness;
  let fake: FakeModel;
  let runtime: ConversationRuntime;
  beforeAll(async () => {
    h = await openCrmHarness();
    fake = await startFakeModel();
    const credentialDir = join(process.env['TEMP'] ?? tmpdir(), `copy388-cred-${process.pid}-${Date.now()}`);
    mkdirSync(credentialDir, { recursive: true });
    writeFileSync(join(credentialDir, 'model.key'), 'sk-fake-388\n');
    runtime = { adapter: createModelAdapter({ api: 'anthropic', baseUrl: fake.baseUrl, credentialDir, allowLoopbackHttp: true }), runner: h.runner() };
    const g = await createConfigDraft(h.t.cloud, h.t.admin, {
      dealershipId: null,
      content: { instructions: 'Be short.', settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' }, exampleSets: [], replays: [] },
    });
    await activateConfigVersion(h.t.cloud, h.t.admin, g.version_id, { reviewNote: '#388 test configuration.' });
  });
  afterAll(async () => {
    await fake?.close();
    await h?.close();
  });

  it('an hour alone after "Does one of those times work?" puts the agreed visit on record for staff', async () => {
    const d = await h.dealer();
    const lead = await h.lead(d);
    const hours = 'Mon-Sat 9am to 7pm';
    await setDealershipFields(h.t.cloud, h.t.admin, d.dealershipId, { set: { hours } });
    const visit = visitTimes(hours, 'America/Chicago', Date.now()).map((v) => v.display);
    // The last day listed has 10:00 AM and 1:00 PM.
    const pm = visit.filter((v) => v.includes('1:00 PM')).at(-1)!;
    const day = pm.split(',')[0]!;
    const now = Date.now();
    const at = (n: number) => new Date(now + n * 1000).toISOString();
    await h.message(lead, 'OUT', `Yes, it is still available. Can you come look ${day} at 10:00 AM or 1:00 PM?`, at(1));
    await h.message(lead, 'IN', 'Is it an automatic?', at(2));
    await h.message(lead, 'OUT', 'Yes. Does one of those times work?', at(3));
    await h.message(lead, 'IN', '1 works', at(4));
    fake.answerJson({ intent: 'appointment_request', confidence: 0.9, reply: `Sounds good. ${day} at 1:00 PM works.` });
    const r = await draftConversationReply(h.t.cloud, runtime, { tenantId: lead.tenantId, dealershipId: lead.dealershipId, accountId: lead.accountId, externalThreadId: lead.threadId });
    expect(r).toMatchObject({ kind: 'draft' });
    const rows = await h.db.query<{ data: { visit_time: string } }>("SELECT data FROM audit_events WHERE target = $1 AND action = 'ASSISTANT_VISIT_AGREED'", [lead.leadId]);
    expect(rows.map((x) => x.data.visit_time)).toEqual([pm]);
  });

  it('The undecided buyer chat (#425): "Not sure yet. I will let you know" after two times gets the line as written, nothing held or agreed', async () => {
    const d = await h.dealer();
    const lead = await h.lead(d);
    const hours = 'Mon-Sat 9am to 7pm';
    await setDealershipFields(h.t.cloud, h.t.admin, d.dealershipId, { set: { hours } });
    const [first, second] = visitTimes(hours, 'America/Chicago', Date.now()).map((v) => v.display);
    const now = Date.now();
    const at = (n: number) => new Date(now + n * 1000).toISOString();
    await h.message(lead, 'OUT', `Yes, it is still available. Would ${first} or ${second} work to come look?`, at(1));
    await h.message(lead, 'IN', 'Not sure yet. I will let you know', at(2));
    fake.answerJson({ intent: 'general', confidence: 0.9, reply: UNDECIDED_LINE });
    const r = await draftConversationReply(h.t.cloud, runtime, { tenantId: lead.tenantId, dealershipId: lead.dealershipId, accountId: lead.accountId, externalThreadId: lead.threadId });
    expect(r).toMatchObject({ kind: 'draft', text: UNDECIDED_LINE });
    // The model was told rule 13.
    expect(fake.requests.at(-1)!.body['system']).toContain(UNDECIDED_LINE);
    const agreed = await h.db.query("SELECT 1 FROM audit_events WHERE target = $1 AND action IN ('ASSISTANT_VISIT_AGREED', 'ASSISTANT_BOOKING_HELD')", [lead.leadId]);
    expect(agreed).toEqual([]);
    const held = await h.db.one<{ s: string | null }>('SELECT booking_hold_slot_start AS s FROM leads WHERE lead_id = $1', [lead.leadId]);
    expect(held?.s).toBeNull();
  });
});
