import { DatabaseSync } from 'node:sqlite';
import type { JobEnvelope, Outcome } from '../shared/protocol.js';

/**
 * The worker's local attempt diary (blueprint E02), in SQLite with WAL and synchronous=FULL so every write is on disk
 * when the call returns. The ordering rule it enforces: PREPARED is written before any work, MAYBE_SENT is written
 * after the cloud acknowledged begin-send and BEFORE the external action starts. After a crash this tells us,
 * without guessing, whether an attempt could have reached the outside world.
 */

export type AttemptState = 'PREPARED' | 'MAYBE_SENT' | 'FINAL';

export interface AttemptRecord {
  job_id: string;
  attempt_no: number;
  operation_id: string;
  account_id: string;
  kind: string;
  payload_hash: string;
  envelope: string;
  state: AttemptState;
  outcome: Outcome | null;
  reason: string | null;
  result: string | null;
  session_state: string | null;
  created_at: string;
  updated_at: string;
  maybe_sent_at: string | null;
  finalized_at: string | null;
  reported_at: string | null;
}

export interface FinalOutcome {
  outcome: Outcome;
  reason?: string;
  result?: Record<string, unknown>;
  session_state?: string;
}

const now = () => new Date().toISOString();

export class Journal {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS attempts (
        job_id TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        operation_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        envelope TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('PREPARED', 'MAYBE_SENT', 'FINAL')),
        outcome TEXT,
        reason TEXT,
        result TEXT,
        session_state TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        maybe_sent_at TEXT,
        finalized_at TEXT,
        reported_at TEXT,
        PRIMARY KEY (job_id, attempt_no)
      );
    `);
  }

  prepare(envelope: JobEnvelope): void {
    const t = now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO attempts (job_id, attempt_no, operation_id, account_id, kind, payload_hash, envelope, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PREPARED', ?, ?)`,
      )
      .run(envelope.job_id, envelope.attempt_no, envelope.operation_id, envelope.account_id, envelope.kind, envelope.payload_hash, JSON.stringify(envelope), t, t);
  }

  /** Must succeed before the external action starts. Throws if the attempt was never prepared. */
  markMaybeSent(jobId: string, attemptNo: number): void {
    const t = now();
    const changed = this.db
      .prepare("UPDATE attempts SET state = 'MAYBE_SENT', maybe_sent_at = ?, updated_at = ? WHERE job_id = ? AND attempt_no = ? AND state = 'PREPARED'")
      .run(t, t, jobId, attemptNo).changes;
    if (changed !== 1) throw new Error(`attempt ${jobId}#${attemptNo} was not prepared`);
  }

  finalize(jobId: string, attemptNo: number, final: FinalOutcome): void {
    const t = now();
    this.db
      .prepare(
        `UPDATE attempts SET state = 'FINAL', outcome = ?, reason = ?, result = ?, session_state = ?, finalized_at = ?, updated_at = ?
         WHERE job_id = ? AND attempt_no = ? AND state <> 'FINAL'`,
      )
      .run(final.outcome, final.reason ?? null, final.result ? JSON.stringify(final.result) : null, final.session_state ?? null, t, t, jobId, attemptNo);
  }

  markReported(jobId: string, attemptNo: number): void {
    this.db.prepare('UPDATE attempts SET reported_at = ?, updated_at = ? WHERE job_id = ? AND attempt_no = ?').run(now(), now(), jobId, attemptNo);
  }

  get(jobId: string, attemptNo: number): AttemptRecord | undefined {
    return this.db.prepare('SELECT * FROM attempts WHERE job_id = ? AND attempt_no = ?').get(jobId, attemptNo) as AttemptRecord | undefined;
  }

  /** Every attempt this worker recorded for one job, oldest attempt first. Read-only. */
  attemptsFor(jobId: string): AttemptRecord[] {
    return this.db.prepare('SELECT * FROM attempts WHERE job_id = ? ORDER BY attempt_no').all(jobId) as unknown as AttemptRecord[];
  }

  unreported(): AttemptRecord[] {
    return this.db.prepare("SELECT * FROM attempts WHERE state = 'FINAL' AND reported_at IS NULL ORDER BY finalized_at").all() as unknown as AttemptRecord[];
  }

  /**
   * Run once at start-up. An attempt that never reached MAYBE_SENT provably sent nothing. One that did might have,
   * so it becomes UNKNOWN. It is never replayed; the cloud reconciles it by looking, not by repeating.
   */
  recover(): AttemptRecord[] {
    const unfinished = this.db.prepare("SELECT * FROM attempts WHERE state <> 'FINAL'").all() as unknown as AttemptRecord[];
    for (const attempt of unfinished) {
      if (attempt.state === 'PREPARED') {
        this.finalize(attempt.job_id, attempt.attempt_no, { outcome: 'FAILED_NOT_SENT', reason: 'WORKER_RESTART_BEFORE_SEND' });
      } else {
        this.finalize(attempt.job_id, attempt.attempt_no, { outcome: 'UNKNOWN', reason: 'WORKER_RESTART_AFTER_POSSIBLE_SEND' });
      }
    }
    return unfinished.map((a) => this.get(a.job_id, a.attempt_no)!);
  }

  close(): void {
    this.db.close();
  }
}
