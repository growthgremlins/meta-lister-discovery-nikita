import { PGlite, type Transaction } from '@electric-sql/pglite';
import pg from 'pg';
import { createLogger, type Logger } from '../../shared/log.js';

/** The cloud's database handle. Same SQL on real PostgreSQL (production) and PGlite (dev/test). */
export interface Db {
  readonly kind: 'pglite' | 'pg';
  query<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
  exec(sql: string): Promise<void>;
  /** Runs fn in a transaction. Inside a transaction, tx() simply joins the current one. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

/**
 * Limits of the cloud's PostgreSQL sessions, in milliseconds (#459). Without them a stuck statement, a lock wait or a
 * transaction callback that waits on the pool hangs its request and keeps its connection for ever; once all ten are
 * taken every request and timer waits, box heartbeats stop and leases expire. 0 means the cloud sets no limit of its own
 * (the role's or the server's setting applies; PostgreSQL's default is none). A parameter of the same name in the
 * connection string wins over these. PGlite has one in-process connection and none of these limits.
 */
export interface PgLimits {
  /** How long a query waits for a free pool connection, or for a new connection to open (pg-pool connectionTimeoutMillis). */
  connectMs: number;
  /** statement_timeout: how long one statement may run (57014 after that). */
  statementMs: number;
  /** lock_timeout: how long one statement may wait for a row, table or advisory lock (55P03 after that). */
  lockMs: number;
  /** idle_in_transaction_session_timeout: how long an open transaction may sit between two statements before the server ends the session (25P03). */
  idleInTransactionMs: number;
}

/**
 * Chosen against what the cloud runs. Every request, timer step and planner or inventory step is one short transaction:
 * on PGlite, the pilot database until now, every transaction blocked every other one, so anything near these limits
 * would already have frozen the live cloud. Lock waits end well before statements, so a wait fails with the clearer
 * 55P03. Migrations, the longest statements, run without them (src/cloud/main.ts).
 */
export const DEFAULT_PG_LIMITS: Readonly<PgLimits> = Object.freeze({ connectMs: 10_000, statementMs: 60_000, lockMs: 15_000, idleInTransactionMs: 120_000 });

export interface PgDbConfig {
  connectionString: string;
  logger?: Logger;
  /** Changes to DEFAULT_PG_LIMITS. */
  limits?: Partial<PgLimits>;
  /** Connections in the pool (default 10). */
  max?: number;
  /** application_name of every session, shown in pg_stat_activity (default meta-lister-cloud). */
  applicationName?: string;
}

export type DbConfig = { kind: 'pglite'; dataDir?: string } | ({ kind: 'pg' } & PgDbConfig);

/** The pg.Pool settings for one PostgreSQL configuration: the pool size, the wait limit and the per-session limits. */
export function pgPoolConfig(config: PgDbConfig): pg.PoolConfig {
  const limits = { ...DEFAULT_PG_LIMITS, ...config.limits };
  return {
    connectionString: config.connectionString,
    max: config.max ?? 10,
    connectionTimeoutMillis: limits.connectMs,
    // Sent as startup parameters of every new session; a value of 0 is left out (pg sends no parameter for 0).
    ...(limits.statementMs > 0 ? { statement_timeout: limits.statementMs } : {}),
    ...(limits.lockMs > 0 ? { lock_timeout: limits.lockMs } : {}),
    ...(limits.idleInTransactionMs > 0 ? { idle_in_transaction_session_timeout: limits.idleInTransactionMs } : {}),
    application_name: config.applicationName ?? 'meta-lister-cloud',
  };
}

export async function openDb(config: DbConfig): Promise<Db> {
  if (config.kind === 'pglite') {
    const pglite = config.dataDir ? await PGlite.create(config.dataDir) : await PGlite.create();
    return new PgliteDb(pglite, pglite);
  }
  const poolConfig = pgPoolConfig(config);
  const pool = new pg.Pool(poolConfig);
  // pg-pool re-emits a backend error of an idle client (server restart, failover, pg_terminate_backend) on the pool and
  // has already dropped that client; the next query opens a new one. Without a listener the error is uncaught and stops
  // the process. Only the error code is logged (as pg_code: the redaction blanks fields named code); the message or the client could carry connection details.
  const logger = config.logger ?? createLogger({ component: 'db' });
  pool.on('error', (err: Error & { code?: unknown }) => {
    logger.log('warn', 'database connection lost while idle', { pg_code: pgCode(err) });
  });
  return new PgDb(pool, { logger, max: poolConfig.max ?? 10, connectMs: poolConfig.connectionTimeoutMillis ?? 0 });
}

/** The SQLSTATE of a database error, or 'unknown'. Never the message: it can quote values or connection details. */
function pgCode(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

class PgliteDb implements Db {
  readonly kind = 'pglite' as const;

  constructor(
    private readonly conn: PGlite | Transaction,
    private readonly root: PGlite | null,
  ) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const result = await this.conn.query<T>(sql, params);
    return result.rows;
  }

  async one<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params))[0];
  }

  async exec(sql: string): Promise<void> {
    await this.conn.exec(sql);
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (!this.root) return fn(this);
    return this.root.transaction((t) => fn(new PgliteDb(t, null)));
  }

  async close(): Promise<void> {
    if (this.root) await this.root.close();
  }
}

interface PgSettings {
  logger: Logger;
  max: number;
  connectMs: number;
}

/** pg-pool's errors when no connection was free, or a new one did not open, within connectionTimeoutMillis. */
const POOL_WAIT_EXCEEDED = /timeout exceeded when trying to connect|Connection terminated due to connection timeout/;

class PgDb implements Db {
  readonly kind = 'pg' as const;

  constructor(
    private readonly pool: pg.Pool | null,
    private readonly settings: PgSettings,
    private readonly client: pg.PoolClient | null = null,
  ) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (this.client) return (await this.client.query(sql, params)).rows as T[];
    try {
      return (await this.pool!.query(sql, params)).rows as T[];
    } catch (err) {
      this.noteWaitExceeded(err);
      throw err;
    }
  }

  async one<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.query<T>(sql, params))[0];
  }

  async exec(sql: string): Promise<void> {
    if (this.client) {
      await this.client.query(sql);
      return;
    }
    try {
      await this.pool!.query(sql);
    } catch (err) {
      this.noteWaitExceeded(err);
      throw err;
    }
  }

  async tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    if (this.client) return fn(this);
    let client: pg.PoolClient;
    try {
      client = await this.pool!.connect();
    } catch (err) {
      this.noteWaitExceeded(err);
      throw err;
    }
    // pg-pool listens for a client's 'error' only while the client is idle in the pool. When the server ends a session
    // that is checked out here (the idle-in-transaction limit, pg_terminate_backend, a restart, a dropped network),
    // pg emits 'error' on the client, and without this listener that error would stop the whole process.
    let broken: Error | undefined;
    const onError = (err: Error) => {
      if (broken) return;
      broken = err;
      this.settings.logger.log('warn', 'database connection lost during a transaction', { pg_code: pgCode(err) });
    };
    client.on('error', onError);
    try {
      await client.query('BEGIN');
      const result = await fn(new PgDb(null, this.settings, client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken ??= rollbackErr as Error;
      }
      throw err;
    } finally {
      client.off('error', onError);
      // With an error the pool destroys the client instead of handing a broken connection to the next caller.
      client.release(broken);
    }
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }

  /** One warn line when a query found no connection within the wait limit: the pool counts tell a full pool from a database that cannot be reached. */
  private noteWaitExceeded(err: unknown): void {
    if (!this.pool || !(err instanceof Error) || !POOL_WAIT_EXCEEDED.test(err.message)) return;
    this.settings.logger.log('warn', 'database pool: no connection within the wait limit', {
      waited_ms: this.settings.connectMs,
      pool_max: this.settings.max,
      pool_total: this.pool.totalCount,
      pool_idle: this.pool.idleCount,
      pool_waiting: this.pool.waitingCount,
    });
  }
}

/** Postgres unique-violation check that works for both drivers. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined;
  return e?.code === '23505' || /duplicate key value violates unique constraint/i.test(e?.message ?? '');
}

/**
 * A deadlock (40P01) or a serialization failure (40001): Postgres rolled the whole transaction back to resolve a
 * conflict with another one, so running an idempotent transaction again is safe. PGlite never reports either.
 */
export function isTransientConflict(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return code === '40P01' || code === '40001';
}

/**
 * The session advisory lock that keeps one cloud per PostgreSQL database (#459). The two-key form, so it never meets
 * the one-key locks: the migrations' 7314001 and tenancy.ts's hashtext keys.
 */
export const SINGLE_CLOUD_LOCK = [7314002, 0] as const;

export interface SingleCloudLockHolder {
  application_name: string | null;
  backend_start: string | null;
}

export interface SingleCloudLockOptions {
  /** How long opening the lock's connection may take (default DEFAULT_PG_LIMITS.connectMs). */
  connectMs?: number;
  /** How often the held lock's connection is asked whether it still answers (default 5 s). */
  checkMs?: number;
  /** No answer within this long counts as a lost lock (default 15 s). */
  checkTimeoutMs?: number;
  /** Called with the session that holds the lock when it is taken. */
  onTaken?: (holder: SingleCloudLockHolder) => void;
}

export interface SingleCloudLockLoss {
  reason: string;
  pg_code?: string;
}

export interface SingleCloudLock {
  /**
   * Resolves once this process may no longer hold the lock: its connection failed or ended (a database restart,
   * pg_terminate_backend, a dropped network), or it stopped answering. The holder must then stop at once: another
   * cloud can take the lock as soon as the server has ended the session. Never rejects; never resolves after release().
   */
  readonly lost: Promise<SingleCloudLockLoss>;
  /** Unlocks and closes the lock's connection. */
  release(): Promise<void>;
}

/**
 * Takes the single-cloud lock on a connection of its own, held for the life of the process. Resolves null when another
 * session holds it. Rejects when the database cannot be reached.
 */
export async function holdSingleCloudLock(connectionString: string, options: SingleCloudLockOptions = {}): Promise<SingleCloudLock | null> {
  const checkMs = options.checkMs ?? 5_000;
  const checkTimeoutMs = options.checkTimeoutMs ?? 15_000;
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: options.connectMs ?? DEFAULT_PG_LIMITS.connectMs,
    application_name: 'meta-lister-cloud-lock',
  });
  let held = false;
  let done = false;
  let timer: NodeJS.Timeout | undefined;
  let settle!: (loss: SingleCloudLockLoss) => void;
  const lost = new Promise<SingleCloudLockLoss>((resolve) => (settle = resolve));
  const loseIt = (reason: string, err?: unknown) => {
    if (done) return;
    done = true;
    if (timer) clearInterval(timer);
    const code = err === undefined ? 'unknown' : pgCode(err);
    settle({ reason, ...(code === 'unknown' ? {} : { pg_code: code }) });
    // Our side only. After a silent network drop the server may keep the session, and with it the lock, until it
    // notices; no other cloud can start before that.
    void client.end().catch(() => undefined);
  };
  // Before the lock is held, errors reach the awaited connect() and query() below; this listener only keeps an
  // 'error' event from stopping the process.
  client.on('error', (err) => {
    if (held) loseIt('the lock connection failed', err);
  });
  client.on('end', () => {
    if (held) loseIt('the lock connection ended');
  });
  try {
    await client.connect();
    const taken = await client.query<{ held: boolean }>('SELECT pg_try_advisory_lock($1, $2) AS held', [...SINGLE_CLOUD_LOCK]);
    if (!taken.rows[0]?.held) {
      if (options.onTaken) {
        const holder = await client.query<{ application_name: string | null; backend_start: Date | null }>(
          `SELECT a.application_name, a.backend_start FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
           WHERE l.locktype = 'advisory' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND l.classid = $1 AND l.objid = $2 AND l.objsubid = 2 AND l.granted`,
          [...SINGLE_CLOUD_LOCK],
        );
        const row = holder.rows[0];
        options.onTaken({
          application_name: row?.application_name ?? null,
          backend_start: row?.backend_start ? new Date(row.backend_start).toISOString() : null,
        });
      }
      done = true;
      await client.end().catch(() => undefined);
      return null;
    }
  } catch (err) {
    done = true;
    await client.end().catch(() => undefined);
    throw err;
  }
  held = true;
  let checking = false;
  const check = () => {
    if (done || checking) return;
    checking = true;
    let answered = false;
    const deadline = setTimeout(() => {
      // After an event-loop stall the answer may already wait in the socket: decide only after pending I/O was read.
      setImmediate(() => {
        if (!answered) loseIt(`the lock connection did not answer within ${checkTimeoutMs} ms`);
      });
    }, checkTimeoutMs);
    client
      .query('SELECT 1')
      .then(
        () => {
          answered = true;
        },
        (err: unknown) => {
          answered = true;
          loseIt('the lock connection failed', err);
        },
      )
      .finally(() => {
        clearTimeout(deadline);
        checking = false;
      });
  };
  timer = setInterval(check, checkMs);
  timer.unref();
  return {
    lost,
    release: async () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      await client.query('SELECT pg_advisory_unlock($1, $2)', [...SINGLE_CLOUD_LOCK]).catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}
