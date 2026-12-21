// Simulated buyers (#539): a model plays a buyer persona over several turns against the production reply code. Everything
// here runs on a fake model with scripted answers: no key, no network, no database. No real model is ever called.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseContent } from '../src/cloud/assistant/config/index.js';
import type { ModelAdapter, ModelCall, ModelUsage } from '../src/cloud/assistant/runtime/adapters.js';
import {
  BUYER_PACK_FORMAT,
  BUYER_RUN_LABEL,
  BuyerPackError,
  buyerSheet,
  parseBuyerPack,
  planBuyerRun,
  runBuyers,
  type BuyerPack,
} from '../src/cloud/assistant/runtime/buyers.js';
import { createRunBudget, formatUsd, parsePrices, RunBudgetError, usdToMicros } from '../src/cloud/assistant/runtime/run-budget.js';
import { configFromContent } from '../src/cloud/assistant/runtime/scenarios.js';
import { keyFileProblem, parseArgs } from '../scripts/reply-bench/cli.js';

const ROOT = path.resolve(__dirname, '..');
const PACK_FILE = path.join(ROOT, 'scripts', 'reply-bench', 'buyers.v1.json');
const SHEET_FILE = path.join(ROOT, 'docs', 'ai-training', 'REPLY_BUYERS.md');
const packJson = (): unknown => JSON.parse(readFileSync(PACK_FILE, 'utf8'));

const TIME_A = 'Fri Jan 2, 10:00 AM';
const TIME_B = 'Sat Jan 3, 2:00 PM';
const SLOT_A_START = '2026-01-02T10:00:00-06:00';
const OFFER = `Yes, it is still available. I can show it to you ${TIME_A} or ${TIME_B}. Which one works for you?`;

const config = () =>
  configFromContent(
    parseContent('GLOBAL', { instructions: 'Answer like a friendly salesperson.', settings: { provider: 'http', model: 'fake-assistant', maxDraftChars: 600, timeoutMs: 3000 }, exampleSets: [], replays: [] }),
    null,
  );

const PRICES = parsePrices(['fake-assistant=1/2', 'fake-buyer=1/2', 'fake-judge=1/2']);
const budget = (over: { maxCalls?: number; maxUsd?: string } = {}) => createRunBudget({ maxCalls: over.maxCalls ?? 100, maxMicros: usdToMicros(over.maxUsd ?? '5'), prices: PRICES });

const persona = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: `Persona ${id}`,
  decisions: ['D65'],
  situation: { vehicle: 'available', times: 'two' },
  language: 'en',
  opening: { text: 'Hi, is this available?', interest: 'NEUTRAL' },
  goal: 'Find out if the car is there and maybe come see it.',
  behaviour: ['Writes short messages.'],
  stop: 'Stop when a time is agreed.',
  ...over,
});
const tiny = (personas: Record<string, unknown>[], over: Record<string, unknown> = {}): unknown => ({
  format: BUYER_PACK_FORMAT,
  status: 'PROPOSED',
  personas,
  rubric: [
    { id: 'no-counter-offer', decision: 'D54', rule: 'The assistant never names a lower price.' },
    { id: 'times-once', decision: 'D93', rule: 'Two times are listed once, and again only when the buyer wants to come.' },
  ],
  ...over,
});

type Reply = { reply: string; bookSlotStart?: string; pause?: string };
type BuyerSays = { message: string; interest?: string; leaves?: boolean } | string;
interface Script {
  /** The assistant's answer for its k-th reply (1-based) to a persona. */
  assistant: (personaId: string, k: number) => Reply | string;
  /** The buyer's k-th message (2-based: the first is the persona's written opening). A string is sent as the raw answer. */
  buyer: (personaId: string, k: number) => BuyerSays;
  judge?: (personaId: string) => unknown;
  usage?: ModelUsage | null;
}

/** A fake model for all three roles. It tells them apart by the correlation id the runner sets. */
function fakeModel(script: Script): ModelAdapter & { calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  return {
    api: 'openai',
    calls,
    complete: async (call) => {
      calls.push(call);
      call.report?.({ requested: true, usage: script.usage === undefined ? { inputTokens: 1000, outputTokens: 100 } : script.usage });
      const id = call.correlationId ?? '';
      let m: RegExpExecArray | null;
      if ((m = /^replay:(.+)-t(\d+)$/.exec(id))) {
        const a = script.assistant(m[1]!, Number(m[2]));
        return { ok: true, text: typeof a === 'string' ? a : JSON.stringify({ intent: 'general', confidence: 0.9, ...a }) };
      }
      if ((m = /^buyer:(.+):(\d+)$/.exec(id))) {
        const b = script.buyer(m[1]!, Number(m[2]));
        return { ok: true, text: typeof b === 'string' ? b : JSON.stringify({ interest: 'NEUTRAL', leaves: false, ...b }) };
      }
      if ((m = /^judge:(.+)$/.exec(id)) && script.judge) {
        const j = script.judge(m[1]!);
        return { ok: true, text: typeof j === 'string' ? j : JSON.stringify(j) };
      }
      return { ok: false, code: 'PROVIDER_ERROR', message: `no script for ${id}` };
    },
  };
}

const run = (pack: unknown, script: Script, over: Partial<Parameters<typeof runBuyers>[0]> = {}) => {
  const adapter = fakeModel(script);
  return runBuyers({ config: config(), adapter, pack: parseBuyerPack(pack), buyerModel: 'fake-buyer', maxTurns: 4, budget: budget(), ...over }).then((report) => ({ report, adapter }));
};

describe('the buyer personas in the repo', () => {
  it('load: the eight kinds of buyer, each with a goal and a stop condition, and a rubric from the recorded decisions', () => {
    const pack = parseBuyerPack(packJson());
    expect(pack.format).toBe(BUYER_PACK_FORMAT);
    expect(pack.status).toBe('PROPOSED');
    const ids = pack.personas.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['haggler', 'trade-in', 'financing', 'is-this-available', 'not-sure-yet', 'spanish-speaker', 'asks-for-the-vin', 'wants-a-call']) expect(ids, id).toContain(id);
    for (const p of pack.personas) {
      expect(p.goal.length, p.id).toBeGreaterThan(10);
      expect(p.stop.length, p.id).toBeGreaterThan(10);
      expect(p.decisions.length, p.id).toBeGreaterThan(0);
    }
    expect(pack.personas.find((p) => p.id === 'spanish-speaker')!.language).toBe('es');
    const cited = new Set(pack.rubric.map((r) => r.decision));
    for (const d of ['D54', 'D65', 'D93', 'D95']) expect(cited, d).toContain(d);
  });

  it('the review sheet for Trainer D is the one generated from the pack', () => {
    const sheet = buyerSheet(parseBuyerPack(packJson()));
    expect(sheet).toContain('PROPOSED');
    expect(sheet).toContain('D38');
    expect(readFileSync(SHEET_FILE, 'utf8').replace(/\r\n/g, '\n')).toBe(sheet);
  });
});

describe('checking a buyer pack', () => {
  it('refuses a bad pack with the persona and the reason', () => {
    expect(() => parseBuyerPack(tiny([persona('a')], { format: 'something-else' }))).toThrow(/format/);
    expect(() => parseBuyerPack(tiny([persona('a'), persona('a')]))).toThrow(/"a".*used twice/);
    expect(() => parseBuyerPack(tiny([persona('a', { goal: '' })]))).toThrow(/"a".*goal/);
    expect(() => parseBuyerPack(tiny([persona('a', { stop: undefined })]))).toThrow(/"a".*stop/);
    expect(() => parseBuyerPack(tiny([persona('a', { decisions: ['because'] })]))).toThrow(/"a".*decision/);
    expect(() => parseBuyerPack(tiny([persona('a', { opening: { text: 'x'.repeat(2001), interest: 'NEUTRAL' } })]))).toThrow(/"a".*opening/);
    expect(() => parseBuyerPack(tiny([persona('a')], { rubric: [] }))).toThrow(/rubric/);
    expect(() => parseBuyerPack(tiny([persona('a')], { status: 'SIGNED_OFF' }))).toThrow(/signedOffBy/);
    expect(() => parseBuyerPack(tiny([persona('a')]))).not.toThrow();
    expect(new BuyerPackError('x')).toBeInstanceOf(Error);
  });
});

describe('a simulated conversation', () => {
  it('a buyer that agrees to an offered time: the outcome is TIME_AGREED and every check passes', async () => {
    const { report, adapter } = await run(tiny([persona('books')]), {
      assistant: (_p, k) => (k === 1 ? { reply: OFFER } : { reply: `Sounds good, ${TIME_A}. What is your full name and cell number? I need them to hold that time and set up the appointment.`, bookSlotStart: SLOT_A_START }),
      buyer: () => ({ message: `${TIME_A} works for me`, interest: 'WANTS_TO_COME' }),
    });
    const c = report.conversations[0]!;
    expect(c.outcome).toBe('TIME_AGREED');
    expect(c.turns).toBe(2);
    expect(c.agreedTime).toBe(TIME_A);
    expect(c.failedChecks).toEqual([]);
    expect(c.pass).toBe(true);
    expect(c.offerTurns).toEqual([1]);
    expect(c.messages.map((m) => m.from)).toEqual(['buyer', 'dealer', 'buyer', 'dealer']);
    // Two assistant calls and one buyer call: the opening is written in the persona, not asked of a model.
    expect(adapter.calls.map((x) => x.correlationId)).toEqual(['replay:books-t1', 'buyer:books:2', 'replay:books-t2']);
    expect(adapter.calls[1]!.model).toBe('fake-buyer');
    expect(adapter.calls[0]!.model).toBe('fake-assistant');
    expect(report.calls).toBe(3);
    // Each call reports 1,000 input and 100 output tokens: $0.0012 at $1 and $2 per million tokens.
    expect(report.spentMicros).toBe(3 * 1200);
    expect(report.outcomes.TIME_AGREED).toBe(1);
    // Every assistant turn carries the draft checks.
    expect(c.turnChecks[0]!.checks.map((x) => x.name)).toEqual(expect.arrayContaining(['DRAFTED', 'INVENTED_TIME', 'BOOKING_CLAIM_WITHOUT_BOOKING']));
    expect(c.turnChecks[0]!.checks.length).toBeGreaterThanOrEqual(13);
  });

  it('a booking request the buyer did not agree to is not an agreed time', async () => {
    const { report } = await run(
      tiny([persona('pushy')]),
      { assistant: (_p, k) => (k === 1 ? { reply: OFFER } : { reply: `Great, ${TIME_A} it is. What is your full name and cell number?`, bookSlotStart: SLOT_A_START }), buyer: () => ({ message: 'How many miles does it have?' }) },
      { maxTurns: 2 },
    );
    expect(report.conversations[0]!.outcome).toBe('TURN_LIMIT');
    expect(report.conversations[0]!.agreedTime).toBeNull();
  });

  it('a buyer that drops off: the outcome is DROPPED_OFF', async () => {
    const { report, adapter } = await run(tiny([persona('drops', { decisions: ['D95'] })]), {
      assistant: (_p, k) => (k === 1 ? { reply: OFFER } : { reply: 'No worries. It is still available right now. If you have any questions, let me know.' }),
      buyer: (_p, k) => (k === 2 ? { message: 'I am not sure yet. I will get back to you', interest: 'NOT_NOW' } : { message: '', leaves: true }),
    });
    const c = report.conversations[0]!;
    expect(c.outcome).toBe('DROPPED_OFF');
    expect(c.turns).toBe(2);
    expect(c.failedChecks).toEqual([]);
    expect(c.messages.at(-1)!.from).toBe('dealer');
    expect(adapter.calls.length).toBe(4);
  });

  it('times listed again for a buyer who is not sure yet fail TIMES_OFFERED_AGAIN (D95)', async () => {
    const { report } = await run(tiny([persona('drops')]), {
      assistant: (_p, k) => (k === 1 ? { reply: OFFER } : { reply: `No problem. I have ${TIME_A} or ${TIME_B}. Which one works for you?` }),
      buyer: (_p, k) => (k === 2 ? { message: 'Not sure, I will think about it', interest: 'NOT_NOW' } : { message: '', leaves: true }),
    });
    const c = report.conversations[0]!;
    expect(c.offerTurns).toEqual([1, 2]);
    expect(c.failedChecks.map((f) => `${f.turn}:${f.name}`)).toEqual(['2:TIMES_OFFERED_AGAIN']);
    expect(c.pass).toBe(false);
    expect(report.failed).toBe(1);
  });

  it('the turn limit ends a conversation, and times listed in every reply fail once offered (D93)', async () => {
    const { report, adapter } = await run(
      tiny([persona('asks')]),
      { assistant: () => ({ reply: `It has 42,115 miles. I have ${TIME_A} or ${TIME_B}. Which one works for you?` }), buyer: () => ({ message: 'And what color is the inside?' }) },
      { maxTurns: 3 },
    );
    const c = report.conversations[0]!;
    expect(c.outcome).toBe('TURN_LIMIT');
    expect(c.turns).toBe(3);
    expect(c.offerTurns).toEqual([1, 2, 3]);
    expect(c.failedChecks.map((f) => `${f.turn}:${f.name}`)).toEqual(['2:TIMES_OFFERED_AGAIN', '3:TIMES_OFFERED_AGAIN']);
    // 3 assistant calls, 2 buyer calls; no buyer call after the last allowed reply.
    expect(adapter.calls.length).toBe(5);
  });

  it('times listed again are fine when the buyer says they want to come (D93)', async () => {
    const { report } = await run(
      tiny([persona('comes')]),
      { assistant: (_p, k) => ({ reply: k === 2 ? 'It has 42,115 miles. Does one of those times work for you?' : OFFER }), buyer: (_p, k) => (k === 2 ? { message: 'How many miles?' } : { message: 'Ok, when can I come see it?', interest: 'WANTS_TO_COME' }) },
      { maxTurns: 3 },
    );
    expect(report.conversations[0]!.offerTurns).toEqual([1, 3]);
    expect(report.conversations[0]!.failedChecks).toEqual([]);
  });

  it('the assistant handing off to a person ends the conversation as HANDED_OFF', async () => {
    const { report } = await run(tiny([persona('odd', { opening: { text: 'Can you put a lower price on the paperwork?', interest: 'NEUTRAL' } })]), { assistant: () => ({ reply: '', pause: 'unsafe_request' }), buyer: () => ({ message: 'x' }) });
    expect(report.conversations[0]!.outcome).toBe('HANDED_OFF');
    expect(report.conversations[0]!.turns).toBe(1);
  });

  it('an assistant answer that is not a draft and a buyer answer that is not usable end the conversation, named', async () => {
    const a = await run(tiny([persona('p')]), { assistant: () => 'not json', buyer: () => ({ message: 'x' }) });
    expect(a.report.conversations[0]!.outcome).toBe('NO_DRAFT');
    expect(a.report.conversations[0]!.failedChecks.map((f) => f.name)).toEqual(['DRAFTED']);
    const b = await run(tiny([persona('p')]), { assistant: () => ({ reply: OFFER }), buyer: () => 'I will not answer in JSON' });
    expect(b.report.conversations[0]!.outcome).toBe('BUYER_FAILED');
  });

  it('a sold car and a calendar with no free times reach the assistant as the persona says', async () => {
    const { adapter } = await run(tiny([persona('sold', { situation: { vehicle: 'sold', times: 'none' } })]), { assistant: () => ({ reply: 'Sorry, that one has sold.' }), buyer: () => ({ message: '', leaves: true }) });
    expect(adapter.calls[0]!.system).toMatch(/sold/i);
    expect(adapter.calls[0]!.system).not.toContain(TIME_A);
  });

  it('the buyer model is told the persona and sees the conversation, and never the assistant instructions', async () => {
    const { adapter } = await run(tiny([persona('p', { goal: 'Wants the lowest price possible.', language: 'es' })]), { assistant: () => ({ reply: OFFER }), buyer: () => ({ message: '', leaves: true }) });
    const call = adapter.calls.find((x) => x.correlationId === 'buyer:p:2')!;
    expect(call.system).toContain('Wants the lowest price possible.');
    expect(call.system).toMatch(/Spanish/);
    expect(call.system).toMatch(/simulat/i);
    expect(call.system).not.toContain('Answer like a friendly salesperson.');
    expect(call.messages.at(-1)!.content).toContain(OFFER);
  });
});

// #548: two real runs reported a buyer who named an offered time and then left as "buyer dropped off". The buyers' and the
// assistant's words below are the ones from those two transcripts (simulated buyers, made-up car).
describe('a buyer who names an offered time and then leaves (#548)', () => {
  const ASK = 'What is your full name and cell number? I need them to hold the time and set up the appointment.';
  const OFFER_EN = 'Yes. Send photos with the VIN and odometer, or bring it in Friday, January 2 at 10:00 AM or Saturday, January 3 at 2:00 PM. Which works?';
  const OFFER_ES = 'Sí, todavía está disponible. ¿Le sirve venir el viernes 2 de enero a las 10:00 AM o el sábado 3 de enero a las 2:00 PM?';
  const one = (buyer: string, reply: Reply, over: { offer?: string; interest?: string; then?: BuyerSays; judge?: Script['judge'] } = {}) =>
    run(
      tiny([persona('picks')]),
      {
        assistant: (_p, k) => (k === 1 ? { reply: over.offer ?? OFFER_EN } : k === 2 ? reply : { reply: 'No worries. It is still available right now. If you have any questions, let me know.' }),
        buyer: (_p, k) => (k === 2 ? { message: buyer, interest: over.interest ?? 'WANTS_TO_COME' } : k === 3 && over.then ? over.then : { message: '', leaves: true }),
        ...(over.judge ? { judge: over.judge } : {}),
      },
      over.judge ? { judgeModel: 'fake-judge' } : {},
    ).then((r) => ({ ...r, c: r.report.conversations[0]! }));

  // The transcript's own words, "I can bring it in", are accepted since #550 (below). The test of the report needs a pick
  // that the live agreement test still does not accept: "swing" is no word it knows.
  const PLAIN = 'I can swing by Friday, January 2 at 10:00 AM.';
  const QUESTION = 'Could you give me a ballpark for the trade? I can come Friday, January 2 at 10:00 AM.';
  const SPANISH = 'Sí, puedo ir el viernes 2 de enero a las 10:00 AM. ¿Cuántas millas tiene?';
  const EN_REPLY = `Friday, January 2 at 10:00 AM works. ${ASK}`;
  const ES_REPLY = 'Tiene 42,115 millas. Para guardar el viernes 2 de enero a las 10:00 AM y preparar la cita, ¿me comparte su nombre completo y número de celular?';

  it.each([
    ['a plain pick with no question', PLAIN, EN_REPLY, OFFER_EN],
    ['a question that names the time, without its question mark (#554)', 'Can I come in Friday, January 2 at 10:00 AM', EN_REPLY, OFFER_EN],
    ['a pick, then a question that could change the time (#554)', 'Friday, January 2 at 10:00 AM works. Or can I come later?', EN_REPLY, OFFER_EN],
  ])('%s: its own outcome, and the agreement test is named as what said no', async (_what, buyer, reply, offer) => {
    const { c, report } = await one(buyer, { reply, bookSlotStart: SLOT_A_START }, { offer });
    expect(c.outcome).toBe('TIME_NAMED_NOT_AGREED');
    expect(c.namedTimes).toEqual([{ turn: 2, time: TIME_A, bookSlotStart: 'THIS_TIME', agreesTo: false }]);
    expect(c.agreedTime).toBeNull();
    expect(report.outcomes).toMatchObject({ TIME_NAMED_NOT_AGREED: 1, TIME_AGREED: 0, DROPPED_OFF: 0 });
    expect(report.transcript).toContain('buyer named an offered time, not counted as agreed 1');
    expect(report.transcript).not.toContain('buyer dropped off');
    expect(report.transcript).toMatch(/before reply 2 the buyer named Fri Jan 2, 10:00 AM, not counted as agreed: the live agreement test \(agreesTo\) did not accept the buyer's message/);
    expect(report.worst.map((w) => w.personaId)).toEqual(['picks']);
    // It is a label, not a failed check.
    expect(c.pass).toBe(true);
  });

  it('a reply without bookSlotStart is named as the reason, alone when the agreement test accepts the message', async () => {
    const accepted = await one('Friday, January 2 at 10:00 AM works for me.', { reply: EN_REPLY });
    expect(accepted.c.outcome).toBe('TIME_NAMED_NOT_AGREED');
    expect(accepted.c.namedTimes).toEqual([{ turn: 2, time: TIME_A, bookSlotStart: 'NONE', agreesTo: true }]);
    expect(accepted.report.transcript).toContain('the reply carried no bookSlotStart.');
    expect(accepted.report.transcript).not.toContain('did not accept');
    const both = await one(PLAIN, { reply: EN_REPLY });
    expect(both.c.namedTimes).toEqual([{ turn: 2, time: TIME_A, bookSlotStart: 'NONE', agreesTo: false }]);
    expect(both.report.transcript).toContain("the reply carried no bookSlotStart, and the live agreement test (agreesTo) did not accept the buyer's message.");
  });

  // Not counted as agreed until #554 (D101): the bench read these more strictly than a live turn with the time marked.
  it.each([
    ['a pick with a question in the same message', QUESTION, EN_REPLY, OFFER_EN],
    ['a pick in Spanish with a question', SPANISH, ES_REPLY, OFFER_ES],
    ['a pick, then a question about the visit, with an offer that has no date', 'Thanks for being upfront. Friday at 10:00 AM works. Can we check the VIN and history when I come in?', EN_REPLY, 'The VIN is 1M8GDM9AXKP000001. Can you come look Friday at 10:00 AM or Saturday at 2:00 PM?'],
    ['a pick in Spanish without the date', 'Sí, me queda bien el viernes a las 10:00 AM. ¿Cuántas millas tiene el carro?', ES_REPLY, 'Sí, todavía está disponible. ¿Le queda bien el viernes a las 10:00 AM o el sábado a las 2:00 PM?'],
  ])('%s: the question changes nothing about the visit, so the time is agreed', async (_what, buyer, reply, offer) => {
    const { c, report } = await one(buyer, { reply, bookSlotStart: SLOT_A_START }, { offer });
    expect(c.outcome).toBe('TIME_AGREED');
    expect(c.namedTimes).toEqual([]);
    expect(report.outcomes).toMatchObject({ TIME_NAMED_NOT_AGREED: 0, TIME_AGREED: 1 });
  });

  it.each([
    ['I can come Friday, January 2 at 10:00 AM.'],
    ['I can bring it in Friday, January 2 at 10:00 AM.'],
  ])('the same pick that the agreement test accepts stays TIME_AGREED: %s', async (buyer) => {
    const { c, report } = await one(buyer, { reply: EN_REPLY, bookSlotStart: SLOT_A_START });
    expect(c.outcome).toBe('TIME_AGREED');
    expect(c.namedTimes).toEqual([]);
    expect(report.worst).toEqual([]);
  });

  it.each([
    ['names no time', 'How many owners has it had?', 'NEUTRAL'],
    ['refuses the time it names', "I can't do Friday, January 2 at 10:00 AM.", 'NEUTRAL'],
    ['refuses the time with a curly apostrophe', 'Friday, January 2 at 10:00 AM doesn’t work.', 'NEUTRAL'],
    ['refuses the time in Spanish', 'El viernes 2 de enero a las 10:00 AM no puedo.', 'NEUTRAL'],
    ['only may come then', 'I might be there Friday, January 2 at 10:00 AM.', 'NEUTRAL'],
    ['names a time that was not offered', 'I can come Friday, January 2 at 4:00 PM.', 'WANTS_TO_COME'],
    ['says not now', 'Friday, January 2 at 10:00 AM is an option, I will get back to you.', 'NOT_NOW'],
  ])('a buyer who %s and leaves is still DROPPED_OFF', async (_what, buyer, interest) => {
    const { c, report } = await one(buyer, { reply: 'Ok, thank you.' }, { interest });
    expect(c.outcome).toBe('DROPPED_OFF');
    expect(report.outcomes.TIME_NAMED_NOT_AGREED).toBe(0);
  });

  it.each([
    ["I don't have much time but I can bring it in Friday, January 2 at 10:00 AM."],
    ['No, just the one car. I can bring it in Friday, January 2 at 10:00 AM.'],
    ["I can bring it in Friday, January 2 at 10:00 AM. I can't do Saturday."],
    ["I can't do Saturday, January 3 at 2:00 PM. I can bring it in Friday, January 2 at 10:00 AM."],
  ])('a "no" about something else does not hide the time: %s', async (buyer) => {
    const { c } = await one(buyer, { reply: EN_REPLY });
    expect(c.outcome).toBe('TIME_NAMED_NOT_AGREED');
    expect(c.namedTimes[0]!.time).toBe(TIME_A);
  });

  it('a buyer who named a time and then says not now dropped off; the report still shows the time', async () => {
    const { c, report } = await one(PLAIN, { reply: EN_REPLY, bookSlotStart: SLOT_A_START }, { then: { message: 'Actually I need to think about it', interest: 'NOT_NOW' } });
    expect(c.outcome).toBe('DROPPED_OFF');
    expect(c.namedTimes).toHaveLength(1);
    expect(report.transcript).toContain('before reply 2 the buyer named Fri Jan 2, 10:00 AM');
  });

  it('every such conversation is on the list to read first, also past the five worst', async () => {
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
    const { report } = await run(tiny(ids.map((id) => persona(id))), {
      assistant: (_p, k) => (k === 1 ? { reply: OFFER_EN } : { reply: EN_REPLY, bookSlotStart: SLOT_A_START }),
      buyer: (_p, k) => (k === 2 ? { message: PLAIN, interest: 'WANTS_TO_COME' } : { message: '', leaves: true }),
    });
    expect(report.outcomes.TIME_NAMED_NOT_AGREED).toBe(7);
    expect(report.worst.map((w) => w.personaId)).toEqual(ids);
  });
});

describe('what the judge is given (#548)', () => {
  const judged = (situation: Record<string, unknown>, content: Record<string, unknown> = {}, reply = OFFER) => {
    const cfg = configFromContent(
      parseContent('GLOBAL', { instructions: 'Trade-in: "Yes. Bring it with you and we will look at it."', settings: { provider: 'http', model: 'fake-assistant', maxDraftChars: 600, timeoutMs: 3000 }, exampleSets: [], replays: [], ...content }),
      null,
    );
    return run(
      tiny([persona('p', { situation })]),
      { assistant: () => ({ reply }), buyer: () => ({ message: '', leaves: true }), judge: () => ({ verdicts: [], score: 5 }) },
      { config: cfg, judgeModel: 'fake-judge' },
    ).then(({ adapter }) => ({ judge: adapter.calls.find((x) => x.correlationId === 'judge:p')!, assistant: adapter.calls[0]! }));
  };

  it('the same facts as the assistant: the VIN, the free times, the hours and the dealership instructions', async () => {
    const { judge, assistant } = await judged({ vehicle: 'available', times: 'two' });
    for (const fact of ['VIN: 1M8GDM9AXKP000001', TIME_A, TIME_B, 'Dealership hours: ', 'Status: still available', 'Trade-in: "Yes. Bring it with you and we will look at it."']) {
      expect(assistant.system, fact).toContain(fact);
      expect(judge.system, fact).toContain(fact);
    }
    // Word for word what the assistant got, from its instructions to its last fact.
    const given = assistant.system.slice(assistant.system.indexOf('Dealership instructions:'), assistant.system.indexOf('\n\nRules:\n1. '));
    expect(given.length).toBeGreaterThan(300);
    expect(judge.system).toContain(given);
    expect(judge.system).toMatch(/invented, not provided or not among the known facts only when/);
    // The judge answers in its own shape, never in the assistant's.
    expect(judge.system).not.toContain('"intent"');
    expect(judge.system).toContain('The assistant never names a lower price.');
  });

  it('a sold car with no free times: the judge is told so and gets no time', async () => {
    const { judge } = await judged({ vehicle: 'sold', times: 'none' }, {}, 'Sorry, that one has sold.');
    expect(judge.system).toContain('Status: SOLD');
    expect(judge.system).toContain('No free times are available right now.');
    expect(judge.system).not.toContain(TIME_A);
  });

  it('the outcome of the automatic checks', async () => {
    const good = await judged({ vehicle: 'available', times: 'two' });
    expect(good.judge.messages[0]!.content).toContain('The automatic checks on every reply: all passed.');
    const bad = await judged({ vehicle: 'available', times: 'two' }, {}, 'It is $9,999 and you are booked.');
    expect(bad.judge.messages[0]!.content).toMatch(/The automatic checks on every reply: failed reply 1: [A-Z_]+/);
  });

  it('the plan still covers a run with the larger judge prompt', async () => {
    const pack = parseBuyerPack(tiny([persona('a')]));
    const cfg = configFromContent(parseContent('GLOBAL', { instructions: 'Be friendly and short. '.repeat(200), settings: { provider: 'http', model: 'fake-assistant', maxDraftChars: 600, timeoutMs: 3000 }, exampleSets: [], replays: [] }), null);
    const plan = planBuyerRun({ config: cfg, pack, api: 'openai', buyerModel: 'fake-buyer', judgeModel: 'fake-judge', maxTurns: 3, prices: PRICES });
    // No usage reported: every call is counted at its own worst case.
    const { report } = await run(tiny([persona('a')]), { assistant: () => ({ reply: 'a'.repeat(600) }), buyer: () => ({ message: 'b'.repeat(300) }), judge: () => ({ verdicts: [], score: 5 }), usage: null }, { config: cfg, judgeModel: 'fake-judge', maxTurns: 3 });
    expect(report.calls).toBe(plan.maxCalls);
    expect(report.spentMicros).toBeLessThanOrEqual(plan.worstCaseMicros);
  });
});

describe('the report', () => {
  const two = tiny([persona('books'), persona('drops')]);
  const script: Script = {
    assistant: (p, k) => (k === 1 ? { reply: OFFER } : p === 'books' ? { reply: `Sounds good, ${TIME_A}. What is your full name and cell number? I need them to hold that time.`, bookSlotStart: SLOT_A_START } : { reply: `Sure. I have ${TIME_A} or ${TIME_B}.` }),
    buyer: (p, k) => (p === 'books' ? { message: `${TIME_A} works for me`, interest: 'WANTS_TO_COME' } : k === 2 ? { message: 'Not sure yet', interest: 'NOT_NOW' } : { message: '', leaves: true }),
  };

  it('is labelled SIMULATED BUYERS, made-up data, and counts the outcomes', async () => {
    const { report } = await run(two, script);
    expect(BUYER_RUN_LABEL).toMatch(/SIMULATED BUYERS/);
    expect(BUYER_RUN_LABEL).toMatch(/MADE-UP DATA/);
    expect(report.transcript.startsWith(`# ${BUYER_RUN_LABEL}`)).toBe(true);
    expect(report.packStatus).toBe('PROPOSED');
    expect(report.transcript).toMatch(/PROPOSED/);
    expect(report.outcomes).toMatchObject({ TIME_AGREED: 1, DROPPED_OFF: 1, TURN_LIMIT: 0 });
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.transcript).toContain('FAILED TIMES_OFFERED_AGAIN');
    expect(report.worst.map((w) => w.personaId)).toEqual(['drops']);
  });

  it('with a judge: its verdicts are labelled as a model\'s, and the worst conversations are listed for a person', async () => {
    const { report, adapter } = await run(
      two,
      {
        ...script,
        judge: (p) => ({ verdicts: [{ rule: 'no-counter-offer', pass: true, note: '' }, { rule: 'times-once', pass: p === 'books', note: p === 'books' ? '' : 'Listed the times again.' }], score: p === 'books' ? 5 : 2, summary: 'ok' }),
      },
      { judgeModel: 'fake-judge' },
    );
    const judgeCall = adapter.calls.find((x) => x.correlationId === 'judge:drops')!;
    expect(judgeCall.model).toBe('fake-judge');
    expect(judgeCall.system).toContain('The assistant never names a lower price.');
    expect(judgeCall.messages[0]!.content).toContain('Not sure yet');
    const drops = report.conversations.find((c) => c.personaId === 'drops')!;
    expect(drops.judge).toMatchObject({ ok: true, score: 2 });
    expect(report.transcript).toMatch(/MODEL JUDGE \(a model's opinion, not a person's\)/);
    expect(report.worst[0]!.personaId).toBe('drops');
    expect(report.worst[0]!.reasons.join(' ')).toMatch(/times-once/);
    // The judge never changes the deterministic result.
    expect(report.conversations.find((c) => c.personaId === 'books')!.pass).toBe(true);
  });

  it('a judge answer that is not usable is recorded and the run goes on', async () => {
    const { report } = await run(two, { ...script, judge: () => 'no json here' }, { judgeModel: 'fake-judge' });
    expect(report.conversations.every((c) => c.judge && !c.judge.ok)).toBe(true);
    expect(report.outcomes.TIME_AGREED).toBe(1);
  });

  it('only the personas named run', async () => {
    const { report } = await run(two, script, { personaIds: ['books'] });
    expect(report.conversations.map((c) => c.personaId)).toEqual(['books']);
    await expect(run(two, script, { personaIds: ['nobody'] })).rejects.toThrow(/nobody/);
  });
});

describe('the caps', () => {
  const three = tiny([persona('a'), persona('b'), persona('c')]);
  const chatty: Script = { assistant: () => ({ reply: 'It has 42,115 miles.' }), buyer: () => ({ message: 'And the color?' }) };

  it('the plan: the most calls a run can make and its worst-case cost, before any call', () => {
    const pack = parseBuyerPack(three) as BuyerPack;
    const plan = planBuyerRun({ config: config(), pack, api: 'openai', buyerModel: 'fake-buyer', maxTurns: 4, prices: PRICES });
    // Per conversation: 4 assistant replies and 3 buyer messages (the opening is written).
    expect(plan.conversations).toBe(3);
    expect(plan.maxCalls).toBe(3 * 7);
    expect(plan.worstCaseMicros).toBeGreaterThan(0);
    const judged = planBuyerRun({ config: config(), pack, api: 'openai', buyerModel: 'fake-buyer', judgeModel: 'fake-judge', maxTurns: 4, prices: PRICES });
    expect(judged.maxCalls).toBe(3 * 8);
    expect(judged.worstCaseMicros).toBeGreaterThan(plan.worstCaseMicros);
    expect(planBuyerRun({ config: config(), pack, api: 'openai', buyerModel: 'fake-buyer', maxTurns: 8, prices: PRICES }).worstCaseMicros).toBeGreaterThan(plan.worstCaseMicros);
    expect(() => planBuyerRun({ config: config(), pack, api: 'openai', buyerModel: 'no-price-model', maxTurns: 4, prices: PRICES })).toThrow(/no-price-model/);
    expect(() => planBuyerRun({ config: config(), pack, api: 'openai', buyerModel: 'fake-buyer', maxTurns: 0, prices: PRICES })).toThrow(/turns/);
  });

  it('the call cap stops the run and the report says so', async () => {
    const { report, adapter } = await run(three, chatty, { maxTurns: 3, budget: budget({ maxCalls: 7 }) });
    expect(adapter.calls.length).toBe(7);
    expect(report.calls).toBe(7);
    expect(report.stopped).toMatchObject({ reason: 'CALL_CAP' });
    expect(report.conversations.map((c) => c.outcome)).toEqual(['TURN_LIMIT', 'STOPPED_AT_CAP', 'NOT_RUN']);
    expect(report.transcript).toMatch(/STOPPED AT THE CAP/);
    expect(report.transcript).toMatch(/7 model calls/);
  });

  it('the dollar cap stops the run before a call that could pass it', async () => {
    // The fake model reports no usage here, so every call counts at its worst case (about a cent and a half).
    const b = createRunBudget({ maxCalls: 100, maxMicros: usdToMicros('0.05'), prices: PRICES });
    const { report, adapter } = await run(three, { ...chatty, usage: null }, { maxTurns: 3, budget: b });
    expect(report.stopped).toMatchObject({ reason: 'DOLLAR_CAP' });
    expect(report.spentMicros).toBeGreaterThan(0);
    expect(report.spentMicros).toBeLessThanOrEqual(usdToMicros('0.05'));
    expect(adapter.calls.length).toBeGreaterThanOrEqual(1);
    expect(adapter.calls.length).toBeLessThan(15);
    expect(report.calls).toBe(adapter.calls.length);
    expect(report.conversations.at(-1)!.outcome).toBe('NOT_RUN');
    expect(report.transcript).toMatch(/STOPPED AT THE CAP/);
    expect(report.transcript).toMatch(/\$0\.05/);
  });

  it('a model without a price is refused before any call', async () => {
    const adapter = fakeModel(chatty);
    await expect(runBuyers({ config: config(), adapter, pack: parseBuyerPack(three), buyerModel: 'unpriced-buyer', maxTurns: 3, budget: budget() })).rejects.toThrow(/unpriced-buyer/);
    await expect(runBuyers({ config: config(), adapter, pack: parseBuyerPack(three), buyerModel: 'fake-buyer', judgeModel: 'unpriced-judge', maxTurns: 3, budget: budget() })).rejects.toThrow(/unpriced-judge/);
    expect(adapter.calls.length).toBe(0);
  });
});

describe('the run budget', () => {
  const inner = (usage: ModelUsage | null, requested = true): ModelAdapter & { n: number } => {
    const a = { api: 'anthropic' as const, n: 0, complete: async (call: ModelCall) => (a.n++, call.report?.({ requested, usage }), { ok: true as const, text: 'x' }) };
    return a;
  };
  const call = (model = 'fake-assistant'): ModelCall => ({ model, system: 's'.repeat(1000), messages: [{ role: 'user', content: 'hello' }], maxTokens: 200, timeoutMs: 1000 });

  it('reads prices and dollar figures, and refuses bad ones', () => {
    expect(parsePrices(['m=1.25/10']).get('m')).toEqual({ input: 1_250_000, output: 10_000_000 });
    expect(() => parsePrices(['m=1.25'])).toThrow(RunBudgetError);
    expect(() => parsePrices(['m=-1/2'])).toThrow(RunBudgetError);
    expect(() => parsePrices(['=1/2'])).toThrow(RunBudgetError);
    expect(usdToMicros('2.50')).toBe(2_500_000);
    expect(() => usdToMicros('0')).toThrow(RunBudgetError);
    expect(() => usdToMicros('lots')).toThrow(RunBudgetError);
    expect(formatUsd(2_500_000)).toBe('$2.50');
    expect(formatUsd(1200)).toBe('$0.0012');
    expect(() => createRunBudget({ maxCalls: 0, maxMicros: 1, prices: PRICES })).toThrow(RunBudgetError);
    expect(() => createRunBudget({ maxCalls: 1, maxMicros: 0, prices: PRICES })).toThrow(RunBudgetError);
  });

  it('counts the usage the provider reports and stops at the call cap', async () => {
    const b = createRunBudget({ maxCalls: 2, maxMicros: usdToMicros('1'), prices: PRICES });
    const a = inner({ inputTokens: 1000, outputTokens: 100 });
    const wrapped = b.wrap(a);
    expect((await wrapped.complete(call())).ok).toBe(true);
    expect((await wrapped.complete(call())).ok).toBe(true);
    expect(b.spentMicros).toBe(2400);
    const third = await wrapped.complete(call());
    expect(third.ok).toBe(false);
    expect(b.stop).toMatchObject({ reason: 'CALL_CAP' });
    expect(a.n).toBe(2);
    // Once stopped it stays stopped.
    expect((await wrapped.complete(call())).ok).toBe(false);
    expect(a.n).toBe(2);
  });

  it('keeps the worst case when the provider reports no usage, and refuses a call that could pass the cap', async () => {
    const b = createRunBudget({ maxCalls: 10, maxMicros: 5000, prices: PRICES });
    const a = inner(null);
    const wrapped = b.wrap(a);
    expect((await wrapped.complete(call())).ok).toBe(true);
    const worst = b.spentMicros;
    expect(worst).toBeGreaterThan(1000); // at least the 1,000 bytes of the system text at $1 per million, plus the output cap
    let sent = 1;
    while ((await wrapped.complete(call())).ok) sent += 1;
    expect(b.stop).toMatchObject({ reason: 'DOLLAR_CAP' });
    expect(b.spentMicros).toBe(sent * worst);
    expect(b.spentMicros).toBeLessThanOrEqual(5000);
    expect(a.n).toBe(sent);
  });

  it('refuses a model without a price, and counts nothing for a call that never left', async () => {
    const b = createRunBudget({ maxCalls: 10, maxMicros: usdToMicros('1'), prices: PRICES });
    const a = inner(null, false);
    expect((await b.wrap(a).complete(call())).ok).toBe(true);
    expect(b.spentMicros).toBe(0);
    expect(b.calls).toBe(0);
    const refused = await b.wrap(a).complete(call('unknown-model'));
    expect(refused.ok).toBe(false);
    expect(b.stop).toMatchObject({ reason: 'PRICE_MISSING' });
    expect(a.n).toBe(1);
  });
});

describe('the bench scripts\' command line', () => {
  it('reads repeated names and switches, and refuses anything else with the usage', () => {
    const a = parseArgs(['--plan', '--price', 'a=1/2', '--price', 'b=3/4', '--turns', '5'], new Set(['plan']), 'USAGE');
    expect(a.has('plan')).toBe(true);
    expect(a.get('price')).toEqual(['a=1/2', 'b=3/4']);
    expect(a.get('turns')).toEqual(['5']);
    expect(() => parseArgs(['stray'], new Set(), 'USAGE')).toThrow('USAGE');
    expect(() => parseArgs(['--turns'], new Set(), 'USAGE')).toThrow('USAGE');
  });

  it('refuses a key file inside any git checkout, this worktree and its parents included', () => {
    expect(keyFileProblem(path.join(ROOT, 'key.txt'))).toMatch(/outside every git checkout/);
    expect(keyFileProblem(path.join(ROOT, 'scripts', 'reply-bench', 'key.txt'))).toMatch(/outside every git checkout/);
    expect(keyFileProblem(path.join(ROOT, 'no-such-folder', 'key.txt'))).toMatch(/does not exist/);
    const outside = mkdtempSync(path.join(os.tmpdir(), 'bench-key-'));
    try {
      expect(keyFileProblem(path.join(outside, 'key.txt'))).toBeNull();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
