// @ts-check
// The Training Coach's command and the dashboard read and write the same training state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDashboard } from '../app/server.mjs';
import { loadConfig } from '../app/lib/home.mjs';
import { tempHome, testDouble, makePdf } from './helpers.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'cli.mjs');

/** @param {string} home @param {string[]} args @param {string} [input] */
function training(home, args, input) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
    env: { ...process.env, DREIDAS_TRAINING_HOME: home },
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** @param {string} home */
async function dashboard(home) {
  const double = testDouble((req, n) => `reply ${n}`);
  const dash = createDashboard({ home, providerFactory: async () => double.provider });
  const port = await dash.listen(0);
  const key = loadConfig(home).dashboardKey;
  const login = await fetch(`http://127.0.0.1:${port}/?key=${key}`, { redirect: 'manual' });
  const cookie = String(login.headers.get('set-cookie')).split(';')[0];
  /** @param {string} method @param {string} p @param {unknown} [body] */
  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: /** @type {any} */ (await r.json()) };
  };
  return { dash, api, double };
}

test('Coach changes appear in the dashboard and dashboard feedback appears to the Coach', async () => {
  const home = tempHome('shared');
  const { dash, api, double } = await dashboard(home);
  try {
    // Trainer D tests and rewrites in the dashboard.
    const { json: { test: t } } = await api('POST', '/api/tests', { categoryId: 'price-objections' });
    const sent = await api('POST', `/api/tests/${t.id}/messages`, { text: "What's your lowest price on this Tundra?" });
    const replyId = sent.json.test.turns[0].replies[0].id;
    await api('POST', `/api/replies/${replyId}/feedback`, { rating: 'down', reason: 'Too short', correctedText: 'Totally fair to ask! It is listed at $41,990.' });

    // The Coach sees it.
    const fb = training(home, ['feedback', 'price objections']);
    assert.equal(fb.code, 0, fb.err);
    assert.match(fb.out, /REWRITE/);
    assert.match(fb.out, /Buyer: What's your lowest price on this Tundra\?/);
    assert.match(fb.out, /Trainer D's rewrite: Totally fair to ask!/);
    assert.match(fb.out, /Why: Too short/);

    // The Coach loads a draft from a pasted prompt; the dashboard shows and uses it.
    const before = (await api('GET', '/api/changes?since=0')).json.latestChangeId;
    const draft = training(home, ['set-draft', 'price', '--note', 'ChatGPT prompt from Trainer D'], 'Lead with empathy. Restate the listed price. Ask one question about what matters to them.');
    assert.equal(draft.code, 0, draft.err);
    const changes = await api('GET', `/api/changes?since=${before}`);
    assert.equal(changes.json.changes[0].actor, 'coach');
    assert.match(changes.json.changes[0].summary, /Loaded draft instructions for "Price Objections"/);
    const cat = await api('GET', '/api/categories/price-objections');
    assert.equal(cat.json.category.draft.text, 'Lead with empathy. Restate the listed price. Ask one question about what matters to them.');
    assert.equal(cat.json.category.draft.source, 'coach');
    const again = await api('POST', `/api/tests/${t.id}/retry`, { useDraft: true });
    assert.equal(again.json.test.turns[0].replies[1].usedDraft, true);
    assert.match(double.calls.at(-1)?.system ?? '', /\(draft being tested\):\nLead with empathy/);

    // Financing is untouched.
    const fin = training(home, ['show', 'financing']);
    assert.match(fin.out, /No draft\./);
    assert.match(fin.out, /starter/);
  } finally {
    await dash.close();
  }
});

test('Coach commands: create, keep draft, history, documents, export, errors', () => {
  const home = tempHome('coach');
  let r = training(home, ['create-category', '--name', 'Competitor Comparisons', '--goal', 'Stay positive when compared to other dealers.']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Created "Competitor Comparisons" \[competitor-comparisons\]/);
  r = training(home, ['set-draft', 'competitor', '--note', 'first try'], 'Never criticise other dealers.');
  assert.equal(r.code, 0, r.err);
  r = training(home, ['keep-draft', 'competitor']);
  assert.match(r.out, /now the permanent instructions/);
  r = training(home, ['history', 'competitor']);
  assert.match(r.out, /permanent · coach/);
  r = training(home, ['set-instructions', 'competitor', '--note', 'empty'], '   ');
  assert.equal(r.code, 1);
  assert.match(r.err, /No instructions were given/);

  const pdf = path.join(home, 'script.pdf');
  fs.writeFileSync(pdf, makePdf(['Always thank the buyer for their message.']));
  r = training(home, ['add-document', 'price', '--file', pdf]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /not as instructions/);
  r = training(home, ['add-document', 'price', '--file', path.join(home, 'nope.exe')]);
  assert.equal(r.code, 1);
  r = training(home, ['add-document', '--all', '--title', 'Values'], 'We are an honest, family-run dealership.');
  assert.equal(r.code, 0, r.err);
  r = training(home, ['documents']);
  assert.match(r.out, /"script" \(pdf/);
  assert.match(r.out, /"Values" \(pasted.*all categories/);

  r = training(home, ['add-example', 'price', '--buyer', 'Can you do better?'], 'I hear you! The listed price is $41,990.');
  assert.equal(r.code, 0, r.err);
  r = training(home, ['export']);
  const exported = JSON.parse(r.out);
  assert.equal(exported.format, 'dreidas-ai-training-export');
  assert.match(exported.status, /TRAINING ONLY/);
  const price = exported.categories.find((c) => c.id === 'price-objections');
  assert.equal(price.examples[0].reply, 'I hear you! The listed price is $41,990.');

  r = training(home, ['show', 'no such category']);
  assert.equal(r.code, 1);
  assert.match(r.err, /There is no category called/);
  r = training(home, ['try', 'price', 'Lowest price?']);
  assert.equal(r.code, 1, 'no model configured');
  assert.match(r.err, /No AI model is connected/);
  r = training(home, ['frobnicate']);
  assert.equal(r.code, 1);
});

/** @param {string} home @param {string[]} args @param {Record<string, string|undefined>} extra */
function trainingWithEnv(home, args, extra) {
  /** @type {Record<string, string|undefined>} */
  const env = { ...process.env, DREIDAS_TRAINING_HOME: home, ...extra };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k];
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env, encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('the command must come first, so permission rules see it', () => {
  const home = tempHome('order');
  const r = trainingWithEnv(home, ['--limit', '1', 'provider', 'set', 'none'], { CLAUDECODE: undefined });
  assert.equal(r.code, 1);
  assert.match(r.err, /Put the command first/);
  assert.equal(trainingWithEnv(home, ['--help'], {}).code, 0);
});

test('engineer-only commands are refused inside a Claude session', () => {
  const home = tempHome('engineer');
  for (const args of [['provider', 'set', 'none'], ['provider', 'status'], ['dashboard', '--no-open', '--print-url']]) {
    const r = trainingWithEnv(home, args, { CLAUDECODE: '1' });
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, /engineer command/);
  }
  const ok = trainingWithEnv(home, ['provider', 'set', 'none'], { CLAUDECODE: undefined });
  assert.equal(ok.code, 0, ok.err);
  const badBin = trainingWithEnv(home, ['provider', 'set', 'claude-cli', '--bin', process.execPath], { CLAUDECODE: undefined });
  assert.equal(badBin.code, 1);
  assert.match(badBin.err, /must point to the Claude Code command/);
});

test('export never overwrites a file and only writes .json', () => {
  const home = tempHome('export');
  const existing = path.join(home, 'notes.json');
  fs.writeFileSync(existing, 'keep me');
  let r = trainingWithEnv(home, ['export', '--out', existing], {});
  assert.equal(r.code, 1);
  assert.match(r.err, /already exists/);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'keep me');
  r = trainingWithEnv(home, ['export', '--out', path.join(home, 'profile.sh')], {});
  assert.equal(r.code, 1);
  assert.match(r.err, /must end in \.json/);
  r = trainingWithEnv(home, ['export', '--out', path.join(home, 'export.json')], {});
  assert.equal(r.code, 0, r.err);
});

/**
 * `training` as an engineer runs it in Terminal: no CLAUDECODE, so the provider commands are allowed.
 * @param {string} home @param {string[]} args @param {string} [input]
 */
function trainingInTerminal(home, args, input) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, DREIDAS_TRAINING_HOME: home };
  delete env.CLAUDECODE;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], {
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('the provider commands are refused inside a Claude session, so a key never passes through one', () => {
  const home = tempHome('cli-provider-guard');
  const env = { ...process.env, DREIDAS_TRAINING_HOME: home, CLAUDECODE: '1' };
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'provider', 'status'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /engineer command/i);
});

test('an engineer can choose the OpenAI provider, and each provider refuses the other key', () => {
  const home = tempHome('cli-openai');

  // The usage text has to name the provider, or an engineer cannot find it.
  const choices = trainingInTerminal(home, ['provider', 'set', 'nonsense']);
  assert.notEqual(choices.code, 0);
  assert.match(choices.out + choices.err, /openai/i);

  // A key for the wrong provider is refused before anything is stored.
  const antIntoOpenai = trainingInTerminal(home, ['provider', 'set', 'openai'], 'sk-ant-abcdefghijklmnopqrstuvwxyz');
  assert.notEqual(antIntoOpenai.code, 0);
  assert.match(antIntoOpenai.out + antIntoOpenai.err, /OpenAI API key/);

  const openaiIntoAnt = trainingInTerminal(home, ['provider', 'set', 'anthropic'], 'sk-proj-abcdefghijklmnopqrstuvwxyz');
  assert.notEqual(openaiIntoAnt.code, 0);
  assert.match(openaiIntoAnt.out + openaiIntoAnt.err, /Anthropic API key/);

  // Nothing was written to the config by a refused key.
  assert.equal(loadConfig(home).provider.kind, 'none');
});

test('the OpenAI provider records the model it will use', () => {
  const home = tempHome('cli-openai-model');
  // The key itself is supplied through the environment, so this test never writes to the Keychain.
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, DREIDAS_TRAINING_HOME: home, OPENAI_API_KEY: 'sk-test-0000000000000000000000' };
  delete env.CLAUDECODE;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'provider', 'set', 'openai'], { env, input: '', encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const config = loadConfig(home);
  assert.equal(config.provider.kind, 'openai');
  assert.equal(config.provider.model, 'gpt-6.1-terra');
});
