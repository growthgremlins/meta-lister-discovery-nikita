import { openDb, type Db } from './db.js';
import { MIGRATIONS, runMigrations } from './migrate.js';

/*
 * #452 deliverable 1: copy the cloud database from a PGlite folder into an empty PostgreSQL database, losslessly, and
 * prove it with per-table checksums computed by the same SQL on both sides.
 *
 * - The target's schema comes from our own migration runner, so it is exactly what the cloud expects on PostgreSQL. The
 *   copy refuses a target that holds anything but the empty tables those migrations create, and a source whose
 *   schema_migrations ids are not exactly the migrations this code knows (run it from the commit that last wrote the
 *   source).
 * - Every value travels as text: read as col::text, written as $n::text::<the column's type>. The driver never sees a
 *   JavaScript array, object, Date or Uint8Array, so nothing is re-encoded (node-pg would turn a JS array into a
 *   Postgres array literal, which breaks a jsonb array). Both sessions use the same output settings (SESSION_FORMAT).
 * - Each table streams by keyset pagination on its primary key (a table without one: by ctid), in batches bounded by
 *   rows and by bytes (vehicle_photos holds about 4 GB of bytea). Nothing holds a whole table in memory.
 * - The whole copy is one transaction on the target: a failure part-way leaves the migrated, empty tables, and a
 *   second run starts again. The source is read in one REPEATABLE READ, READ ONLY transaction (one snapshot).
 * - The report never carries row contents: errors keep the SQLSTATE and the names of tables and constraints, not the
 *   message's quoted values or its DETAIL (which repeats the failing row).
 */

/** Output settings for both sessions: the text of every value, and of every row, is then the same on both sides. */
export const SESSION_FORMAT: ReadonlyArray<readonly [string, string]> = [
  ['TimeZone', 'UTC'],
  ['DateStyle', 'ISO, MDY'],
  ['bytea_output', 'hex'],
  ['extra_float_digits', '3'],
  ['IntervalStyle', 'postgres'],
];

/** Settings that only let long statements run: a 4 GB checksum must not hit a role's statement_timeout. */
const SESSION_RUN: ReadonlyArray<readonly [string, string]> = [
  ['statement_timeout', '0'],
  ['idle_in_transaction_session_timeout', '0'],
  ['work_mem', '64MB'],
];

export const DEFAULT_BATCH_ROWS = 1000;
export const DEFAULT_BATCH_BYTES = 32 * 1024 * 1024;
/** Bind parameters per INSERT statement; the protocol counts them in 16 bits. */
const MAX_PARAMS = 32_000;
const PROGRESS_EVERY_MS = 10_000;

export interface CopyOptions {
  /** Rows per batch at most (default 1000). */
  batchRows?: number;
  /** Bytes per batch at most, as the source estimates them (default 32 MiB); one bigger row still goes alone. */
  batchBytes?: number;
  /** One line per finished table, and every 10 s inside a long one. Table names and counts only, never row contents. */
  progress?: (line: string) => void;
  clock?: () => number;
}

export interface TableResult {
  table: string;
  /** The columns the copy pages by and the checksum orders by; null: the table has no primary key. */
  primary_key: string[] | null;
  rows_source: number;
  rows_target: number;
  checksum_source: string;
  checksum_target: string;
  match: boolean;
  /** Copy batches; null in verify-only mode. */
  batches: number | null;
  /** Bytes of value text copied; null in verify-only mode. */
  copy_bytes: number | null;
  copy_ms: number | null;
  verify_ms: number;
}

export type CopyOutcome = 'match' | 'mismatch' | 'refused' | 'failed';

export interface CopyReport {
  tool: 'copy-to-postgres';
  mode: 'copy' | 'verify-only';
  /** match: every table equal (exit 0). mismatch: a table differs (1). failed: an error stopped it (1). refused: nothing copied (2). */
  outcome: CopyOutcome;
  exit_code: 0 | 1 | 2;
  /** Why it refused, failed or did not match. Empty on a match. */
  reasons: string[];
  /** Facts worth knowing that do not fail the copy: tables without a primary key, a different collation, and so on. */
  notes: string[];
  /** Number of schema_migrations ids in the source. */
  migrations: number | null;
  /** session_replication_role during the copy: replica turns the foreign-key triggers off; origin means not permitted. */
  replication_role: 'replica' | 'origin' | null;
  sequences_reset: number | null;
  tables: TableResult[];
  total: { tables: number; rows_source: number; rows_target: number; mismatched: string[]; ms: number };
}

/** A reason to copy nothing. Thrown before the first row is written; the report's outcome is refused (exit 2). */
class Refusal extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join('; '));
  }
}

class TableCopyError extends Error {
  constructor(
    readonly table: string,
    readonly original: unknown,
  ) {
    super(`copying table ${table} failed`);
  }
}

interface ColumnInfo {
  name: string;
  type: string;
  collatable: boolean;
  generated: boolean;
  identityAlways: boolean;
}

interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  pk: string[] | null;
}

interface SchemaInfo {
  tables: Map<string, TableInfo>;
  foreignKeys: { child: string; parent: string }[];
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

// ---------------------------------------------------------------------------------------------------------------- entry

/** Copies every table of `source` into `target` (an empty database) and verifies the copy. Never throws: see the report. */
export async function copyToPostgres(source: Db, target: Db, options: CopyOptions = {}): Promise<CopyReport> {
  const clock = options.clock ?? (() => performance.now());
  const started = clock();
  const report = emptyReport('copy');
  try {
    const known = MIGRATIONS.map((m) => m.id);
    const sourceIds = await migrationIds(source);
    if (sourceIds === null) {
      throw new Refusal(['the source has no schema_migrations table: it is not a cloud database']);
    }
    const missing = known.filter((id) => !sourceIds.includes(id));
    const extra = sourceIds.filter((id) => !known.includes(id));
    if (missing.length || extra.length) {
      const reasons = [
        'the source was written by a different version of the cloud: run this tool from the same commit as the cloud that last wrote the source',
      ];
      if (missing.length) reasons.push(`migrations this code has and the source lacks: ${missing.join(', ')}`);
      if (extra.length) reasons.push(`migrations the source has and this code does not know: ${extra.join(', ')}`);
      throw new Refusal(reasons);
    }
    report.migrations = sourceIds.length;

    const expected = await expectedSchema();
    const sourceSchema = await readSchema(source);
    const sourceDiff = diffSchemas(expected, sourceSchema, 'the source');
    if (sourceDiff.length) throw new Refusal(['the source schema is not the one the migrations create', ...sourceDiff]);

    await compareLocales(source, target, report);
    const targetProblems = await targetRefusals(target, expected, known);
    if (targetProblems.length) throw new Refusal(targetProblems);

    await runMigrations(target);
    const targetSchema = await readSchema(target);
    const targetDiff = diffSchemas(expected, targetSchema, 'the target');
    if (targetDiff.length) throw new Refusal(['after the migrations, the target schema is not the expected one', ...targetDiff]);

    const tables = copyOrder(sourceSchema, report);
    for (const t of tables) {
      if (!t.pk) report.notes.push(`table ${t.name} has no primary key: copied in physical (ctid) order, its checksum ordered by row hash`);
    }

    const copied = new Map<string, TableCopy>();
    await source.tx(async (src) => {
      await beginSnapshot(src);
      await target.tx(async (tgt) => {
        await applySession(tgt);
        report.replication_role = await tryReplicaRole(tgt);
        if (report.replication_role === 'origin') {
          report.notes.push('session_replication_role = replica was not permitted: copied in foreign-key order with the checks on');
        }
        const all = tables.map((t) => quoteIdent(t.name)).join(', ');
        // Checked again under the lock: nothing can have written a row since the first check.
        await tgt.exec(`LOCK TABLE ${all} IN ACCESS EXCLUSIVE MODE`);
        const nonEmpty = await tablesWithRows(tgt, tables.map((t) => t.name).filter((n) => n !== 'schema_migrations'));
        if (nonEmpty.length) throw new Refusal(nonEmpty.map((n) => `the target table ${n} has rows: the copy only writes into an empty database`));
        await tgt.exec(`TRUNCATE TABLE ${all}`);
        for (const table of tables) {
          try {
            copied.set(table.name, await copyTable(src, tgt, table, options, clock));
          } catch (err) {
            throw new TableCopyError(table.name, err);
          }
        }
        report.sequences_reset = await resetSequences(tgt);
      });
    });

    try {
      report.tables = await compareTables(source, target, [...sourceSchema.tables.values()], copied, options, clock);
    } catch (err) {
      throw new Error(`the copy was committed, but its verification failed (run again with --verify-only): ${describeError(err)}`);
    }
    finish(report, report.tables.every((t) => t.match) ? 'match' : 'mismatch');
  } catch (err) {
    fail(report, err);
  }
  report.total.ms = Math.round(clock() - started);
  return report;
}

/** --verify-only: compares an existing target with the source, table by table, without writing anything. */
export async function verifyCopy(source: Db, target: Db, options: CopyOptions = {}): Promise<CopyReport> {
  const clock = options.clock ?? (() => performance.now());
  const started = clock();
  const report = emptyReport('verify-only');
  try {
    const ids = await migrationIds(source);
    report.migrations = ids === null ? null : ids.length;
    const sourceSchema = await readSchema(source);
    const targetSchema = await readSchema(target);
    await compareLocales(source, target, report);
    const diff = diffSchemas(sourceSchema, targetSchema, 'the target', 'the source');
    report.reasons.push(...diff);
    const common = [...sourceSchema.tables.values()].filter((t) => targetSchema.tables.has(t.name));
    for (const t of common) {
      if (!t.pk) report.notes.push(`table ${t.name} has no primary key: its checksum is ordered by row hash`);
    }
    report.tables = await compareTables(source, target, common, new Map(), options, clock);
    finish(report, diff.length === 0 && report.tables.every((t) => t.match) ? 'match' : 'mismatch');
  } catch (err) {
    fail(report, err);
  }
  report.total.ms = Math.round(clock() - started);
  return report;
}

/** A report for a run that never reached a database (bad arguments, a source folder that is not a database). */
export function refusedReport(mode: CopyReport['mode'], reasons: string[]): CopyReport {
  const report = emptyReport(mode);
  report.reasons.push(...reasons);
  finish(report, 'refused');
  return report;
}

/** A report for an error outside copyToPostgres/verifyCopy (opening a database). Row contents never reach it. */
export function failedReport(mode: CopyReport['mode'], err: unknown): CopyReport {
  const report = emptyReport(mode);
  fail(report, err);
  return report;
}

function emptyReport(mode: CopyReport['mode']): CopyReport {
  return {
    tool: 'copy-to-postgres',
    mode,
    outcome: 'failed',
    exit_code: 1,
    reasons: [],
    notes: [],
    migrations: null,
    replication_role: null,
    sequences_reset: null,
    tables: [],
    total: { tables: 0, rows_source: 0, rows_target: 0, mismatched: [], ms: 0 },
  };
}

function finish(report: CopyReport, outcome: CopyOutcome): void {
  report.outcome = outcome;
  report.exit_code = outcome === 'match' ? 0 : outcome === 'refused' ? 2 : 1;
  report.total.tables = report.tables.length;
  report.total.rows_source = report.tables.reduce((n, t) => n + t.rows_source, 0);
  report.total.rows_target = report.tables.reduce((n, t) => n + t.rows_target, 0);
  report.total.mismatched = report.tables.filter((t) => !t.match).map((t) => t.table);
  if (outcome === 'mismatch' && report.total.mismatched.length) {
    report.reasons.push(`checksums differ for: ${report.total.mismatched.join(', ')}`);
  }
}

function fail(report: CopyReport, err: unknown): void {
  if (err instanceof Refusal) {
    report.tables = [];
    report.reasons.push(...err.reasons);
    finish(report, 'refused');
  } else if (err instanceof TableCopyError) {
    report.tables = [];
    report.reasons.push(`copying table ${err.table} failed, and the target transaction was rolled back (its tables are empty again): ${describeError(err.original)}`);
    finish(report, 'failed');
  } else {
    report.tables = [];
    report.reasons.push(describeError(err));
    finish(report, 'failed');
  }
}

/**
 * The error without row contents: its SQLSTATE, the message with every quoted value blanked, and the names of the
 * table, column and constraint. Never its DETAIL ("Failing row contains ..."), nor PGlite's query and params fields.
 */
export function describeError(err: unknown): string {
  const e = (err ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof e['code'] === 'string' && /^[0-9A-Z]{5}$/.test(e['code'])) parts.push(`SQLSTATE ${e['code']}`);
  const message = typeof e['message'] === 'string' ? e['message'] : err instanceof Error ? err.message : 'unknown error';
  parts.push(
    message
      .split('\n')[0]!
      .replace(/"(?:[^"]|"")*"/g, '"…"')
      .replace(/'(?:[^']|'')*'/g, "'…'")
      .slice(0, 500),
  );
  for (const key of ['table', 'column', 'constraint'] as const) {
    if (typeof e[key] === 'string' && e[key]) parts.push(`${key} ${e[key] as string}`);
  }
  return parts.join(' | ');
}

// --------------------------------------------------------------------------------------------------------- the schema

let expectedSchemaPromise: Promise<SchemaInfo> | null = null;

/** The schema our migrations create, read from a scratch in-memory PGlite (the same on every call of one process). */
function expectedSchema(): Promise<SchemaInfo> {
  expectedSchemaPromise ??= (async () => {
    const scratch = await openDb({ kind: 'pglite' });
    try {
      await runMigrations(scratch);
      return await readSchema(scratch);
    } finally {
      await scratch.close();
    }
  })();
  expectedSchemaPromise.catch(() => {
    expectedSchemaPromise = null;
  });
  return expectedSchemaPromise;
}

async function readSchema(db: Db): Promise<SchemaInfo> {
  const columns = await db.query<{
    table_name: string;
    column_name: string;
    type: string;
    collatable: boolean;
    generated: boolean;
    identity_always: boolean;
  }>(
    `SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attcollation <> 0 AS collatable, a.attgenerated <> '' AS generated, a.attidentity = 'a' AS identity_always
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE n.nspname = current_schema() AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
  );
  const keys = await db.query<{ table_name: string; column_name: string }>(
    `SELECT c.relname AS table_name, a.attname AS column_name
     FROM pg_constraint p
     JOIN pg_class c ON c.oid = p.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL unnest(p.conkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
     WHERE p.contype = 'p' AND n.nspname = current_schema()
     ORDER BY c.relname, k.ord`,
  );
  const foreignKeys = await db.query<{ child: string; parent: string }>(
    `SELECT c.relname AS child, f.relname AS parent
     FROM pg_constraint k
     JOIN pg_class c ON c.oid = k.conrelid
     JOIN pg_class f ON f.oid = k.confrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE k.contype = 'f' AND n.nspname = current_schema()
     ORDER BY 1, 2`,
  );
  const tables = new Map<string, TableInfo>();
  for (const c of columns) {
    let t = tables.get(c.table_name);
    if (!t) tables.set(c.table_name, (t = { name: c.table_name, columns: [], pk: null }));
    t.columns.push({
      name: c.column_name,
      type: c.type,
      collatable: Boolean(c.collatable),
      generated: Boolean(c.generated),
      identityAlways: Boolean(c.identity_always),
    });
  }
  for (const k of keys) {
    const t = tables.get(k.table_name);
    if (t) (t.pk ??= []).push(k.column_name);
  }
  return { tables, foreignKeys };
}

/** Differences between the expected schema and `actual`, as sentences naming tables and columns. */
function diffSchemas(expected: SchemaInfo, actual: SchemaInfo, actualLabel: string, expectedLabel = 'the migrations'): string[] {
  const out: string[] = [];
  for (const name of expected.tables.keys()) {
    if (!actual.tables.has(name)) out.push(`${actualLabel} lacks table ${name} (in ${expectedLabel})`);
  }
  for (const name of actual.tables.keys()) {
    if (!expected.tables.has(name)) out.push(`${actualLabel} has table ${name}, not in ${expectedLabel}`);
  }
  for (const [name, want] of expected.tables) {
    const got = actual.tables.get(name);
    if (!got) continue;
    const wantCols = new Map(want.columns.map((c) => [c.name, c]));
    const gotCols = new Map(got.columns.map((c) => [c.name, c]));
    for (const c of want.columns) {
      const g = gotCols.get(c.name);
      if (!g) out.push(`${actualLabel} lacks column ${name}.${c.name}`);
      else if (g.type !== c.type) out.push(`${name}.${c.name} is ${g.type} in ${actualLabel}, ${c.type} in ${expectedLabel}`);
    }
    for (const c of got.columns) {
      if (!wantCols.has(c.name)) out.push(`${actualLabel} has column ${name}.${c.name}, not in ${expectedLabel}`);
    }
    const sameSet = want.columns.length === got.columns.length && want.columns.every((c) => gotCols.has(c.name));
    if (sameSet && want.columns.some((c, i) => got.columns[i]!.name !== c.name)) {
      out.push(`the columns of ${name} are in another order in ${actualLabel}`);
    }
    if ((want.pk ?? []).join(',') !== (got.pk ?? []).join(',')) {
      out.push(`the primary key of ${name} is (${(got.pk ?? []).join(', ')}) in ${actualLabel}, (${(want.pk ?? []).join(', ')}) in ${expectedLabel}`);
    }
  }
  return out;
}

async function migrationIds(db: Db): Promise<string[] | null> {
  const exists = await db.one<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.relname = 'schema_migrations' AND c.relkind = 'r' AND n.nspname = current_schema()) AS present`,
  );
  if (!exists?.present) return null;
  const rows = await db.query<{ id: string }>(`SELECT id FROM schema_migrations ORDER BY id COLLATE "C"`);
  return rows.map((r) => r.id);
}

/** The same encoding is required (lossless text); a different collation only changes the cloud's sort order: a note. */
async function compareLocales(source: Db, target: Db, report: CopyReport): Promise<void> {
  const sql = `SELECT pg_encoding_to_char(encoding) AS encoding, datcollate AS collate, datctype AS ctype
               FROM pg_database WHERE datname = current_database()`;
  const [s, t] = await Promise.all([source.one<{ encoding: string; collate: string; ctype: string }>(sql), target.one<{ encoding: string; collate: string; ctype: string }>(sql)]);
  if (!s || !t) return;
  if (s.encoding !== t.encoding) {
    throw new Refusal([`the target database encoding is ${t.encoding}, the source's ${s.encoding}: create the target with ENCODING '${s.encoding}'`]);
  }
  if (s.collate !== t.collate || s.ctype !== t.ctype) {
    report.notes.push(
      `the target database sorts text as ${t.collate}/${t.ctype}, the source as ${s.collate}/${s.ctype}: the data and the checksums are not affected, ` +
        `but text ORDER BY in the cloud would differ; create the target with the source's locale (docs/ops/POSTGRES_CUTOVER.md)`,
    );
  }
}

/** Why the target must not be written: any relation our migrations do not create, rows in a table, unknown migrations. */
async function targetRefusals(target: Db, expected: SchemaInfo, known: string[]): Promise<string[]> {
  const out: string[] = [];
  const schema = (await target.one<{ s: string | null }>(`SELECT current_schema() AS s`))?.s ?? null;
  if (!schema) return ['the target has no current schema (search_path): the migrations would have nowhere to go'];
  const relations = await target.query<{ nspname: string; relname: string; relkind: string }>(
    `SELECT n.nspname, c.relname, c.relkind::text AS relkind
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
     ORDER BY 1, 2`,
  );
  const kinds: Record<string, string> = { r: 'table', p: 'table', v: 'view', m: 'materialized view', f: 'foreign table', S: 'sequence' };
  const ours: string[] = [];
  for (const r of relations) {
    if (r.nspname === schema && r.relkind === 'r' && expected.tables.has(r.relname)) ours.push(r.relname);
    else out.push(`the target has ${kinds[r.relkind] ?? 'relation'} ${r.nspname}.${r.relname}, which our migrations do not create`);
  }
  if (ours.includes('schema_migrations')) {
    const ids = (await migrationIds(target)) ?? [];
    const unknown = ids.filter((id) => !known.includes(id));
    if (unknown.length) out.push(`the target's schema_migrations has ids this code does not know: ${unknown.join(', ')}`);
  }
  for (const name of await tablesWithRows(target, ours.filter((n) => n !== 'schema_migrations'))) {
    out.push(`the target table ${name} has rows: the copy only writes into an empty database`);
  }
  return out;
}

async function tablesWithRows(db: Db, tables: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const name of tables) {
    if (await db.one(`SELECT 1 AS x FROM ${quoteIdent(name)} LIMIT 1`)) out.push(name);
  }
  return out;
}

/** Parents before children (Kahn, ties by name). Self-references are left to replica mode; a cycle gets a note. */
function copyOrder(schema: SchemaInfo, report: CopyReport): TableInfo[] {
  const names = [...schema.tables.keys()].sort();
  const parents = new Map<string, Set<string>>(names.map((n) => [n, new Set<string>()]));
  for (const fk of schema.foreignKeys) {
    if (fk.child !== fk.parent && parents.has(fk.child) && parents.has(fk.parent)) parents.get(fk.child)!.add(fk.parent);
  }
  const order: string[] = [];
  const done = new Set<string>();
  while (order.length < names.length) {
    const ready = names.find((n) => !done.has(n) && [...parents.get(n)!].every((p) => done.has(p)));
    if (!ready) {
      const rest = names.filter((n) => !done.has(n));
      report.notes.push(`foreign keys form a cycle among: ${rest.join(', ')}`);
      order.push(...rest);
      break;
    }
    order.push(ready);
    done.add(ready);
  }
  return order.map((n) => schema.tables.get(n)!);
}

// ------------------------------------------------------------------------------------------------------------- the copy

async function applySession(db: Db): Promise<void> {
  for (const [name, value] of [...SESSION_FORMAT, ...SESSION_RUN]) {
    await db.exec(`SET LOCAL ${name} = '${value}'`);
  }
}

/** One consistent, read-only view of the source for the whole run. Must be the transaction's first statement. */
async function beginSnapshot(db: Db): Promise<void> {
  await db.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
  await applySession(db);
}

async function tryReplicaRole(db: Db): Promise<'replica' | 'origin'> {
  await db.exec('SAVEPOINT copy_replica_role');
  try {
    await db.exec(`SET LOCAL session_replication_role = 'replica'`);
    await db.exec('RELEASE SAVEPOINT copy_replica_role');
    return 'replica';
  } catch {
    await db.exec('ROLLBACK TO SAVEPOINT copy_replica_role');
    await db.exec('RELEASE SAVEPOINT copy_replica_role');
    return 'origin';
  }
}

interface TableCopy {
  rows: number;
  batches: number;
  bytes: number;
  ms: number;
}

/** A table alias no column of the table is named after: `alias::text` must mean the whole row. */
function rowAlias(table: TableInfo): string {
  let alias = 'copy_row';
  while (table.columns.some((c) => c.name === alias)) alias += '_';
  return alias;
}

/** Bytes the source holds for one row's columns, read without detoasting: bytea counts twice (hex text). */
function sizeEstimate(table: TableInfo, alias: string): string {
  const parts = table.columns.map((c) => {
    const col = `${alias}.${quoteIdent(c.name)}`;
    if (c.type === 'bytea') return `coalesce(octet_length(${col})::bigint * 2 + 2, 0)`;
    if (c.type === 'text' || c.type.startsWith('character')) return `coalesce(octet_length(${col})::bigint, 0)`;
    return `coalesce(pg_column_size(${col})::bigint, 0)`;
  });
  return parts.length ? parts.join(' + ') : '0';
}

async function copyTable(src: Db, tgt: Db, table: TableInfo, options: CopyOptions, clock: () => number): Promise<TableCopy> {
  const started = clock();
  const batchRows = Math.max(1, Math.floor(options.batchRows ?? DEFAULT_BATCH_ROWS));
  const batchBytes = Math.max(1, Math.floor(options.batchBytes ?? DEFAULT_BATCH_BYTES));
  const alias = rowAlias(table);
  const from = `${quoteIdent(table.name)} ${alias}`;
  const cols = table.columns.filter((c) => !c.generated);
  const typeOf = new Map(table.columns.map((c) => [c.name, c.type]));
  const select = cols.map((c, i) => `${alias}.${quoteIdent(c.name)}::text AS c${i}`).join(', ');
  // Keyset: the primary key, or ctid for a table without one. Ordered by the column itself (qualified: an output alias
  // of the same name would sort by its text), so the page boundary and ORDER BY use the same comparison and index.
  const key = table.pk;
  const orderBy = key ? key.map((k) => `${alias}.${quoteIdent(k)}`).join(', ') : `${alias}.ctid`;
  const after = key
    ? key.length === 1
      ? `${alias}.${quoteIdent(key[0]!)} > $1::text::${typeOf.get(key[0]!)}`
      : `(${orderBy}) > (${key.map((k, i) => `$${i + 1}::text::${typeOf.get(k)}`).join(', ')})`
    : `${alias}.ctid > $1::text::tid`;
  const keyIndexes = key ? key.map((k) => cols.findIndex((c) => c.name === k)) : [];
  const insertHead =
    `INSERT INTO ${quoteIdent(table.name)} (${cols.map((c) => quoteIdent(c.name)).join(', ')})` +
    (cols.some((c) => c.identityAlways) ? ' OVERRIDING SYSTEM VALUE' : '') +
    ' VALUES ';
  const rowsPerInsert = Math.max(1, Math.floor(MAX_PARAMS / Math.max(1, cols.length)));

  let last: string[] | null = null;
  let rows = 0;
  let batches = 0;
  let bytes = 0;
  let lastProgress = clock();
  for (;;) {
    const where: string = last ? `WHERE ${after}` : '';
    const params: string[] = last ?? [];
    const sizes = await src.query<{ b: string | number }>(
      `SELECT (${sizeEstimate(table, alias)})::text AS b FROM ${from} ${where} ORDER BY ${orderBy} LIMIT ${batchRows}`,
      params,
    );
    if (!sizes.length) break;
    let take = 0;
    let estimate = 0;
    for (const s of sizes) {
      const b = Number(s.b);
      if (take > 0 && estimate + b > batchBytes) break;
      estimate += b;
      take++;
    }
    const page: Record<string, string | null>[] = await src.query<Record<string, string | null>>(
      `SELECT ${select}${key ? '' : `, ${alias}.ctid::text AS copy_ctid`} FROM ${from} ${where} ORDER BY ${orderBy} LIMIT ${take}`,
      params,
    );
    if (!page.length) break;
    for (let start = 0; start < page.length; start += rowsPerInsert) {
      const chunk = page.slice(start, start + rowsPerInsert);
      const values: (string | null)[] = [];
      const tuples = chunk.map((row) => {
        const slots = cols.map((c, i) => {
          const value = row[`c${i}`] ?? null;
          if (value !== null) bytes += value.length;
          values.push(value);
          return `$${values.length}::text::${c.type}`;
        });
        return `(${slots.join(', ')})`;
      });
      await tgt.query(insertHead + tuples.join(', '), values);
    }
    rows += page.length;
    batches++;
    const lastRow: Record<string, string | null> = page[page.length - 1]!;
    last = key ? keyIndexes.map((i): string => lastRow[`c${i}`] as string) : [lastRow['copy_ctid'] as string];
    if (options.progress && clock() - lastProgress >= PROGRESS_EVERY_MS) {
      lastProgress = clock();
      options.progress(`copy ${table.name}: ${rows} rows, ${mb(bytes)} MB so far`);
    }
    if (sizes.length < batchRows && take === sizes.length) break;
  }
  const ms = Math.round(clock() - started);
  options.progress?.(`copied ${table.name}: ${rows} rows in ${batches} batches, ${mb(bytes)} MB, ${(ms / 1000).toFixed(1)} s`);
  return { rows, batches, bytes, ms };
}

const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

/**
 * Sets every sequence owned by a column (serial, identity) in the current schema to that column's maximum, so the next
 * value follows the copied rows; an empty column restarts the sequence at its start. Returns how many it set.
 */
export async function resetSequences(db: Db): Promise<number> {
  const owned = await db.query<{ seq: string; tbl: string; col: string }>(
    `SELECT quote_ident(sn.nspname) || '.' || quote_ident(s.relname) AS seq,
            quote_ident(tn.nspname) || '.' || quote_ident(t.relname) AS tbl,
            quote_ident(a.attname) AS col
     FROM pg_class s
     JOIN pg_namespace sn ON sn.oid = s.relnamespace
     JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid
                     AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
     JOIN pg_class t ON t.oid = d.refobjid
     JOIN pg_namespace tn ON tn.oid = t.relnamespace
     JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
     WHERE s.relkind = 'S' AND sn.nspname = current_schema()
     ORDER BY 1`,
  );
  for (const o of owned) {
    await db.query(
      `WITH m AS (SELECT max(${o.col})::bigint AS v FROM ${o.tbl}),
            s AS (SELECT seqstart, seqmin FROM pg_sequence WHERE seqrelid = $1::regclass)
       SELECT setval($1::regclass, CASE WHEN m.v IS NULL OR m.v < s.seqmin THEN s.seqstart ELSE m.v END,
                     m.v IS NOT NULL AND m.v >= s.seqmin)::text AS v
       FROM m, s`,
      [o.seq],
    );
  }
  return owned.length;
}

// ------------------------------------------------------------------------------------------------------- verification

/**
 * Row count and md5(string_agg(md5(row::text), '' ORDER BY <primary key>)) of one table, with SESSION_FORMAT set. Text
 * keys sort COLLATE "C", so both sides order alike whatever their database collation; a table without a primary key
 * orders by the row hash itself. The per-row hash is computed below an OFFSET 0 fence, so a sort holds hashes and keys,
 * never whole rows (vehicle_photos).
 */
async function checksumTable(db: Db, table: TableInfo): Promise<{ rows: number; checksum: string }> {
  const alias = rowAlias(table);
  const keys = (table.pk ?? []).map((name, i) => ({
    alias: `k${i}`,
    expr: `${alias}.${quoteIdent(name)}`,
    collate: table.columns.find((c) => c.name === name)?.collatable ?? false,
  }));
  const inner = [`md5(${alias}::text) AS h`, ...keys.map((k) => `${k.expr} AS ${k.alias}`)].join(', ');
  const order = keys.length ? keys.map((k) => `s.${k.alias}${k.collate ? ' COLLATE "C"' : ''}`).join(', ') : 's.h COLLATE "C"';
  const row = await db.one<{ n: string | number; checksum: string }>(
    `SELECT count(*)::text AS n, md5(coalesce(string_agg(s.h, '' ORDER BY ${order}), '')) AS checksum
     FROM (SELECT ${inner} FROM ${quoteIdent(table.name)} ${alias} OFFSET 0) s`,
  );
  return { rows: Number(row?.n ?? 0), checksum: row?.checksum ?? '' };
}

async function compareTables(
  source: Db,
  target: Db,
  tables: TableInfo[],
  copied: Map<string, TableCopy>,
  options: CopyOptions,
  clock: () => number,
): Promise<TableResult[]> {
  const sorted = [...tables].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return source.tx(async (src) => {
    await beginSnapshot(src);
    return target.tx(async (tgt) => {
      await beginSnapshot(tgt);
      const results: TableResult[] = [];
      for (const table of sorted) {
        const started = clock();
        const [s, t] = await Promise.all([checksumTable(src, table), checksumTable(tgt, table)]);
        const c = copied.get(table.name);
        const result: TableResult = {
          table: table.name,
          primary_key: table.pk ? [...table.pk] : null,
          rows_source: s.rows,
          rows_target: t.rows,
          checksum_source: s.checksum,
          checksum_target: t.checksum,
          match: s.rows === t.rows && s.checksum === t.checksum,
          batches: c ? c.batches : null,
          copy_bytes: c ? c.bytes : null,
          copy_ms: c ? c.ms : null,
          verify_ms: Math.round(clock() - started),
        };
        results.push(result);
        options.progress?.(`verified ${table.name}: ${s.rows} rows, ${result.match ? 'match' : 'MISMATCH'}`);
      }
      return results;
    });
  });
}
