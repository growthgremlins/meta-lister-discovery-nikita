// Durable program state: <state dir>/program.db (node:sqlite, WAL, busy_timeout 5000). Every multi-row change runs
// inside store.tx(). Times are epoch milliseconds; JSON columns are stored as text and parsed on read.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { now, parseJson, UserError } from './util.mjs';

// 2 (#311): the PR-based task runner. An older program.db (the old program supervisor's) is refused, never migrated.
export const SCHEMA_VERSION = 2;

const DDL = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS tasks(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT, priority INTEGER NOT NULL DEFAULT 50, status TEXT NOT NULL,
  deps TEXT NOT NULL DEFAULT '[]', lanes TEXT NOT NULL DEFAULT '[]', files TEXT NOT NULL DEFAULT '[]', brief TEXT,
  acceptance TEXT NOT NULL DEFAULT '[]', verification TEXT NOT NULL DEFAULT '[]', allow_web INTEGER NOT NULL DEFAULT 0,
  issue INTEGER, branch TEXT, worktree TEXT, base_sha TEXT, pr INTEGER, routing TEXT NOT NULL DEFAULT '{}',
  attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, conflict_attempts INTEGER NOT NULL DEFAULT 0,
  findings TEXT, blocked_kind TEXT, blocked_reason TEXT, blocked_from TEXT, waiting_on TEXT,
  triage_needed INTEGER NOT NULL DEFAULT 0, reviewed_sha TEXT, accepted_sha TEXT, integrated_sha TEXT,
  build_log_entry TEXT, resume_to TEXT, hold_sha TEXT,
  pr_url TEXT, claim_comment_id INTEGER, claim_nonce TEXT, claim_login TEXT, claim_beat_at TEXT, submitted_sha TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS steps(
  id INTEGER PRIMARY KEY, task_id TEXT, role TEXT NOT NULL, purpose TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, model TEXT, effort TEXT, sha TEXT, cwd TEXT, prompt TEXT, session_id TEXT,
  next_mode TEXT NOT NULL DEFAULT 'fresh', next_prompt TEXT, next_run_at INTEGER NOT NULL DEFAULT 0,
  commit_asked INTEGER NOT NULL DEFAULT 0, bad_output_asked INTEGER NOT NULL DEFAULT 0, pause_since INTEGER,
  result TEXT, error TEXT, created_at INTEGER NOT NULL, ended_at INTEGER);
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY, step_id INTEGER NOT NULL, run_no INTEGER NOT NULL, mode TEXT NOT NULL, launch_id TEXT,
  session_id TEXT, pid INTEGER, out_file TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  exit_code INTEGER, classification TEXT, cost_usd REAL, UNIQUE(step_id, run_no));
CREATE TABLE IF NOT EXISTS ledger(key TEXT PRIMARY KEY, value TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, level TEXT NOT NULL, type TEXT NOT NULL,
  task_id TEXT, step_id INTEGER, detail TEXT);
CREATE TABLE IF NOT EXISTS supervisor(id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER, token TEXT, started_at INTEGER,
  heartbeat_at INTEGER, stop_requested INTEGER NOT NULL DEFAULT 0, paused_until INTEGER, pause_reason TEXT, owner_pause TEXT);
CREATE TABLE IF NOT EXISTS run_procs(
  id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, step_id INTEGER NOT NULL, pid INTEGER NOT NULL, start_ms INTEGER NOT NULL,
  ppid INTEGER, root INTEGER NOT NULL DEFAULT 0, command TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
  cleaned_at INTEGER, result TEXT, UNIQUE(step_id, pid, start_ms));
CREATE INDEX IF NOT EXISTS run_procs_open ON run_procs(cleaned_at, step_id);
CREATE INDEX IF NOT EXISTS steps_task ON steps(task_id, role);
CREATE INDEX IF NOT EXISTS steps_status ON steps(status);
CREATE INDEX IF NOT EXISTS runs_open ON runs(ended_at);
CREATE INDEX IF NOT EXISTS events_type ON events(type);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_issue ON tasks(issue) WHERE issue IS NOT NULL;
`;

const TASK_JSON = ['deps', 'lanes', 'files', 'acceptance', 'verification', 'routing', 'waiting_on'];
const STEP_JSON = ['result'];

/**
 * The schema version of an existing program.db, read from a copy (with its -wal) so the file itself is never opened
 * for writing: null when it has no meta table or no version row. Throws when the copy cannot be read.
 */
function readSchemaVersion(file) {
  let dir;
  try { dir = mkdtempSync(path.join(tmpdir(), 'claude-runner-schema-')); }
  // a missing or refused TEMP (the tempRoot checks report it later): a scratch folder beside the state dir, never in
  // it (an old supervisor's state dir stays untouched), removed below
  catch { dir = mkdtempSync(path.join(path.dirname(path.dirname(file)), '.schema-check-')); }
  let db = null;
  try {
    const copy = path.join(dir, 'program.db');
    // read and write, not copyFile: another process (the old supervisor) may hold the file open for writing
    writeFileSync(copy, readFileSync(file));
    if (existsSync(`${file}-wal`)) writeFileSync(`${copy}-wal`, readFileSync(`${file}-wal`));
    db = new DatabaseSync(copy, { readOnly: true });
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()) return null;
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    return row?.value == null ? null : String(row.value);
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Refuses an existing, non-empty program.db of another schema version before anything writes to it. */
function refuseOldState(file) {
  if (!existsSync(file) || statSync(file).size === 0) return;
  let version;
  let lastErr = null;
  // a copy taken while a writer checkpoints can be torn; a clean read of another version is not retried
  for (let i = 0; i < 3 && version === undefined; i++) {
    try { version = readSchemaVersion(file); } catch (err) { lastErr = err; }
  }
  if (version === undefined) {
    throw new UserError(`Could not read the schema version of ${file} (${lastErr?.message ?? lastErr}); it is left untouched.`);
  }
  if (version === String(SCHEMA_VERSION)) return;
  const found = version == null ? 'no version' : `schema version ${version}`;
  throw new UserError(`${file} has ${found}; this runner needs schema version ${SCHEMA_VERSION}. The old supervisor's state `
    + 'is left untouched. The runner needs a fresh state dir: the default is now <git common dir>/claude-runner, or pass '
    + '--state-dir <dir> (or set CLAUDE_PROGRAM_STATE_DIR).');
}

export function openStore(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, 'program.db');
  refuseOldState(file);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  const store = new Store(db);
  store.tx(() => {
    db.exec(DDL);
    // Columns added after a database was first created (additive, so the schema version stays).
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('resume_to')) db.exec('ALTER TABLE tasks ADD COLUMN resume_to TEXT');
    // hold_sha: unused since #311 (there is no staging hold); kept so a schema-2 database opens unchanged
    if (!taskCols.includes('hold_sha')) db.exec('ALTER TABLE tasks ADD COLUMN hold_sha TEXT');
    // harness_fp: the harness files a blocked head changes (Engine.harnessGate); harness_ok_fp: the set the owner released
    if (!taskCols.includes('harness_fp')) db.exec('ALTER TABLE tasks ADD COLUMN harness_fp TEXT');
    if (!taskCols.includes('harness_ok_fp')) db.exec('ALTER TABLE tasks ADD COLUMN harness_ok_fp TEXT');
    // the #311 claim/PR fields: the task's pull request, its claim comment (id, nonce, login, heartbeat), the SHA it submitted
    for (const [col, type] of [['pr_url', 'TEXT'], ['claim_comment_id', 'INTEGER'], ['claim_nonce', 'TEXT'], ['claim_login', 'TEXT'],
      ['claim_beat_at', 'TEXT'], ['submitted_sha', 'TEXT']]) {
      if (!taskCols.includes(col)) db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
    }
    // owner_pause: a sign-in failure's pause, apart from the timed usage pause (lib/pause.mjs). Before it, every reason
    // shared paused_until/pause_reason: a sign-in failure moves to owner_pause, the expiry stop is computed now, and a
    // pause without end under another reason (only that sharing made one) waits for the owner too.
    // procs_cleaned_at: when the run's recorded processes (run_procs, lib/owned.mjs) were cleaned up, claimed once
    const runCols = db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
    if (!runCols.includes('procs_cleaned_at')) db.exec('ALTER TABLE runs ADD COLUMN procs_cleaned_at INTEGER');
    const supCols = db.prepare('PRAGMA table_info(supervisor)').all().map((c) => c.name);
    if (!supCols.includes('owner_pause')) {
      db.exec('ALTER TABLE supervisor ADD COLUMN owner_pause TEXT');
      db.prepare("UPDATE supervisor SET owner_pause = ?, paused_until = NULL, pause_reason = NULL WHERE pause_reason = 'auth' OR (paused_until > 8e15 AND pause_reason != 'auth_expiring')")
        .run(JSON.stringify({ reason: 'auth', at: now(), migrated: true }));
      db.exec("UPDATE supervisor SET paused_until = NULL, pause_reason = NULL WHERE pause_reason = 'auth_expiring'");
    }
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    db.prepare('INSERT OR IGNORE INTO supervisor(id) VALUES (1)').run();
  });
  const version = Number(store.meta('schema_version'));
  if (version !== SCHEMA_VERSION) {
    db.close();
    throw new UserError(`${file} has schema version ${version}; this runner needs ${SCHEMA_VERSION}`);
  }
  return store;
}

const clean = (params) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p));

export class Store {
  constructor(db) {
    this.db = db;
    this.depth = 0;
    this.cache = new Map();
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }

  prep(sql) {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }
  get(sql, ...p) { return this.prep(sql).get(...clean(p)); }
  all(sql, ...p) { return this.prep(sql).all(...clean(p)); }
  run(sql, ...p) { return Number(this.prep(sql).run(...clean(p)).changes); }

  /** Runs fn in one IMMEDIATE transaction (nested calls join the outer one). */
  tx(fn) {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
      throw err;
    } finally {
      this.depth--;
    }
  }

  meta(key) { return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null; }
  metaJson(key) { return parseJson(this.meta(key)); }
  setMeta(key, value) {
    const v = value == null ? null : typeof value === 'string' ? value : JSON.stringify(value);
    this.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, v);
  }

  deleteMeta(key) { return this.run('DELETE FROM meta WHERE key = ?', key); }
  /** Every meta row whose key starts with prefix (taken literally), values parsed: [{key, value}]. */
  metaWithPrefix(prefix) {
    return this.all('SELECT key, value FROM meta WHERE substr(key, 1, ?) = ? ORDER BY key', prefix.length, prefix)
      .map((r) => ({ key: r.key, value: parseJson(r.value) }));
  }

  event(level, type, { task = null, step = null, ...detail } = {}) {
    this.run('INSERT INTO events(ts, level, type, task_id, step_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
      now(), level, type, task, step, JSON.stringify(detail));
  }

  ledgerGet(key) {
    const row = this.get('SELECT value FROM ledger WHERE key = ?', key);
    return row ? parseJson(row.value, {}) : null;
  }
  /** Records a side effect once; returns false when the key was already there. */
  ledgerSet(key, value) {
    return this.run('INSERT OR IGNORE INTO ledger(key, value, created_at) VALUES (?, ?, ?)', key, JSON.stringify(value ?? {}), now()) > 0;
  }
  ledgerDelete(key) { return this.run('DELETE FROM ledger WHERE key = ?', key); }
  /** Records the latest value of a key, replacing an earlier one (#311: the task's current claim comment). */
  ledgerPut(key, value) {
    this.run('INSERT INTO ledger(key, value, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at',
      key, JSON.stringify(value ?? {}), now());
  }

  task(id) { return parseRow(this.get('SELECT * FROM tasks WHERE id = ?', id), TASK_JSON); }
  tasks(where = '1 = 1', ...p) {
    return this.all(`SELECT * FROM tasks WHERE ${where} ORDER BY priority, created_at, rowid`, ...p).map((r) => parseRow(r, TASK_JSON));
  }
  updateTask(id, patch) {
    const cols = Object.keys(patch);
    if (!cols.length) return 0;
    const vals = cols.map((c) => (TASK_JSON.includes(c) && patch[c] != null ? JSON.stringify(patch[c]) : patch[c]));
    return this.run(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...vals, now(), id);
  }
  /** Compare-and-set: applies the patch only while the task still has `status`; returns the rows changed (0 or 1). */
  updateTaskIf(id, status, patch) {
    const cols = Object.keys(patch);
    const vals = cols.map((c) => (TASK_JSON.includes(c) && patch[c] != null ? JSON.stringify(patch[c]) : patch[c]));
    return this.run(`UPDATE tasks SET ${cols.map((c) => `${c} = ?, `).join('')}updated_at = ? WHERE id = ? AND status = ?`, ...vals, now(), id, status);
  }

  step(id) { return parseRow(this.get('SELECT * FROM steps WHERE id = ?', id), STEP_JSON); }
  steps(where = '1 = 1', ...p) {
    return this.all(`SELECT * FROM steps WHERE ${where} ORDER BY id`, ...p).map((r) => parseRow(r, STEP_JSON));
  }
  updateStep(id, patch) {
    const cols = Object.keys(patch);
    if (!cols.length) return 0;
    const vals = cols.map((c) => (STEP_JSON.includes(c) && patch[c] != null ? JSON.stringify(patch[c]) : patch[c]));
    return this.run(`UPDATE steps SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...vals, id);
  }

  supervisorRow() { return this.get('SELECT * FROM supervisor WHERE id = 1'); }
}

function parseRow(row, jsonCols) {
  if (!row) return null;
  const out = { ...row };
  for (const c of jsonCols) if (c in out) out[c] = parseJson(out[c], out[c]);
  return out;
}
