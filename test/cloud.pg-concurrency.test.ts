import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, DevicePrincipal } from '../src/cloud/context.js';
import type { Db, Row } from '../src/cloud/db/db.js';
import { claimJob, requestListingCreate } from '../src/cloud/services/jobs.js';
import type { JobEnvelope } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, testDatabaseUrl, type TestCloud } from './helpers/cloud.js';

/*
 * claimJob under real concurrency. Runs only on real Postgres (TEST_DATABASE_URL set): PGlite has a single connection,
 * so two claims can never overlap there. Every claimJob call below runs on its own pooled connection.
 */

let t: TestCloud;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function within<T>(ms: number, promise: Promise<T>): Promise<T | 'TIMED_OUT'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'TIMED_OUT'>((resolve) => {
    timer = setTimeout(() => resolve('TIMED_OUT'), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A view of `inner` whose FIRST transaction stops right after its first statement until release() is called.
 * In claimJob that statement is the claim UPDATE, so the paused claim keeps its row lock and its uncommitted entry in
 * the jobs_one_active_per_account index for as long as the test needs.
 */
function pauseFirstTransaction(inner: Db) {
  let used = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let markPaused!: () => void;
  const paused = new Promise<void>((resolve) => (markPaused = resolve));
  const db: Db = {
    kind: inner.kind,
    query: <T = Row>(sql: string, params?: unknown[]) => inner.query<T>(sql, params),
    one: <T = Row>(sql: string, params?: unknown[]) => inner.one<T>(sql, params),
    exec: (sql: string) => inner.exec(sql),
    close: () => inner.close(),
    tx: <T>(fn: (db: Db) => Promise<T>) =>
      inner.tx(async (tx) => {
        if (used) return fn(tx);
        used = true;
        let first = true;
        const afterFirstStatement = async <R>(result: R): Promise<R> => {
          if (first) {
            first = false;
            markPaused();
            await released;
          }
          return result;
        };
        const gated: Db = {
          kind: tx.kind,
          query: async <R = Row>(sql: string, params?: unknown[]) => afterFirstStatement(await tx.query<R>(sql, params)),
          one: async <R = Row>(sql: string, params?: unknown[]) => afterFirstStatement(await tx.one<R>(sql, params)),
          exec: async (sql: string) => afterFirstStatement(await tx.exec(sql)),
          tx: <R>(nested: (db: Db) => Promise<R>) => nested(gated),
          close: () => tx.close(),
        };
        return fn(gated);
      }),
  };
  return { db, paused, release };
}

/** True as soon as another client connection to this database waits for a transaction to finish (a row or index lock). */
async function anotherConnectionWaitsOnATransaction(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await t.cloud.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND backend_type = 'client backend'
         AND wait_event_type = 'Lock' AND wait_event = 'transactionid'`,
    );
    if ((row?.n ?? 0) > 0) return true;
    await sleep(20);
  }
  return false;
}

async function accountWithQueuedJobs(device: DevicePrincipal, count: number): Promise<{ account: Row; jobs: Row[] }> {
  const account = await addTestAccount(t, device);
  const jobs: Row[] = [];
  for (let i = 0; i < count; i++) {
    const vehicle = await addTestVehicle(t);
    const { job } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
    jobs.push(job);
  }
  return { account, jobs };
}

describe.runIf(testDatabaseUrl() !== undefined)('claimJob under real concurrency (Postgres)', () => {
  beforeAll(async () => {
    t = await openTestCloud();
  });

  afterAll(async () => {
    await t?.close();
  });

  it('runs on a real Postgres connection pool', () => {
    expect(t.cloud.db.kind).toBe('pg');
  });

  it('lets only one of two overlapping claims win for the same account: the loser gets null from the unique index', async () => {
    const { device } = await pairTestDevice(t);
    const { account, jobs } = await accountWithQueuedJobs(device, 2);
    const gate = pauseFirstTransaction(t.cloud.db);
    const pausedCloud: Cloud = { ...t.cloud, db: gate.db };

    // Claim 1 marks one job CLAIMED and stops before COMMIT.
    const first = claimJob(pausedCloud, device);
    await gate.paused;
    // Claim 2 skips the locked job, picks the other one, and has to wait on the one-active-job-per-account index.
    const second = claimJob(t.cloud, device);
    let waitedOnIndex = false;
    try {
      waitedOnIndex = await anotherConnectionWaitsOnATransaction();
    } finally {
      gate.release();
    }
    const [winner, loser] = await Promise.all([first, second]);

    expect(waitedOnIndex).toBe(true);
    expect(winner?.account_id).toBe(account.account_id);
    expect(loser).toBeNull();
    const rows = await t.cloud.db.query<{ job_id: string; state: string; attempt_no: number }>(
      'SELECT job_id, state, attempt_no FROM jobs WHERE account_id = $1',
      [account.account_id],
    );
    expect(rows.filter((r) => r.state === 'CLAIMED').map((r) => r.job_id)).toEqual([winner!.job_id]);
    expect(rows.find((r) => r.job_id !== winner!.job_id)).toMatchObject({ state: 'QUEUED', attempt_no: 0 });
    const claimed = await t.cloud.db.one<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'JOB_CLAIMED' AND target = ANY($1::text[])",
      [jobs.map((j) => j.job_id)],
    );
    expect(claimed?.n).toBe(1);
  });

  it("skips a job another claim has locked and hands out the next account's job without waiting (SKIP LOCKED)", async () => {
    const { device } = await pairTestDevice(t);
    const a = await accountWithQueuedJobs(device, 1);
    const b = await accountWithQueuedJobs(device, 1);
    const gate = pauseFirstTransaction(t.cloud.db);
    let firstFinished = false;
    const first = claimJob({ ...t.cloud, db: gate.db }, device).finally(() => {
      firstFinished = true;
    });
    await gate.paused;
    let second: JobEnvelope | null | 'TIMED_OUT' = 'TIMED_OUT';
    let firstStillOpen = false;
    try {
      second = await within(10_000, claimJob(t.cloud, device));
      firstStillOpen = !firstFinished;
    } finally {
      gate.release();
    }
    const firstEnvelope = await first;

    // Without SKIP LOCKED the second claim would sit waiting for the first one's COMMIT.
    expect(second).not.toBe('TIMED_OUT');
    expect(firstStillOpen).toBe(true);
    const claimedAccounts = [firstEnvelope?.account_id, (second as JobEnvelope | null)?.account_id].sort();
    expect(claimedAccounts).toEqual([a.account.account_id, b.account.account_id].sort());
  });

  it('hands out exactly one job per account when three claims race, round after round', async () => {
    for (let round = 1; round <= 10; round++) {
      const { device } = await pairTestDevice(t);
      const { account } = await accountWithQueuedJobs(device, 2);
      const results = await Promise.all([claimJob(t.cloud, device), claimJob(t.cloud, device), claimJob(t.cloud, device)]);
      const winners = results.filter((r): r is JobEnvelope => r !== null);
      expect(winners.map((w) => w.account_id), `round ${round}`).toEqual([account.account_id]);
    }
  });
});
