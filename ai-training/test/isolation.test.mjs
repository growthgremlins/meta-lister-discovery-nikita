// @ts-check
// Training-only isolation: the training tools never load production code (cloud, worker,
// browser automation, inbox replies), production code never loads the training tools, and the
// dashboard listens on this computer only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDashboard } from '../app/server.mjs';
import { tempHome, testDouble } from './helpers.mjs';

const AI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(AI_DIR, '..');

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(p);
    return /\.(mjs|js|ts)$/.test(e.name) ? [p] : [];
  });
}

test('the training app imports only its own files, Node built-ins and the Anthropic SDK', () => {
  for (const f of files(path.join(AI_DIR, 'app'))) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:import\s[^'"]*?from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const spec = m[1];
      const ok = spec.startsWith('node:') || spec === '@anthropic-ai/sdk' || (spec.startsWith('.') && path.resolve(path.dirname(f), spec).startsWith(path.join(AI_DIR, 'app')));
      assert.ok(ok, `${path.relative(AI_DIR, f)} imports ${spec}`);
    }
  }
});

test('production code does not reference the training tools', () => {
  const src = path.join(REPO, 'src');
  if (!fs.existsSync(src)) return;
  for (const f of files(src)) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /ai-training|dreidas-ai-training/, path.relative(REPO, f));
});

test('the dashboard listens on 127.0.0.1 only', async () => {
  const dash = createDashboard({ home: tempHome('iso'), providerFactory: async () => testDouble().provider });
  await dash.listen(0);
  try {
    const addr = dash.server.address();
    assert.equal(typeof addr === 'object' && addr ? addr.address : null, '127.0.0.1');
  } finally {
    await dash.close();
  }
});
