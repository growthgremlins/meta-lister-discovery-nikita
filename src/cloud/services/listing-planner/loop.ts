import { silentLogger, type Logger } from '../../../shared/log.js';
import type { Cloud } from '../../context.js';
import { planPhase1, type Phase1Run } from './phase1.js';
import { planListings, type PlanRun } from './planner.js';

/*
 * When the listing planner runs: after every successful inventory sync run (src/cloud/server.ts) and from a periodic
 * pass over every dealership, so changes staff make, accounts that become ready and reconciled jobs are picked up
 * without a sync. Passes of one loop never overlap; a run is idempotent, so overlapping with another process only costs
 * a wait on the dealership's policy lock.
 */

export interface PlanAllResult {
  runs: PlanRun[];
  /** D49: the warm-up Phase 1 pass of each dealership (phase1.ts); empty passes while the unattended pilot is off. */
  phase1: Phase1Run[];
  /** Dealerships whose run threw; the others were still planned. */
  failures: { dealershipId: string; error: string }[];
}

/** Plans every dealership, oldest first, then runs its Phase 1 pass. One dealership's failure does not stop the others. */
export async function planAllDealerships(cloud: Cloud, now?: Date): Promise<PlanAllResult> {
  const dealerships = await cloud.db.query<{ dealership_id: string }>('SELECT dealership_id FROM dealerships ORDER BY created_at, dealership_id');
  const result: PlanAllResult = { runs: [], phase1: [], failures: [] };
  for (const { dealership_id: dealershipId } of dealerships) {
    try {
      result.runs.push(await planListings(cloud, dealershipId, now ?? new Date()));
    } catch (err) {
      result.failures.push({ dealershipId, error: String(err) });
    }
    // The Phase 1 pass is independent of listings: it runs even when the dealership's listing run failed.
    try {
      result.phase1.push(await planPhase1(cloud, dealershipId, now ?? new Date()));
    } catch (err) {
      result.failures.push({ dealershipId, error: `phase 1: ${String(err)}` });
    }
  }
  return result;
}

export interface ListingPlannerLoop {
  /** Plans one dealership after the passes already waiting. Null once the loop is closed (nothing is planned then). */
  planDealership(dealershipId: string): Promise<PlanRun | null>;
  /** One pass over every dealership. Null once the loop is closed. */
  runOnce(): Promise<PlanAllResult | null>;
  /** Stops the timer and waits for the pass in progress; later calls plan nothing. */
  close(): Promise<void>;
}

/** A pass longer than this is logged at info with its duration and vehicle count (fix-cloud-freeze-planner-bloat). */
export const SLOW_PASS_MS = 2_000;

/**
 * Starts the planner loop. intervalMs 0 runs no timer: only planDealership and runOnce plan (after sync runs). The
 * clock (milliseconds) only measures how long a pass took; tests inject it.
 */
export function startListingPlanner(options: {
  cloud: Cloud;
  intervalMs: number;
  logger?: Logger;
  clock?: () => number;
  /** #453: told when each full pass (runOnce) starts and ends, for the readiness report (services/loop-passes.ts). */
  passes?: { began(): void; ended(ok: boolean): void };
}): ListingPlannerLoop {
  const { cloud } = options;
  const logger = options.logger ?? silentLogger;
  const clock = options.clock ?? (() => performance.now());
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let periodicPending = false;

  // Passes run one after another, in the order they were asked for.
  const serial = <T>(pass: () => Promise<T>): Promise<T | null> => {
    const next = chain.then(() => (closed ? null : pass()));
    chain = next.catch(() => undefined);
    return next;
  };

  const report = (result: PlanAllResult) => {
    for (const f of result.failures) logger.log('error', 'listing planner failed for a dealership', f);
    const queued = result.runs.reduce((n, r) => n + r.queued.length, 0);
    const cancelled = result.runs.reduce((n, r) => n + r.cancelledJobs.length, 0);
    const phase1 = result.phase1.reduce((n, r) => n + r.queued.length, 0);
    if (queued > 0 || cancelled > 0 || phase1 > 0) logger.log('info', 'listing planner pass', { queued, cancelledJobs: cancelled, phase1Queued: phase1 });
  };

  // A pass that holds the cloud this long is worth seeing in the log (the live freeze of 2026-12-03 was minutes a pass).
  const timed = async <T>(pass: () => Promise<T>, vehicles: (result: T) => number, fields: Record<string, unknown> = {}): Promise<T> => {
    const started = clock();
    const result = await pass();
    const durationMs = Math.round(clock() - started);
    if (durationMs > SLOW_PASS_MS) logger.log('info', 'listing planner pass slow', { durationMs, vehicles: vehicles(result), ...fields });
    return result;
  };

  const loop: ListingPlannerLoop = {
    planDealership(dealershipId) {
      return serial(() => timed(() => planListings(cloud, dealershipId), (run) => run.vehicles, { dealershipId }));
    },
    runOnce() {
      return serial(async () => {
        options.passes?.began();
        let ok = false;
        try {
          const result = await timed(
            () => planAllDealerships(cloud),
            (all) => all.runs.reduce((n, r) => n + r.vehicles, 0),
          );
          report(result);
          ok = result.failures.length === 0;
          return result;
        } finally {
          options.passes?.ended(ok);
        }
      });
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await chain;
    },
  };

  if (options.intervalMs > 0) {
    timer = setInterval(() => {
      // A slow pass is not queued up behind itself: at most one periodic pass waits at a time.
      if (periodicPending || closed) return;
      periodicPending = true;
      loop
        .runOnce()
        .catch((err) => logger.log('error', 'listing planner pass failed', { error: String(err) }))
        .finally(() => {
          periodicPending = false;
        });
    }, options.intervalMs);
    timer.unref();
  }
  return loop;
}
