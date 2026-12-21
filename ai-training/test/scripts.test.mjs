// @ts-check
// The shell scripts Trainer D actually runs on his Mac: the double-click launchers, the setup script
// and `./training`. They cannot be exercised end to end in a unit test (they install Node and open
// a browser), so this file checks them statically, with the same rules the ops scripts live by
// (test/ops.scripts.test.ts).
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every shell script in this package, as paths relative to ai-training/. */
function shellScripts() {
  const names = ['training', 'Setup AI Training.command', 'Open AI Training Dashboard.command'];
  for (const entry of fs.readdirSync(path.join(AI_DIR, 'setup'))) {
    if (entry.endsWith('.sh')) names.push(path.join('setup', entry));
  }
  return names.filter((name) => fs.existsSync(path.join(AI_DIR, name)));
}

const read = (name) => fs.readFileSync(path.join(AI_DIR, name), 'utf8');

test('never pipes into grep -q: under pipefail, grep stopping at its first match makes the writer fail (exit 141)', () => {
  // Seen on the G10 on 2026-11-07: `virsh net-info default | grep -qE '^Active:...yes'` returned 141 in 4 of 5
  // runs, so setup-host.sh took a running network for a stopped one. Let grep read everything instead
  // (`... | grep -E 'pattern' >/dev/null`) or feed it a here-string, which has no writer to kill.
  const scripts = shellScripts();
  assert.ok(scripts.includes('setup/setup-mac.sh'), 'the Mac setup script must be covered');
  for (const name of scripts) {
    read(name)
      .split('\n')
      .forEach((line, i) => {
        if (line.trimStart().startsWith('#')) return;
        assert.doesNotMatch(line, /\|\s*grep\b[^|]*?\s(-[A-Za-z]*q[A-Za-z]*|--quiet)(\s|$)/, `${name}:${i + 1}`);
      });
  }
});

test('the scripts Trainer D double-clicks are LF-only and parse on this machine', () => {
  // A .command file with CRLF endings fails to run from Finder ("bad interpreter"), and a syntax
  // error only shows up when Trainer D double-clicks it, with no engineer watching.
  for (const name of shellScripts()) {
    const text = read(name);
    assert.ok(!text.includes('\r'), `${name} has Windows line endings`);
    const shell = text.startsWith('#!/bin/sh') ? 'sh' : 'bash';
    const r = spawnSync(shell, ['-n', path.join(AI_DIR, name)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
  }
});

test('the setup script stops on the first error', () => {
  // The launchers deliberately carry on so they can show Trainer D a message; setup-mac.sh installs
  // things and must not continue past a failed step.
  for (const name of shellScripts().filter((n) => n.startsWith('setup/'))) {
    assert.match(read(name), /\nset -euo pipefail\n/, `${name} must use strict mode`);
  }
});

test('the setup script offers every provider an engineer can configure', () => {
  // An engineer sitting with Trainer D can only pick what the menu lists, so a provider the CLI
  // supports but the menu omits is effectively missing on a fresh Mac.
  const setup = read('setup/setup-mac.sh');
  const menu = setup.slice(setup.indexOf('How should the dashboard reach'), setup.indexOf('# 5.'));
  assert.match(menu, /Claude API key/, 'the menu must offer a Claude API key');
  assert.match(menu, /OpenAI API key/, 'the menu must offer an OpenAI API key');
  assert.match(menu, /Claude Code sign-in/, 'the menu must offer the Claude Code sign-in');
  for (const kind of ['anthropic', 'openai', 'claude-cli']) {
    assert.match(menu, new RegExp(`\\b${kind}\\b`), `the menu must be able to select ${kind}`);
  }
});
