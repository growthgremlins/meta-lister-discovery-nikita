// @ts-check
// The dashboard page is plain DOM with no framework and no build step, so a renamed or missing
// element id is only discovered by clicking the thing in a browser. These checks catch it here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(PUBLIC, 'app.css'), 'utf8');

const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

test('every element the page script reaches for exists in the page', () => {
  const wanted = [...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(wanted.length > 10, 'expected the script to address the page by id');
  const missing = [...new Set(wanted)].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `app.js looks for ids that index.html does not define: ${missing.join(', ')}`);
});

test('the page does not build markup from data', () => {
  // Everything Trainer D types, and everything the model writes, is rendered as text. Matching the
  // property access rather than the bare word, so the file's own comment about it does not count.
  assert.doesNotMatch(js, /\.innerHTML\b/, 'use h() and textContent, never innerHTML');
  assert.doesNotMatch(js, /\.outerHTML\b/);
  assert.doesNotMatch(js, /\.insertAdjacentHTML\s*\(/);
});

test('the classes the script sets are styled', () => {
  // A class with no rule behind it renders as an unstyled lump and is usually a typo.
  for (const cls of ['starters', 'starter', 'pattern', 'pattern-summary', 'pattern-rule', 'pattern-actions', 'pattern-list']) {
    assert.match(css, new RegExp(`\\.${cls}\\b`), `.${cls} is used but never styled`);
  }
});
