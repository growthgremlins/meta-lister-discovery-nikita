// The budget of one bench run outside the cloud (#539): a hard cap on model calls and on dollars. The reply bench and the
// simulated buyers call a model through the raw adapter, so the cloud's daily spending cap (spend.ts, #489) does not see
// them. Every call of a run goes through wrap(): it cannot be skipped, because the runners take a RunBudget, not caps.
//
//  - Before a call: its worst case (the input as UTF-8 bytes, which no tokenizer exceeds; the output token cap the
//    request carries, OpenAI's reasoning headroom included; at the price given for that model) is added to what the run
//    has spent. When that would pass the dollar cap, or the call count is at its cap, the call is refused and the run
//    is stopped for good: every later call is refused too.
//  - After a call: the usage the provider reported is counted. Sent with no usage known: the worst case is counted.
//    Nothing sent (no key): nothing is counted.
//  - A model without a price is refused: fail closed, never a guess. Prices come from the person who runs it.
// The same arithmetic as spend.ts (costMicros, inputTokensMax, outputTokensMax), without the database.
import { outputTokensMax, type ModelAdapter, type ModelApi, type ModelCall, type ModelCallReport } from './adapters.js';
import { costMicros, inputTokensMax, type ModelPrice } from './spend.js';

/** A refused budget, price or dollar figure. The message says what is wrong in plain words. */
export class RunBudgetError extends Error {}

export interface BudgetStop {
  reason: 'CALL_CAP' | 'DOLLAR_CAP' | 'PRICE_MISSING';
  message: string;
}

export interface RunBudget {
  readonly maxCalls: number;
  readonly maxMicros: number;
  /** Requests that left for a model. */
  calls: number;
  /** Micro-dollars counted so far: reported usage, or the worst case where the provider reported none. */
  spentMicros: number;
  /** Set once a call is refused. The run ends there. */
  stop: BudgetStop | null;
  /** The models among these that have no price. */
  unpriced(models: readonly string[]): string[];
  /** The most one call can cost, in micro-dollars. Throws for a model without a price. */
  worstCase(api: ModelApi, call: Pick<ModelCall, 'model' | 'system' | 'messages' | 'maxTokens'>): number;
  /** The adapter every call of the run must go through. */
  wrap(adapter: ModelAdapter): ModelAdapter;
}

/** "$2.50"; below a cent, four decimals rounded up ("$0.0012"). */
export function formatUsd(micros: number): string {
  return micros % 10_000 === 0 ? `$${(micros / 1_000_000).toFixed(2)}` : `$${(Math.ceil(micros / 100) / 10_000).toFixed(4)}`;
}

/** A dollar figure from the command line ("2.50") in micro-dollars. Above zero. */
export function usdToMicros(text: string): number {
  if (!/^\d+(?:\.\d{1,6})?$/.test(text.trim())) throw new RunBudgetError(`"${text}" is not a dollar figure. Write it like 2.50.`);
  const micros = Math.round(Number(text) * 1_000_000);
  if (micros <= 0) throw new RunBudgetError('The dollar cap must be above 0.');
  return micros;
}

/** Prices from the command line, one per model: "<model>=<input>/<output>" in dollars per million tokens. */
export function parsePrices(args: readonly string[]): Map<string, ModelPrice> {
  const prices = new Map<string, ModelPrice>();
  for (const arg of args) {
    const at = arg.lastIndexOf('=');
    const model = at > 0 ? arg.slice(0, at).trim() : '';
    const m = /^(\d+(?:\.\d{1,6})?)\/(\d+(?:\.\d{1,6})?)$/.exec(at > 0 ? arg.slice(at + 1).trim() : '');
    if (!model || !m) throw new RunBudgetError(`"${arg}" is not a price. Write it as <model>=<input>/<output> in dollars per million tokens, for example my-model=1.25/10.`);
    const price = { input: Math.round(Number(m[1]) * 1_000_000), output: Math.round(Number(m[2]) * 1_000_000) };
    if (price.input <= 0 || price.output <= 0) throw new RunBudgetError(`The price of ${model} must be above 0.`);
    prices.set(model, price);
  }
  return prices;
}

export function createRunBudget(opts: { maxCalls: number; maxMicros: number; prices: ReadonlyMap<string, ModelPrice> }): RunBudget {
  if (!Number.isInteger(opts.maxCalls) || opts.maxCalls < 1) throw new RunBudgetError('Give the most model calls this run may make (a whole number, 1 or more).');
  if (!Number.isInteger(opts.maxMicros) || opts.maxMicros < 1) throw new RunBudgetError('Give the most dollars this run may spend (above 0).');
  const refused = (stop: BudgetStop) => ({ ok: false as const, code: stop.reason === 'PRICE_MISSING' ? ('AI_PRICE_MISSING' as const) : ('AI_DAILY_LIMIT' as const), message: stop.message });
  const budget: RunBudget = {
    maxCalls: opts.maxCalls,
    maxMicros: opts.maxMicros,
    calls: 0,
    spentMicros: 0,
    stop: null,
    unpriced: (models) => [...new Set(models)].filter((m) => !opts.prices.has(m)),
    worstCase(api, call) {
      const price = opts.prices.get(call.model);
      if (!price) throw new RunBudgetError(`No price was given for the model ${call.model}.`);
      return costMicros({ inputTokens: inputTokensMax([call.system, ...call.messages.map((m) => m.content)]), outputTokens: outputTokensMax(api, call.maxTokens) }, price);
    },
    wrap(inner) {
      return {
        api: inner.api,
        async complete(call) {
          if (budget.stop) return refused(budget.stop);
          const price = opts.prices.get(call.model);
          if (!price) return refused((budget.stop = { reason: 'PRICE_MISSING', message: `No price was given for the model ${call.model}. The run stops here.` }));
          if (budget.calls >= budget.maxCalls) return refused((budget.stop = { reason: 'CALL_CAP', message: `The run reached its cap of ${budget.maxCalls} model calls. The run stops here.` }));
          const worst = budget.worstCase(inner.api, call);
          if (budget.spentMicros + worst > budget.maxMicros) {
            return refused((budget.stop = { reason: 'DOLLAR_CAP', message: `The next model call could cost up to ${formatUsd(worst)}, and ${formatUsd(budget.spentMicros)} of the ${formatUsd(budget.maxMicros)} cap is counted. The run stops here.` }));
          }
          // Counted before the request leaves, so a crash in between cannot leave a sent call uncounted.
          budget.calls += 1;
          budget.spentMicros += worst;
          const seen: { report?: ModelCallReport } = {};
          try {
            return await inner.complete({
              ...call,
              report: (r) => {
                seen.report = r;
                call.report?.(r);
              },
            });
          } finally {
            // An adapter that reports nothing counts as sent with unknown usage: the worst case stays.
            const r = seen.report;
            if (r && !r.requested) {
              budget.calls -= 1;
              budget.spentMicros -= worst;
            } else if (r?.usage) {
              budget.spentMicros += costMicros(r.usage, price) - worst;
            }
          }
        },
      };
    },
  };
  return budget;
}
