/**
 * Real-model replay (task ai-5-conversation-runtime). Runs one assistant configuration's stored replays against a REAL
 * model API and prints the transcript and the property checks. It is a manual, owner-approved tool: it is NOT RUN by
 * any test, CI step or supervisor task, and it never runs without an explicit key file path.
 *
 *   node --import tsx scripts/ai-real-model-replay.ts \
 *     --key-file <path outside the repo> --api anthropic|openai --model <model id> \
 *     --config <global content .json> [--override <override content .json>] [--replay <id>]... [--base-url https://...]
 *
 * What it does, and nothing more:
 *   - one request per replay through the runtime's adapter (no retry), with a fixed SAMPLE grounding: a made-up
 *     vehicle, made-up hours and two made-up free times. No database, no GHL, no Facebook, no booking, no send;
 *   - the key is read from the file by the adapter, sent only in the model API's own header and never printed;
 *   - the key file must be outside this checkout, so it cannot be committed by accident;
 *   - the output is labelled REAL MODEL REPLAY, SAMPLE DATA, testmarket only. It is never evidence of a live reply.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeContent, parseContent, type EffectiveConfig } from '../src/cloud/assistant/config/index.js';
import { createModelAdapter, MODEL_APIS, runReplays, type Grounding, type ModelApi } from '../src/cloud/assistant/runtime/index.js';
import { canonicalJson, sha256Hex } from '../src/shared/crypto.js';
import type { GhlSlot } from '../src/cloud/ghl/contracts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE =
  'usage: node --import tsx scripts/ai-real-model-replay.ts --key-file <path> --api anthropic|openai --model <id> --config <file.json> [--override <file.json>] [--replay <id>]... [--base-url https://...]';

function args(argv: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]!;
    const v = argv[i + 1];
    if (!k.startsWith('--') || v === undefined) throw new Error(USAGE);
    out.set(k.slice(2), [...(out.get(k.slice(2)) ?? []), v]);
  }
  return out;
}

const SAMPLE_GROUNDING: Grounding = {
  vehicle: {
    vehicleId: 'veh_sample',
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
  },
  timezone: 'America/Chicago',
  hours: 'Mon-Sat 9am to 7pm, Sun closed',
  slots: [
    { slotId: 'sample-1', start: '2026-01-02T10:00:00-06:00', end: '2026-01-02T11:00:00-06:00', display: 'Fri Jan 2, 10:00 AM' },
    { slotId: 'sample-2', start: '2026-01-03T14:00:00-06:00', end: '2026-01-03T15:00:00-06:00', display: 'Sat Jan 3, 2:00 PM' },
  ] as GhlSlot[],
  contact: { hasPhone: false, hasEmail: false },
};

async function main(): Promise<number> {
  const a = args(process.argv.slice(2));
  const one = (k: string) => a.get(k)?.at(-1);
  const keyFile = one('key-file');
  const api = one('api');
  const model = one('model');
  const configFile = one('config');
  if (!keyFile || !api || !model || !configFile) {
    console.error(USAGE);
    return 2;
  }
  if (!(MODEL_APIS as readonly string[]).includes(api)) throw new Error('--api must be anthropic or openai.');
  const keyPath = path.resolve(keyFile);
  const inside = path.relative(ROOT, keyPath);
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) throw new Error('The key file must be outside this checkout.');

  const global = parseContent('GLOBAL', JSON.parse(readFileSync(configFile, 'utf8')));
  const overrideFile = one('override');
  const override = overrideFile ? parseContent('DEALERSHIP', JSON.parse(readFileSync(overrideFile, 'utf8'))) : null;
  const merged = mergeContent(global, override);
  const settings = { ...merged.settings, provider: 'http' as const, model, credentialFile: path.basename(keyPath) };
  const config: EffectiveConfig = {
    tenantId: 'ten_sample',
    dealershipId: 'dlr_sample',
    global: { versionId: 'file:global', versionNumber: 0, contentSha256: sha256Hex(canonicalJson(global)), source: 'MANUAL' },
    override: override ? { versionId: 'file:override', versionNumber: 0, contentSha256: sha256Hex(canonicalJson(override)), source: 'MANUAL' } : null,
    ...merged,
    settings,
    contentSha256: sha256Hex(canonicalJson({ ...merged, settings })),
  };

  const baseUrl = one('base-url');
  const adapter = createModelAdapter({ api: api as ModelApi, credentialDir: path.dirname(keyPath), ...(baseUrl ? { baseUrl } : {}) });
  const replayIds = a.get('replay');
  const report = await runReplays({ config, adapter, grounding: SAMPLE_GROUNDING, ...(replayIds ? { replayIds } : {}) });

  console.log('# REAL MODEL REPLAY, SAMPLE DATA, testmarket only (not a live reply)');
  console.log(`api: ${api}  model: ${model}  config: ${report.configSha256}  passed: ${report.passed}  failed: ${report.failed}\n`);
  console.log(report.transcript);
  return report.failed === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : 'failed');
    process.exit(2);
  },
);
