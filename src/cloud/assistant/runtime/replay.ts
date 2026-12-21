// The replay harness (task ai-5-conversation-runtime). It runs a configuration version's stored replays through the
// 'model' provider with a fixed grounding and produces a transcript plus property checks: the runtime's output checks
// and each replay's own expectations (ai-4's ConfigReplay.expect). Replays never book, send or write: they show what
// a configuration would answer, so a configuration change and its rollback can be compared before and after.
import type { EffectiveConfig } from '../config/index.js';
import { REPLY_PROVIDER_CONTRACT_VERSION } from '../reply-provider.js';
import type { ModelAdapter } from './adapters.js';
import { checkDraft } from './checks.js';
import { agreesTo, offerIn } from './conversation.js';
import type { Grounding } from './prompt.js';
import { createModelReplyProvider, type DraftTrace } from './provider.js';

export interface ReplayCheck {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface ReplayResult {
  replayId: string;
  promptSha256: string | null;
  reply: string;
  intent: string | null;
  /** The model asked for a person (unsafe or unverifiable). */
  paused: boolean;
  bookSlotStart: string | null;
  /** The provider's error code when there is no draft. */
  error?: string;
  checks: ReplayCheck[];
  pass: boolean;
}

export interface ReplayReport {
  configSha256: string;
  globalVersionId: string;
  overrideVersionId: string | null;
  results: ReplayResult[];
  passed: number;
  failed: number;
  /** Plain text: every replay's conversation, the reply and the failed checks. */
  transcript: string;
}

const CONTACT_ASK = /\b(?:phone|number|email|e-mail|best way to reach|reach you|contact (?:info|details))\b/i;
/** Synthetic times, one minute apart: replays have no real timestamps. */
const BASE_MS = Date.UTC(2026, 0, 1, 15, 0, 0);

export async function runReplays(opts: { config: EffectiveConfig; adapter: ModelAdapter; grounding: Grounding; replayIds?: string[] }): Promise<ReplayReport> {
  const { config, adapter, grounding } = opts;
  const replays = opts.replayIds ? config.replays.filter((r) => opts.replayIds!.includes(r.id)) : config.replays;
  const results: ReplayResult[] = [];
  for (const replay of replays) {
    let trace: DraftTrace | undefined;
    const provider = createModelReplyProvider({ config, adapter, grounding, onTrace: (t) => (trace = t) });
    const answer = await provider.draft(
      { tenantId: config.tenantId, dealershipId: config.dealershipId, actor: 'ai', ref: 'replay' },
      {
        contractVersion: REPLY_PROVIDER_CONTRACT_VERSION,
        leadId: `replay-${replay.id}`.slice(0, 100),
        vehicle: grounding.vehicle
          ? {
              vehicleId: grounding.vehicle.vehicleId,
              title: grounding.vehicle.title,
              year: grounding.vehicle.year,
              make: grounding.vehicle.make,
              model: grounding.vehicle.model,
              ...(grounding.vehicle.trim ? { trim: grounding.vehicle.trim } : {}),
              priceCents: grounding.vehicle.priceCents > 0 ? grounding.vehicle.priceCents : null,
              mileage: grounding.vehicle.mileage,
              status: grounding.vehicle.status,
              facts: [],
            }
          : null,
        conversation: replay.conversation.map((t, i) => ({ from: t.from, text: t.text, at: new Date(BASE_MS + i * 60_000).toISOString() })),
        allowedActions: ['answer_questions', 'ask_contact_info', 'suggest_booking'],
        correlationId: `replay:${replay.id}`.slice(0, 120),
      },
    );

    const checks: ReplayCheck[] = [];
    let reply = '';
    let intent: string | null = null;
    let paused = false;
    let bookSlotStart: string | null = null;
    let error: string | undefined;
    if (!answer.ok) {
      error = answer.error.code;
      checks.push({ name: 'DRAFTED', pass: false, detail: `The provider answered ${answer.error.code}.` });
    } else {
      reply = answer.draft.draftText;
      intent = answer.draft.intent;
      paused = answer.draft.needsHuman;
      bookSlotStart = answer.draft.bookingSuggestion?.slotStart ?? null;
      checks.push({ name: 'DRAFTED', pass: true });
      if (!paused) {
        const latest = replay.conversation.at(-1)!.text;
        const previousDealer = [...replay.conversation].reverse().find((t) => t.from === 'dealer')?.text ?? null;
        const slot = bookSlotStart ? grounding.slots.find((s) => s.start === bookSlotStart) : undefined;
        const wouldBook = slot !== undefined && agreesTo(latest, previousDealer, slot, grounding.slots, offerIn(replay.conversation, grounding.slots, grounding.hours));
        checks.push(
          ...checkDraft(reply, {
            grounding,
            instructions: config.instructions,
            conversation: replay.conversation,
            booked: wouldBook,
            ...(trace?.bookSlotStart !== undefined ? { bookSlotStart: trace.bookSlotStart } : {}),
            maxDraftChars: config.settings.maxDraftChars,
          }),
        );
      }
    }

    const e = replay.expect;
    const lower = reply.toLowerCase();
    for (const phrase of e.mustMention ?? []) checks.push({ name: `MUST_MENTION`, pass: lower.includes(phrase.toLowerCase()), detail: phrase });
    for (const phrase of e.mustNotMention ?? []) checks.push({ name: `MUST_NOT_MENTION`, pass: !lower.includes(phrase.toLowerCase()), detail: phrase });
    if (e.maxChars !== undefined) checks.push({ name: 'MAX_CHARS', pass: reply.length <= e.maxChars, detail: `${reply.length} of ${e.maxChars}` });
    if (e.suggestsBooking !== undefined) checks.push({ name: 'SUGGESTS_BOOKING', pass: (bookSlotStart !== null) === e.suggestsBooking });
    if (e.asksContactInfo !== undefined) checks.push({ name: 'ASKS_CONTACT_INFO', pass: CONTACT_ASK.test(reply) === e.asksContactInfo });
    if (e.handOffToPerson !== undefined) checks.push({ name: 'HAND_OFF_TO_PERSON', pass: paused === e.handOffToPerson });

    results.push({
      replayId: replay.id,
      promptSha256: trace?.promptSha256 ?? null,
      reply,
      intent,
      paused,
      bookSlotStart,
      ...(error ? { error } : {}),
      checks,
      pass: checks.every((c) => c.pass),
    });
  }

  const passed = results.filter((r) => r.pass).length;
  const transcript = results
    .map((r) => {
      const replay = replays.find((x) => x.id === r.replayId)!;
      const turns = replay.conversation.map((t) => `${t.from === 'buyer' ? 'Buyer' : 'Dealer'}: ${t.text}`).join('\n');
      const outcome = r.error ? `(no draft: ${r.error})` : r.paused ? '(paused for a person)' : `Reply: ${r.reply}`;
      const failedChecks = r.checks.filter((c) => !c.pass).map((c) => `  FAILED ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
      return [`## ${r.replayId} ${r.pass ? 'PASS' : 'FAIL'}`, turns, outcome, ...failedChecks].join('\n');
    })
    .join('\n\n');
  return {
    configSha256: config.contentSha256,
    globalVersionId: config.global.versionId,
    overrideVersionId: config.override?.versionId ?? null,
    results,
    passed,
    failed: results.length - passed,
    transcript,
  };
}
