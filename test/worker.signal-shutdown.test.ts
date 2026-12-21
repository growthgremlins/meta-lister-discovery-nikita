import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * restart-signin-durability. systemd stops the worker with SIGTERM. Playwright installs its own SIGTERM/SIGINT/SIGHUP
 * handlers by default and starts closing every browser at once; the worker's own stop then calls context.close()
 * while that close is in progress, which Playwright turns into a SIGKILL of the browser's process group. Chromium
 * writes cookies to disk lazily, so a sign-in that ended a second or two earlier was lost, and the Singleton files were
 * left behind (the vm.rehearsal headed-rollback flake: ACCOUNT_NOT_READY after the restart). Only the worker may shut
 * its browsers down, in order, after its running jobs: a stop signal must never start a second shutdown or kill.
 */
const FIXTURE = path.resolve('test/fixtures/signal-shutdown-worker.mjs');

interface Outcome {
  code: number | null;
  stderr: string;
  result: { before: string; after: string; closeMs: number; singletonLeft: string[]; unexpectedExit: boolean } | null;
}

function runFixture(profilesDir: string, signal: 'SIGTERM' | 'SIGINT' | 'SIGHUP', stopDelayMs: number): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', FIXTURE, profilesDir, signal, String(stopDelayMs)], {
      // Playwright's own browser-process log: shows a forced close ("<forcefully close>", "<kill>") if one happens.
      env: { ...process.env, DEBUG: 'pw:browser' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('exit', (code) => {
      const line = stdout.trim().split('\n').pop() ?? '';
      let result: Outcome['result'] = null;
      try {
        result = JSON.parse(line) as Outcome['result'];
      } catch {
        result = null;
      }
      resolve({ code, stderr, result });
    });
  });
}

describe('worker stop signal and the browser shutdown (restart-signin-durability)', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  // The worker's stop reaches closeAll() some time after the signal. With Playwright's handlers on, a concurrent close
  // still in progress then became a forced kill (seen in the VM rehearsal's journal and with pw:browser on Windows); one
  // already finished left the worker a browser that had exited behind its back. Either fails here.
  const cases = [
    ['SIGTERM', 20],
    ['SIGTERM', 300],
    ['SIGINT', 300],
    ['SIGHUP', 20],
  ] as const;
  for (const [signal, stopDelayMs] of cases) {
    it(`${signal}, stop after ${stopDelayMs} ms: only the worker closes the browser, in order, and a sign-in just before it survives the restart`, { timeout: 90_000 }, async () => {
      root = mkdtempSync(path.join(tmpdir(), 'meta-lister-signal-'));
      const out = await runFixture(path.join(root, 'profiles'), signal, stopDelayMs);
      // Playwright's SIGINT handler would exit the process with 130 before the worker's stop finished.
      expect(out.code, out.stderr.slice(-2000)).toBe(0);
      expect(out.result).not.toBeNull();
      expect(out.result!.before).toBe('LOGGED_IN');
      // Never a forced kill: Chromium flushes its cookie store only on an orderly exit.
      expect(out.stderr).not.toMatch(/<forcefully close>|<kill>/);
      // No second owner closed the browser behind the worker's back.
      expect(out.result!.unexpectedExit).toBe(false);
      expect(out.result!.singletonLeft).toEqual([]);
      expect(out.result!.after).toBe('LOGGED_IN');
    });
  }
});
