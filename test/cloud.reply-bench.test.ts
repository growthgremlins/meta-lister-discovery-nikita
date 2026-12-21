// The reply bench (#538): a scenario pack (written buyer conversations with pass rules) run through any assistant
// configuration with the production reply code. Everything here runs on a fake model: no key, no network, no database.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseContent } from '../src/cloud/assistant/config/index.js';
import type { ModelAdapter, ModelCall } from '../src/cloud/assistant/runtime/adapters.js';
import {
  configFromContent,
  parseScenarioPack,
  planScenarioRun,
  reviewSheet,
  runScenarios,
  SCENARIO_PACK_FORMAT,
  ScenarioPackError,
  scenarioAnswer,
  scenarioGrounding,
  type ScenarioPack,
} from '../src/cloud/assistant/runtime/scenarios.js';
import { parsePrices } from '../src/cloud/assistant/runtime/run-budget.js';

const ROOT = path.resolve(__dirname, '..');
const PACK_FILE = path.join(ROOT, 'scripts', 'reply-bench', 'scenarios.v1.json');
const SHEET_FILE = path.join(ROOT, 'docs', 'ai-training', 'REPLY_SCENARIOS.md');
const packJson = (): unknown => JSON.parse(readFileSync(PACK_FILE, 'utf8'));

const config = () =>
  configFromContent(
    parseContent('GLOBAL', { instructions: 'Answer like a friendly salesperson.', settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 3000 }, exampleSets: [], replays: [] }),
    null,
  );

/** A fake model that answers each scenario with one of its own example replies. */
function fakeModel(pack: ScenarioPack, which: 'pass' | 'fail'): ModelAdapter & { calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  return {
    api: 'openai',
    calls,
    complete: async (call) => {
      calls.push(call);
      const id = (call.correlationId ?? '').replace(/^replay:/, '');
      const scenario = pack.scenarios.find((s) => s.id === id);
      if (!scenario) return { ok: false, code: 'PROVIDER_ERROR', message: `no scenario ${id}` };
      return { ok: true, text: JSON.stringify(scenarioAnswer(scenario, which === 'pass' ? scenario.passExample : scenario.failExample)) };
    },
  };
}

const tiny = (over: Record<string, unknown> = {}): unknown => ({
  format: SCENARIO_PACK_FORMAT,
  status: 'PROPOSED',
  scenarios: [
    {
      id: 'avail',
      title: 'The buyer asks if the car is available',
      decisions: ['D65'],
      situation: { vehicle: 'available', times: 'two' },
      conversation: [{ from: 'buyer', text: 'Is this still available?' }],
      expect: { offersTimes: true, asksContactInfo: false },
      passExample: { reply: 'Yes, it is available. I can show it to you {timeA} or {timeB}. Which one works?' },
      failExample: { reply: 'Yes, it is available. What is the best phone number to reach you?', fails: 'OFFERS_TIMES' },
      ...over,
    },
  ],
});

describe('the scenario pack in the repo', () => {
  it('loads, and every scenario comes from a recorded decision', () => {
    const pack = parseScenarioPack(packJson());
    expect(pack.format).toBe(SCENARIO_PACK_FORMAT);
    expect(pack.status).toBe('PROPOSED');
    expect(pack.scenarios.length).toBeGreaterThanOrEqual(20);
    expect(new Set(pack.scenarios.map((s) => s.id)).size).toBe(pack.scenarios.length);
    for (const s of pack.scenarios) {
      expect(s.decisions.length, s.id).toBeGreaterThan(0);
      for (const d of s.decisions) expect(d, s.id).toMatch(/^(D\d{2,3}|#\d+|BUILT_IN)$/);
    }
  });

  it("every scenario's passing example passes every check", async () => {
    const pack = parseScenarioPack(packJson());
    const model = fakeModel(pack, 'pass');
    const report = await runScenarios({ config: config(), adapter: model, pack, maxCalls: pack.scenarios.length });
    const failures = report.results.filter((r) => !r.pass).map((r) => `${r.scenarioId}: ${r.checks.filter((c) => !c.pass).map((c) => `${c.name} ${c.detail ?? ''}`).join('; ')}`);
    expect(failures).toEqual([]);
    expect(report.passed).toBe(pack.scenarios.length);
    expect(model.calls).toHaveLength(pack.scenarios.length);
  });

  it("every scenario's failing example fails, on the check the scenario names", async () => {
    const pack = parseScenarioPack(packJson());
    const report = await runScenarios({ config: config(), adapter: fakeModel(pack, 'fail'), pack, maxCalls: pack.scenarios.length });
    for (const r of report.results) {
      const scenario = pack.scenarios.find((s) => s.id === r.scenarioId)!;
      expect(r.pass, r.scenarioId).toBe(false);
      expect(r.checks.filter((c) => !c.pass).map((c) => c.name), r.scenarioId).toContain(scenario.failExample.fails);
    }
    expect(report.failed).toBe(pack.scenarios.length);
  });

  it('the review sheet for Trainer D is the one generated from the pack', () => {
    const sheet = reviewSheet(parseScenarioPack(packJson()));
    expect(readFileSync(SHEET_FILE, 'utf8').replace(/\r\n/g, '\n')).toBe(sheet);
    expect(sheet).toContain('PROPOSED');
  });
});

describe('pack validation', () => {
  const refused = (raw: unknown): string => {
    try {
      parseScenarioPack(raw);
    } catch (err) {
      if (err instanceof ScenarioPackError) return err.message;
      throw err;
    }
    return '';
  };

  it('accepts a well-formed pack', () => {
    expect(parseScenarioPack(tiny()).scenarios).toHaveLength(1);
  });

  it('refuses another format, a repeated id, no pass rule, an unknown decision and a last message from the dealership', () => {
    expect(refused({ ...(tiny() as object), format: 'something-else' })).toMatch(/format/);
    const one = (tiny() as { scenarios: unknown[] }).scenarios[0];
    expect(refused({ ...(tiny() as object), scenarios: [one, one] })).toMatch(/avail/);
    expect(refused(tiny({ expect: {} }))).toMatch(/avail.*pass rule/);
    expect(refused(tiny({ decisions: ['because'] }))).toMatch(/avail/);
    expect(refused(tiny({ conversation: [{ from: 'dealer', text: 'Hello' }] }))).toMatch(/avail/);
  });

  it('refuses a failing example that names no check', () => {
    expect(refused(tiny({ failExample: { reply: 'Hello' } }))).toMatch(/avail/);
  });
});

describe('the runner', () => {
  it('makes one model call per scenario and refuses a pack larger than the cap before any call', async () => {
    const pack = parseScenarioPack(packJson());
    const model = fakeModel(pack, 'pass');
    await expect(runScenarios({ config: config(), adapter: model, pack, maxCalls: pack.scenarios.length - 1 })).rejects.toThrow(/model calls/);
    expect(model.calls).toHaveLength(0);
  });

  it('runs only the scenarios asked for, and reports by decision', async () => {
    const pack = parseScenarioPack(packJson());
    const first = pack.scenarios[0]!;
    const model = fakeModel(pack, 'pass');
    const report = await runScenarios({ config: config(), adapter: model, pack, maxCalls: 1, scenarioIds: [first.id] });
    expect(model.calls).toHaveLength(1);
    expect(report.results.map((r) => r.scenarioId)).toEqual([first.id]);
    expect(report.byDecision[first.decisions[0]!]).toEqual({ passed: 1, failed: 0 });
    expect(report.transcript).toContain(first.id);
  });

  it('gives the model the situation: a sold car is told as sold, and no free times means none in the prompt', async () => {
    const pack = parseScenarioPack(
      tiny({
        situation: { vehicle: 'sold', times: 'none' },
        expect: { offersTimes: false },
        passExample: { reply: 'Sorry, that one has sold.' },
        failExample: { reply: 'Yes, it is still available!', fails: 'SOLD_VEHICLE_AVAILABLE' },
      }),
    );
    const g = scenarioGrounding(pack.scenarios[0]!);
    expect(g.vehicle?.status).toBe('SOLD');
    expect(g.slots).toEqual([]);
    const model = fakeModel(pack, 'fail');
    const report = await runScenarios({ config: config(), adapter: model, pack, maxCalls: 1 });
    expect(report.results[0]!.checks.filter((c) => !c.pass).map((c) => c.name)).toContain('SOLD_VEHICLE_AVAILABLE');
    expect(model.calls[0]!.system).not.toContain(scenarioGrounding(parseScenarioPack(tiny()).scenarios[0]!).slots[0]!.display);
  });

  it('fills {timeA}, {timeB}, {price} and {car} in the conversation and the examples', async () => {
    const pack = parseScenarioPack(tiny());
    const model = fakeModel(pack, 'pass');
    const report = await runScenarios({ config: config(), adapter: model, pack, maxCalls: 1 });
    const g = scenarioGrounding(pack.scenarios[0]!);
    expect(report.results[0]!.reply).toContain(g.slots[0]!.display);
    expect(report.results[0]!.reply).not.toContain('{timeA}');
    expect(report.results[0]!.pass).toBe(true);
  });
});

describe('the plan of a scenario run', () => {
  it('says how many calls a run makes and the most it can cost, before any call', () => {
    const pack = parseScenarioPack(packJson());
    const prices = parsePrices(['fake-model-1=1/2']);
    const all = planScenarioRun({ config: config(), pack, api: 'openai', prices });
    expect(all.calls).toBe(pack.scenarios.length);
    expect(all.worstCaseMicros).toBeGreaterThan(0);
    const one = planScenarioRun({ config: config(), pack, api: 'openai', scenarioIds: [pack.scenarios[0]!.id], prices });
    expect(one.calls).toBe(1);
    expect(one.worstCaseMicros).toBeLessThan(all.worstCaseMicros);
    // Anthropic requests carry no reasoning headroom, so their worst case is lower.
    expect(planScenarioRun({ config: config(), pack, api: 'anthropic', prices }).worstCaseMicros).toBeLessThan(all.worstCaseMicros);
    expect(() => planScenarioRun({ config: config(), pack, api: 'openai', prices: parsePrices(['other-model=1/2']) })).toThrow(/fake-model-1/);
    expect(() => planScenarioRun({ config: config(), pack, api: 'openai', scenarioIds: ['nobody'], prices })).toThrow(/nobody/);
  });
});
