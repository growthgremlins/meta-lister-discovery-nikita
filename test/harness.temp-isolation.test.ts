import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, inject, it } from 'vitest';

// Issue #19: two test runs on one PC (two agents, or a person and an agent) must not delete each other's scratch
// folders. Each case starts a second vitest run as a child process, with the repo's real setup files, the system temp
// folder a new shell would have, and one tiny fixture test (test/fixtures/temp-isolation).
const VITEST = path.resolve('node_modules/vitest/vitest.mjs');
const CONFIG = path.resolve('test/fixtures/temp-isolation/vitest.config.ts');
// A run's private temp folder is named mlp-run-*: never meta-lister-*, which older checkouts' cleanup still sweeps.
const RUN_PREFIX = 'mlp-run-';
const HOUR_MS = 3_600_000;

const systemTemp = (): string => inject('systemTemp');

function startSecondRun(signals: string, extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // Drop what this run's vitest worker sets, so the child starts like `npm run test:unit` typed in a new shell.
    if (/^VITEST/i.test(key) || /^(TEST|NODE_ENV)$/i.test(key)) continue;
    env[key] = value;
  }
  const temp = systemTemp();
  Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp, TEMP_ISOLATION_SIGNALS: signals }, extra);
  const child = spawn(process.execPath, [VITEST, 'run', '--root', process.cwd(), '--config', CONFIG], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let exited = false;
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const done = new Promise<{ code: number | null; output: string }>((resolve) =>
    child.on('close', (code) => {
      exited = true;
      resolve({ code, output });
    }),
  );
  return { done, hasExited: () => exited };
}

async function until(check: () => boolean, stop: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 40_000;
  while (!check()) {
    if (stop()) throw new Error(`the second run ended before ${what}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const newSignals = () => mkdtempSync(path.join(tmpdir(), 'meta-lister-signals-'));

describe('test runs on one PC keep to their own temp folders (issue #19)', () => {
  it('a second run that starts and ends while this run works leaves this run’s scratch folders alone', async () => {
    const signals = newSignals();
    const second = startSecondRun(signals, { TEMP_ISOLATION_WAIT: '1' });
    await until(() => existsSync(path.join(signals, 'ready')), second.hasExited, 'it was ready');

    // Made while the second run is between its start and its cleanup, as a test file of this run would.
    const mine = mkdtempSync(path.join(tmpdir(), 'meta-lister-mine-'));
    writeFileSync(path.join(signals, 'go'), '');
    const { code, output } = await second.done;

    expect(code, output).toBe(0);
    expect(existsSync(mine)).toBe(true);
  });

  it('each run works in a temp folder of its own and removes it when the run ends', async () => {
    const signals = newSignals();
    const { code, output } = await startSecondRun(signals).done;
    expect(code, output).toBe(0);

    const childTemp = readFileSync(path.join(signals, 'child-temp'), 'utf8');
    expect(childTemp).not.toBe(systemTemp());
    expect(path.dirname(childTemp)).toBe(systemTemp());
    expect(path.basename(childTemp).startsWith('meta-lister-')).toBe(false);
    expect(existsSync(childTemp)).toBe(false);
  });

  it('a run clears run folders that a killed run left over 6 hours ago, and keeps newer ones', async () => {
    const leftover = (name: string, ageMs: number) => {
      const dir = mkdtempSync(path.join(systemTemp(), `${RUN_PREFIX}${name}-`));
      writeFileSync(path.join(dir, 'left-behind.txt'), 'x');
      const when = new Date(Date.now() - ageMs);
      utimesSync(dir, when, when);
      return dir;
    };
    const stale = leftover('stale', 7 * HOUR_MS);
    const recent = leftover('recent', 1 * HOUR_MS);
    try {
      const { code, output } = await startSecondRun(newSignals()).done;
      expect(code, output).toBe(0);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(recent)).toBe(true);
    } finally {
      rmSync(stale, { recursive: true, force: true });
      rmSync(recent, { recursive: true, force: true });
    }
  });
});
