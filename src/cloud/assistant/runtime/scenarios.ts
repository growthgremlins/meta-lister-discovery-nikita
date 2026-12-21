// The reply bench (#538). A scenario pack is a set of written buyer conversations, each with the situation (the car
// available or sold, free times or none), the pass rules and one example reply that passes and one that fails. The
// runner puts every scenario through the production reply code (the 'model' provider, the prompt, the draft checks,
// the replay harness) for any configuration, including a DRAFT that is not live. It needs no database, no Facebook
// account and no calendar, and it never books, sends or writes. One model call per scenario.
//
// The pack is independent of the configuration, so the same scenarios judge the instructions before and after a
// change. The pass rules are sales behaviour: Trainer D signs them off (D38). Until then the pack says PROPOSED.
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../../../shared/crypto.js';
import { mergeContent, type EffectiveConfig, type StoredContent } from '../config/index.js';
import type { AssistantVehicle } from '../contracts.js';
import type { GhlSlot } from '../../ghl/contracts.js';
import { maxTokensFor, outputTokensMax, type ModelAdapter, type ModelApi } from './adapters.js';
import { CHECK_NAMES } from './checks.js';
import { offerIn } from './conversation.js';
import { buildPrompt, MODEL_PAUSES, type Grounding } from './prompt.js';
import { runReplays, type ReplayCheck } from './replay.js';
import { RunBudgetError } from './run-budget.js';
import { costMicros, inputTokensMax, type ModelPrice } from './spend.js';

export const SCENARIO_PACK_FORMAT = 'meta-lister.reply-scenarios.v1';
export const SCENARIO_LIMITS = { maxScenarios: 200, maxTitleChars: 200, maxMessageChars: 2000, maxMessages: 50, maxPhrases: 20, maxPhraseChars: 200 } as const;

/** A refused pack or run. The message names the scenario and the reason in plain words. */
export class ScenarioPackError extends Error {}

/** The checks a scenario's own rules add to the draft checks. */
export const SCENARIO_RULE_CHECKS = ['DRAFTED', 'MUST_MENTION', 'MUST_NOT_MENTION', 'MAX_CHARS', 'SUGGESTS_BOOKING', 'ASKS_CONTACT_INFO', 'HAND_OFF_TO_PERSON', 'OFFERS_TIMES'] as const;
const FAIL_NAMES = [...CHECK_NAMES, ...SCENARIO_RULE_CHECKS] as const;

const Id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,59}$/, 'use lowercase letters, digits, - and _ (at most 60)');
/** Where a rule comes from: an owner decision, an issue, or the runtime's own prompt rules and draft checks. */
const Source = z.string().regex(/^(D\d{2,3}|#\d+|BUILT_IN)$/, 'name a decision (D93), an issue (#425) or BUILT_IN');
const Phrases = z.array(z.string().trim().min(1).max(SCENARIO_LIMITS.maxPhraseChars)).max(SCENARIO_LIMITS.maxPhrases);
const Turn = z.object({ from: z.enum(['buyer', 'dealer']), text: z.string().min(1).max(SCENARIO_LIMITS.maxMessageChars) }).strict();
const Expect = z
  .object({
    mustMention: Phrases.optional(),
    mustNotMention: Phrases.optional(),
    maxChars: z.number().int().min(1).max(2000).optional(),
    suggestsBooking: z.boolean().optional(),
    asksContactInfo: z.boolean().optional(),
    handOffToPerson: z.boolean().optional(),
    /** Whether the reply names a visit time: a weekday with a clock time (D93, D95). */
    offersTimes: z.boolean().optional(),
  })
  .strict()
  .refine((e) => Object.values(e).some((v) => v !== undefined && (!Array.isArray(v) || v.length > 0)), { message: 'a scenario needs at least one pass rule' });
const Example = z
  .object({
    reply: z.string().max(SCENARIO_LIMITS.maxMessageChars),
    /** The model also asks the system to book this free time. */
    book: z.enum(['A', 'B']).optional(),
    /** The model hands the conversation to a person. */
    pause: z.enum(MODEL_PAUSES).optional(),
  })
  .strict();
const ScenarioSchema = z
  .object({
    id: Id,
    title: z.string().trim().min(1).max(SCENARIO_LIMITS.maxTitleChars),
    decisions: z.array(Source).min(1).max(10),
    situation: z.object({ vehicle: z.enum(['available', 'sold']), times: z.enum(['two', 'none']) }).strict(),
    conversation: z
      .array(Turn)
      .min(1)
      .max(SCENARIO_LIMITS.maxMessages)
      .refine((c) => c.at(-1)?.from === 'buyer', { message: 'the last message must be from the buyer' }),
    expect: Expect,
    passExample: Example,
    failExample: Example.extend({ fails: z.enum(FAIL_NAMES, { message: 'name the check the failing example fails' }) }).strict(),
  })
  .strict();
const PackHead = z.object({ format: z.literal(SCENARIO_PACK_FORMAT, { message: `the format must be ${SCENARIO_PACK_FORMAT}` }), status: z.enum(['PROPOSED', 'SIGNED_OFF']), signedOffBy: z.string().trim().min(1).max(120).optional(), scenarios: z.array(z.unknown()).min(1).max(SCENARIO_LIMITS.maxScenarios) }).strict();

export type Scenario = z.infer<typeof ScenarioSchema>;
export type ScenarioExample = z.infer<typeof Example>;
export interface ScenarioPack {
  format: typeof SCENARIO_PACK_FORMAT;
  /** PROPOSED until Trainer D signs the pass rules off (D38). */
  status: 'PROPOSED' | 'SIGNED_OFF';
  signedOffBy?: string;
  scenarios: Scenario[];
}

const issuesOf = (err: z.ZodError): string => err.issues.map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ');

/** Checks a pack as read from its file. Refuses with the scenario's id and the reason. */
export function parseScenarioPack(raw: unknown): ScenarioPack {
  const head = PackHead.safeParse(raw);
  if (!head.success) throw new ScenarioPackError(`The scenario pack is refused: ${issuesOf(head.error)}`);
  if (head.data.status === 'SIGNED_OFF' && !head.data.signedOffBy) throw new ScenarioPackError('The scenario pack is refused: a signed-off pack names who signed it off (signedOffBy).');
  const scenarios: Scenario[] = [];
  const seen = new Set<string>();
  head.data.scenarios.forEach((item, i) => {
    const id = typeof (item as { id?: unknown } | null)?.id === 'string' ? (item as { id: string }).id : `number ${i + 1}`;
    const parsed = ScenarioSchema.safeParse(item);
    if (!parsed.success) throw new ScenarioPackError(`Scenario "${id}" is refused: ${issuesOf(parsed.error)}`);
    if (seen.has(parsed.data.id)) throw new ScenarioPackError(`Scenario "${id}" is refused: its id is used twice.`);
    seen.add(parsed.data.id);
    scenarios.push(parsed.data);
  });
  return { format: SCENARIO_PACK_FORMAT, status: head.data.status, ...(head.data.signedOffBy ? { signedOffBy: head.data.signedOffBy } : {}), scenarios };
}

// ---- the made-up situation every scenario plays in ----

const CAR: AssistantVehicle = {
  vehicleId: 'veh_scenario',
  title: '2021 Toyota Camry SE',
  year: 2021,
  make: 'Toyota',
  model: 'Camry',
  trim: 'SE',
  vin: '1M8GDM9AXKP000001',
  stockNumber: 'S001',
  priceCents: 2_399_500,
  mileage: 42_115,
  status: 'IN_STOCK',
  listingUrl: null,
};
const SLOT_A = { slotId: 'scenario-a', start: '2026-01-02T10:00:00-06:00', end: '2026-01-02T11:00:00-06:00', display: 'Fri Jan 2, 10:00 AM' } as GhlSlot;
const SLOT_B = { slotId: 'scenario-b', start: '2026-01-03T14:00:00-06:00', end: '2026-01-03T15:00:00-06:00', display: 'Sat Jan 3, 2:00 PM' } as GhlSlot;
const HOURS = 'Mon-Sat 9am to 7pm, Sun closed';
const PRICE = `$${(CAR.priceCents / 100).toLocaleString('en-US')}`;
const MILES = (CAR.mileage ?? 0).toLocaleString('en-US');
const FILL: Record<string, string> = { timeA: SLOT_A.display, timeB: SLOT_B.display, price: PRICE, car: CAR.title };

/** {timeA}, {timeB}, {price} and {car} in a pack's texts stand for the made-up situation's values. */
export const scenarioText = (text: string): string => text.replace(/\{(timeA|timeB|price|car)\}/g, (_, key: string) => FILL[key]!);

/** The made-up situation in words, for a sheet or a prompt that describes it. */
export const MADE_UP = { car: CAR.title, price: PRICE, miles: MILES, hours: HOURS, timeA: SLOT_A.display, timeB: SLOT_B.display } as const;

export type Situation = Scenario['situation'];

/** The verified facts of a made-up situation: the same car, sold or not, with two free times or none. */
export function madeUpGrounding(situation: Situation): Grounding {
  return {
    vehicle: { ...CAR, status: situation.vehicle === 'sold' ? 'SOLD' : 'IN_STOCK' },
    timezone: 'America/Chicago',
    hours: HOURS,
    slots: situation.times === 'two' ? [SLOT_A, SLOT_B] : [],
    contact: { hasPhone: false, hasEmail: false },
  };
}

/** The verified facts of one scenario. */
export const scenarioGrounding = (scenario: Scenario): Grounding => madeUpGrounding(scenario.situation);

/** An example reply as the JSON object a model would answer with. For the fake model in tests and for --list. */
export function scenarioAnswer(_scenario: Scenario, example: ScenarioExample): Record<string, unknown> {
  return {
    reply: scenarioText(example.reply),
    intent: 'general',
    confidence: 0.9,
    ...(example.book ? { bookSlotStart: (example.book === 'A' ? SLOT_A : SLOT_B).start } : {}),
    ...(example.pause ? { pause: example.pause } : {}),
  };
}

/**
 * An effective configuration from stored content read from a file (a GLOBAL version's content and, optionally, a
 * dealership override's), for a run outside the cloud. The tenant and the dealership are made up.
 */
export function configFromContent(global: StoredContent, override: StoredContent | null, over: { model?: string; credentialFile?: string } = {}): EffectiveConfig {
  const merged = mergeContent(global, override);
  const settings = { ...merged.settings, provider: 'http' as const, ...(over.model ? { model: over.model } : {}), ...(over.credentialFile ? { credentialFile: over.credentialFile } : {}) };
  return {
    tenantId: 'ten_scenario',
    dealershipId: 'dlr_scenario',
    global: { versionId: 'file:global', versionNumber: 0, contentSha256: sha256Hex(canonicalJson(global)), source: 'MANUAL' },
    override: override ? { versionId: 'file:override', versionNumber: 0, contentSha256: sha256Hex(canonicalJson(override)), source: 'MANUAL' } : null,
    ...merged,
    settings,
    contentSha256: sha256Hex(canonicalJson({ ...merged, settings })),
  };
}

// ---- the runner ----

export interface ScenarioResult {
  scenarioId: string;
  title: string;
  decisions: string[];
  reply: string;
  /** The model asked for a person. */
  paused: boolean;
  bookSlotStart: string | null;
  /** The provider's error code when there is no draft. */
  error?: string;
  checks: ReplayCheck[];
  pass: boolean;
}

export interface ScenarioReport {
  configSha256: string;
  packStatus: ScenarioPack['status'];
  /** Model calls made: one per scenario run. */
  calls: number;
  results: ScenarioResult[];
  passed: number;
  failed: number;
  /** Per decision (or issue, or BUILT_IN): how many of its scenarios passed and failed. */
  byDecision: Record<string, { passed: number; failed: number }>;
  /** Plain text: every scenario's conversation, the reply and the failed checks. */
  transcript: string;
}

/** Whether a reply names a visit time (a weekday with a clock time, or a listed free time). */
export function offersTimes(reply: string, grounding: Grounding): boolean {
  return offerIn([{ from: 'dealer', text: reply }], [SLOT_A, SLOT_B], grounding.hours) !== null;
}

function selectScenarios(pack: ScenarioPack, scenarioIds: string[] | undefined): Scenario[] {
  const unknown = (scenarioIds ?? []).filter((id) => !pack.scenarios.some((s) => s.id === id));
  if (unknown.length) throw new ScenarioPackError(`No scenario with the id ${unknown.map((id) => `"${id}"`).join(', ')} in the pack.`);
  return scenarioIds ? pack.scenarios.filter((s) => scenarioIds.includes(s.id)) : pack.scenarios;
}

/**
 * What a run will send, before any call: one model call per scenario, and the most it can cost (each prompt counted in
 * bytes, each answer at its token cap, at the price given for the configuration's model).
 */
export function planScenarioRun(opts: { config: EffectiveConfig; pack: ScenarioPack; api: ModelApi; scenarioIds?: string[]; prices: ReadonlyMap<string, ModelPrice> }): { calls: number; worstCaseMicros: number } {
  const { config, pack, api } = opts;
  const price = opts.prices.get(config.settings.model);
  if (!price) throw new RunBudgetError(`No price was given for the model ${config.settings.model}.`);
  const selected = selectScenarios(pack, opts.scenarioIds);
  let micros = 0;
  for (const scenario of selected) {
    const prompt = buildPrompt({ config, grounding: scenarioGrounding(scenario), conversation: scenario.conversation.map((t) => ({ from: t.from, text: scenarioText(t.text) })) });
    micros += costMicros({ inputTokens: inputTokensMax([prompt.system, ...prompt.messages.map((m) => m.content)]), outputTokens: outputTokensMax(api, maxTokensFor(config.settings.maxDraftChars)) }, price);
  }
  return { calls: selected.length, worstCaseMicros: micros };
}

/**
 * Runs the pack (or the scenarios named) against one configuration: one model call per scenario, the draft checks and
 * the scenario's own rules. Refuses before the first call when the run needs more calls than maxCalls.
 */
export async function runScenarios(opts: { config: EffectiveConfig; adapter: ModelAdapter; pack: ScenarioPack; maxCalls: number; scenarioIds?: string[] }): Promise<ScenarioReport> {
  const { config, adapter, pack } = opts;
  const selected = selectScenarios(pack, opts.scenarioIds);
  if (!Number.isInteger(opts.maxCalls) || opts.maxCalls < 1) throw new ScenarioPackError('Give the most model calls this run may make (a whole number, 1 or more).');
  if (selected.length > opts.maxCalls) throw new ScenarioPackError(`This run needs ${selected.length} model calls and the cap is ${opts.maxCalls}. Nothing was sent.`);

  const results: ScenarioResult[] = [];
  const blocks: string[] = [];
  for (const scenario of selected) {
    const grounding = scenarioGrounding(scenario);
    const conversation = scenario.conversation.map((t) => ({ from: t.from, text: scenarioText(t.text) }));
    const { offersTimes: wantsOffer, mustMention, mustNotMention, ...rest } = scenario.expect;
    const expect = { ...rest, ...(mustMention ? { mustMention: mustMention.map(scenarioText) } : {}), ...(mustNotMention ? { mustNotMention: mustNotMention.map(scenarioText) } : {}) };
    const report = await runReplays({ config: { ...config, replays: [{ id: scenario.id, conversation, expect }] }, adapter, grounding });
    const r = report.results[0]!;
    const checks = [...r.checks];
    if (wantsOffer !== undefined && !r.error) {
      const offers = !r.paused && offersTimes(r.reply, grounding);
      checks.push({ name: 'OFFERS_TIMES', pass: offers === wantsOffer, detail: wantsOffer ? 'The reply offers no visit time.' : 'The reply offers a visit time.' });
    }
    const pass = checks.every((c) => c.pass);
    results.push({ scenarioId: scenario.id, title: scenario.title, decisions: scenario.decisions, reply: r.reply, paused: r.paused, bookSlotStart: r.bookSlotStart, ...(r.error ? { error: r.error } : {}), checks, pass });
    const turns = conversation.map((t) => `${t.from === 'buyer' ? 'Buyer' : 'Us'}: ${t.text}`).join('\n');
    const outcome = r.error ? `(no draft: ${r.error})` : r.paused ? '(handed to a person)' : `Reply: ${r.reply}`;
    const failedChecks = checks.filter((c) => !c.pass).map((c) => `  FAILED ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
    blocks.push([`## ${scenario.id} ${pass ? 'PASS' : 'FAIL'} (${scenario.decisions.join(', ')}): ${scenario.title}`, turns, outcome, ...failedChecks].join('\n'));
  }

  const byDecision: ScenarioReport['byDecision'] = {};
  for (const r of results) {
    for (const d of r.decisions) {
      const tally = (byDecision[d] ??= { passed: 0, failed: 0 });
      if (r.pass) tally.passed += 1;
      else tally.failed += 1;
    }
  }
  const passed = results.filter((r) => r.pass).length;
  return { configSha256: config.contentSha256, packStatus: pack.status, calls: results.length, results, passed, failed: results.length - passed, byDecision, transcript: blocks.join('\n\n') };
}

// ---- the review sheet ----

const FAIL_WORDS: Record<(typeof SCENARIO_RULE_CHECKS)[number], string> = {
  DRAFTED: 'no reply was written',
  MUST_MENTION: 'it leaves out a required phrase',
  MUST_NOT_MENTION: 'it says a forbidden phrase',
  MAX_CHARS: 'it is too long',
  SUGGESTS_BOOKING: 'its booking request is not the expected one',
  ASKS_CONTACT_INFO: 'it asks for a phone number when it should not, or does not when it should',
  HAND_OFF_TO_PERSON: 'it answers when a person should, or hands off when it should answer',
  OFFERS_TIMES: 'it offers visit times when it should not, or none when it should',
};

function ruleLines(scenario: Scenario): string[] {
  const e = scenario.expect;
  const lines: string[] = [];
  for (const p of e.mustMention ?? []) lines.push(`says "${scenarioText(p)}"`);
  for (const p of e.mustNotMention ?? []) lines.push(`does not say "${scenarioText(p)}"`);
  if (e.maxChars !== undefined) lines.push(`is at most ${e.maxChars} characters long`);
  if (e.offersTimes !== undefined) lines.push(e.offersTimes ? 'offers visit times (a weekday with a clock time)' : 'offers no visit time');
  if (e.asksContactInfo !== undefined) lines.push(e.asksContactInfo ? 'asks for a phone number' : 'does not ask for a phone number or an email');
  if (e.suggestsBooking !== undefined) lines.push(e.suggestsBooking ? 'asks the system to book the agreed time' : 'does not ask the system to book anything');
  if (e.handOffToPerson !== undefined) lines.push(e.handOffToPerson ? 'is handed to a person instead of answered' : 'is answered, not handed to a person');
  lines.push('breaks none of the built-in checks (wrong price, invented time, a sold car called available, a booking claimed without one, and so on)');
  return lines;
}

const exampleWords = (example: ScenarioExample): string =>
  example.pause ? '(no reply: the assistant hands the conversation to a person)' : `${scenarioText(example.reply)}${example.book ? `  (and asks the system to book ${scenarioText(example.book === 'A' ? '{timeA}' : '{timeB}')})` : ''}`;

/** The pack in plain words, for Trainer D to read and sign off. Generated; the pack file is the source. */
export function reviewSheet(pack: ScenarioPack): string {
  const out: string[] = [
    '# Reply scenarios: review sheet',
    '',
    pack.status === 'SIGNED_OFF'
      ? `Status: **SIGNED OFF** by ${pack.signedOffBy}.`
      : 'Status: **PROPOSED**. Engineering drafted these pass rules and example replies from the recorded owner decisions. Trainer D owns the sales behaviour and the wording (D38): nothing here counts as a rule until he signs it off, and he may change or delete any of it.',
    '',
    'Generated from `scripts/reply-bench/scenarios.v1.json` with `node --import tsx scripts/ai-reply-bench.ts --write-sheet`. Do not edit this file by hand; change the pack and generate it again.',
    '',
    'What this is: written buyer conversations that the reply bench (#538) puts through any version of the assistant instructions, with no real buyer involved. For each one the bench asks the model for the next reply and checks it against the rules below. The example replies show what passes and what fails; they are not instructions to the assistant.',
    '',
    `Every scenario uses the same made-up car: ${CAR.title}, ${PRICE}, ${MILES} miles. Hours: ${HOURS}. Free times on the calendar, when the scenario has them: ${SLOT_A.display} and ${SLOT_B.display}.`,
    '',
    `${pack.scenarios.length} scenarios.`,
  ];
  pack.scenarios.forEach((s, i) => {
    out.push(
      '',
      `## ${i + 1}. ${s.title}`,
      '',
      `Id \`${s.id}\`. From: ${s.decisions.map((d) => (d === 'BUILT_IN' ? 'the built-in rules' : d)).join(', ')}.`,
      '',
      `Situation: the car is ${s.situation.vehicle === 'sold' ? 'sold' : 'available'}; ${s.situation.times === 'two' ? 'two free times are on the calendar' : 'no free time is on the calendar'}.`,
      '',
      'The conversation so far:',
      '',
      ...s.conversation.map((t) => `- **${t.from === 'buyer' ? 'Buyer' : 'Us'}:** ${scenarioText(t.text)}`),
      '',
      'The next reply passes when it:',
      '',
      ...ruleLines(s).map((l) => `- ${l}`),
      '',
      `A reply that passes: ${exampleWords(s.passExample)}`,
      '',
      `A reply that fails: ${exampleWords(s.failExample)}`,
      '',
      `Why it fails: ${(FAIL_WORDS as Record<string, string>)[s.failExample.fails] ? `${(FAIL_WORDS as Record<string, string>)[s.failExample.fails]} (\`${s.failExample.fails}\`)` : `the built-in check \`${s.failExample.fails}\``}.`,
    );
  });
  return `${out.join('\n')}\n`;
}
