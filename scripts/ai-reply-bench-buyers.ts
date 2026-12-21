/**
 * Simulated buyers (#539): a model plays each buyer persona over several turns against one assistant configuration,
 * through the production reply code, and the run reports how every conversation ended and which replies failed a check.
 * It tests instructions without waiting for a real buyer.
 *
 *   node --import tsx scripts/ai-reply-bench-buyers.ts --list           the personas and the rubric; calls no model
 *   node --import tsx scripts/ai-reply-bench-buyers.ts --write-sheet    writes docs/ai-training/REPLY_BUYERS.md
 *   node --import tsx scripts/ai-reply-bench-buyers.ts \
 *     --key-file <path outside every git checkout> --api anthropic|openai --config <global content .json> \
 *     --model <assistant model id> --buyer-model <model id> [--judge-model <model id>] \
 *     --price <model id>=<input>/<output>... --max-calls <n> --max-usd <dollars> \
 *     [--turns <n>] [--override <override content .json>] [--pack <file.json>] [--persona <id>]... [--base-url https://...]
 *   ... --plan (with the same arguments, no --key-file)   the most calls and the worst-case cost; calls no model
 *
 * A real run is a paid model run. It is a manual, owner-approved tool: NOT RUN by any test, CI step or task. Before one:
 * the price, a dollar figure, a cap and the owner's yes (AGENTS.md; docs/dev/LESSONS.md lesson 2).
 *   - per conversation at most --turns replies of the assistant (default 6), one buyer message between them and, with
 *     --judge-model, one grading call. No retry;
 *   - every model used needs a --price (dollars per million tokens, input/output); a model without one is refused
 *     before the first request;
 *   - the most calls the run can make and its worst-case cost are printed before the first request. Every request goes
 *     through the run's budget (run-budget.ts): --max-calls and --max-usd are required and cannot be skipped, and the
 *     run stops for good at whichever comes first and says so. The cloud's daily spending cap (#489) does not see this
 *     script, so these two caps are its only limit;
 *   - a made-up car, made-up hours and two made-up free times. No database, no GHL, no Facebook, no booking, no send.
 *     No real buyer text: the personas are written from the kinds of message leads send;
 *   - the key is read from the file by the adapter, sent only in the model API's own header and never printed; the key
 *     file must be outside every git checkout. One key serves all three roles, so they use one API;
 *   - the output is labelled SIMULATED BUYERS, MADE-UP DATA. It is never evidence of a live reply, and a judge's
 *     verdict is a model's opinion. The personas and the rubric stay PROPOSED until Trainer D signs them off (D38).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseContent } from '../src/cloud/assistant/config/index.js';
import { BUYER_RUN_LABEL, buyerSheet, parseBuyerPack, planBuyerRun, runBuyers } from '../src/cloud/assistant/runtime/buyers.js';
import { createModelAdapter, MODEL_APIS, type ModelApi } from '../src/cloud/assistant/runtime/index.js';
import { createRunBudget, formatUsd, parsePrices, usdToMicros } from '../src/cloud/assistant/runtime/run-budget.js';
import { configFromContent } from '../src/cloud/assistant/runtime/scenarios.js';
import { keyFileProblem, parseArgs } from './reply-bench/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PACK = path.join(ROOT, 'scripts', 'reply-bench', 'buyers.v1.json');
const SHEET = path.join(ROOT, 'docs', 'ai-training', 'REPLY_BUYERS.md');
const DEFAULT_TURNS = 6;
const USAGE =
  'usage: node --import tsx scripts/ai-reply-bench-buyers.ts --list | --write-sheet | [--plan] --key-file <path> --api anthropic|openai --config <file.json> --model <assistant model> --buyer-model <id> [--judge-model <id>] --price <model>=<input>/<output>... --max-calls <n> --max-usd <dollars> [--turns <n>] [--override <file.json>] [--pack <file.json>] [--persona <id>]... [--base-url https://...]\n  --price is in dollars per million tokens, one per model used. --plan prints the most calls and the worst-case cost and calls no model; it needs no --key-file.';

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), new Set(['list', 'write-sheet', 'plan']), USAGE);
  const one = (k: string) => a.get(k)?.at(-1);
  const pack = parseBuyerPack(JSON.parse(readFileSync(one('pack') ?? DEFAULT_PACK, 'utf8')));

  if (a.has('list')) {
    process.stdout.write(buyerSheet(pack));
    return 0;
  }
  if (a.has('write-sheet')) {
    writeFileSync(SHEET, buyerSheet(pack));
    console.log(`wrote ${path.relative(ROOT, SHEET)} (${pack.personas.length} personas, ${pack.rubric.length} rules, ${pack.status})`);
    return 0;
  }

  const planOnly = a.has('plan');
  const keyFile = one('key-file');
  const api = one('api');
  const model = one('model');
  const buyerModel = one('buyer-model');
  const judgeModel = one('judge-model');
  const configFile = one('config');
  if ((!keyFile && !planOnly) || !api || !model || !buyerModel || !configFile || !one('max-calls') || !one('max-usd') || !a.has('price')) {
    console.error(USAGE);
    return 2;
  }
  if (!(MODEL_APIS as readonly string[]).includes(api)) throw new Error('--api must be anthropic or openai.');
  const keyPath = keyFile ? path.resolve(keyFile) : null;
  const problem = keyFile && !planOnly ? keyFileProblem(keyFile) : null;
  if (problem) throw new Error(problem);

  const global = parseContent('GLOBAL', JSON.parse(readFileSync(configFile, 'utf8')));
  const overrideFile = one('override');
  const override = overrideFile ? parseContent('DEALERSHIP', JSON.parse(readFileSync(overrideFile, 'utf8'))) : null;
  const config = configFromContent(global, override, { model, ...(keyPath ? { credentialFile: path.basename(keyPath) } : {}) });

  const prices = parsePrices(a.get('price')!);
  const budget = createRunBudget({ maxCalls: Number(one('max-calls')), maxMicros: usdToMicros(one('max-usd')!), prices });
  const maxTurns = one('turns') === undefined ? DEFAULT_TURNS : Number(one('turns'));
  const personaIds = a.get('persona') ? [...new Set(a.get('persona'))] : undefined;
  const plan = planBuyerRun({ config, pack, api: api as ModelApi, buyerModel, ...(judgeModel ? { judgeModel } : {}), maxTurns, ...(personaIds ? { personaIds } : {}), prices });

  console.log(`# ${BUYER_RUN_LABEL}${planOnly ? ', PLAN ONLY, NO MODEL CALLED' : ''}`);
  console.log(`api: ${api}  assistant: ${model}  buyer: ${buyerModel}  judge: ${judgeModel ?? 'none'}  pack: ${pack.status}, ${pack.personas.length} personas`);
  console.log(`This run makes at most ${plan.maxCalls} model calls (cap ${budget.maxCalls}): ${plan.conversations} conversations of at most ${maxTurns} replies each.`);
  console.log(`Worst-case cost at the prices given: ${formatUsd(plan.worstCaseMicros)} (hard cap ${formatUsd(budget.maxMicros)}). The worst case has every conversation reach the turn limit, counts every prompt in bytes and every answer at its token limit; a real run costs less.`);
  if (plan.maxCalls > budget.maxCalls || plan.worstCaseMicros > budget.maxMicros) console.log('The plan is above a cap: the run stops for good at the first cap it reaches, and the conversations after that point do not run.');
  console.log('');
  if (planOnly) return 0;

  const baseUrl = one('base-url');
  const adapter = createModelAdapter({ api: api as ModelApi, credentialDir: path.dirname(keyPath!), ...(baseUrl ? { baseUrl } : {}) });
  // runBuyers puts every call through the budget: the caps cannot be skipped.
  const report = await runBuyers({ config, adapter, pack, buyerModel, ...(judgeModel ? { judgeModel } : {}), maxTurns, budget, ...(personaIds ? { personaIds } : {}) });

  console.log(`config: ${report.configSha256}\n`);
  console.log(report.transcript);
  // 0 only when every conversation ran to its own end and failed no check.
  return report.conversations.every((c) => c.pass) && !report.stopped ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : 'failed');
    process.exit(2);
  },
);
