import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PG_LIMITS, isTransientConflict, pgPoolConfig } from '../src/cloud/db/db.js';
import { retryOnUniqueRace } from '../src/cloud/services/util.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';

/*
 * #459 (from the #452 concurrency audit, P2 and P4): the PostgreSQL pool must fail instead of waiting forever, and a
 * transaction Postgres rolled back to break a deadlock is run again once. These checks need no database; the same
 * limits on a real server are in test/cloud.pg-safety.test.ts (npm run test:pg).
 */

const URL = 'postgres://cloud:not-a-secret@localhost:5432/meta_lister';

describe('PostgreSQL pool and session limits (#459)', () => {
  it('waits at most 10 s for a free connection and gives every session a statement, lock and idle-in-transaction limit', () => {
    expect(DEFAULT_PG_LIMITS).toEqual({ connectMs: 10_000, statementMs: 60_000, lockMs: 15_000, idleInTransactionMs: 120_000 });
    expect(pgPoolConfig({ connectionString: URL })).toEqual({
      connectionString: URL,
      max: 10,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 60_000,
      lock_timeout: 15_000,
      idle_in_transaction_session_timeout: 120_000,
      application_name: 'meta-lister-cloud',
    });
  });

  it('takes other limits; 0 sets no limit of its own (the server or role setting applies)', () => {
    const config = pgPoolConfig({
      connectionString: URL,
      max: 1,
      applicationName: 'meta-lister-cloud-migrate',
      limits: { connectMs: 2_000, statementMs: 0, lockMs: 0, idleInTransactionMs: 0 },
    });
    expect(config).toEqual({ connectionString: URL, max: 1, connectionTimeoutMillis: 2_000, application_name: 'meta-lister-cloud-migrate' });
    expect(pgPoolConfig({ connectionString: URL, limits: { lockMs: 500 } })).toMatchObject({ lock_timeout: 500, statement_timeout: 60_000 });
  });
});

describe('a transaction Postgres rolled back is run again once (#459, P4)', () => {
  const failingOnce = (code: string) => {
    let calls = 0;
    return {
      calls: () => calls,
      run: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error(`first run failed with ${code}`), { code });
        return 'second run';
      },
    };
  };

  it('knows deadlocks (40P01) and serialization failures (40001), and nothing else', () => {
    expect(isTransientConflict({ code: '40P01' })).toBe(true);
    expect(isTransientConflict({ code: '40001' })).toBe(true);
    for (const other of [{ code: '23505' }, { code: '55P03' }, { code: '57014' }, { code: '25P03' }, new Error('deadlock detected'), undefined, null]) {
      expect(isTransientConflict(other)).toBe(false);
    }
  });

  it.each(['40P01', '40001', '23505'])('retries once after %s', async (code) => {
    const run = failingOnce(code);
    await expect(retryOnUniqueRace(run.run)).resolves.toBe('second run');
    expect(run.calls()).toBe(2);
  });

  it.each(['55P03', '57014', '25P03'])('does not retry a timeout or a lost session (%s)', async (code) => {
    const run = failingOnce(code);
    await expect(retryOnUniqueRace(run.run)).rejects.toMatchObject({ code });
    expect(run.calls()).toBe(1);
  });

  it('gives up after the second failure', async () => {
    let calls = 0;
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    await expect(
      retryOnUniqueRace(async () => {
        calls++;
        throw deadlock;
      }),
    ).rejects.toBe(deadlock);
    expect(calls).toBe(2);
  });
});

describe('the cloud entry point checks the database limit settings (#459)', () => {
  it('stops with exit 2 and names every bad setting before it touches the database', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-db-limits-'));
    const env = cleanEnv({
      CLOUD_DATA_DIR: dataDir,
      CLOUD_HOST: '127.0.0.1',
      CLOUD_PORT: '0',
      META_LISTER_DB_POOL_WAIT_SECONDS: '0',
      META_LISTER_DB_STATEMENT_TIMEOUT_SECONDS: 'soon',
      META_LISTER_DB_LOCK_TIMEOUT_SECONDS: '3601',
      META_LISTER_DB_IDLE_IN_TRANSACTION_SECONDS: '-1',
    });
    const failed = (await runEntry('src/cloud/main.ts', env, [], 60_000).then(
      () => ({ code: 0, stderr: '' }),
      (err: { code: number; stderr: string }) => err,
    )) as { code: number; stderr: string };
    expect(failed.code).toBe(2);
    expect(failed.stderr).toMatch(/META_LISTER_DB_POOL_WAIT_SECONDS must be a whole number of seconds from 1 to 600/);
    expect(failed.stderr).toMatch(/META_LISTER_DB_STATEMENT_TIMEOUT_SECONDS must be a whole number of seconds from 0 to 3600/);
    expect(failed.stderr).toMatch(/META_LISTER_DB_LOCK_TIMEOUT_SECONDS must be a whole number of seconds from 0 to 3600/);
    expect(failed.stderr).toMatch(/META_LISTER_DB_IDLE_IN_TRANSACTION_SECONDS must be a whole number of seconds from 0 to 3600/);
    expect(existsSync(path.join(dataDir, 'pglite'))).toBe(false);
  }, 90_000);
});
