import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attachModelSpend, parseModelSpendSettings } from '../src/cloud/assistant/runtime/spend.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { deviceAuthText } from '../src/cloud/services/devices.js';
import { ASSIST_CALLS_PER_JOB, operatorAssistProblem, parseAssistAnswer } from '../src/cloud/services/operator-assist.js';
import { generateEd25519, signB64 } from '../src/shared/crypto.js';
import { ASSIST_ROUTE } from '../src/shared/operator-assist.js';
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { openTestCloud, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

/*
 * D60: the operator's AI fallback, cloud side. The model is a stand-in fetch; what is proven: off by default, only for a
 * create in flight on the asking device's own account, a strict answer format, a per-job limit, and a key that never
 * leaves the request to the model.
 */

const KEY = 'sk-test-operator-assist-key-0123456789';
let t: TestCloud;
let on: CloudServer;
let off: CloudServer;
let adminToken: string;
let dir = '';
const modelCalls: { url: string; auth: string; body: { model: string; messages: { content: unknown }[] } }[] = [];
let modelAnswer: () => Response = () => new Response('{}', { status: 500 });

const answer = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
const fakeModel = (async (url: string | URL | Request, init?: RequestInit) => {
  modelCalls.push({ url: String(url), auth: String((init?.headers as Record<string, string>)['authorization']), body: JSON.parse(String(init?.body)) });
  return modelAnswer();
}) as typeof fetch;

async function call(server: CloudServer, method: string, p: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  if (p.startsWith('/v1/device')) headers[PROTOCOL_HEADER] = String(PROTOCOL_VERSION);
  const res = await fetch(server.url + p, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function pair() {
  const keys = generateEd25519();
  const code = (await call(on, 'POST', '/v1/admin/pairing-codes', { token: adminToken, body: { dealership_id: t.dealershipId, device_name: 'assist-box' } })).body.code;
  const deviceId = (await call(on, 'POST', '/v1/device/pair', { body: { code, public_key_pem: keys.publicKeyPem, agent_version: 'test' } })).body.device_id as string;
  const { nonce } = (await call(on, 'POST', '/v1/device/auth/challenge', { body: { device_id: deviceId } })).body;
  const signed = await call(on, 'POST', '/v1/device/auth/token', { body: { device_id: deviceId, nonce, signature: signB64(keys.privateKeyPem, deviceAuthText(deviceId, nonce)) } });
  return { deviceId, deviceToken: signed.body.token as string };
}

/** A device with one account and a claimed CREATE_LISTING job on it. */
async function deviceWithCreateInFlight(vin: string) {
  const { deviceId, deviceToken } = await pair();
  const account = (await call(on, 'POST', '/v1/admin/accounts', { token: adminToken, body: { device_id: deviceId, display_name: 'Sam', platform: 'testmarket', platform_base_url: 'http://127.0.0.1:1', external_handle: `sam${vin}` } })).body;
  await call(on, 'POST', `/v1/admin/accounts/${account.account_id}/ready`, { token: adminToken });
  const vehicle = (await call(on, 'POST', '/v1/admin/vehicles', {
    token: adminToken,
    body: { dealership_id: t.dealershipId, vin: `1M8GDM9AXKP${vin}`, stock_number: `S${vin}`, year: 2020, make: 'Honda', model: 'Civic', trim: 'EX', mileage: 38000, price_cents: 1_899_500, description: 'Clean.', photos: [{ content_type: 'image/png', data_base64: solidPng(4, 4, [10, 120, 200]).toString('base64') }] },
  })).body;
  expect((await call(on, 'POST', '/v1/admin/listings', { token: adminToken, body: { account_id: account.account_id, vehicle_id: vehicle.vehicle_id } })).status).toBe(201);
  await call(on, 'POST', '/v1/device/heartbeat', { token: deviceToken, body: { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] } });
  const { job } = (await call(on, 'POST', '/v1/device/jobs/claim', { token: deviceToken, body: {} })).body;
  expect(job.kind).toBe('CREATE_LISTING');
  return { deviceToken, accountId: account.account_id as string, jobId: job.job_id as string };
}

const request = (accountId: string, step = 1) => ({
  account_id: accountId,
  goal: 'SET_LOCATION',
  city: 'Fairview, Texas',
  step,
  elements: [{ i: 0, tag: 'input', role: 'combobox', label: 'Location', text: '', value: 'Dallas, Texas', x: 10, y: 20, w: 300, h: 40 }],
  screenshot_jpeg_base64: Buffer.from('not really a jpeg').toString('base64'),
  history: [],
});

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'dreidas-assist-'));
  writeFileSync(path.join(dir, 'operator-assist.key'), `${KEY}\n`, { mode: 0o600 });
  t = await openTestCloud();
  on = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, operatorAssist: { credentialDir: dir, model: 'test-model', fetchImpl: fakeModel } });
  off = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
  adminToken = (await call(on, 'POST', '/v1/admin/login', { body: { email: 'ops@dreidas.test', password: 'admin-pass-1' } })).body.token;
});
afterAll(async () => {
  await on.close();
  await off.close();
  await t.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('operator assist settings and answers', () => {
  it('names a bad setting in plain words and accepts a good one', () => {
    expect(operatorAssistProblem({ credentialDir: '' })).toMatch(/META_LISTER_MODEL_CREDENTIAL_DIR/);
    expect(operatorAssistProblem({ credentialDir: '/x', credentialFile: '../secrets.env' })).toMatch(/key file/);
    expect(operatorAssistProblem({ credentialDir: '/x', model: 'bad model name' })).toMatch(/model/);
    expect(operatorAssistProblem({ credentialDir: '/x', baseUrl: 'http://example.com' })).toMatch(/https/);
    expect(operatorAssistProblem({ credentialDir: '/x' })).toBeNull();
  });
  it('parses exactly one JSON action and nothing else', () => {
    expect(parseAssistAnswer('{"action":"click","element":3,"reason":"the Location field"}')).toEqual({ action: 'click', element: 3, reason: 'the Location field' });
    expect(parseAssistAnswer('Sure! {"action":"click","element":3}')).toBeNull();
    expect(parseAssistAnswer('{"action":"type","element":3,"text":"anything"}')).toBeNull();
    expect(parseAssistAnswer('{"action":"click","element":-1}')).toBeNull();
  });
});

describe('POST /v1/device/operator-assist', () => {
  it('is off (404) on a cloud without the setting, and needs a device token', async () => {
    const { deviceToken, accountId } = await deviceWithCreateInFlight('710001');
    expect((await call(off, 'POST', ASSIST_ROUTE, { token: deviceToken, body: request(accountId) })).status).toBe(404);
    expect((await call(on, 'POST', ASSIST_ROUTE, { body: request(accountId) })).status).toBe(401);
  });

  it('answers the model action for a create in flight, sends the key only to the model, and audits without it', async () => {
    const { deviceToken, accountId, jobId } = await deviceWithCreateInFlight('710002');
    modelCalls.length = 0;
    modelAnswer = () => answer('{"action":"click","element":0,"reason":"open the Location field"}');
    const res = await call(on, 'POST', ASSIST_ROUTE, { token: deviceToken, body: request(accountId) });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ action: { action: 'click', element: 0, reason: 'open the Location field' } });
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(modelCalls[0]!.auth).toBe(`Bearer ${KEY}`);
    expect(modelCalls[0]!.body.model).toBe('test-model');
    expect(JSON.stringify(modelCalls[0]!.body.messages[1]!.content)).toContain('Fairview, Texas');
    const rows = await t.cloud.db.query("SELECT action, data::text AS data FROM audit_events WHERE target = $1 AND action LIKE 'OPERATOR_ASSIST_%' ORDER BY action", [jobId]);
    expect(rows.map((r) => r['action'])).toEqual(['OPERATOR_ASSIST_ANSWERED', 'OPERATOR_ASSIST_ASKED']);
    expect(JSON.stringify(rows)).not.toContain(KEY);
    expect(JSON.stringify(res.body)).not.toContain(KEY);
  });

  it('refuses another device, an account with no create in flight, a bad body and an unusable model answer', async () => {
    const mine = await deviceWithCreateInFlight('710003');
    const other = await pair();
    modelCalls.length = 0;
    expect((await call(on, 'POST', ASSIST_ROUTE, { token: other.deviceToken, body: request(mine.accountId) })).status).toBe(409);
    expect((await call(on, 'POST', ASSIST_ROUTE, { token: mine.deviceToken, body: request('acc_nobody') })).status).toBe(409);
    expect((await call(on, 'POST', ASSIST_ROUTE, { token: mine.deviceToken, body: { ...request(mine.accountId), goal: 'CLICK_PUBLISH' } })).status).toBe(400);
    expect((await call(on, 'POST', ASSIST_ROUTE, { token: mine.deviceToken, body: { ...request(mine.accountId), step: 99 } })).status).toBe(400);
    expect(modelCalls).toHaveLength(0);
    modelAnswer = () => answer('I think you should click Publish.');
    expect((await call(on, 'POST', ASSIST_ROUTE, { token: mine.deviceToken, body: request(mine.accountId) })).status).toBe(502);
    modelAnswer = () => new Response('{"error":{"message":"bad key"}}', { status: 401 });
    const refused = await call(on, 'POST', ASSIST_ROUTE, { token: mine.deviceToken, body: request(mine.accountId) });
    expect(refused.status).toBe(502);
    expect(JSON.stringify(refused.body)).not.toContain('bad key');
  });

  it('stops at the per-job limit', async () => {
    const { deviceToken, accountId } = await deviceWithCreateInFlight('710004');
    modelAnswer = () => answer('{"action":"give_up"}');
    for (let n = 0; n < ASSIST_CALLS_PER_JOB; n++) expect((await call(on, 'POST', ASSIST_ROUTE, { token: deviceToken, body: request(accountId) })).status).toBe(200);
    modelCalls.length = 0;
    expect((await call(on, 'POST', ASSIST_ROUTE, { token: deviceToken, body: request(accountId) })).status).toBe(429);
    expect(modelCalls).toHaveLength(0);
  });
});

describe('the daily AI spending cap (#489)', () => {
  const spend = (cap: string, day: Date) => {
    const parsed = parseModelSpendSettings({ META_LISTER_MODEL_DAILY_CAP_USD: cap, META_LISTER_MODEL_PRICES: 'test-model=1.25/10' });
    if (!('settings' in parsed) || !parsed.settings) throw new Error('settings');
    attachModelSpend(t.cloud, parsed.settings, { now: () => day });
  };
  const asked = async (jobId: string) => Number((await t.cloud.db.one("SELECT count(*)::int AS n FROM audit_events WHERE action = 'OPERATOR_ASSIST_ASKED' AND target = $1", [jobId]))!['n']);

  it('counts each question with its picture as the worst case and settles to the reported usage', async () => {
    const day = new Date('2027-03-01T12:00:00Z');
    spend('10', day);
    try {
      const { deviceToken, accountId, jobId } = await deviceWithCreateInFlight('710005');
      modelAnswer = () => new Response(JSON.stringify({ choices: [{ message: { content: '{"action":"click","element":0}' } }], usage: { prompt_tokens: 1200, completion_tokens: 300, completion_tokens_details: { reasoning_tokens: 200 } } }), { status: 200 });
      expect((await call(on, 'POST', ASSIST_ROUTE, { token: deviceToken, body: request(accountId) })).status).toBe(200);
      const row = (await t.cloud.db.one("SELECT * FROM model_calls WHERE feature = 'OPERATOR_ASSIST' AND day = '2027-03-01'"))!;
      expect(row).toMatchObject({ state: 'SETTLED', model: 'test-model', api: 'openai', tenant_id: t.tenantId, account_id: accountId, correlation_id: jobId, input_tokens: 1200, output_tokens: 300, reasoning_tokens: 200 });
      expect(Number(row['cost_micros'])).toBe(Math.ceil((1200 * 1_250_000 + 300 * 10_000_000) / 1_000_000));
      // The worst case holds the picture's bound and the 4000-token answer cap.
      expect(Number(row['reserved_micros'])).toBeGreaterThan(Math.ceil((50_000 * 1_250_000 + 4000 * 10_000_000) / 1_000_000));
      expect(JSON.stringify(row)).not.toContain('Fairview');
    } finally {
      attachModelSpend(t.cloud, null);
    }
  });

  it('at the cap: refused (AI_DAILY_LIMIT) with no model request, and the question is not counted toward the job', async () => {
    spend('0.01', new Date('2027-03-02T12:00:00Z'));
    try {
      const { deviceToken, accountId, jobId } = await deviceWithCreateInFlight('710006');
      modelCalls.length = 0;
      const res = await call(on, 'POST', ASSIST_ROUTE, { token: deviceToken, body: request(accountId) });
      expect(res.status).toBe(429);
      expect(res.body.error).toBe('AI_DAILY_LIMIT');
      expect(res.body.message).toMatch(/daily spending limit/);
      expect(modelCalls).toHaveLength(0);
      expect(await asked(jobId)).toBe(0);
    } finally {
      attachModelSpend(t.cloud, null);
    }
  });
});
