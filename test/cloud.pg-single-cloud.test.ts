import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { holdSingleCloudLock, SINGLE_CLOUD_LOCK } from '../src/cloud/db/db.js';
import { openTestDb, testDatabaseUrl, testDatabaseUrlFor, type TestDb } from './helpers/cloud.js';
import { cleanEnv, runEntry, startEntry, within, type RunningEntry } from './helpers/entrypoints.js';

/*
 * #459 (from the #452 concurrency audit, P1): with DATABASE_URL nothing stopped a second cloud process on the same
 * database (the pid file is PGlite-only), and every in-process "one at a time" guard (planner chain, unknown watch, GHL
 * runner, inbox schedulers, lease reaper) then ran twice. Each cloud here is a real child process of src/cloud/main.ts on
 * this file's own database of the TEST_DATABASE_URL server (npm run test:pg; in CI the Postgres job of full-ci).
 */

const MAIN = 'src/cloud/main.ts';
const TAKEN = /Another cloud is already running on this database \(it holds the one-cloud lock: /;

let base: TestDb;
let url: string;
const running: RunningEntry[] = [];

const cloudEnv = () =>
  cleanEnv({ DATABASE_URL: url, CLOUD_DATA_DIR: mkdtempSync(path.join(tmpdir(), 'meta-lister-single-cloud-')), CLOUD_HOST: '127.0.0.1', CLOUD_PORT: '0' });

async function startCloud(): Promise<RunningEntry> {
  const cloud = await startEntry(MAIN, cloudEnv(), 'cloud listening');
  running.push(cloud);
  return cloud;
}

/** Runs a cloud that is expected to stop by itself; its exit code and output. */
async function runCloudToTheEnd(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runEntry(MAIN, cloudEnv(), [], 60_000).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err: { code: number | null; stdout: string; stderr: string }) => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
  );
}

async function lockHolderPid(): Promise<number | null> {
  const row = await base.db.one<{ pid: number }>(
    `SELECT pid FROM pg_locks
     WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND classid = $1 AND objid = $2 AND objsubid = 2 AND granted`,
    [SINGLE_CLOUD_LOCK[0], SINGLE_CLOUD_LOCK[1]],
  );
  return row?.pid ?? null;
}

async function untilLockIsFree(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await lockHolderPid()) === null) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe.runIf(testDatabaseUrl() !== undefined)('one cloud per PostgreSQL database (#459, P1)', () => {
  beforeAll(async () => {
    base = await openTestDb();
    url = testDatabaseUrlFor(testDatabaseUrl()!, base.databaseName!);
  });

  afterAll(async () => {
    for (const cloud of running) await cloud.stop();
    await base?.close();
  });

  it('a cloud whose database lock is taken stops with exit 4 before it touches the database', async () => {
    const held = await holdSingleCloudLock(url);
    expect(held).not.toBeNull();
    try {
      const refused = await runCloudToTheEnd();
      expect(refused.code).toBe(4);
      expect(refused.stderr).toMatch(TAKEN);
      expect(refused.stderr).toMatch(/meta-lister-cloud-lock, connected since \d{4}-\d\d-\d\dT/);
      expect(refused.stdout).not.toMatch(/cloud listening/);
      // Not a single migration ran: the fresh database has no schema_migrations table.
      expect(await base.db.one('SELECT to_regclass($1) AS t', ['public.schema_migrations'])).toEqual({ t: null });
    } finally {
      await held!.release();
    }
  }, 120_000);

  it('two clouds on one database: the second stops with exit 4 while the first runs, and starts once the first has stopped', async () => {
    const first = await startCloud();
    expect(first.output()).toMatch(/"db":"pg"/);
    expect(first.output()).toMatch(/"db_pool_wait_s":10,"db_statement_timeout_s":60,"db_lock_timeout_s":15,"db_idle_in_transaction_s":120/);

    const second = await runCloudToTheEnd();
    expect(second.code).toBe(4);
    expect(second.stderr).toMatch(TAKEN);
    expect(second.stdout).not.toMatch(/cloud listening/);
    expect((await fetch(`${first.url}/healthz`)).status).toBe(200);

    first.child.kill('SIGTERM');
    // A clean stop on Linux; on Windows a kill ends the process (its connections, and so the lock, go with it).
    expect(await within(first.exited, 30_000, 'the first cloud to stop')).toBe(process.platform === 'win32' ? null : 0);

    const third = await startCloud();
    expect((await fetch(`${third.url}/healthz`)).status).toBe(200);
    await third.stop();
    // Killed: the server ends its session, and with it the lock, as soon as it reads the closed socket.
    expect(await untilLockIsFree()).toBe(true);
  }, 180_000);

  it('a running cloud whose lock connection is killed stops with exit 5 instead of running on without the lock', async () => {
    const cloud = await startCloud();
    const pid = await lockHolderPid();
    expect(pid).not.toBeNull();
    await base.db.query('SELECT pg_terminate_backend($1)', [pid]);

    expect(await within(cloud.exited, 30_000, 'the cloud to stop after it lost its lock')).toBe(5);
    expect(cloud.output()).toMatch(/lost the lock that keeps this the only cloud on the database/);
    expect(cloud.output()).toMatch(/"pg_code":"57P01"/);
    expect(cloud.output()).toMatch(/"reason":"database lock lost"/);
    await expect(fetch(`${cloud.url}/healthz`)).rejects.toThrow();

    // The lock is free again: the supervisor's restart takes it.
    const next = await startCloud();
    expect((await fetch(`${next.url}/healthz`)).status).toBe(200);
    await next.stop();
  }, 180_000);
});
