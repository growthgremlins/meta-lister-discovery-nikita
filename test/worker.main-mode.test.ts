import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanEnv } from './helpers/entrypoints.js';

/**
 * main.ts exit-2 contract (Cycle 2, ADR-02): a bad browser-mode request refuses to start with exit code 2 and
 * `Refusing to start: <code>`. The paired identity is a dummy and the cloud URL is unroutable: mode resolution runs
 * before the CloudClient exists, so no network call can happen (the test also checks the output names no request).
 */
let dataDir: string;
beforeAll(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'worker-main-mode-'));
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'identity.json'),
    JSON.stringify({
      device_id: 'dev_dummy',
      tenant_id: 't_dummy',
      dealership_id: 'd_dummy',
      cloud_url: 'https://cloud.invalid',
      private_key_pem: 'x',
      public_key_pem: 'x',
      cloud_signing_public_key_pem: 'x',
      protocol_version: 1,
      paired_at: '2026-01-01T00:00:00.000Z',
    }),
  );
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

function runWorker(extraEnv: Record<string, string>, extraArgs: string[] = []) {
  const run = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts'), 'run', '--data-dir', dataDir, ...extraArgs],
    { cwd: process.cwd(), env: cleanEnv({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', ...extraEnv }), encoding: 'utf8', timeout: 60_000 },
  );
  return { code: run.status, stderr: run.stderr, out: `${run.stdout}${run.stderr}` };
}

describe('worker main.ts browser-mode refusals (real process)', () => {
  it('headed + --headless flag: exit 2, BROWSER_MODE_CONFLICT', () => {
    const r = runWorker({ META_LISTER_BROWSER_MODE: 'headed' }, ['--headless', 'true']);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to start: BROWSER_MODE_CONFLICT');
  }, 70_000);

  it('headed + META_LISTER_HEADLESS=true: exit 2, BROWSER_MODE_CONFLICT', () => {
    const r = runWorker({ META_LISTER_BROWSER_MODE: 'headed', META_LISTER_HEADLESS: 'true' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to start: BROWSER_MODE_CONFLICT');
  }, 70_000);

  it('headless mode + --headless false: exit 2, BROWSER_MODE_CONFLICT', () => {
    const r = runWorker({ META_LISTER_BROWSER_MODE: 'headless' }, ['--headless', 'false']);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to start: BROWSER_MODE_CONFLICT');
  }, 70_000);

  it('unknown mode: exit 2, BROWSER_MODE_INVALID', () => {
    const r = runWorker({ META_LISTER_BROWSER_MODE: 'bogus' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to start: BROWSER_MODE_INVALID');
  }, 70_000);

  it.runIf(process.platform === 'win32')('headed on Windows: exit 2, NOT_LINUX', () => {
    const r = runWorker({ META_LISTER_BROWSER_MODE: 'headed' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to start: NOT_LINUX');
  }, 70_000);

  it('a refusal never reaches the cloud: no request or DNS lines in the output', () => {
    const r = runWorker({ META_LISTER_BROWSER_MODE: 'bogus' });
    expect(r.code).toBe(2);
    expect(r.out).not.toMatch(/cloud\.invalid|ENOTFOUND|fetch failed/);
  }, 70_000);
});

/**
 * Task str-3: `worker preview-description --package FILE` takes the pilot-preview JSON of preview-backgrounds and
 * refuses the same way, with exit 2, before any browser or cloud: no package, a payload that is not its sha, an
 * account that is not the payload's, and a worker that is not the store-ui pilot.
 */
describe('worker main.ts preview-description refusals (real process)', () => {
  function preview(args: string[], extraEnv: Record<string, string> = {}) {
    const run = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts'), 'preview-description', '--data-dir', dataDir, ...args],
      { cwd: process.cwd(), env: cleanEnv({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', ...extraEnv }), encoding: 'utf8', timeout: 60_000 },
    );
    return { code: run.status, stderr: run.stderr, out: `${run.stdout}${run.stderr}` };
  }
  function previewFile(name: string, doc: Record<string, unknown>): string {
    const file = path.join(dataDir, name);
    writeFileSync(file, JSON.stringify(doc));
    return file;
  }
  const canonical = JSON.stringify({ account: { account_id: 'acc_pilot' }, listing: { vin: '1M8GDM9AXKP042788', price_usd: 18995 } });
  const sha = createHash('sha256').update(canonical).digest('hex');

  it('is a known command, and needs --package', () => {
    const r = preview([]);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to preview: --package <file> is required');
    expect(r.stderr).not.toContain('Usage:');
  }, 70_000);

  it('refuses a preview file that is not CREATE_LISTING, or whose payload is not its sha', () => {
    const kind = preview(['--package', previewFile('kind.json', { kind: 'RETIRE_LISTING', account_id: 'acc_pilot', canonical_payload: canonical, payload_sha256: sha })]);
    expect(kind.code, kind.out).toBe(2);
    expect(kind.stderr).toContain('Refusing to preview: the preview file is not a CREATE_LISTING preview');
    const bad = preview(['--package', previewFile('sha.json', { kind: 'CREATE_LISTING', account_id: 'acc_pilot', canonical_payload: canonical, payload_sha256: '0'.repeat(64) })]);
    expect(bad.code, bad.out).toBe(2);
    expect(bad.stderr).toContain('Refusing to preview: the preview file payload does not match its payload_sha256');
  }, 140_000);

  it('refuses an account that is not the payload account', () => {
    const r = preview(['--package', previewFile('acc.json', { kind: 'CREATE_LISTING', account_id: 'acc_other', canonical_payload: canonical, payload_sha256: sha })]);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to preview: the preview file account does not match its payload');
  }, 70_000);

  it('refuses a worker that is not the store-ui pilot, and never reaches the cloud', () => {
    const r = preview(['--package', previewFile('ok.json', { kind: 'CREATE_LISTING', account_id: 'acc_pilot', canonical_payload: canonical, payload_sha256: sha })], { META_LISTER_BROWSER_MODE: 'headless' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to preview: needs META_LISTER_FACEBOOK_VIA=store-ui, the Store extension and the pilot account');
    expect(r.out).not.toMatch(/cloud\.invalid|ENOTFOUND|fetch failed/);
  }, 70_000);
});

/**
 * Task str-4: `worker store-revoke-extra-grants --account <acc_id>` runs with the worker stopped, as
 * preview-description runs: it needs --account, refuses a malformed id, and refuses a worker that is not the store-ui
 * pilot for that account, with exit 2, before any browser or cloud.
 */
describe('worker main.ts store-revoke-extra-grants refusals (real process)', () => {
  function revoke(args: string[], extraEnv: Record<string, string> = {}, cmd = 'store-revoke-extra-grants') {
    const run = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts'), cmd, '--data-dir', dataDir, ...args],
      { cwd: process.cwd(), env: cleanEnv({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', ...extraEnv }), encoding: 'utf8', timeout: 60_000 },
    );
    return { code: run.status, stderr: run.stderr, out: `${run.stdout}${run.stderr}` };
  }

  it('is a known command, and needs --account', () => {
    const r = revoke([]);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to revoke: --account <acc_id> is required');
    expect(r.stderr).not.toContain('Usage:');
  }, 70_000);

  it('refuses an account id that is not a plain id', () => {
    const r = revoke(['--account', '../acc_pilot']);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to revoke: --account must be a plain account id');
  }, 70_000);

  it('refuses a worker that is not the store-ui pilot for that account, and never reaches the cloud', () => {
    const r = revoke(['--account', 'acc_pilot'], { META_LISTER_BROWSER_MODE: 'headless' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to revoke: needs META_LISTER_FACEBOOK_VIA=store-ui, the Store extension and the pilot account');
    expect(r.out).not.toMatch(/cloud\.invalid|ENOTFOUND|fetch failed/);
  }, 70_000);

  it('names the command in the usage line of an unknown command', () => {
    const r = revoke([], {}, 'no-such-command');
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('worker store-revoke-extra-grants --account <acc_id> [--data-dir <dir>]');
  }, 70_000);
});

/**
 * Task str-5: `worker store-diagnose --account <acc_id>` runs with the worker stopped, exactly as
 * store-revoke-extra-grants: it needs --account, refuses a malformed id, and refuses a worker that is not the store-ui
 * pilot for that account, with exit 2, before any browser or cloud.
 */
describe('worker main.ts store-diagnose refusals (real process)', () => {
  function diagnose(args: string[], extraEnv: Record<string, string> = {}, cmd = 'store-diagnose') {
    const run = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts'), cmd, '--data-dir', dataDir, ...args],
      { cwd: process.cwd(), env: cleanEnv({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', ...extraEnv }), encoding: 'utf8', timeout: 60_000 },
    );
    return { code: run.status, stderr: run.stderr, out: `${run.stdout}${run.stderr}` };
  }

  it('is a known command, and needs --account', () => {
    const r = diagnose([]);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to diagnose: --account <acc_id> is required');
    expect(r.stderr).not.toContain('Usage:');
  }, 70_000);

  it('refuses an account id that is not a plain id', () => {
    const r = diagnose(['--account', 'acc pilot@x']);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to diagnose: --account must be a plain account id');
  }, 70_000);

  it('refuses a worker that is not the store-ui pilot for that account, and never reaches the cloud', () => {
    const r = diagnose(['--account', 'acc_pilot'], { META_LISTER_BROWSER_MODE: 'headless' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to diagnose: needs META_LISTER_FACEBOOK_VIA=store-ui, the Store extension and the pilot account');
    expect(r.out).not.toMatch(/cloud\.invalid|ENOTFOUND|fetch failed/);
  }, 70_000);

  it('names the command in the usage line of an unknown command', () => {
    const r = diagnose([], {}, 'no-such-command');
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('worker store-diagnose --account <acc_id> [--data-dir <dir>]');
  }, 70_000);
});

/**
 * Task str-6: `worker store-reset-service-worker --account <acc_id>` runs with the worker stopped, exactly as
 * store-diagnose: it needs --account, refuses a malformed id, and refuses a worker that is not the store-ui pilot for
 * that account, with exit 2, before any browser or cloud.
 */
describe('worker main.ts store-reset-service-worker refusals (real process)', () => {
  function reset(args: string[], extraEnv: Record<string, string> = {}, cmd = 'store-reset-service-worker') {
    const run = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/worker/main.ts'), cmd, '--data-dir', dataDir, ...args],
      { cwd: process.cwd(), env: cleanEnv({ META_LISTER_UNSAFE_NO_PROFILE_LOCKS: '1', ...extraEnv }), encoding: 'utf8', timeout: 60_000 },
    );
    return { code: run.status, stderr: run.stderr, out: `${run.stdout}${run.stderr}` };
  }

  it('is a known command, and needs --account', () => {
    const r = reset([]);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to reset: --account <acc_id> is required');
    expect(r.stderr).not.toContain('Usage:');
  }, 70_000);

  it('refuses an account id that is not a plain id', () => {
    const r = reset(['--account', 'acc/../pilot']);
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to reset: --account must be a plain account id');
  }, 70_000);

  it('refuses a worker that is not the store-ui pilot for that account, and never reaches the cloud', () => {
    const r = reset(['--account', 'acc_pilot'], { META_LISTER_BROWSER_MODE: 'headless' });
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('Refusing to reset: needs META_LISTER_FACEBOOK_VIA=store-ui, the Store extension and the pilot account');
    expect(r.out).not.toMatch(/cloud\.invalid|ENOTFOUND|fetch failed/);
  }, 70_000);

  it('names the command in the usage line of an unknown command', () => {
    const r = reset([], {}, 'no-such-command');
    expect(r.code, r.out).toBe(2);
    expect(r.stderr).toContain('worker store-reset-service-worker --account <acc_id> [--data-dir <dir>]');
  }, 70_000);
});
