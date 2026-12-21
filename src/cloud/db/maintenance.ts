import type { Db } from './db.js';

/*
 * fix-cloud-freeze-planner-bloat: PGlite has no autovacuum. Every updated or deleted row, and every row a rolled-back
 * transaction inserted, stays in its table as a dead tuple until a VACUUM, so tables only grow (live 2026-12-03: the jobs
 * table at 892 MB for 59 rows, and every scan of it held the event loop). On PGlite the cloud vacuums every hour, one
 * table at a time, yielding between tables so requests and timers run in between, and logs the sizes. A plain
 * VACUUM (ANALYZE) frees the dead space for reuse and refreshes the planner statistics; it does not shrink the files
 * (ops/pilot-linux/compact-cloud-db.sh does, with the cloud stopped). On real PostgreSQL autovacuum does this, and the
 * sweep does nothing.
 */

export const VACUUM_EVERY_MS = 60 * 60 * 1000;

export interface TableVacuum {
  table: string;
  bytesBefore: number;
  bytesAfter: number;
  durationMs: number;
}

export interface VacuumReport {
  tables: TableVacuum[];
  bytesBefore: number;
  bytesAfter: number;
  durationMs: number;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** The table's size with its indexes and TOAST, in bytes. */
async function tableBytes(db: Db, table: string): Promise<number> {
  const row = await db.one<{ bytes: string | number }>('SELECT pg_total_relation_size($1::regclass) AS bytes', [quoteIdent(table)]);
  return Number(row?.bytes ?? 0);
}

/**
 * VACUUM (ANALYZE) of every table of the cloud's schema, one at a time, yielding between tables. Null on real PostgreSQL
 * (autovacuum). Run it outside a transaction: VACUUM refuses to run inside one.
 */
export async function vacuumTables(db: Db, clock: () => number = () => performance.now()): Promise<VacuumReport | null> {
  if (db.kind !== 'pglite') return null;
  const started = clock();
  const names = await db.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname = current_schema() ORDER BY c.relname`,
  );
  const tables: TableVacuum[] = [];
  for (const { relname: table } of names) {
    await yieldToEventLoop();
    const tableStarted = clock();
    const bytesBefore = await tableBytes(db, table);
    await db.exec(`VACUUM (ANALYZE) ${quoteIdent(table)}`);
    tables.push({ table, bytesBefore, bytesAfter: await tableBytes(db, table), durationMs: Math.round(clock() - tableStarted) });
  }
  return {
    tables,
    bytesBefore: tables.reduce((n, t) => n + t.bytesBefore, 0),
    bytesAfter: tables.reduce((n, t) => n + t.bytesAfter, 0),
    durationMs: Math.round(clock() - started),
  };
}

export interface DbMaintenance {
  /** Stops the timer and waits for a sweep in progress. */
  stop(): Promise<void>;
}

/**
 * Vacuums a PGlite database every `everyMs` (an hour) and logs each sweep: the total size before and after, how long it
 * took, and the largest tables. A failed sweep is logged and the next one runs on time. Does nothing on real PostgreSQL.
 */
export function startDbMaintenance(
  db: Db,
  log: (level: 'info' | 'warn', message: string, data: Record<string, unknown>) => void,
  options: { everyMs?: number } = {},
): DbMaintenance {
  if (db.kind !== 'pglite') return { stop: async () => undefined };
  let running: Promise<void> | null = null;
  let stopped = false;
  const sweep = () => {
    if (running || stopped) return;
    running = vacuumTables(db)
      .then((report) => {
        if (!report) return;
        const largest = [...report.tables]
          .sort((a, b) => b.bytesAfter - a.bytesAfter)
          .slice(0, 5)
          .map((t) => ({ table: t.table, bytesBefore: t.bytesBefore, bytesAfter: t.bytesAfter, durationMs: t.durationMs }));
        log('info', 'database vacuum', { tables: report.tables.length, bytesBefore: report.bytesBefore, bytesAfter: report.bytesAfter, durationMs: report.durationMs, largest });
      })
      .catch((err) => log('warn', 'database vacuum failed', { error: String(err) }))
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(sweep, options.everyMs ?? VACUUM_EVERY_MS);
  timer.unref();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
