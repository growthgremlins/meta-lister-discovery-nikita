import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { holdSingleCloudLock, openDb, SINGLE_CLOUD_LOCK, type Db, type PgDbConfig, type SingleCloudLock } from '../src/cloud/db/db.js';
import { createLogger } from '../src/shared/log.js';
import { openTestDb, testDatabaseUrl, testDatabaseUrlFor, type TestDb } from './helpers/cloud.js';

/*
 * #459 (from the #452 concurrency audit, P1 and P2) on a real PostgreSQL server. Runs only with TEST_DATABASE_URL
 * (npm run test:pg; in CI the Postgres job of the full-ci label): PGlite has one connection, no pool and no session
 * timeouts. Every Db here is opened through the production path openDb({ kind: 'pg' }) on this file's own database.
 */

let base: TestDb;
let url: string;
const opened: Db[] = [];
const locks: SingleCloudLock[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(config: Omit<PgDbConfig, 'connectionString'> = {}): Promise<Db> {
  const db = await openDb({ kind: 'pg', connectionString: url, ...config });
  opened.push(db);
  return db;
}

async function lock(options: Parameters<typeof holdSingleCloudLock>[1] = {}, connectionString = url): Promise<SingleCloudLock | null> {
  const held = await holdSingleCloudLock(connectionString, options);
  if (held) locks.push(held);
  return held;
}

/** A logger whose lines the test can read. */
function capture() {
  const lines: string[] = [];
  return { logger: createLogger({ component: 'db' }, (line) => lines.push(line)), lines };
}

async function within<T>(ms: number, promise: Promise<T>): Promise<T | 'TIMED_OUT'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<'TIMED_OUT'>((resolve) => (timer = setTimeout(() => resolve('TIMED_OUT'), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The backend pid that holds the single-cloud lock on this database, or null. */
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
    await sleep(50);
  }
  return false;
}

/**
 * A TCP relay between the client and Postgres that can go silent: freeze() stops forwarding in both directions without
 * closing anything, as a network that drops packets does. cut() then closes both sides.
 */
async function silentRelay(target: URL) {
  const pairs: { client: net.Socket; upstream: net.Socket }[] = [];
  let frozen = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname === 'localhost' ? '127.0.0.1' : target.hostname.replace(/^\[|\]$/g, ''));
    pairs.push({ client, upstream });
    client.on('data', (chunk) => {
      if (!frozen) upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (!frozen) client.write(chunk);
    });
    client.on('error', () => undefined);
    upstream.on('error', () => undefined);
    // While frozen, a closed client side is not passed on: the server never learns of it, as after a real network drop.
    client.on('close', () => {
      if (!frozen) upstream.destroy();
    });
    upstream.on('close', () => client.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  const relayed = new URL(url);
  relayed.hostname = '127.0.0.1';
  relayed.port = String(port);
  return {
    url: relayed.toString(),
    freeze: () => {
      frozen = true;
    },
    cut: () => {
      for (const { client, upstream } of pairs) {
        client.destroy();
        upstream.destroy();
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe.runIf(testDatabaseUrl() !== undefined)('#459 on real PostgreSQL', () => {
  beforeAll(async () => {
    base = await openTestDb();
    url = testDatabaseUrlFor(testDatabaseUrl()!, base.databaseName!);
    await base.db.exec('CREATE TABLE limits_probe (id int PRIMARY KEY, n int NOT NULL DEFAULT 0); INSERT INTO limits_probe (id) VALUES (1), (2)');
  });

  afterAll(async () => {
    for (const held of locks) await held.release().catch(() => undefined);
    for (const db of opened) await db.close().catch(() => undefined);
    await base?.close();
  });

  describe('pool and session limits (P2)', () => {
    it('gives every session of the production path the default limits and a name', async () => {
      expect(base.db.kind).toBe('pg');
      const settings = `SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock,
      current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('application_name') AS app`;
      const expected = { statement: '1min', lock: '15s', idle: '2min', app: 'meta-lister-cloud' };
      expect(await base.db.one(settings)).toEqual(expected);
      expect(await base.db.tx((tx) => tx.one(settings))).toEqual(expected);
    });

    it('fails a query that finds no free connection within the wait limit instead of waiting forever, and logs the pool state', async () => {
      const log = capture();
      const db = await open({ max: 2, limits: { connectMs: 500 }, logger: log.logger });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let holding = 0;
      const holders = [0, 1].map(() =>
        db.tx(async (tx) => {
          await tx.query('SELECT 1');
          holding++;
          await gate;
        }),
      );
      try {
        while (holding < 2) await sleep(10);
        const started = Date.now();
        const outcome = await within(
          10_000,
          db.query('SELECT 1').then(
            () => 'ANSWERED',
            (err: Error) => err.message,
          ),
        );
        expect(outcome).toMatch(/timeout exceeded when trying to connect/);
        expect(Date.now() - started).toBeLessThan(5_000);
        const txOutcome = await within(
          10_000,
          db.tx(async () => 'RAN').catch((err: Error) => err.message),
        );
        expect(txOutcome).toMatch(/timeout exceeded when trying to connect/);
      } finally {
        release();
        await Promise.all(holders);
      }
      expect(await db.one('SELECT 1 AS one')).toEqual({ one: 1 });
      const warned = log.lines
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l['msg'] === 'database pool: no connection within the wait limit');
      expect(warned.length).toBeGreaterThanOrEqual(2);
      expect(warned[0]).toMatchObject({ level: 'warn', pool_max: 2, pool_total: 2, waited_ms: 500 });
    });

    it('cancels a statement that runs past the statement limit (57014)', async () => {
      const db = await open({ limits: { statementMs: 300 } });
      const started = Date.now();
      await expect(db.query('SELECT pg_sleep(5)')).rejects.toMatchObject({ code: '57014' });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await db.one('SELECT 1 AS one')).toEqual({ one: 1 });
    });

    it('ends a wait for a row lock after the lock limit (55P03): a pool query inside a transaction callback no longer hangs forever', async () => {
      const db = await open({ limits: { lockMs: 300 } });
      const committed = await db.tx(async (tx) => {
        await tx.query('SELECT * FROM limits_probe WHERE id = 1 FOR UPDATE');
        // The audit's self-deadlock: the pool query waits on the transaction's lock and the transaction waits on it.
        const started = Date.now();
        const outcome = await within(
          10_000,
          db.query('UPDATE limits_probe SET n = n + 1 WHERE id = 1').then(
            () => 'UPDATED',
            (err: { code?: string }) => err.code,
          ),
        );
        expect(outcome).toBe('55P03');
        expect(Date.now() - started).toBeLessThan(3_000);
        await tx.query('UPDATE limits_probe SET n = n + 10 WHERE id = 1');
        return 'COMMITTED';
      });
      expect(committed).toBe('COMMITTED');
      expect(await db.one('SELECT n FROM limits_probe WHERE id = 1')).toEqual({ n: 10 });
    });

    it('a transaction left idle past the limit is ended by the server: it fails, the process keeps running and the dead connection is not reused', async () => {
      const log = capture();
      const db = await open({ max: 1, limits: { idleInTransactionMs: 300 }, logger: log.logger });
      const outcome = await db
        .tx(async (tx) => {
          await tx.query('SELECT 1');
          await sleep(1_500);
          await tx.query('SELECT 2');
          return 'COMMITTED';
        })
        .catch(() => 'FAILED');
      expect(outcome).toBe('FAILED');
      // max 1: these only work when the ended connection was thrown away, not handed out again.
      expect(await db.one('SELECT 1 AS one')).toEqual({ one: 1 });
      expect(await db.tx((tx) => tx.one('SELECT 2 AS two'))).toEqual({ two: 2 });
      const lost = log.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l['msg'] === 'database connection lost during a transaction');
      expect(lost).toMatchObject({ level: 'warn', pg_code: '25P03' });
    });

    it('a connection killed in the middle of a transaction fails only that transaction; the failed ROLLBACK drops the client', async () => {
      const db = await open({ max: 1 });
      const killer = await open({ max: 1 });
      const outcome = await db
        .tx(async (tx) => {
          const me = await tx.one<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          await killer.query('SELECT pg_terminate_backend($1)', [me!.pid]);
          // The server's FATAL arrives while no statement runs: an 'error' event on the checked-out client.
          await sleep(300);
          await tx.query('SELECT 1');
          return 'COMMITTED';
        })
        .catch(() => 'FAILED');
      expect(outcome).toBe('FAILED');
      expect(await db.one('SELECT 1 AS one')).toEqual({ one: 1 });
      expect(await db.tx((tx) => tx.one('SELECT 2 AS two'))).toEqual({ two: 2 });
    });
  });

  describe('the single-cloud lock (P1)', () => {
    it('lets one holder at a time take it; the second learns who holds it; after release the next one gets it', async () => {
      const first = await lock();
      expect(first).not.toBeNull();
      const pid = await lockHolderPid();
      expect(pid).not.toBeNull();
      const holder = await base.db.one<{ app: string }>('SELECT application_name AS app FROM pg_stat_activity WHERE pid = $1', [pid]);
      expect(holder?.app).toBe('meta-lister-cloud-lock');

      const second = await holdSingleCloudLock(url, {});
      expect(second).toBeNull();

      await first!.release();
      expect(await untilLockIsFree()).toBe(true);
      const third = await lock();
      expect(third).not.toBeNull();
      await third!.release();
      expect(await untilLockIsFree()).toBe(true);
    });

    it('reports the lock lost when its connection is killed (the cloud must stop), and the lock is free for the next cloud', async () => {
      const held = await lock({ checkMs: 60_000 });
      expect(held).not.toBeNull();
      const pid = await lockHolderPid();
      await base.db.query('SELECT pg_terminate_backend($1)', [pid]);
      const lost = await within(10_000, held!.lost);
      expect(lost).not.toBe('TIMED_OUT');
      expect(lost).toMatchObject({ reason: expect.stringMatching(/connection/) });
      expect(await untilLockIsFree()).toBe(true);
      const next = await lock();
      expect(next).not.toBeNull();
      await next!.release();
    });

    it('reports the lock lost when its connection stops answering (a silent network drop) within the check limit', async () => {
      const relay = await silentRelay(new URL(url));
      try {
        const held = await lock({ checkMs: 200, checkTimeoutMs: 1_000 }, relay.url);
        expect(held).not.toBeNull();
        relay.freeze();
        const started = Date.now();
        const lost = await within(10_000, held!.lost);
        expect(lost).toMatchObject({ reason: expect.stringMatching(/did not answer/) });
        expect(Date.now() - started).toBeLessThan(5_000);
        // The server still holds the lock for the silent session until the connection really closes.
        expect(await lockHolderPid()).not.toBeNull();
        relay.cut();
        expect(await untilLockIsFree()).toBe(true);
      } finally {
        relay.cut();
        await relay.close();
      }
    });

    it('never reports a lock lost after its own release', async () => {
      const held = await lock({ checkMs: 50 });
      await held!.release();
      expect(await within(500, held!.lost)).toBe('TIMED_OUT');
    });
  });
});
