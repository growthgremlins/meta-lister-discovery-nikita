// The daily AI model spending cap of one cloud (#489, owner 2026-12-12: "an initial enforceable $10/day model spending
// limit"; "keep it lean"). Every model request the cloud makes passes meterModelCall: the conversation runtime's
// adapter (reply drafts, through meteredAdapter, which conversationRuntimeFor puts around every runtime it hands out),
// the operator's AI fallback and the duplicate-photo check. Nothing else in src/cloud talks to a model API
// (test/cloud.ai-spend.test.ts checks it).
//
//  - No cap set (META_LISTER_MODEL_DAILY_CAP_USD unset): nothing is counted or written; every call is made as before.
//  - Before a call: its worst case (the input as UTF-8 bytes, which no tokenizer exceeds, plus a fixed bound per
//    picture; the output token cap the request carries, OpenAI's reasoning headroom included; at the configured
//    price) is reserved with one conditional UPDATE of the day's row in a transaction. When today's spend plus the
//    worst case would pass the cap the call is refused (AI_DAILY_LIMIT) and no request is made. A model without a
//    configured price is refused (AI_PRICE_MISSING): fail closed, never a guess.
//  - After a call: the reservation settles to the usage the provider reported. Sent with no usage known (a timeout, an
//    error, a missing usage block, a crash): the worst case stays counted. Nothing sent: released.
//  - The day is the UTC day: the cap is one figure for the whole cloud, across dealerships in several time zones, and
//    the providers' usage pages count in UTC. It resets at 00:00 UTC (4 PM Pacific in winter, 5 PM in summer).
//  - The spend lives in the database (migration 0056): a restart neither resets nor loses it. Only the settings are
//    held in memory. Records hold ids, model, token counts, cost and times, never the prompt, the answer or the key.
import { newId } from '../../../shared/ids.js';
import { silentLogger, type Logger } from '../../../shared/log.js';
import type { Cloud } from '../../context.js';
import { outputTokensMax, type ModelAdapter, type ModelApi, type ModelCallReport, type ModelResult, type ModelUsage } from './adapters.js';

export const MODEL_DAILY_CAP_SETTING = 'META_LISTER_MODEL_DAILY_CAP_USD';
export const MODEL_PRICES_SETTING = 'META_LISTER_MODEL_PRICES';

/** A price in micro-dollars per million tokens (USD 1.25 per million = 1_250_000). */
export interface ModelPrice {
  input: number;
  output: number;
}

export interface ModelSpendSettings {
  /** The daily cap in micro-dollars (USD 10 = 10_000_000). */
  capMicros: number;
  /** By model id, exactly as the model is named in the request. */
  prices: ReadonlyMap<string, ModelPrice>;
}

export type SpendRefusalCode = 'AI_DAILY_LIMIT' | 'AI_PRICE_MISSING';

export const SPEND_REFUSAL_MESSAGES: Readonly<Record<SpendRefusalCode, string>> = {
  AI_DAILY_LIMIT: 'AI paused for today: the daily spending limit for the AI model is reached.',
  AI_PRICE_MISSING: 'AI paused: a daily spending limit is set, but this AI model has no price set.',
};

/** Worst-case input tokens of one picture: GPT-4o mini's high-detail maximum (2,833 + 8 tiles x 5,667) rounded up. */
export const IMAGE_TOKENS_MAX = 50_000;
/** Worst-case tokens a request adds around each text (role markers) and once (the request's own framing). */
const TOKENS_PER_TEXT = 16;
const TOKENS_PER_REQUEST = 32;

const MAX_CAP_USD = 1_000_000;
const MAX_PRICE_USD = 10_000;
/** The same rule as a configuration's model id (config/schema.ts). */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/;
const DECIMAL = /^(\d{1,7})(?:\.(\d{1,6}))?$/;

/** A decimal USD amount as whole micro-dollars, or null. No floating point. */
function micros(text: string): number | null {
  const m = DECIMAL.exec(text);
  if (!m) return null;
  return Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(6, '0'));
}

/**
 * The cap and prices from the environment. No cap: { settings: null } (prices alone count nothing). A bad value is a
 * problem naming the setting, never the value.
 */
export function parseModelSpendSettings(env: Record<string, string | undefined>): { settings: ModelSpendSettings | null } | { problem: string } {
  const capText = (env[MODEL_DAILY_CAP_SETTING] ?? '').trim();
  if (capText === '') return { settings: null };
  const capMicros = micros(capText);
  if (capMicros === null || capMicros > MAX_CAP_USD * 1_000_000) {
    return { problem: `${MODEL_DAILY_CAP_SETTING} must be an amount in US dollars from 0 to ${MAX_CAP_USD}, with at most 6 decimals and no $ sign` };
  }
  const prices = new Map<string, ModelPrice>();
  const entries = (env[MODEL_PRICES_SETTING] ?? '').split(',').map((e) => e.trim()).filter((e) => e !== '');
  for (const [n, entry] of entries.entries()) {
    const bad = { problem: `${MODEL_PRICES_SETTING} entry ${n + 1} must be model=input/output, in US dollars per million tokens (at most ${MAX_PRICE_USD}, 6 decimals)` };
    const at = entry.lastIndexOf('=');
    if (at <= 0) return bad;
    const model = entry.slice(0, at).trim();
    const pair = entry.slice(at + 1).split('/').map((p) => p.trim());
    if (!MODEL_ID.test(model) || pair.length !== 2) return bad;
    const [input, output] = pair.map((p) => micros(p));
    if (input === null || output === null || input === undefined || output === undefined) return bad;
    if (input > MAX_PRICE_USD * 1_000_000 || output > MAX_PRICE_USD * 1_000_000) return bad;
    if (prices.has(model)) return { problem: `${MODEL_PRICES_SETTING} names a model twice (entry ${n + 1})` };
    prices.set(model, { input, output });
  }
  return { settings: { capMicros, prices } };
}

/** Whole micro-dollars, rounded up: tokens times micro-dollars per million tokens. */
export function costMicros(usage: Pick<ModelUsage, 'inputTokens' | 'outputTokens'>, price: ModelPrice): number {
  return Math.ceil((usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000);
}

/** An upper bound of a request's input tokens: a token is at least one UTF-8 byte, plus framing and pictures. */
export function inputTokensMax(texts: readonly string[], images = 0): number {
  return TOKENS_PER_REQUEST + texts.reduce((n, t) => n + Buffer.byteLength(t, 'utf8') + TOKENS_PER_TEXT, 0) + images * IMAGE_TOKENS_MAX;
}

/** The UTC day of a moment, YYYY-MM-DD. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

interface SpendState {
  settings: ModelSpendSettings;
  now: () => Date;
  logger: Logger;
}

const attached = new WeakMap<Cloud, SpendState>();

/** main.ts attaches the parsed settings once at start; tests attach their own cap and clock. Null: no cap. */
export function attachModelSpend(cloud: Cloud, settings: ModelSpendSettings | null, opts: { now?: () => Date; logger?: Logger } = {}): void {
  if (settings === null) attached.delete(cloud);
  else attached.set(cloud, { settings, now: opts.now ?? (() => new Date()), logger: (opts.logger ?? silentLogger).child({ component: 'model-spend' }) });
}

/** The cap of this cloud, or null when none is set. */
export function modelSpendFor(cloud: Cloud): ModelSpendSettings | null {
  return attached.get(cloud)?.settings ?? null;
}

/** The UTC day the cap counts right now (the attached clock, else the process clock). */
export function modelSpendDay(cloud: Cloud): string {
  return utcDay((attached.get(cloud)?.now ?? (() => new Date()))());
}

export type ModelFeature = 'REPLY_DRAFT' | 'OPERATOR_ASSIST' | 'PHOTO_CHECK';

export interface MeteredCall {
  feature: ModelFeature;
  api: ModelApi;
  model: string;
  tenantId: string;
  dealershipId?: string | null;
  deviceId?: string | null;
  accountId?: string | null;
  correlationId?: string | null;
  /** The worst case of this request: see inputTokensMax and outputTokensMax. */
  inputTokensMax: number;
  outputTokensMax: number;
}

/** What the request did: its result, whether anything was sent, the reported usage and a short outcome code. */
export interface Sent<T> {
  result: T;
  requested: boolean;
  usage: ModelUsage | null;
  outcome: string;
}

export type Metered<T> = { ok: true; result: T } | { ok: false; code: SpendRefusalCode; message: string };

/**
 * The one choke point: reserve the worst case, send, settle. With no cap set it only sends. Refused calls make no
 * request. Each call (a retry or a draft again included) reserves on its own. A failure to settle keeps the worst case.
 */
export async function meterModelCall<T>(cloud: Cloud, call: MeteredCall, send: () => Promise<Sent<T>>): Promise<Metered<T>> {
  const state = attached.get(cloud);
  if (!state) return { ok: true, result: (await send()).result };
  const day = utcDay(state.now());
  const ids = { feature: call.feature, model: call.model, tenantId: call.tenantId, dealershipId: call.dealershipId ?? undefined, correlationId: call.correlationId ?? undefined };
  const price = state.settings.prices.get(call.model);
  const worst = price ? costMicros({ inputTokens: call.inputTokensMax, outputTokens: call.outputTokensMax }, price) : 0;
  const callId = newId('mcall');

  const reserved = await cloud.db.tx(async (tx) => {
    await tx.query('INSERT INTO model_spend_days (day) VALUES ($1::date) ON CONFLICT (day) DO NOTHING', [day]);
    // One statement checks and adds: a concurrent reservation waits on the row and then sees this one's amount.
    const room = price
      ? await tx.one(
          `UPDATE model_spend_days SET spent_micros = spent_micros + $2::bigint, calls = calls + 1, updated_at = now()
            WHERE day = $1::date AND spent_micros + $2::bigint <= $3::bigint RETURNING spent_micros`,
          [day, worst, state.settings.capMicros],
        )
      : undefined;
    if (!room) {
      await tx.query('UPDATE model_spend_days SET refused = refused + 1, updated_at = now() WHERE day = $1::date', [day]);
      return false;
    }
    await tx.query(
      `INSERT INTO model_calls (call_id, day, tenant_id, dealership_id, device_id, account_id, correlation_id, feature, api, model, state, reserved_micros)
       VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, 'RESERVED', $11::bigint)`,
      [callId, day, call.tenantId, call.dealershipId ?? null, call.deviceId ?? null, call.accountId ?? null, call.correlationId?.slice(0, 200) ?? null, call.feature, call.api, call.model, worst],
    );
    return true;
  });
  if (!reserved) {
    const code: SpendRefusalCode = price ? 'AI_DAILY_LIMIT' : 'AI_PRICE_MISSING';
    state.logger.log('warn', 'model call refused', { ...ids, day, outcome: code, worstMicros: worst });
    return { ok: false, code, message: SPEND_REFUSAL_MESSAGES[code] };
  }

  let sent: Sent<T>;
  try {
    sent = await send();
  } catch (err) {
    await settle(cloud, state, callId, day, worst, { requested: true, usage: null, outcome: 'THREW' }, price!);
    throw err;
  }
  await settle(cloud, state, callId, day, worst, sent, price!);
  return { ok: true, result: sent.result };
}

async function settle(cloud: Cloud, state: SpendState, callId: string, day: string, worst: number, sent: Omit<Sent<unknown>, 'result'>, price: ModelPrice): Promise<void> {
  const how = !sent.requested ? 'RELEASED' : sent.usage ? 'SETTLED' : 'KEPT_WORST_CASE';
  const cost = how === 'RELEASED' ? 0 : how === 'SETTLED' ? costMicros(sent.usage!, price) : worst;
  try {
    await cloud.db.tx(async (tx) => {
      const row = await tx.one(
        `UPDATE model_calls SET state = $2, cost_micros = $3::bigint, input_tokens = $4, output_tokens = $5, reasoning_tokens = $6, outcome = $7, settled_at = now()
          WHERE call_id = $1 AND state = 'RESERVED' RETURNING reserved_micros`,
        [callId, how, cost, sent.usage?.inputTokens ?? null, sent.usage?.outputTokens ?? null, sent.usage?.reasoningTokens ?? null, sent.outcome.slice(0, 40)],
      );
      if (!row) return;
      await tx.query(
        `UPDATE model_spend_days SET spent_micros = greatest(0, spent_micros - $2::bigint + $3::bigint), calls = calls - $4::int, updated_at = now() WHERE day = $1::date`,
        [day, Number(row['reserved_micros']), cost, how === 'RELEASED' ? 1 : 0],
      );
    });
  } catch {
    // The reservation stays counted in full: the safe side of the cap.
    state.logger.log('warn', 'model call not settled', { callId, day, outcome: 'SETTLE_FAILED' });
  }
}

/**
 * The adapter with the cap in front of every call (reply drafts). conversationRuntimeFor wraps every runtime it hands out
 * with this while a cap is set. With no cap set it is the adapter itself.
 */
export function meteredAdapter(cloud: Cloud, inner: ModelAdapter): ModelAdapter {
  return {
    api: inner.api,
    async complete(call) {
      if (!modelSpendFor(cloud)) return inner.complete(call);
      if (!call.tenantId) return { ok: false, code: 'NOT_CONFIGURED', message: 'A model call under the daily spending limit needs its tenant.' };
      const seen: { report?: ModelCallReport } = {};
      const metered = await meterModelCall<ModelResult>(
        cloud,
        {
          feature: 'REPLY_DRAFT',
          api: inner.api,
          model: call.model,
          tenantId: call.tenantId,
          dealershipId: call.dealershipId ?? null,
          correlationId: call.correlationId ?? null,
          inputTokensMax: inputTokensMax([call.system, ...call.messages.map((m) => m.content)]),
          outputTokensMax: outputTokensMax(inner.api, call.maxTokens),
        },
        async () => {
          const result = await inner.complete({
            ...call,
            report: (r) => {
              seen.report = r;
              call.report?.(r);
            },
          });
          // An adapter that reports nothing (a stand-in) counts as sent with unknown usage: the worst case stays.
          return { result, requested: seen.report?.requested ?? true, usage: seen.report?.usage ?? null, outcome: result.ok ? 'OK' : result.code };
        },
      );
      return metered.ok ? metered.result : { ok: false, code: metered.code, message: metered.message };
    },
  };
}

export interface ModelSpendToday {
  /** The UTC day, YYYY-MM-DD. */
  day: string;
  /** Null when no cap is set. */
  capMicros: number | null;
  /** Settled cost plus the worst case of calls in flight. */
  spentMicros: number;
  calls: number;
  refused: number;
}

/** Today's figures from the database (the health page). */
export async function modelSpendToday(cloud: Cloud): Promise<ModelSpendToday> {
  const day = modelSpendDay(cloud);
  const row = await cloud.db.one('SELECT spent_micros, calls, refused FROM model_spend_days WHERE day = $1::date', [day]);
  return {
    day,
    capMicros: modelSpendFor(cloud)?.capMicros ?? null,
    spentMicros: Number(row?.['spent_micros'] ?? 0),
    calls: Number(row?.['calls'] ?? 0),
    refused: Number(row?.['refused'] ?? 0),
  };
}
