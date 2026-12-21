import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { JobEnvelope } from '../src/shared/protocol.js';
import { createTestmarketServer } from '../src/testmarket/server.js';
import { Journal } from '../src/worker/journal.js';
import { cleanEnv, runEntry, waitUntil, within } from './helpers/entrypoints.js';

function envelope(jobId: string): JobEnvelope {
  const issued = new Date();
  return {
    envelope_version: 1,
    job_id: jobId,
    operation_id: 'op_drill',
    kind: 'CREATE_LISTING',
    tenant_id: 'ten_drill',
    dealership_id: 'dlr_drill',
    device_id: 'dev_drill',
    account_id: 'acc_drill',
    attempt_no: 1,
    payload: {},
    payload_hash: 'drill',
    lease: {
      job_id: jobId,
      attempt_no: 1,
      device_id: 'dev_drill',
      account_id: 'acc_drill',
      operation_id: 'op_drill',
      payload_hash: 'drill',
      issued_at: issued.toISOString(),
      expires_at: new Date(issued.getTime() + 60_000).toISOString(),
      signature: 'drill',
    },
  };
}

describe('scripts/pilot-crash-drill.mjs', () => {
  it('kills the worker the moment a new attempt becomes MAYBE_SENT, and ignores one that already was', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-drill-'));
    const journal = new Journal(path.join(dataDir, 'journal.db'));
    journal.prepare(envelope('job_old'));
    journal.markMaybeSent('job_old', 1); // left over from before the drill: must not trigger it
    const fakeWorker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const fakeExited = new Promise((resolve) => fakeWorker.once('exit', resolve));
    // Plain node, no tsx: exactly how it runs on the box.
    const drill = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', path.resolve('scripts/pilot-crash-drill.mjs'), '--data-dir', dataDir, '--pid', String(fakeWorker.pid), '--timeout', '60'],
      { cwd: process.cwd(), env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    drill.stdout!.on('data', (chunk: Buffer) => (out += chunk.toString()));
    drill.stderr!.on('data', (chunk: Buffer) => (out += chunk.toString()));
    const drillExited = new Promise<number | null>((resolve) => drill.once('exit', (code) => resolve(code)));
    try {
      await waitUntil(() => out.includes('Watching'), 30_000, 'the drill to start watching');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fakeWorker.exitCode).toBeNull();
      journal.prepare(envelope('job_new'));
      journal.markMaybeSent('job_new', 1);
      expect(await within(drillExited, 15_000, 'the drill to finish')).toBe(0);
      await within(fakeExited, 10_000, 'the fake worker to die');
      expect(out).toMatch(/Killed worker pid \d+ while CREATE_LISTING job_new attempt 1 was MAYBE_SENT/);
    } finally {
      journal.close();
      if (fakeWorker.exitCode === null) fakeWorker.kill();
      if (drill.exitCode === null) drill.kill();
    }
  }, 90_000);

  it('refuses to start without a data folder and a pid, and without a journal', async () => {
    await expect(runEntry('scripts/pilot-crash-drill.mjs', cleanEnv(), [], 30_000)).rejects.toMatchObject({ code: 2 });
    const empty = mkdtempSync(path.join(tmpdir(), 'meta-lister-drill-'));
    await expect(runEntry('scripts/pilot-crash-drill.mjs', cleanEnv(), ['--data-dir', empty, '--pid', '1'], 30_000)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringMatching(/No worker journal/),
    });
  });
});

describe('test/tools/fixture-enroll.ts (TEST FIXTURE)', () => {
  it('leaves a signed-in testmarket session in the account profile', async () => {
    const tm = await createTestmarketServer({ controlToken: 'fixture-tool-control-token' });
    tm.store.createUser({ username: 'sam.seller', password: 'fixture-pass-123' });
    const dataDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-fixture-'));
    try {
      await runEntry(
        'test/tools/fixture-enroll.ts',
        cleanEnv({ PILOT_TESTMARKET_PASSWORD: 'fixture-pass-123' }),
        ['--data-dir', dataDir, '--account', 'acc_fixture1', '--url', tm.url, '--username', 'sam.seller'],
        90_000,
      );
      const context = await chromium.launchPersistentContext(path.join(dataDir, 'profiles', 'acc_fixture1'), { headless: true });
      try {
        const page = context.pages()[0] ?? (await context.newPage());
        await page.goto(`${tm.url}/listings/mine`, { waitUntil: 'domcontentloaded' });
        expect(new URL(page.url()).pathname).toBe('/listings/mine');
        expect((await page.locator('[data-testid=current-user]').first().textContent())?.trim()).toBe('sam.seller');
      } finally {
        await context.close();
      }
    } finally {
      await tm.close();
    }
  }, 120_000);
});
