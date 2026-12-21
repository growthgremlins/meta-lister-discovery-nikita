// @ts-check
// The small local config file. It is shared by every training process on this computer, including
// one started from an older checkout, so reading it must never destroy what another wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, saveConfig } from '../app/lib/home.mjs';
import { tempHome } from './helpers.mjs';

/** @param {string} home */
const configFile = (home) => path.join(home, 'config.json');
/** @param {string} home */
const readRaw = (home) => JSON.parse(fs.readFileSync(configFile(home), 'utf8'));

test('a missing dashboard key or port is filled in and kept', () => {
  const home = tempHome('config-defaults');
  const config = loadConfig(home);
  assert.ok(config.dashboardKey.length >= 32);
  assert.equal(config.port, 4477);
  // Written through, so every later process agrees on the same key.
  assert.equal(readRaw(home).dashboardKey, config.dashboardKey);
});

test('a provider this build does not know is reported as none but left in the file', () => {
  // Seen for real on 2026-11-11: a dashboard still running from an older checkout read a config
  // naming the new "openai" provider, did not recognise it, and wrote the file back to "none" —
  // silently undoing the engineer's setup. Reading must not overwrite a newer process's choice.
  const home = tempHome('config-forward');
  loadConfig(home);
  const raw = readRaw(home);
  raw.provider = { kind: 'a-provider-from-a-newer-build', model: 'some-model' };
  fs.writeFileSync(configFile(home), JSON.stringify(raw, null, 2));

  const seen = loadConfig(home);
  assert.equal(seen.provider.kind, 'none', 'this build cannot use a provider it does not know');
  assert.deepEqual(
    readRaw(home).provider,
    { kind: 'a-provider-from-a-newer-build', model: 'some-model' },
    'but the file must still hold what the newer build wrote',
  );
});

test('every provider the CLI can set survives a round trip', () => {
  for (const kind of ['none', 'anthropic', 'openai', 'claude-cli']) {
    const home = tempHome(`config-${kind}`);
    const config = loadConfig(home);
    config.provider = { kind: /** @type {any} */ (kind), model: 'some-model' };
    saveConfig(config, home);
    assert.equal(loadConfig(home).provider.kind, kind, `${kind} must survive being saved and read back`);
  }
});
