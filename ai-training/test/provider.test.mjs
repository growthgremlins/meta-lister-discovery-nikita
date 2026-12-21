// @ts-check
// Provider adapters. The Anthropic adapter is checked against a local stand-in for the API
// (request shape and error handling only); the live model run is in docs/ai-training/ACCEPTANCE.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProvider, cliEnv, cliPrompt, storeApiKey, ProviderError, DEFAULT_MODEL } from '../app/lib/provider.mjs';
import { tempHome } from './helpers.mjs';

/** @param {(body: any, headers: http.IncomingHttpHeaders) => {status: number, body: unknown}} respond */
async function fakeApi(respond) {
  /** @type {{body: any, headers: http.IncomingHttpHeaders}[]} */
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ body, headers: req.headers });
      const out = respond(body, req.headers);
      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { seen, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r(undefined))) };
}

/** @param {Record<string, string|undefined>} vars @param {() => Promise<void>} fn */
async function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { await fn(); } finally {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('"none" and missing credentials are reported as unavailable, never faked', async () => {
  await withEnv({ ANTHROPIC_API_KEY: undefined }, async () => {
    const none = await createProvider({ kind: 'none' }, tempHome());
    assert.equal(none.available, false);
    await assert.rejects(none.generate({ system: '', messages: [] }), (e) => e instanceof ProviderError && e.code === 'unavailable');
    if (process.platform !== 'darwin') {
      const noKey = await createProvider({ kind: 'anthropic' }, tempHome());
      assert.equal(noKey.available, false);
      assert.match(noKey.reason ?? '', /no API key is stored/);
    }
    const noCli = await createProvider({ kind: 'claude-cli', claudeBin: '/definitely/not/here/claude' }, tempHome());
    if (!noCli.available) assert.match(noCli.reason ?? '', /Claude Code command was not found/);
  });
});

test('the Anthropic adapter sends the guidance as system + conversation and reads the text reply', async () => {
  const api = await fakeApi(() => ({
    status: 200,
    body: { id: 'msg_1', type: 'message', role: 'assistant', model: DEFAULT_MODEL, stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: 'Hi! It is listed at $41,990.' }], usage: { input_tokens: 10, output_tokens: 5 } },
  }));
  try {
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test-0000000000000000000000', ANTHROPIC_BASE_URL: api.url }, async () => {
      const p = await createProvider({ kind: 'anthropic' }, tempHome());
      assert.equal(p.available, true);
      const out = await p.generate({ system: 'RULES', messages: [{ role: 'user', content: 'Lowest price?' }] });
      assert.equal(out.text, 'Hi! It is listed at $41,990.');
      const { body, headers } = api.seen[0];
      assert.equal(body.model, DEFAULT_MODEL);
      assert.equal(body.system, 'RULES');
      assert.deepEqual(body.messages, [{ role: 'user', content: 'Lowest price?' }]);
      assert.equal(body.fallbacks, 'default');
      assert.deepEqual(body.output_config, { effort: 'low' });
      assert.equal(body.temperature, undefined);
      assert.match(String(headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
    });
  } finally {
    await api.close();
  }
});

test('Anthropic errors become plain-English messages (bad key, refusal, server error)', async () => {
  let mode = 'auth';
  const api = await fakeApi(() => {
    if (mode === 'auth') return { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
    if (mode === 'refusal') return { status: 200, body: { id: 'm', type: 'message', role: 'assistant', model: DEFAULT_MODEL, stop_reason: 'refusal', content: [], usage: { input_tokens: 1, output_tokens: 0 } } };
    return { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'bad thing' } } };
  });
  try {
    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test-0000000000000000000000', ANTHROPIC_BASE_URL: api.url }, async () => {
      const p = await createProvider({ kind: 'anthropic' }, tempHome());
      const req = { system: 's', messages: [{ role: /** @type {const} */ ('user'), content: 'x' }] };
      await assert.rejects(p.generate(req), (e) => e instanceof ProviderError && e.code === 'unavailable' && /key was rejected/.test(e.message));
      mode = 'refusal';
      await assert.rejects(p.generate(req), (e) => e instanceof ProviderError && e.code === 'refused');
      mode = 'bad';
      await assert.rejects(p.generate(req), (e) => e instanceof ProviderError && e.code === 'model_error' && /rejected the request/.test(e.message));
    });
  } finally {
    await api.close();
  }
});

test('the Claude Code adapter gets a clean environment and a flattened conversation', async () => {
  await withEnv({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDE_CODE_MESSAGING_TOKEN: 'secret', ANTHROPIC_API_KEY: 'sk-ant-should-not-pass', PATH: process.env.PATH }, async () => {
    const env = cliEnv();
    assert.equal(env.CLAUDECODE, undefined);
    assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(env.CLAUDE_CODE_MESSAGING_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.ok(env.PATH);
  });
  const prompt = cliPrompt([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'price?' }]);
  assert.match(prompt, /<conversation>\nBuyer: hi\n\nYou \(salesperson\): hello\n\nBuyer: price\?\n<\/conversation>/);
});

test('the OpenAI adapter sends the guidance as a system message and reads the text reply', async () => {
  const api = await fakeApi(() => ({
    status: 200,
    body: { id: 'chatcmpl_1', object: 'chat.completion', model: 'gpt-6.1-terra', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi! It is listed at $41,990.' } }] },
  }));
  try {
    await withEnv({ OPENAI_API_KEY: 'sk-test-0000000000000000000000', OPENAI_BASE_URL: api.url }, async () => {
      const p = await createProvider({ kind: 'openai', model: 'gpt-6.1-terra' }, tempHome());
      assert.equal(p.available, true);
      const out = await p.generate({
        system: 'SIMULATOR RULES',
        messages: [{ role: 'user', content: 'lowest price?' }, { role: 'assistant', content: 'It is $41,990.' }, { role: 'user', content: 'any wiggle room?' }],
      });
      assert.equal(out.text, 'Hi! It is listed at $41,990.');
      assert.equal(out.model, 'gpt-6.1-terra');

      assert.equal(api.seen.length, 1);
      const { body, headers } = api.seen[0];
      assert.equal(headers.authorization, 'Bearer sk-test-0000000000000000000000');
      assert.equal(body.model, 'gpt-6.1-terra');
      // The category instructions and simulator rules go in as a system message, not glued onto the buyer's words.
      assert.deepEqual(body.messages[0], { role: 'system', content: 'SIMULATOR RULES' });
      assert.deepEqual(body.messages.slice(1).map((/** @type {any} */ m) => m.role), ['user', 'assistant', 'user']);
      assert.equal(body.messages.at(-1).content, 'any wiggle room?');
      // Flat `reasoning_effort`, and the modern token cap: `max_tokens` is deprecated and rejected by reasoning models.
      assert.equal(body.reasoning_effort, 'low');
      assert.ok(body.max_completion_tokens > 0, 'needs an output cap so a reasoning model cannot run away');
      assert.equal(body.max_tokens, undefined);
    });
  } finally {
    await api.close();
  }
});

test('OpenAI errors become plain-English messages (bad key, busy, server error, refusal)', async () => {
  /** @param {number} status @param {unknown} body @returns {Promise<string>} */
  async function messageFor(status, body) {
    const api = await fakeApi(() => ({ status, body }));
    // withEnv restores the environment but passes no value back, so collect the message here.
    let message = 'NO ERROR';
    try {
      await withEnv({ OPENAI_API_KEY: 'sk-test-0000000000000000000000', OPENAI_BASE_URL: api.url }, async () => {
        const p = await createProvider({ kind: 'openai' }, tempHome());
        try {
          await p.generate({ system: '', messages: [{ role: 'user', content: 'hi' }] });
        } catch (e) {
          assert.ok(e instanceof ProviderError, `expected a ProviderError, got ${e}`);
          message = e.message;
        }
      });
    } finally {
      await api.close();
    }
    return message;
  }

  assert.match(await messageFor(401, { error: { message: 'Incorrect API key provided' } }), /key was rejected/i);
  assert.match(await messageFor(429, { error: { message: 'Rate limit reached' } }), /busy|wait/i);
  assert.match(await messageFor(500, { error: { message: 'server had an error' } }), /problem|try again/i);

  // A content filter stop is the model declining, not a transport failure: Trainer D is told to rephrase.
  const refused = await fakeApi(() => ({
    status: 200,
    body: { model: 'gpt-6.1-terra', choices: [{ index: 0, finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }] },
  }));
  try {
    await withEnv({ OPENAI_API_KEY: 'sk-test-0000000000000000000000', OPENAI_BASE_URL: refused.url }, async () => {
      const p = await createProvider({ kind: 'openai' }, tempHome());
      await assert.rejects(
        p.generate({ system: '', messages: [{ role: 'user', content: 'hi' }] }),
        (e) => e instanceof ProviderError && e.code === 'refused',
      );
    });
  } finally {
    await refused.close();
  }
});

test('each API key is stored under its own name, and neither provider accepts the other key', async () => {
  const home = tempHome('keys');
  await assert.rejects(storeApiKey(home, 'sk-proj-abcdefghijklmnopqrstuvwxyz', 'anthropic'), /Anthropic API key/);
  await assert.rejects(storeApiKey(home, 'sk-ant-abcdefghijklmnopqrstuvwxyz', 'openai'), /OpenAI API key/);
});
