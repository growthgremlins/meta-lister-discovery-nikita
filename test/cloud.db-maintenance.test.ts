import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/cloud/db/db.js';
import { startDbMaintenance, vacuumTables } from '../src/cloud/db/maintenance.js';

/*
 * fix-cloud-freeze-planner-bloat: PGlite has no autovacuum, so the cloud vacuums it every hour, table by table, and logs
 * the sizes. On real PostgreSQL (autovacuum) the sweep does nothing. Local PGlite only; testmarket only.
 */

let db: Db;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite' });
  await db.exec(`CREATE TABLE churn (id int PRIMARY KEY, body text NOT NULL);
                 CREATE TABLE "quiet ""table""" (id int PRIMARY KEY);`);
});

afterAll(async () => {
  await db?.close();
});

/** Dead tuples per table, after a stats flush. */
async function deadTuples(): Promise<Record<string, number>> {
  await db.query('SELECT pg_stat_force_next_flush()');
  await db.query('SELECT pg_stat_clear_snapshot()');
  const rows = await db.query<{ relname: string; n_dead_tup: string }>('SELECT relname, n_dead_tup FROM pg_stat_user_tables ORDER BY relname');
  return Object.fromEntries(rows.map((r) => [r.relname, Number(r.n_dead_tup)]));
}

/** Rows written and undone the way the old planner did: inserted inside a transaction that rolls back. */
async function churn(): Promise<void> {
  await db
    .tx(async (tx) => {
      await tx.query("INSERT INTO churn SELECT g, repeat('x', 200) FROM generate_series(1, 2000) g");
      throw new Error('roll back');
    })
    .catch(() => undefined);
  await db.query("INSERT INTO churn SELECT g, repeat('y', 200) FROM generate_series(1, 500) g");
  await db.query('DELETE FROM churn');
}

describe('PGlite vacuum (fix-cloud-freeze-planner-bloat)', () => {
  it('vacuums every table one at a time, clears the dead tuples and reports the sizes', async () => {
    await churn();
    expect((await deadTuples())['churn']).toBeGreaterThan(0);

    const report = await vacuumTables(db);
    expect(report).not.toBeNull();
    expect(report!.tables.map((t) => t.table)).toEqual(['churn', 'quiet "table"']);
    for (const t of report!.tables) {
      expect(t.bytesBefore).toBeGreaterThan(0);
      expect(t.bytesAfter).toBeGreaterThan(0);
    }
    expect(report!.bytesBefore).toBe(report!.tables.reduce((n, t) => n + t.bytesBefore, 0));
    expect(await deadTuples()).toEqual({ churn: 0, 'quiet "table"': 0 });
  });

  it('lets the event loop run between tables', async () => {
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 0);
    try {
      await vacuumTables(db);
    } finally {
      clearInterval(ticker);
    }
    expect(ticks).toBeGreaterThan(0);
  });

  it('runs on its timer, logs each sweep with sizes, and stops', async () => {
    await churn();
    // The counters of the churn reach the statistics before the sweep (as the server's own flushes do).
    expect((await deadTuples())['churn']).toBeGreaterThan(0);
    const logs: { level: string; message: string; data: Record<string, unknown> }[] = [];
    const maintenance = startDbMaintenance(db, (level, message, data) => void logs.push({ level, message, data }), { everyMs: 20 });
    try {
      await expect.poll(() => logs.length, { timeout: 10_000 }).toBeGreaterThan(0);
    } finally {
      await maintenance.stop();
    }
    const [first] = logs;
    expect(first).toMatchObject({ level: 'info', message: 'database vacuum', data: { tables: 2 } });
    expect(Number(first!.data['bytesBefore'])).toBeGreaterThan(0);
    expect(first!.data['largest']).toHaveLength(2);
    expect((await deadTuples())['churn']).toBe(0);
    const count = logs.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(logs).toHaveLength(count);
  });

  it('does nothing on real PostgreSQL (autovacuum)', async () => {
    const pg: Db = {
      kind: 'pg',
      query: () => Promise.reject(new Error('no query on pg')),
      one: () => Promise.reject(new Error('no query on pg')),
      exec: () => Promise.reject(new Error('no query on pg')),
      tx: () => Promise.reject(new Error('no query on pg')),
      close: () => Promise.resolve(),
    };
    expect(await vacuumTables(pg)).toBeNull();
    const logs: unknown[] = [];
    const maintenance = startDbMaintenance(pg, (...args) => void logs.push(args), { everyMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await maintenance.stop();
    expect(logs).toEqual([]);
  });
});
