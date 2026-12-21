// #489: the daily AI model spending cap per cloud, against the localhost fake model (test/tools/fake-model.ts) and
// in-memory PGlite. No real model API and no paid call. Proves: no cap set = no counting and no change; a call is
// refused before any provider request once today's spend plus its worst case would pass the cap; concurrent calls cannot
// both take the last of the budget; a model without a price is refused (fail closed); a call settles to the usage the
// provider reports and keeps its worst case when the usage is unknown; the records hold ids and numbers, never the
// prompt or the answer; the health item; and every model request in the cloud passes the one meter.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  attachConversationRuntime,
  attachModelSpend,
  conversationRuntimeFor,
  costMicros,
  createModelAdapter,
  createModelReplyProvider,
  inputTokensMax,
  meteredAdapter,
  meterModelCall,
  modelSpendFor,
  modelSpendToday,
  parseModelSpendSettings,
  OPENAI_REASONING_HEADROOM,
  type ModelAdapter,
  type ModelSpendSettings,
} from '../src/cloud/assistant/runtime/index.js';
import { activateConfigVersion, createConfigDraft, resolveAssistantConfig } from '../src/cloud/assistant/config/index.js';
import { ASSISTANT_CONTRACT_VERSION } from '../src/cloud/assistant/contracts.js';
import type { Cloud } from '../src/cloud/context.js';
import { aiSpendSection } from '../src/cloud/dashboard/health-page.js';
import { aiSpendHealth } from '../src/cloud/services/health.js';
import { reasonWords } from '../src/cloud/services/reply-drafts.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { startFakeModel, type FakeModel } from './tools/fake-model.js';

const KEY = 'sk-fake-489-spend-KEY-3e8a1c';
const SYSTEM = 'You are a test. SECRET-PROMPT-489.';
const ANSWER = 'ANSWER-TEXT-489';
const PRICES = 'fake-model-1=3/15,other-model=0.15/0.6';

let t: TestCloud;
let fake: FakeModel;
let dir: string;
let anthropic: ModelAdapter;
let openai: ModelAdapter;
let dayCounter = 0;

/** A fresh UTC day per test, so each one starts from zero spend. */
function freshDay(): Date {
  dayCounter += 1;
  return new Date(Date.UTC(2027, 0, dayCounter, 15, 30));
}
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

function settings(env: Record<string, string>): ModelSpendSettings {
  const parsed = parseModelSpendSettings(env);
  if (!('settings' in parsed) || parsed.settings === null) throw new Error('test settings did not parse');
  return parsed.settings;
}
/** A cap in USD with the test prices, counted on the given day. */
function capOn(cloud: Cloud, usd: string, day: Date, prices = PRICES): void {
  attachModelSpend(cloud, settings({ META_LISTER_MODEL_DAILY_CAP_USD: usd, META_LISTER_MODEL_PRICES: prices }), { now: () => day });
}

const call = (over: Record<string, unknown> = {}) => ({
  model: 'fake-model-1',
  system: SYSTEM,
  messages: [{ role: 'user' as const, content: 'Hello' }],
  maxTokens: 300,
  timeoutMs: 3000,
  credentialFile: 'model.key',
  correlationId: 'conv:lead_1:msg_1',
  tenantId: t.tenantId,
  dealershipId: t.dealershipId,
  ...over,
});

const dayRow = async (day: Date) => t.cloud.db.one<Record<string, unknown>>('SELECT spent_micros, calls, refused FROM model_spend_days WHERE day = $1::date', [dayOf(day)]);
const callRows = async (day: Date) => t.cloud.db.query<Record<string, unknown>>('SELECT * FROM model_calls WHERE day = $1::date ORDER BY created_at, call_id', [dayOf(day)]);

beforeAll(async () => {
  t = await openTestCloud();
  fake = await startFakeModel();
  dir = join(process.env['TEMP'] ?? tmpdir(), `spend-489-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'model.key'), `${KEY}\n`);
  anthropic = createModelAdapter({ api: 'anthropic', baseUrl: fake.baseUrl, credentialDir: dir, allowLoopbackHttp: true });
  openai = createModelAdapter({ api: 'openai', baseUrl: fake.baseUrl, credentialDir: dir, allowLoopbackHttp: true });
});
afterAll(async () => {
  await fake.close();
  await t.close();
});

describe('the settings', () => {
  it('no cap set is off; a cap and prices are read as whole micro-dollars; a bad value is named without the value', () => {
    expect(parseModelSpendSettings({})).toEqual({ settings: null });
    expect(parseModelSpendSettings({ META_LISTER_MODEL_DAILY_CAP_USD: '' })).toEqual({ settings: null });
    // Prices alone count nothing: there is no cap to hold them against.
    expect(parseModelSpendSettings({ META_LISTER_MODEL_PRICES: PRICES })).toEqual({ settings: null });

    const s = settings({ META_LISTER_MODEL_DAILY_CAP_USD: '10', META_LISTER_MODEL_PRICES: 'gpt-5.5=1.25/10, claude-sonnet-4-6 = 3/15,org/model@v2=0.000001/0' });
    expect(s.capMicros).toBe(10_000_000);
    expect(s.prices.get('gpt-5.5')).toEqual({ input: 1_250_000, output: 10_000_000 });
    expect(s.prices.get('claude-sonnet-4-6')).toEqual({ input: 3_000_000, output: 15_000_000 });
    expect(s.prices.get('org/model@v2')).toEqual({ input: 1, output: 0 });
    // A cap with no prices is allowed: every call is then refused for its missing price (fail closed).
    expect(settings({ META_LISTER_MODEL_DAILY_CAP_USD: '0.5' }).prices.size).toBe(0);

    const bad: Record<string, string>[] = [
      { META_LISTER_MODEL_DAILY_CAP_USD: 'ten' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '-1' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '$10' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '1000001' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '10', META_LISTER_MODEL_PRICES: 'gpt-5.5=1.25' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '10', META_LISTER_MODEL_PRICES: 'gpt-5.5=abc/1' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '10', META_LISTER_MODEL_PRICES: 'bad model=1/1' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '10', META_LISTER_MODEL_PRICES: 'gpt-5.5=1/1,gpt-5.5=2/2' },
      { META_LISTER_MODEL_DAILY_CAP_USD: '10', META_LISTER_MODEL_PRICES: 'gpt-5.5=1/1.0000001' },
    ];
    for (const env of bad) {
      const parsed = parseModelSpendSettings(env);
      expect(parsed, JSON.stringify(env)).toHaveProperty('problem');
      const problem = (parsed as { problem: string }).problem;
      expect(problem).toMatch(/META_LISTER_MODEL_(DAILY_CAP_USD|PRICES)/);
      for (const value of Object.values(env)) if (value.length > 3) expect(problem).not.toContain(value);
    }
  });

  it('a cost is whole micro-dollars rounded up; the worst-case input is never fewer tokens than UTF-8 bytes', () => {
    const price = { input: 3_000_000, output: 15_000_000 };
    expect(costMicros({ inputTokens: 20, outputTokens: 290 }, price)).toBe(60 + 4350);
    expect(costMicros({ inputTokens: 1, outputTokens: 0 }, { input: 150_000, output: 600_000 })).toBe(1);
    expect(costMicros({ inputTokens: 0, outputTokens: 0 }, price)).toBe(0);
    const text = 'Precio: 12 500 $ ✓ — ¿sí?';
    expect(inputTokensMax([text])).toBeGreaterThanOrEqual(Buffer.byteLength(text, 'utf8'));
    expect(inputTokensMax([text], 2)).toBeGreaterThan(inputTokensMax([text]) + 2 * 40_000);
  });
});

describe('no cap set: exactly as before', () => {
  it('the runtime is the one attached, the call is made, and nothing is counted or written', async () => {
    const cloud = { db: t.cloud.db, config: t.cloud.config } as Cloud;
    attachModelSpend(cloud, null);
    expect(modelSpendFor(cloud)).toBeNull();
    const runtime = { adapter: anthropic };
    attachConversationRuntime(cloud, runtime);
    expect(conversationRuntimeFor(cloud, { META_LISTER_REPLY_PROVIDER: 'model' })).toBe(runtime);

    const before = Number((await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM model_calls'))!.n);
    const days = Number((await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM model_spend_days'))!.n);
    fake.handle(() => ({ text: ANSWER, usage: { input: 50, output: 20 } }));
    const from = fake.requests.length;
    expect(await meteredAdapter(cloud, anthropic).complete(call())).toEqual({ ok: true, text: ANSWER });
    const passed = await meterModelCall(cloud, { feature: 'PHOTO_CHECK', api: 'openai', model: 'unpriced', tenantId: t.tenantId, inputTokensMax: 10, outputTokensMax: 10 }, async () => ({ result: 'sent', requested: true, usage: null, outcome: 'OK' }));
    expect(passed).toEqual({ ok: true, result: 'sent' });
    expect(fake.requests.length - from).toBe(1);
    expect(Number((await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM model_calls'))!.n)).toBe(before);
    expect(Number((await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM model_spend_days'))!.n)).toBe(days);
    attachConversationRuntime(cloud, null);
  });
});

describe('the cap, before the call', () => {
  it('reply drafts: once the recorded spend plus the worst case passes the cap, the call is refused with no provider request', async () => {
    const day = freshDay();
    // $0.01: two calls settle to 4410 micro-dollars each; the third would need its whole worst case (over 4500).
    capOn(t.cloud, '0.01', day);
    const env = { META_LISTER_REPLY_PROVIDER: 'model', META_LISTER_MODEL_API: 'anthropic', META_LISTER_MODEL_CREDENTIAL_DIR: dir, META_LISTER_MODEL_BASE_URL: fake.baseUrl };
    const runtime = conversationRuntimeFor(t.cloud, env)!;
    expect(runtime).not.toBeNull();
    fake.handle(() => ({ text: ANSWER, usage: { input: 20, output: 290 } }));
    const from = fake.requests.length;

    expect(await runtime.adapter.complete(call())).toEqual({ ok: true, text: ANSWER });
    expect(await runtime.adapter.complete(call())).toEqual({ ok: true, text: ANSWER });
    expect(Number((await dayRow(day))!['spent_micros'])).toBe(8820);
    const refused = await runtime.adapter.complete(call());
    expect(refused).toMatchObject({ ok: false, code: 'AI_DAILY_LIMIT' });
    expect((refused as { message: string }).message).toMatch(/daily spending limit/i);
    expect(fake.requests.length - from).toBe(2);
    expect(await dayRow(day)).toMatchObject({ calls: 2, refused: 1 });
    expect(Number((await dayRow(day))!['spent_micros'])).toBe(8820);
    expect(await callRows(day)).toHaveLength(2);

    // A restart: a new cloud on the same database, with the same settings, is still refused (the spend is in the
    // database, not in memory), and makes no request.
    const restarted = { db: t.cloud.db, config: t.cloud.config } as Cloud;
    capOn(restarted, '0.01', day);
    const again = conversationRuntimeFor(restarted, env)!;
    expect(await again.adapter.complete(call())).toMatchObject({ ok: false, code: 'AI_DAILY_LIMIT' });
    expect(fake.requests.length - from).toBe(2);
    expect(await dayRow(day)).toMatchObject({ calls: 2, refused: 2 });

    // The next UTC day starts from zero.
    const next = new Date(day.getTime() + 24 * 3600_000);
    capOn(t.cloud, '0.01', next);
    expect(await runtime.adapter.complete(call())).toEqual({ ok: true, text: ANSWER });
    expect(fake.requests.length - from).toBe(3);
    attachModelSpend(t.cloud, null);
  });

  it('the reply provider reports AI_DAILY_LIMIT, and the reply draft says it in dealership words', async () => {
    const day = freshDay();
    capOn(t.cloud, '0', day);
    const draft = await createConfigDraft(t.cloud, t.admin, {
      dealershipId: null,
      content: { instructions: 'Be short.', settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' }, exampleSets: [], replays: [] },
    });
    await activateConfigVersion(t.cloud, t.admin, draft.version_id, { reviewNote: '#489 test configuration.' });
    const resolved = await resolveAssistantConfig(t.cloud.db, { tenantId: t.tenantId, dealershipId: t.dealershipId });
    if (!resolved.ok) throw new Error(`no config: ${JSON.stringify(resolved)}`);
    const provider = createModelReplyProvider({
      config: resolved.config,
      adapter: meteredAdapter(t.cloud, anthropic),
      grounding: { vehicle: null, timezone: 'America/Chicago', slots: [], hours: null, contact: { hasPhone: false, hasEmail: false } },
    });
    const from = fake.requests.length;
    const out = await provider.draft(
      { tenantId: t.tenantId, dealershipId: t.dealershipId, actor: 'ai', ref: 'conv:lead_x' },
      { contractVersion: ASSISTANT_CONTRACT_VERSION, leadId: 'lead_x', vehicle: null, conversation: [{ from: 'buyer', text: 'Still available?', at: new Date().toISOString() }], allowedActions: ['answer_questions'], correlationId: 'conv:lead_x:m1' },
    );
    expect(out).toMatchObject({ ok: false, error: { code: 'AI_DAILY_LIMIT' } });
    expect(fake.requests.length).toBe(from);
    // The conversation runtime stores MODEL_<code>; the Replies page shows these words, never the code.
    const words = reasonWords('MODEL_AI_DAILY_LIMIT');
    expect(words).toMatch(/AI is paused for today/);
    expect(words).toMatch(/daily spending limit/);
    expect(words).toMatch(/write this reply yourself/i);
    expect(words).not.toContain('AI_DAILY_LIMIT');
    expect(reasonWords('MODEL_AI_PRICE_MISSING')).toMatch(/no price/i);
    attachModelSpend(t.cloud, null);
  });

  it('a model with no price is refused while a cap is set (fail closed), with no provider request', async () => {
    const day = freshDay();
    capOn(t.cloud, '10', day, 'other-model=1/1');
    const from = fake.requests.length;
    const r = await meteredAdapter(t.cloud, anthropic).complete(call());
    expect(r).toMatchObject({ ok: false, code: 'AI_PRICE_MISSING' });
    expect(fake.requests.length).toBe(from);
    expect(await dayRow(day)).toMatchObject({ calls: 0, refused: 1 });
    expect(await callRows(day)).toEqual([]);
    attachModelSpend(t.cloud, null);
  });

  it('concurrent calls cannot both take the last of the budget: the worst case is reserved in one transaction', async () => {
    const day = freshDay();
    // Room for one worst case (about 4.7 thousand micro-dollars) and not two.
    capOn(t.cloud, '0.007', day);
    fake.handle(() => ({ text: ANSWER, delayMs: 150, usage: { input: 20, output: 100 } }));
    const metered = meteredAdapter(t.cloud, anthropic);
    const from = fake.requests.length;
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => metered.complete(call())));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === 'AI_DAILY_LIMIT')).toHaveLength(4);
    expect(fake.requests.length - from).toBe(1);
    expect(await dayRow(day)).toMatchObject({ calls: 1, refused: 4 });
    expect(Number((await dayRow(day))!['spent_micros'])).toBe(60 + 1500);

    // Three meters in parallel on one budget, three call sites: still never past the cap.
    const day2 = freshDay();
    capOn(t.cloud, '0.01', day2);
    const sent: string[] = [];
    const send = (who: string) => async () => {
      sent.push(who);
      await new Promise((r) => setTimeout(r, 50));
      return { result: who, requested: true, usage: null, outcome: 'OK' };
    };
    const one = { api: 'openai' as const, model: 'fake-model-1', tenantId: t.tenantId, inputTokensMax: 1000, outputTokensMax: 400 };
    // Each reserves 3000 + 6000 = 9000 micro-dollars; only one fits in 10000.
    const outs = await Promise.all([
      meterModelCall(t.cloud, { ...one, feature: 'REPLY_DRAFT' }, send('reply')),
      meterModelCall(t.cloud, { ...one, feature: 'OPERATOR_ASSIST' }, send('assist')),
      meterModelCall(t.cloud, { ...one, feature: 'PHOTO_CHECK' }, send('photo')),
    ]);
    expect(sent).toHaveLength(1);
    expect(outs.filter((o) => o.ok)).toHaveLength(1);
    expect(Number((await dayRow(day2))!['spent_micros'])).toBeLessThanOrEqual(10_000);
    attachModelSpend(t.cloud, null);
  });
});

describe('after the call: settlement', () => {
  it('settles to the usage the provider reports (reasoning counted as output) and keeps ids and numbers only', async () => {
    const day = freshDay();
    capOn(t.cloud, '10', day);
    fake.handle(() => ({ text: ANSWER, usage: { input: 700, output: 900, reasoning: 600 } }));
    expect(await meteredAdapter(t.cloud, openai).complete(call())).toEqual({ ok: true, text: ANSWER });
    const [row] = await callRows(day);
    expect(row).toMatchObject({
      feature: 'REPLY_DRAFT',
      api: 'openai',
      model: 'fake-model-1',
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
      correlation_id: 'conv:lead_1:msg_1',
      state: 'SETTLED',
      outcome: 'OK',
      input_tokens: 700,
      output_tokens: 900,
      reasoning_tokens: 600,
    });
    expect(Number(row!['cost_micros'])).toBe(700 * 3 + 900 * 15);
    // The reservation was the worst case: the answer's cap plus OpenAI's reasoning headroom.
    expect(Number(row!['reserved_micros'])).toBeGreaterThanOrEqual((300 + OPENAI_REASONING_HEADROOM) * 15);
    expect(row!['settled_at']).not.toBeNull();
    expect(Number((await dayRow(day))!['spent_micros'])).toBe(700 * 3 + 900 * 15);
    const stored = JSON.stringify(row);
    expect(stored).not.toContain('SECRET-PROMPT-489');
    expect(stored).not.toContain('Hello');
    expect(stored).not.toContain(ANSWER);
    expect(stored).not.toContain(KEY);

    // Anthropic: the reported input and output tokens.
    fake.handle(() => ({ text: ANSWER, usage: { input: 30, output: 40 } }));
    await meteredAdapter(t.cloud, anthropic).complete(call({ correlationId: 'conv:lead_1:msg_2' }));
    const second = (await callRows(day)).find((r) => r['correlation_id'] === 'conv:lead_1:msg_2')!;
    expect(second).toMatchObject({ api: 'anthropic', state: 'SETTLED', input_tokens: 30, output_tokens: 40 });
    expect(Number(second['cost_micros'])).toBe(30 * 3 + 40 * 15);
    attachModelSpend(t.cloud, null);
  });

  it('keeps the worst case when the request was sent and no usage came back; releases it when nothing was sent', async () => {
    const day = freshDay();
    capOn(t.cloud, '10', day);
    const metered = meteredAdapter(t.cloud, openai);
    // An answer without usage, a provider error and a timeout: the request may have been billed.
    fake.handle(() => ({ text: ANSWER, usage: null }));
    await metered.complete(call({ correlationId: 'c-no-usage' }));
    fake.handle(() => ({ status: 500 }));
    await metered.complete(call({ correlationId: 'c-500' }));
    fake.handle(() => ({ text: ANSWER, delayMs: 300 }));
    await metered.complete(call({ correlationId: 'c-timeout', timeoutMs: 50 }));
    // No key file: nothing was sent.
    await metered.complete(call({ correlationId: 'c-not-sent', credentialFile: 'missing.key' }));

    const rows = await callRows(day);
    const by = (id: string) => rows.find((r) => r['correlation_id'] === id)!;
    for (const id of ['c-no-usage', 'c-500', 'c-timeout']) {
      expect(by(id)['state'], id).toBe('KEPT_WORST_CASE');
      expect(Number(by(id)['cost_micros']), id).toBe(Number(by(id)['reserved_micros']));
      expect(by(id)['input_tokens'], id).toBeNull();
    }
    expect(by('c-500')['outcome']).toBe('PROVIDER_ERROR');
    expect(by('c-timeout')['outcome']).toBe('TIMEOUT');
    expect(by('c-not-sent')).toMatchObject({ state: 'RELEASED', outcome: 'NOT_CONFIGURED' });
    expect(Number(by('c-not-sent')['cost_micros'])).toBe(0);
    const kept = ['c-no-usage', 'c-500', 'c-timeout'].reduce((n, id) => n + Number(by(id)['reserved_micros']), 0);
    expect(Number((await dayRow(day))!['spent_micros'])).toBe(kept);
    expect(await dayRow(day)).toMatchObject({ calls: 3, refused: 0 });

    // A send that throws keeps its worst case too, and the error goes on to the caller.
    const day2 = freshDay();
    capOn(t.cloud, '10', day2);
    await expect(meterModelCall(t.cloud, { feature: 'PHOTO_CHECK', api: 'openai', model: 'fake-model-1', tenantId: t.tenantId, inputTokensMax: 100, outputTokensMax: 100 }, async () => {
      throw new Error('send failed');
    })).rejects.toThrow('send failed');
    const [thrown] = await callRows(day2);
    expect(thrown).toMatchObject({ state: 'KEPT_WORST_CASE', feature: 'PHOTO_CHECK' });
    expect(Number((await dayRow(day2))!['spent_micros'])).toBe(100 * 3 + 100 * 15);
    attachModelSpend(t.cloud, null);
  });
});

describe('retries: every attempt is reserved on its own', () => {
  it('a timed-out call asked again (Draft again, the box asking again) reserves twice and counts both', async () => {
    const day = freshDay();
    capOn(t.cloud, '10', day);
    const metered = meteredAdapter(t.cloud, anthropic);
    fake.handle(() => ({ text: ANSWER, delayMs: 300 }));
    expect(await metered.complete(call({ correlationId: 'conv:lead_r:msg_1', timeoutMs: 50 }))).toMatchObject({ ok: false, code: 'TIMEOUT' });
    fake.handle(() => ({ text: ANSWER, usage: { input: 10, output: 20 } }));
    expect(await metered.complete(call({ correlationId: 'conv:lead_r:msg_1' }))).toEqual({ ok: true, text: ANSWER });
    const rows = await callRows(day);
    expect(rows.map((r) => [r['correlation_id'], r['state']])).toEqual([
      ['conv:lead_r:msg_1', 'KEPT_WORST_CASE'],
      ['conv:lead_r:msg_1', 'SETTLED'],
    ]);
    expect(rows[0]!['call_id']).not.toBe(rows[1]!['call_id']);
    expect(Number((await dayRow(day))!['spent_micros'])).toBe(Number(rows[0]!['reserved_micros']) + 10 * 3 + 20 * 15);
    expect(await dayRow(day)).toMatchObject({ calls: 2 });

    // At the cap the retry is refused like any first call: the timed-out attempt's worst case stays counted.
    const day2 = freshDay();
    const worst = Number(rows[0]!['reserved_micros']);
    capOn(t.cloud, (Math.floor(worst * 1.5) / 1_000_000).toFixed(6), day2);
    fake.handle(() => ({ text: ANSWER, delayMs: 300 }));
    await metered.complete(call({ correlationId: 'conv:lead_r:msg_2', timeoutMs: 50 }));
    const from = fake.requests.length;
    expect(await metered.complete(call({ correlationId: 'conv:lead_r:msg_2' }))).toMatchObject({ ok: false, code: 'AI_DAILY_LIMIT' });
    expect(fake.requests.length).toBe(from);
    attachModelSpend(t.cloud, null);
  });
});

describe('the health item: today\'s spend against the cap (Dreidas only)', () => {
  it('off without a cap; the spend, the cap and the UTC day with one; warning near it and critical at it', async () => {
    attachModelSpend(t.cloud, null);
    const off = await aiSpendHealth(t.cloud, t.admin);
    expect(off).toMatchObject({ severity: 'ok', cap_usd: null });
    expect(off!.reason).toMatch(/No daily AI spending limit is set/);

    const day = freshDay();
    capOn(t.cloud, '10', day);
    await t.cloud.db.query('INSERT INTO model_spend_days (day, spent_micros, calls, refused) VALUES ($1::date, 3274100, 42, 0)', [dayOf(day)]);
    const item = (await aiSpendHealth(t.cloud, t.admin))!;
    expect(item).toMatchObject({ day: dayOf(day), cap_usd: '10.00', spent_usd: '3.27', calls: 42, refused: 0, severity: 'ok' });
    expect(item.reason).toContain('$3.27 of $10.00');
    expect(item.reason).toContain('UTC');

    await t.cloud.db.query('UPDATE model_spend_days SET spent_micros = 8100000 WHERE day = $1::date', [dayOf(day)]);
    expect((await aiSpendHealth(t.cloud, t.admin))!.severity).toBe('warning');
    await t.cloud.db.query('UPDATE model_spend_days SET refused = 3 WHERE day = $1::date', [dayOf(day)]);
    const reached = (await aiSpendHealth(t.cloud, t.admin))!;
    expect(reached.severity).toBe('critical');
    expect(reached.reason).toMatch(/3 calls refused/);
    expect(reached.reason).toMatch(/paused/);

    // A cloud-wide figure: not shown to a dealership's own staff.
    const tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner-489@a.test', role: 'tenant_admin', password: 'tenant-pass-489' }));
    expect(await aiSpendHealth(t.cloud, tenantAdmin)).toBeNull();

    // The page section labels the day as UTC and shows both amounts.
    const html = aiSpendSection(reached);
    expect(html).toContain('AI model spending today');
    expect(html).toContain('UTC');
    expect(html).toContain('$8.10');
    expect(html).toContain('$10.00');
    expect(aiSpendSection(null)).toBe('');
    expect((await modelSpendToday(t.cloud)).day).toBe(dayOf(day));
    attachModelSpend(t.cloud, null);
  });
});

describe('one choke point', () => {
  it('every model request in the cloud goes through meterModelCall, and the runtime meters its adapter', () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(join(process.cwd(), 'src', 'cloud'));
    const rel = (p: string) => p.slice(process.cwd().length + 1).replace(/\\/g, '/');
    const sending = files.filter((f) => /\/v1\/(messages|chat\/completions|responses)\b/.test(readFileSync(f, 'utf8'))).map(rel).sort();
    expect(sending).toEqual(['src/cloud/assistant/runtime/adapters.ts', 'src/cloud/services/operator-assist.ts', 'src/cloud/services/photo-duplicates.ts']);
    for (const f of ['src/cloud/services/operator-assist.ts', 'src/cloud/services/photo-duplicates.ts']) expect(readFileSync(join(process.cwd(), f), 'utf8'), f).toMatch(/meterModelCall(<[^>]*>)?\(/);
    // The adapter is built in one place for the cloud, and every runtime handed out passes the meter.
    const building = files.filter((f) => readFileSync(f, 'utf8').includes('createModelAdapter(') && !f.endsWith('adapters.ts')).map(rel);
    expect(building).toEqual(['src/cloud/assistant/runtime/registry.ts']);
    expect(readFileSync(join(process.cwd(), 'src/cloud/assistant/runtime/registry.ts'), 'utf8')).toContain('meteredAdapter(');
  });
});
