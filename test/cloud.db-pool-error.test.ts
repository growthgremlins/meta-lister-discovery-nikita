import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/cloud/db/db.js';
import { createLogger, type Logger } from '../src/shared/log.js';
import { openTestDb, testDatabaseUrl } from './helpers/cloud.js';

// pg-pool re-emits a backend error of an IDLE client (Postgres restart, failover, pg_terminate_backend, or the test
// teardown's DROP DATABASE ... WITH (FORCE) racing pool.end()) as an 'error' event on the pool. Without a listener that
// is an uncaught exception that kills the cloud process (staging run 44047705278: FATAL 57P01 after 925 passing tests).

/** The production logger (with its redaction) writing into an array, one parsed JSON record per line. */
function capturingLogger(records: Record<string, unknown>[]): Logger {
  return createLogger({ component: 'db' }, (line) => void records.push(JSON.parse(line) as Record<string, unknown>));
}

function poolOf(db: Db): pg.Pool {
  return (db as unknown as { pool: pg.Pool }).pool;
}

describe('pg pool idle-client errors (pg-pool-error-listener)', () => {
  it('logs a lost idle connection with its code only and does not throw', async () => {
    const records: Record<string, unknown>[] = [];
    const connectionString = 'postgres://someone:not-a-real-secret@127.0.0.1:1/never_connected';
    const db = await openDb({ kind: 'pg', connectionString, logger: capturingLogger(records) });
    try {
      const err = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });
      expect(() => poolOf(db).emit('error', err)).not.toThrow();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ level: 'warn', msg: 'database connection lost while idle', component: 'db', pg_code: '57P01' });
      expect(JSON.stringify(records)).not.toMatch(/not-a-real-secret|someone|administrator command/);
    } finally {
      await db.close();
    }
  });

  it('logs an error without a code as unknown', async () => {
    const records: Record<string, unknown>[] = [];
    const db = await openDb({ kind: 'pg', connectionString: 'postgres://u@127.0.0.1:1/x', logger: capturingLogger(records) });
    try {
      expect(() => poolOf(db).emit('error', new Error('socket hang up'))).not.toThrow();
      expect(records[0]).toMatchObject({ pg_code: 'unknown' });
    } finally {
      await db.close();
    }
  });
});

describe.runIf(testDatabaseUrl() !== undefined)('pg pool idle-client errors on real Postgres', () => {
  it('survives the server terminating an idle connection and opens a new one for the next query', async () => {
    const testDb = await openTestDb();
    const admin = new pg.Client({ connectionString: testDatabaseUrl() });
    try {
      const pool = poolOf(testDb.db);
      // 'remove', not 'error': a listener added here would hide a missing production listener.
      const removed = new Promise<void>((resolve) => pool.once('remove', () => resolve()));
      expect((await testDb.db.one<{ ok: number }>('SELECT 1 AS ok'))?.ok).toBe(1); // leaves one idle client
      await admin.connect();
      const killed = await admin.query('SELECT pg_terminate_backend(pid) AS done FROM pg_stat_activity WHERE datname = $1', [
        testDb.databaseName,
      ]);
      expect(killed.rowCount).toBeGreaterThan(0);
      await removed;
      expect((await testDb.db.one<{ ok: number }>('SELECT 1 AS ok'))?.ok).toBe(1);
    } finally {
      await admin.end();
      await testDb.close();
    }
  });
});
