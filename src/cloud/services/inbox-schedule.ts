import { sha256Hex } from '../../shared/crypto.js';
import { silentLogger, type Logger } from '../../shared/log.js';
import type { Cloud } from '../context.js';
import { ONLINE_WITHIN_SECONDS } from '../dashboard/devices-page.js';
import type { Row } from '../db/db.js';
import { pausedScopeSql } from './controls.js';
import { PILOT_PLATFORM } from './pilot-gate.js';
import { pilotAccountIds } from './pilot-policy.js';
import {
  inboxSchedulerPrincipal,
  isSessionProblem,
  LIVE_INBOX_JOB_STATES,
  OPEN_PLATFORMS,
  systemRequestScheduledInboxSync,
  withSystemPilot,
  type ScheduledInboxSkip,
} from './jobs.js';

export { SCHEDULED_INBOX_KEY_PREFIX } from './jobs.js';

/*
 * Scheduled inbox sync (ops-4). Off unless the cloud is started with it (META_LISTER_INBOX_SYNC_MINUTES in main.ts).
 * Each tick asks for one SYNC_INBOX job per account that is due, through the normal job path: the worker reads the
 * inbox (new buyer messages become leads) and, in doing so, checks the account's session. A session problem the job
 * reports pauses the account (completeJob, M10) and the scheduler then leaves it alone; it never retries and never
 * tries to sign in.
 *
 * An account is due when all of these hold:
 *  - it is READY (so not paused, disabled, NEEDS_ATTENTION, enrolling) on an open platform (testmarket only), or it
 *    is a Facebook pilot account whose unattended policy is in effect (pil-4d: the cloud runs with
 *    META_LISTER_PILOT_UNATTENDED=enabled, the account is listed, its policy is UNATTENDED with an acceptance_ref);
 *  - its box is ACTIVE (not revoked) and sent a heartbeat within the devices page's online threshold;
 *  - the box's last report for it shows no session problem (signed out, security check, wrong account);
 *  - it has no live inbox job (queued, claimed, sending, unknown);
 *  - its last inbox sync request, by staff or by this scheduler, is at least one interval plus its jitter old;
 *  - neither its dealership nor the platform is paused (controls.ts, ops-3). After resume it is due again by the same
 *    rules, so an account gets one sync on the next tick, not one per interval it missed.
 *
 * Restart-safe: the last request time is read from business_operations, never kept in memory, and the timer's first
 * tick comes one tick after start, so a restart creates no burst. Two clouds on one database take turns on each
 * account (systemRequestScheduledInboxSync), so they create no duplicate. A tick asks for at most maxPerTick jobs,
 * taken round-robin over dealerships, longest-waiting account first, so one large dealership cannot crowd out a small
 * one. Nothing is audited per job; a tick that found anything due logs one line of counts.
 */

export interface InboxScheduleOptions {
  /** How long an account waits between two inbox syncs. */
  intervalMs: number;
  /**
   * Up to this much is added to each account's interval, fixed per account, so accounts that start together drift
   * apart. Default: a tenth of the interval, at most 5 minutes.
   */
  jitterMs?: number;
  /** At most this many jobs per tick. Default 20. */
  maxPerTick?: number;
}

export interface InboxScheduleTick {
  /** Accounts that met every rule when the tick read them. */
  due: number;
  scheduled: number;
  /** Due accounts left for a later tick by maxPerTick. */
  limited: number;
  /** Due accounts that no longer met a rule under the lock (another cloud got there first, the account changed). */
  skipped: Partial<Record<ScheduledInboxSkip, number>>;
  failed: number;
  /** The first few failure messages (database errors; no secrets or personal data). */
  errors: string[];
}

export const DEFAULT_MAX_PER_TICK = 20;
/** Never read more candidate accounts than this in one tick (the due ones are then cut to maxPerTick). */
const CANDIDATE_LIMIT = 5000;

export function defaultJitterMs(intervalMs: number): number {
  return Math.min(Math.floor(intervalMs / 10), 5 * 60_000);
}

/** The account's fixed share of the jitter: the same on every tick and after every restart. */
export function accountJitterMs(accountId: string, jitterMs: number): number {
  if (jitterMs <= 0) return 0;
  return Number.parseInt(sha256Hex(accountId).slice(0, 8), 16) % jitterMs;
}

const asTime = (v: unknown): number | null => (v === null || v === undefined ? null : new Date(v as string | Date).getTime());

/** Round-robin over dealerships; inside one, the account that waited longest (or was never synced) first. */
function fairOrder(due: { row: Row; last: number | null }[]): Row[] {
  const byDealership = new Map<string, { row: Row; last: number | null }[]>();
  for (const d of due) {
    const key = String(d.row['dealership_id']);
    const list = byDealership.get(key) ?? [];
    list.push(d);
    byDealership.set(key, list);
  }
  const waited = (d: { last: number | null }) => d.last ?? Number.NEGATIVE_INFINITY;
  const queues = [...byDealership.values()].map((list) =>
    list.sort((a, b) => waited(a) - waited(b) || String(a.row['account_id']).localeCompare(String(b.row['account_id']))),
  );
  // The dealership whose first account waited longest goes first in each round.
  queues.sort((a, b) => waited(a[0]!) - waited(b[0]!) || String(a[0]!.row['dealership_id']).localeCompare(String(b[0]!.row['dealership_id'])));
  const ordered: Row[] = [];
  for (let round = 0; ordered.length < due.length; round++) {
    for (const q of queues) if (q[round]) ordered.push(q[round]!.row);
  }
  return ordered;
}

/** One tick: finds the due accounts and asks for their inbox jobs. Safe to run in several processes at once. */
export async function scheduleInboxSyncs(cloud: Cloud, options: InboxScheduleOptions): Promise<InboxScheduleTick> {
  const jitterMs = options.jitterMs ?? defaultJitterMs(options.intervalMs);
  const maxPerTick = options.maxPerTick ?? DEFAULT_MAX_PER_TICK;
  // Every account row comes with its own box, in its own tenant and dealership; "live" and "last request" are per account.
  const candidates = await cloud.db.query(
    `SELECT a.account_id, a.tenant_id, a.dealership_id, d.last_heartbeat, now() AS db_now,
            (SELECT max(o.created_at) FROM business_operations o
              WHERE o.tenant_id = a.tenant_id AND o.account_id = a.account_id AND o.kind = 'SYNC_INBOX') AS last_requested_at
     FROM accounts a
     JOIN devices d ON d.device_id = a.device_id AND d.tenant_id = a.tenant_id AND d.dealership_id = a.dealership_id
     WHERE a.status = 'READY'
       AND (a.platform = ANY($1::text[])
            OR (a.platform = $5 AND a.account_id = ANY($6::text[])
                AND EXISTS (SELECT 1 FROM pilot_policies pp WHERE pp.account_id = a.account_id AND pp.mode = 'UNATTENDED'
                              AND btrim(coalesce(pp.acceptance_ref, '')) <> '')))
       AND d.status = 'ACTIVE' AND d.last_seen_at > now() - make_interval(secs => $2)
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.account_id = a.account_id AND j.kind = 'SYNC_INBOX' AND j.state = ANY($3::text[]))
       AND NOT ${pausedScopeSql('a')}
     ORDER BY a.account_id
     LIMIT $4`,
    [
      [...OPEN_PLATFORMS],
      ONLINE_WITHIN_SECONDS,
      [...LIVE_INBOX_JOB_STATES],
      CANDIDATE_LIMIT,
      PILOT_PLATFORM,
      cloud.config.pilotUnattended ? [...(await pilotAccountIds(cloud.db))] : [],
    ],
  );
  const due: { row: Row; last: number | null; notRequestedSince: string }[] = [];
  for (const row of candidates) {
    const reports = (row['last_heartbeat'] as { accounts?: unknown } | null)?.accounts;
    const report = Array.isArray(reports) ? reports.find((r) => (r as { account_id?: unknown })?.account_id === row['account_id']) : undefined;
    if (isSessionProblem((report as { session_state?: unknown } | undefined)?.session_state)) continue;
    const now = asTime(row['db_now'])!;
    const wait = options.intervalMs + accountJitterMs(String(row['account_id']), jitterMs);
    const last = asTime(row['last_requested_at']);
    if (last !== null && now - last < wait) continue;
    due.push({ row, last, notRequestedSince: new Date(now - wait).toISOString() });
  }
  const sinceById = new Map(due.map((d) => [String(d.row['account_id']), d.notRequestedSince]));
  const picked = fairOrder(due).slice(0, Math.max(0, maxPerTick));
  const tick: InboxScheduleTick = { due: due.length, scheduled: 0, limited: due.length - picked.length, skipped: {}, failed: 0, errors: [] };
  for (const row of picked) {
    const accountId = String(row['account_id']);
    try {
      const principal = await withSystemPilot(cloud, inboxSchedulerPrincipal(String(row['tenant_id']), String(row['dealership_id'])));
      const result = await cloud.db.tx((tx) =>
        systemRequestScheduledInboxSync(tx, principal, {
          accountId,
          notRequestedSince: sinceById.get(accountId)!,
          onlineWithinSeconds: ONLINE_WITHIN_SECONDS,
        }),
      );
      if ('skipped' in result) tick.skipped[result.skipped] = (tick.skipped[result.skipped] ?? 0) + 1;
      else if (result.created) tick.scheduled++;
      else tick.skipped.LIVE_JOB = (tick.skipped.LIVE_JOB ?? 0) + 1; // the operation that follows the last one existed
    } catch (err) {
      tick.failed++;
      if (tick.errors.length < 3) tick.errors.push(String(err));
    }
  }
  return tick;
}

export interface InboxScheduler {
  /** One tick after those already running. Null once closed. */
  runOnce(): Promise<InboxScheduleTick | null>;
  /** Stops the timer and waits for the tick in progress; later calls schedule nothing. */
  close(): Promise<void>;
}

/** Starts the scheduler. tickMs (default 60 s, at most the interval) is how often it looks; 0 runs no timer. */
export function startInboxScheduler(options: InboxScheduleOptions & { cloud: Cloud; tickMs?: number; logger?: Logger }): InboxScheduler {
  const { cloud } = options;
  const logger = options.logger ?? silentLogger;
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let pending = false;

  const scheduler: InboxScheduler = {
    runOnce() {
      const next = chain.then(async () => {
        if (closed) return null;
        const tick = await scheduleInboxSyncs(cloud, options);
        if (tick.due > 0 || tick.failed > 0) logger.log(tick.failed > 0 ? 'warn' : 'info', 'inbox schedule tick', { ...tick });
        return tick;
      });
      chain = next.catch(() => undefined);
      return next;
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await chain;
    },
  };

  const tickMs = Math.min(options.tickMs ?? 60_000, options.intervalMs);
  if (tickMs > 0) {
    timer = setInterval(() => {
      // A slow tick is not queued up behind itself.
      if (pending || closed) return;
      pending = true;
      scheduler
        .runOnce()
        .catch((err) => logger.log('error', 'inbox schedule tick failed', { error: String(err) }))
        .finally(() => {
          pending = false;
        });
    }, tickMs);
    timer.unref();
  }
  return scheduler;
}
