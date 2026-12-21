import { sha256Hex } from '../../../shared/crypto.js';
import { HttpError } from '../../../shared/http.js';
import { silentLogger, type Logger } from '../../../shared/log.js';
import type { Cloud, StaffPrincipal } from '../../context.js';
import { getInventorySource } from '../../services/inventory-sources.js';
import { audit } from '../../services/util.js';
import { systemClock, type Clock, type SafeFetcher } from '../fetch/index.js';
import type { InventorySource, SourceKind } from '../model.js';
import { recoverStaleRuns, startInventorySync, type SyncHooks, type SyncResult, type SyncTrigger } from './engine.js';

/*
 * The inventory scheduler: a loop like the lease reaper in src/cloud/server.ts. Each tick recovers stale runs, then
 * starts the ACTIVE sources that are due, oldest first, while the number of RUNNING runs stays under one global cap
 * (default 1, so a cloud process reads one dealer site at a time). A source is due when it never ran, when its last
 * run was abandoned (retried with the RECOVERY trigger), or when refresh_interval_minutes plus its own stable jitter
 * have passed since its last run started. close() stops the loop and every run it started; a stopped run ends
 * ABANDONED (STOPPED) and the next tick of any scheduler retries it.
 *
 * Retries back off. A run that FAILED because the dealership's box did not answer (BOX_UNAVAILABLE, BOX_TIMEOUT) is
 * tried again 5 minutes after it ended, then 15, then every 60 (RETRY_STEPS_MS) until a run ends another way, instead
 * of waiting a whole refresh interval or hammering a box that is off. Such a run ends within about two minutes (the
 * fetcher gives up on the box after 90 seconds and the run stops at the first such failure), so with one run at a time
 * it cannot hold the other sources up for long. An abandoned run is retried at once, as before, but a second abandoned
 * run in a row waits the same steps, so a run that keeps dying is not restarted at every tick.
 */

/** The waits before retrying a source whose runs keep failing on its box, or keep being abandoned. */
export const RETRY_STEPS_MS: readonly number[] = [5 * 60_000, 15 * 60_000, 60 * 60_000];
/** Failures that are about the box, not the website: worth an early retry. */
const BOX_RETRY_CODES = new Set(['BOX_UNAVAILABLE', 'BOX_TIMEOUT']);
/** Enough of a source's latest runs to tell which step of RETRY_STEPS_MS it is on. */
const STREAK_LOOKBACK = RETRY_STEPS_MS.length + 1;

export interface InventorySchedulerOptions {
  cloud: Cloud;
  fetcher: SafeFetcher;
  clock?: Clock;
  /** The most runs RUNNING at once across all sources (this process and others on the same database). Default 1. */
  concurrency?: number;
  /** Each source's start is spread by a stable offset in [0, jitterMs) so sources added together do not run together. Default 5 minutes. */
  jitterMs?: number;
  heartbeatTimeoutMs?: number;
  logger?: Logger;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapters?: Partial<Record<SourceKind, InventorySource<any>>>;
  hooks?: SyncHooks;
  /**
   * Called when a run this scheduler started has ended, before its `finished` promise resolves (the cloud server plans
   * listings here after a successful run). An error it throws is logged and does not change the run's result.
   */
  afterRun?: (result: SyncResult, sourceId: string) => Promise<void> | void;
  /** #453: told when each scheduling pass (tick) starts and ends, for the readiness report (services/loop-passes.ts). */
  passes?: { began(): void; ended(ok: boolean): void };
}

export interface InventoryScheduler {
  /** One scheduling pass; returns the ids of the runs it started. */
  tick(): Promise<string[]>;
  /** Starts a manual run for staff (run-now). 409 SYNC_BUSY when the concurrency cap is reached. */
  runNow(staff: StaffPrincipal, sourceId: string): Promise<{ runId: string; finished: Promise<SyncResult> }>;
  /** Ticks every intervalMs until close(). */
  start(intervalMs: number): void;
  /** Resolves when every run this scheduler started has ended. */
  idle(): Promise<void>;
  /** Stops the loop and the runs it started, and waits for them to end. */
  close(): Promise<void>;
  /** The fetcher, clock and adapters its runs use, for the staff website test (src/cloud/inventory/preview). */
  readonly fetcher: SafeFetcher;
  readonly clock: Clock;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly adapters: Partial<Record<SourceKind, InventorySource<any>>> | undefined;
  /** Aborted by close(). */
  readonly signal: AbortSignal;
}

export const DEFAULT_SCHEDULER_CONCURRENCY = 1;
export const DEFAULT_SCHEDULER_JITTER_MS = 5 * 60_000;

/** A stable offset in [0, jitterMs) for a source id. */
export function jitterFor(sourceId: string, jitterMs: number): number {
  if (!(jitterMs > 0)) return 0;
  return parseInt(sha256Hex(sourceId).slice(0, 12), 16) % Math.floor(jitterMs);
}

function timeOf(value: unknown): number {
  return value instanceof Date ? value.getTime() : new Date(value as string).getTime();
}

export function createInventoryScheduler(options: InventorySchedulerOptions): InventoryScheduler {
  const { cloud, fetcher } = options;
  const clock = options.clock ?? systemClock;
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_SCHEDULER_CONCURRENCY));
  const jitterMs = options.jitterMs ?? DEFAULT_SCHEDULER_JITTER_MS;
  const logger = options.logger ?? silentLogger;
  const controller = new AbortController();
  const inFlight = new Map<string, Promise<SyncResult>>();
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let ticking: Promise<unknown> | null = null;

  async function busy(): Promise<number> {
    const row = await cloud.db.one(`SELECT count(*) AS n FROM inventory_sync_runs WHERE state = 'RUNNING'`);
    return Math.max(inFlight.size, Number(row?.['n'] ?? 0));
  }

  async function launch(sourceId: string, trigger: SyncTrigger, requestedByUserId: string | null) {
    const started = await startInventorySync(cloud, sourceId, trigger, {
      fetcher,
      clock,
      requestedByUserId,
      signal: controller.signal,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs,
      logger,
      adapters: options.adapters,
      hooks: options.hooks,
    });
    const finished = started.finished
      .then(async (result) => {
        if (options.afterRun) {
          try {
            await options.afterRun(result, sourceId);
          } catch (err) {
            logger.log('error', 'inventory after-run hook failed', { error: String(err) });
          }
        }
        return result;
      })
      .finally(() => inFlight.delete(started.runId));
    inFlight.set(started.runId, finished);
    return { runId: started.runId, finished };
  }

  /** How many of the source's latest runs in a row match (at most STREAK_LOOKBACK are looked at). */
  async function failureStreak(sourceId: string, matches: (run: Record<string, unknown>) => boolean): Promise<number> {
    const runs = await cloud.db.query(`SELECT state, error_code FROM inventory_sync_runs WHERE source_id = $1 ORDER BY started_at DESC, run_id DESC LIMIT ${STREAK_LOOKBACK}`, [
      sourceId,
    ]);
    let streak = 0;
    for (const run of runs) {
      if (!matches(run)) break;
      streak += 1;
    }
    return streak;
  }

  /** The wait after the n-th failure in a row (n from 1): 5 minutes, 15, then 60 from there on. */
  const retryStep = (n: number): number => RETRY_STEPS_MS[Math.min(Math.max(n, 1), RETRY_STEPS_MS.length) - 1]!;
  /** When the source's last run ended (its start, for a row without an end time). */
  const endOf = (row: Record<string, unknown>): number => timeOf(row['last_finished_at'] ?? row['last_started_at']);

  /** The due sources in the order they should run: never run first, then the longest waiting. */
  async function dueSources(nowMs: number): Promise<{ sourceId: string; trigger: SyncTrigger }[]> {
    const rows = await cloud.db.query(
      `SELECT s.source_id, s.refresh_interval_minutes, s.created_at, r.state AS last_state, r.started_at AS last_started_at,
              r.error_code AS last_error_code, r.finished_at AS last_finished_at
         FROM inventory_sources s
         LEFT JOIN LATERAL (
           SELECT state, started_at, error_code, finished_at FROM inventory_sync_runs WHERE source_id = s.source_id ORDER BY started_at DESC, run_id DESC LIMIT 1
         ) r ON true
        WHERE s.status = 'ACTIVE'
        ORDER BY r.started_at ASC NULLS FIRST, s.created_at ASC, s.source_id ASC`,
    );
    const due: { sourceId: string; trigger: SyncTrigger }[] = [];
    for (const row of rows) {
      const sourceId = row['source_id'] as string;
      if (row['last_state'] === null || row['last_state'] === undefined) {
        due.push({ sourceId, trigger: 'SCHEDULED' });
      } else if (row['last_state'] === 'ABANDONED') {
        // The first abandoned run is retried at once; from the second in a row the retry waits.
        const streak = await failureStreak(sourceId, (r) => r['state'] === 'ABANDONED');
        if (streak <= 1 || endOf(row) + retryStep(streak - 1) <= nowMs) due.push({ sourceId, trigger: 'RECOVERY' });
      } else if (row['last_state'] !== 'RUNNING') {
        const next = timeOf(row['last_started_at']) + Number(row['refresh_interval_minutes']) * 60_000 + jitterFor(sourceId, jitterMs);
        if (next <= nowMs) {
          due.push({ sourceId, trigger: 'SCHEDULED' });
        } else if ((row['last_state'] === 'FAILED' || row['last_state'] === 'PARTIAL') && BOX_RETRY_CODES.has(row['last_error_code'] as string)) {
          // The box did not answer (before the first page: FAILED; part-way through: PARTIAL): try again sooner than the
          // refresh interval, but not at every tick.
          const streak = await failureStreak(sourceId, (r) => (r['state'] === 'FAILED' || r['state'] === 'PARTIAL') && BOX_RETRY_CODES.has(r['error_code'] as string));
          if (endOf(row) + retryStep(streak) <= nowMs) due.push({ sourceId, trigger: 'SCHEDULED' });
        }
      }
    }
    return due;
  }

  async function tickOnce(): Promise<string[]> {
    if (closed) return [];
    const nowMs = clock.now();
    const recovered = await recoverStaleRuns(cloud, { now: nowMs, heartbeatTimeoutMs: options.heartbeatTimeoutMs });
    if (recovered.length > 0) logger.log('warn', 'inventory runs abandoned (no heartbeat)', { count: recovered.length });
    let free = concurrency - (await busy());
    const started: string[] = [];
    if (free <= 0) return started;
    for (const { sourceId, trigger } of await dueSources(nowMs)) {
      if (free <= 0 || closed) break;
      try {
        const run = await launch(sourceId, trigger, null);
        started.push(run.runId);
        free -= 1;
      } catch (err) {
        // Another process started it first, or it was paused meanwhile: the next tick looks again.
        if (err instanceof HttpError && err.status === 409) continue;
        throw err;
      }
    }
    if (started.length > 0) logger.log('info', 'inventory runs started', { count: started.length });
    return started;
  }

  const scheduler: InventoryScheduler = {
    fetcher,
    clock,
    adapters: options.adapters,
    signal: controller.signal,

    tick() {
      options.passes?.began();
      const pass = tickOnce();
      pass.then(
        () => options.passes?.ended(true),
        () => options.passes?.ended(false),
      );
      ticking = pass.catch(() => undefined);
      return pass;
    },

    async runNow(staff, sourceId) {
      const source = await getInventorySource(cloud, staff, sourceId);
      if (closed) throw new HttpError(503, 'SYNC_NOT_RUNNING');
      if ((await busy()) >= concurrency) throw new HttpError(409, 'SYNC_BUSY', 'another inventory run is in progress; try again when it ends');
      await audit(cloud.db, {
        tenantId: source['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'INVENTORY_SYNC_REQUESTED',
        target: sourceId,
      });
      return launch(sourceId, 'MANUAL', staff.userId);
    },

    start(intervalMs) {
      if (closed || timer || !(intervalMs > 0)) return;
      let running = false;
      timer = setInterval(() => {
        if (running || closed) return;
        running = true;
        scheduler
          .tick()
          .catch((err) => logger.log('error', 'inventory scheduler tick failed', { error: String(err) }))
          .finally(() => {
            running = false;
          });
      }, intervalMs);
      timer.unref();
    },

    async idle() {
      while (inFlight.size > 0) await Promise.all([...inFlight.values()]);
    },

    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      controller.abort();
      await ticking;
      await scheduler.idle();
    },
  };
  return scheduler;
}

// ---------------------------------------------------------------------------------------------------------------
// The scheduler of a running cloud server, for the run-now endpoint.

const registry = new WeakMap<Cloud, InventoryScheduler>();

export function attachInventorySync(cloud: Cloud, scheduler: InventoryScheduler): void {
  registry.set(cloud, scheduler);
}

export function detachInventorySync(cloud: Cloud, scheduler: InventoryScheduler): void {
  if (registry.get(cloud) === scheduler) registry.delete(cloud);
}

/** The scheduler serving this cloud, or undefined when this process does not run inventory sync. */
export function inventorySyncFor(cloud: Cloud): InventoryScheduler | undefined {
  return registry.get(cloud);
}
