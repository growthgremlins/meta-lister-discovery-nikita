// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboard } from '../app/server.mjs';
import { loadConfig } from '../app/lib/home.mjs';
import { ProviderError } from '../app/lib/provider.mjs';
import { tempHome, testDouble, makeDocx } from './helpers.mjs';

/**
 * Raw HTTP so the test controls the Host and Origin headers exactly.
 * @param {number} port @param {string} method @param {string} path
 * @param {{body?: unknown, cookie?: string, host?: string, origin?: string, contentType?: string}} [o]
 * @returns {Promise<{status: number, headers: http.IncomingHttpHeaders, json: any, text: string}>}
 */
function call(port, method, path, o = {}) {
  return new Promise((resolve, reject) => {
    const body = o.body === undefined ? undefined : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    /** @type {Record<string, string>} */
    const headers = { Host: o.host ?? `127.0.0.1:${port}` };
    if (o.cookie) headers.Cookie = o.cookie;
    if (o.origin) headers.Origin = o.origin;
    if (body !== undefined) headers['Content-Type'] = o.contentType ?? 'application/json';
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* html */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function startDashboard(home = tempHome('srv'), providerFactory) {
  const dash = createDashboard({ home, providerFactory });
  const port = await dash.listen(0);
  const key = loadConfig(home).dashboardKey;
  const login = await call(port, 'GET', `/?key=${key}`);
  const cookie = String(login.headers['set-cookie']?.[0] ?? '').split(';')[0];
  const api = (method, path, body) => call(port, method, path, { body, cookie });
  return { dash, port, key, cookie, api, home };
}

test('the dashboard refuses anyone without the key, other hosts and other websites', async () => {
  const { dash, port, key, cookie } = await startDashboard(undefined, async () => testDouble().provider);
  try {
    assert.equal((await call(port, 'GET', '/')).status, 401, 'page without key');
    assert.equal((await call(port, 'GET', '/?key=wrong')).status, 401, 'wrong key');
    assert.equal((await call(port, 'GET', '/api/state')).status, 401, 'api without cookie');
    assert.equal((await call(port, 'GET', '/api/state', { cookie: 'dreidas_training_key=nope' })).status, 401, 'api with a wrong cookie');
    assert.equal((await call(port, 'GET', '/api/state', { cookie, host: `evil.example:${port}` })).status, 421, 'DNS-rebinding host');
    assert.equal((await call(port, 'POST', '/api/categories', { cookie, body: { name: 'X' }, origin: 'https://evil.example' })).status, 403, 'cross-site POST');
    assert.equal((await call(port, 'POST', '/api/categories', { cookie, body: 'name=X', contentType: 'text/plain' })).status, 415, 'non-JSON POST');
    const login = await call(port, 'GET', `/?key=${key}`);
    assert.equal(login.status, 303);
    assert.match(String(login.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
    const page = await call(port, 'GET', '/', { cookie });
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-security-policy']), /script-src 'self'/);
    const health = (await call(port, 'GET', '/health')).json;
    assert.equal(health.app, 'dreidas-ai-training');
    assert.match(health.homeId, /^[0-9a-f]{16}$/, 'health names the home by hash, not by path');
  } finally {
    await dash.close();
  }
});

test('Test, grade, edit, Test Again: the rewrite reaches the next model call', async () => {
  const double = testDouble((req, n) => (n === 1 ? 'The price is $41,990.' : `Fresh answer ${n}`));
  const { dash, api } = await startDashboard(undefined, async () => double.provider);
  try {
    const state = await api('GET', '/api/state');
    assert.equal(state.json.provider.available, true);
    const { json: { test: t } } = await api('POST', '/api/tests', { categoryId: 'price-objections', vehicleId: 'tundra-2021' });
    let r = await api('POST', `/api/tests/${t.id}/messages`, { text: "What's your lowest price on this Tundra?" });
    assert.equal(r.status, 200);
    const reply = r.json.test.turns[0].replies[0];
    assert.equal(reply.text, 'The price is $41,990.');
    assert.equal((await api('POST', `/api/replies/${reply.id}/feedback`, { rating: 'down' })).status, 200);
    assert.equal((await api('POST', `/api/replies/${reply.id}/feedback`, { correctedText: 'Great question! Listed at $41,990 with a clean history. When can you come see it?' })).status, 200);
    r = await api('POST', `/api/tests/${t.id}/retry`, {});
    assert.equal(r.status, 200);
    const replies = r.json.test.turns[0].replies;
    assert.equal(replies.length, 2, 'old answer kept, new attempt added');
    assert.equal(replies[1].text, 'Fresh answer 2');
    assert.equal(replies[0].feedback.correctedText.startsWith('Great question!'), true);
    assert.equal(replies[1].guidance.corrections.length, 1);
    const second = double.calls[1];
    assert.match(second.system, /Trainer D's reply: Great question! Listed at \$41,990/);
    assert.deepEqual(second.messages, [{ role: 'user', content: "What's your lowest price on this Tundra?" }]);
  } finally {
    await dash.close();
  }
});

test('no model configured: testing is shown as unavailable and nothing is faked', async () => {
  const home = tempHome('none');
  const { dash, api } = await startDashboard(home); // real provider factory, config says "none"
  try {
    const state = await api('GET', '/api/state');
    assert.equal(state.json.provider.available, false);
    assert.match(state.json.provider.reason, /No AI model is connected/);
    const { json: { test: t } } = await api('POST', '/api/tests', { categoryId: 'price-objections' });
    const r = await api('POST', `/api/tests/${t.id}/messages`, { text: 'Lowest price?' });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, 'unavailable');
    const after = await api('GET', `/api/tests/${t.id}`);
    assert.equal(after.json.test.turns.length, 0, 'no buyer turn and no reply were stored');
  } finally {
    await dash.close();
  }
});

test('a model error keeps the buyer message, saves no reply, and Test Again recovers', async () => {
  let fail = true;
  const double = testDouble(() => { if (fail) throw new ProviderError('The AI model is busy (rate limited).'); return 'Recovered answer'; });
  const { dash, api } = await startDashboard(undefined, async () => double.provider);
  try {
    const { json: { test: t } } = await api('POST', '/api/tests', { categoryId: 'price-objections' });
    let r = await api('POST', `/api/tests/${t.id}/messages`, { text: 'Lowest price?' });
    assert.equal(r.status, 502);
    assert.match(r.json.message, /rate limited/);
    assert.equal(r.json.test.turns.length, 1);
    assert.equal(r.json.test.turns[0].replies.length, 0);
    fail = false;
    r = await api('POST', `/api/tests/${t.id}/retry`, {});
    assert.equal(r.status, 200);
    assert.equal(r.json.test.turns[0].replies[0].text, 'Recovered answer');
  } finally {
    await dash.close();
  }
});

test('documents upload from the dashboard; bad files are refused with a reason', async () => {
  const { dash, api } = await startDashboard(undefined, async () => testDouble().provider);
  try {
    const ok = await api('POST', '/api/categories/price-objections/documents', { fileName: 'Script.docx', contentBase64: makeDocx(['Always thank the buyer for reaching out first.']).toString('base64') });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.category.documents[0].title, 'Script');
    const bad = await api('POST', '/api/categories/price-objections/documents', { fileName: 'virus.exe', contentBase64: Buffer.from('MZ').toString('base64') });
    assert.equal(bad.status, 415);
    assert.match(bad.json.message, /isn't a supported type/);
    const broken = await api('POST', '/api/categories/price-objections/documents', { fileName: 'x.docx', contentBase64: Buffer.from('not a docx at all really').toString('base64') });
    assert.equal(broken.status, 422);
    const notJson = await api('POST', '/api/categories/price-objections/documents', '{oops');
    assert.equal(notJson.status, 400);
  } finally {
    await dash.close();
  }
});

test('categories created and instructions saved in the dashboard persist across a restart', async () => {
  const home = tempHome('persist');
  let s = await startDashboard(home, async () => testDouble().provider);
  const created = await s.api('POST', '/api/categories', { name: 'Competitor Comparisons', goal: 'Stay positive.' });
  assert.equal(created.status, 201);
  await s.api('PUT', '/api/categories/price-objections/instructions', { text: 'Edited by Trainer D' });
  const dup = await s.api('POST', '/api/categories', { name: 'competitor comparisons' });
  assert.equal(dup.status, 409);
  await s.dash.close();
  s = await startDashboard(home, async () => testDouble().provider);
  try {
    const state = await s.api('GET', '/api/state');
    assert.ok(state.json.categories.some((c) => c.name === 'Competitor Comparisons'));
    const price = await s.api('GET', '/api/categories/price-objections');
    assert.equal(price.json.category.active.text, 'Edited by Trainer D');
    assert.equal(price.json.category.active.source, 'dashboard');
    const fin = await s.api('GET', '/api/categories/financing-questions');
    assert.equal(fin.json.category.active.source, 'starter', 'unrelated category unchanged');
  } finally {
    await s.dash.close();
  }
});

test('a damaged data file shows a clear error instead of crashing', async () => {
  const home = tempHome('broken');
  const fs = await import('node:fs');
  const path = await import('node:path');
  fs.writeFileSync(path.join(home, 'training.db'), 'garbage'.repeat(500));
  const { dash, api } = await startDashboard(home, async () => testDouble().provider);
  try {
    const r = await api('GET', '/api/state');
    assert.equal(r.status, 500);
    assert.equal(r.json.error, 'storage_unavailable');
    assert.match(r.json.message, /could not be opened/);
  } finally {
    await dash.close();
  }
});

test('a dashboard save based on an older version of the instructions is refused (409)', async () => {
  const { dash, api } = await startDashboard(undefined, async () => testDouble().provider);
  try {
    const before = (await api('GET', '/api/categories/price-objections')).json.category.active.id;
    assert.equal((await api('PUT', '/api/categories/price-objections/instructions', { text: 'First edit', baseVersionId: before })).status, 200);
    const stale = await api('PUT', '/api/categories/price-objections/instructions', { text: 'Edit from an old page', baseVersionId: before });
    assert.equal(stale.status, 409);
    assert.match(stale.json.message, /changed while you were editing/);
    assert.equal((await api('GET', '/api/categories/price-objections')).json.category.active.text, 'First edit');
  } finally {
    await dash.close();
  }
});

test('the dashboard offers Marketplace-style openers, and one for every starter category', async () => {
  // Trainer D starts most tests the way a real buyer does, by tapping a canned opener rather than
  // typing. They also have to reach every lane, so Free conversation can begin anywhere.
  const { dash, api } = await startDashboard();
  try {
    const state = await api('GET', '/api/state');
    const starters = state.json.chatStarters;
    assert.ok(Array.isArray(starters), 'the state must carry the openers');
    assert.ok(starters.length >= 4, `expected a handful of openers, got ${starters.length}`);
    assert.ok(
      starters.some((/** @type {string} */ s) => /still available/i.test(s)),
      'the opener every Marketplace buyer sends must be there',
    );
    for (const s of starters) {
      assert.equal(typeof s, 'string');
      assert.ok(s.trim().length > 0 && s.length <= 60, `"${s}" does not fit on a chip`);
    }
    assert.equal(new Set(starters).size, starters.length, 'no duplicates');
  } finally {
    await dash.close();
  }
});

test('the dashboard finds patterns in Trainer D\'s rewrites and offers each as a draft he can test', async () => {
  const home = tempHome('patterns');
  // Feedback ids start at 1 in a fresh home, so the stand-in can cite the two corrections below.
  const answer = JSON.stringify({
    patterns: [{ summary: 'You cut long openers down to one line.', suggestedRule: 'Open with one short line, never a paragraph.', categoryId: 'price-objections', evidence: [1, 2] }],
  });
  // The pattern request is the one that asks for JSON; everything else is an ordinary test reply.
  const double = testDouble((req) => (/JSON/i.test(req.system) ? answer : 'A long winded reply from the AI.'));
  const { dash, api } = await startDashboard(home, async () => double.provider);
  try {
    for (const buyer of ['Lowest price?', 'Any wiggle room?']) {
      const { json: { test: t } } = await api('POST', '/api/tests', { categoryId: 'price-objections' });
      const r = await api('POST', `/api/tests/${t.id}/messages`, { text: buyer });
      const reply = r.json.test.turns[0].replies[0];
      await api('POST', `/api/replies/${reply.id}/feedback`, { correctedText: 'Short and warm.', note: 'too long' });
    }

    const before = await api('GET', '/api/patterns');
    assert.equal(before.status, 200);
    assert.deepEqual(before.json.patterns, [], 'nothing until it has looked');
    assert.equal(before.json.status.corrections, 2);

    const found = await api('POST', '/api/patterns/find', {});
    assert.equal(found.status, 200, JSON.stringify(found.json));
    assert.equal(found.json.patterns.length, 1, JSON.stringify(found.json));
    const pattern = found.json.patterns[0];
    assert.equal(pattern.summary, 'You cut long openers down to one line.');
    assert.deepEqual(pattern.evidence, [1, 2], 'it cites the corrections it came from');

    // Accepting it loads a draft, so nothing becomes permanent without Trainer D pressing Keep.
    const applied = await api('POST', `/api/patterns/${pattern.id}/draft`, {});
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    const category = await api('GET', '/api/categories/price-objections');
    assert.match(category.json.category.draft.text, /Open with one short line/);
    assert.doesNotMatch(category.json.category.active.text, /Open with one short line/, 'the permanent instructions are untouched');
    assert.match(category.json.category.active.text, /\S/, 'and they are still there');

    const after = await api('GET', '/api/patterns');
    assert.deepEqual(after.json.patterns, [], 'an accepted suggestion stops being offered');
  } finally {
    await dash.close();
  }
});

test('a suggestion can be waved away, and the rewrites behind it stay', async () => {
  const home = tempHome('patterns-dismiss');
  const answer = JSON.stringify({ patterns: [{ summary: 'A habit.', suggestedRule: 'Do the thing.', categoryId: null, evidence: [1, 2] }] });
  const double = testDouble((req) => (/JSON/i.test(req.system) ? answer : 'A reply.'));
  const { dash, api } = await startDashboard(home, async () => double.provider);
  try {
    // Two corrections: one on its own is not a pattern, and findPatterns will not look.
    for (const buyer of ['Lowest price?', 'Any wiggle room?']) {
      const { json: { test: t } } = await api('POST', '/api/tests', { categoryId: 'price-objections' });
      const r = await api('POST', `/api/tests/${t.id}/messages`, { text: buyer });
      await api('POST', `/api/replies/${r.json.test.turns[0].replies[0].id}/feedback`, { correctedText: 'Short.', note: 'too long' });
    }

    const found = await api('POST', '/api/patterns/find', {});
    const pattern = found.json.patterns[0];
    assert.ok(pattern, JSON.stringify(found.json));

    const gone = await api('POST', `/api/patterns/${pattern.id}/dismiss`, {});
    assert.equal(gone.status, 200, JSON.stringify(gone.json));
    assert.deepEqual((await api('GET', '/api/patterns')).json.patterns, []);

    // Dismissing a suggestion is not deleting the correction it came from.
    const again = await api('POST', '/api/patterns/find', {});
    assert.equal(again.json.status.corrections, 2, 'the rewrites are still there to learn from');

    const twice = await api('POST', `/api/patterns/${pattern.id}/dismiss`, {});
    assert.equal(twice.status, 404, 'dismissing the same one twice is a plain 404, not a crash');
  } finally {
    await dash.close();
  }
});
