/**
 * The reply bench (#538): runs the scenario pack (written buyer conversations with pass rules) through one assistant
 * configuration and prints which scenarios pass. It tests instructions without waiting for a real buyer.
 *
 *   node --import tsx scripts/ai-reply-bench.ts --list                 the pack in plain words; calls no model
 *   node --import tsx scripts/ai-reply-bench.ts --write-sheet          writes docs/ai-training/REPLY_SCENARIOS.md
 *   node --import tsx scripts/ai-reply-bench.ts \
 *     --key-file <path outside every git checkout> --api anthropic|openai --model <model id> \
 *     --config <global content .json> --price <model id>=<input>/<output> --max-calls <n> --max-usd <dollars> \
 *     [--override <override content .json>] [--pack <file.json>] [--scenario <id>]... [--base-url https://...]
 *   ... --plan (with the same arguments, no --key-file)   the call count and the worst-case cost; calls no model
 *
 * A real run is a paid model run. It is a manual, owner-approved tool: NOT RUN by any test, CI step or task. Before one:
 * the price, a dollar figure, a cap and the owner's yes (AGENTS.md; docs/dev/LESSONS.md lesson 2).
 *   - one request per scenario (no retry). The call count and the worst-case cost at the prices given (dollars per
 *     million tokens) are printed before the first request, and the run is refused when either is above its cap;
 *   - every request goes through the run's budget (run-budget.ts): --max-calls and --max-usd are required and cannot
 *     be skipped. The cloud's daily spending cap (#489) does not see this script, so these two caps are its only limit;
 *   - a made-up car, made-up hours and two made-up free times. No database, no GHL, no Facebook, no booking, no send;
 *   - the key is read from the file by the adapter, sent only in the model API's own header and never printed; the key
 *     file must be outside every git checkout;
 *   - the output is labelled REPLY BENCH, MADE-UP DATA. It is never evidence of a live reply.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseContent } from '../src/cloud/assistant/config/index.js';
import { createModelAdapter, MODEL_APIS, type ModelApi } from '../src/cloud/assistant/runtime/index.js';
import { createRunBudget, formatUsd, parsePrices, usdToMicros } from '../src/cloud/assistant/runtime/run-budget.js';
import { configFromContent, parseScenarioPack, planScenarioRun, reviewSheet, runScenarios } from '../src/cloud/assistant/runtime/scenarios.js';
import { keyFileProblem, parseArgs } from './reply-bench/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PACK = path.join(ROOT, 'scripts', 'reply-bench', 'scenarios.v1.json');
const SHEET = path.join(ROOT, 'docs', 'ai-training', 'REPLY_SCENARIOS.md');
const USAGE =
  'usage: node --import tsx scripts/ai-reply-bench.ts --list | --write-sheet | [--plan] --key-file <path> --api anthropic|openai --model <id> --config <file.json> --price <model>=<input>/<output> --max-calls <n> --max-usd <dollars> [--override <file.json>] [--pack <file.json>] [--scenario <id>]... [--base-url https://...]\n  --price is in dollars per million tokens. --plan prints the call count and the worst-case cost and calls no model; it needs no --key-file.';

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2), new Set(['list', 'write-sheet', 'plan']), USAGE);
  const one = (k: string) => a.get(k)?.at(-1);
  const pack = parseScenarioPack(JSON.parse(readFileSync(one('pack') ?? DEFAULT_PACK, 'utf8')));

  if (a.has('list')) {
    process.stdout.write(reviewSheet(pack));
    return 0;
  }
  if (a.has('write-sheet')) {
    writeFileSync(SHEET, reviewSheet(pack));
    console.log(`wrote ${path.relative(ROOT, SHEET)} (${pack.scenarios.length} scenarios, ${pack.status})`);
    return 0;
  }

  const planOnly = a.has('plan');
  const keyFile = one('key-file');
  const api = one('api');
  const model = one('model');
  const configFile = one('config');
  if ((!keyFile && !planOnly) || !api || !model || !configFile || !one('max-calls') || !one('max-usd') || !a.has('price')) {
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
  const scenarioIds = a.get('scenario') ? [...new Set(a.get('scenario'))] : undefined;
  const plan = planScenarioRun({ config, pack, api: api as ModelApi, ...(scenarioIds ? { scenarioIds } : {}), prices });

  console.log(`# REPLY BENCH, ${planOnly ? 'PLAN ONLY, NO MODEL CALLED' : 'REAL MODEL'}, MADE-UP DATA (not a live reply)`);
  console.log(`api: ${api}  model: ${model}  pack: ${pack.status}, ${pack.scenarios.length} scenarios`);
  console.log(`This run makes ${plan.calls} model calls (cap ${budget.maxCalls}).`);
  console.log(`Worst-case cost at the prices given: ${formatUsd(plan.worstCaseMicros)} (hard cap ${formatUsd(budget.maxMicros)}). The worst case counts every prompt in bytes and every answer at its token limit; a real run costs less.\n`);
  if (plan.calls > budget.maxCalls) throw new Error(`This run needs ${plan.calls} model calls and the cap is ${budget.maxCalls}. Nothing was sent.`);
  if (plan.worstCaseMicros > budget.maxMicros) throw new Error(`This run could cost up to ${formatUsd(plan.worstCaseMicros)} and the cap is ${formatUsd(budget.maxMicros)}. Nothing was sent.`);
  if (planOnly) return 0;

  const baseUrl = one('base-url');
  // Every call goes through the budget: the caps cannot be skipped.
  const adapter = budget.wrap(createModelAdapter({ api: api as ModelApi, credentialDir: path.dirname(keyPath!), ...(baseUrl ? { baseUrl } : {}) }));
  const report = await runScenarios({ config, adapter, pack, maxCalls: budget.maxCalls, ...(scenarioIds ? { scenarioIds } : {}) });

  console.log(`config: ${report.configSha256}  calls sent: ${budget.calls}  counted: ${formatUsd(budget.spentMicros)}  passed: ${report.passed}  failed: ${report.failed}`);
  if (budget.stop) console.log(`STOPPED AT THE CAP: ${budget.stop.message}`);
  for (const [decision, t] of Object.entries(report.byDecision).sort(([x], [y]) => x.localeCompare(y))) console.log(`  ${decision}: ${t.passed} passed, ${t.failed} failed`);
  console.log(`\n${report.transcript}`);
  return report.failed === 0 && !budget.stop ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : 'failed');
    process.exit(2);
  },
);
