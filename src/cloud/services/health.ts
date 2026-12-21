import { modelSpendToday } from '../assistant/runtime/spend.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { ONLINE_WITHIN_SECONDS } from '../dashboard/devices-page.js';
import { DONT_SEND_LABEL } from '../dashboard/words.js';
import type { Row } from '../db/db.js';
import { getGhlStatus, type GhlStatus } from '../ghl/index.js';
import { isSourceStale } from '../inventory/sync/freshness.js';
import { inboxReadSignals } from './inbox-health.js';
import { OPEN_PLATFORMS } from './jobs.js';
import { PILOT_PLATFORM } from './pilot-gate.js';
import {
  localTime,
  pilotAccountIds,
  policyWindows,
  POLICY_KINDS,
  unattendedHeldSql,
  unattendedRefusal,
  USAGE_NOT_SENT_SQL,
  type PolicyKind,
} from './pilot-policy.js';
import { RESUMABLE_BOOKING_FAILURES } from './reply-drafts.js';
import { iso } from './util.js';

/*
 * Health rollup (obs-1): one read-only report per dealership of what needs a person, worst first. No table of its
 * own: every signal is derived on each call from the existing tables, the audit log (WORKER_RESTARTED, written by
 * recordHeartbeat when a box's uptime goes backwards) and getGhlStatus. Nothing here changes state, sends anything or
 * retries anything; a signal only says what to look at and links to the page that shows it (M10: no automatic action
 * on a broken session).
 *
 * Columns are chosen by name. Never read: job payloads and results (except an inbox read's result.code when it is a
 * code, #502, inbox-health.ts), raw heartbeats beyond the account states, source
 * config, tokens, buyer data. Reasons are short plain text built here from codes and counts; the few values copied
 * from rows (failure codes, a pause reason, a GHL attention summary) are cut short and escaped by whoever renders them.
 */

export type HealthSeverity = 'critical' | 'warning' | 'ok';

export interface HealthThresholds {
  /** A box whose last heartbeat is older than this is offline. Default: the devices page's online threshold. */
  deviceOfflineSeconds: number;
  /** Worker restarts are counted over this window. */
  restartWindowSeconds: number;
  /** This many restarts in the window is a crash loop (critical); fewer is a warning. */
  crashLoopRestarts: number;
  /** A READY account with no verified inbox sync or session check for longer than this. */
  sessionCheckMaxAgeSeconds: number;
  /** A listing job QUEUED (not yet handed to the box) for longer than this. */
  listingQueuedMaxSeconds: number;
  /** A listing job CLAIMED by the box but not started for longer than this. */
  listingClaimedMaxSeconds: number;
  /** Failed listing jobs, rejected GHL operations and failed bookings are reported for this long. */
  failureWindowSeconds: number;
  /** #502: this many finished inbox reads in a row all failed or unknown is INBOX_READS_FAILING (critical). */
  inboxFailedReadsInARow: number;
  /** #502: an account whose inbox should be read with no verified read for longer than this is INBOX_NOT_READ (critical). */
  inboxReadMaxAgeSeconds: number;
}

export const DEFAULT_HEALTH_THRESHOLDS: Readonly<HealthThresholds> = Object.freeze({
  deviceOfflineSeconds: ONLINE_WITHIN_SECONDS,
  restartWindowSeconds: 3600,
  crashLoopRestarts: 3,
  sessionCheckMaxAgeSeconds: 12 * 3600,
  listingQueuedMaxSeconds: 2 * 3600,
  listingClaimedMaxSeconds: 30 * 60,
  failureWindowSeconds: 24 * 3600,
  inboxFailedReadsInARow: 3,
  inboxReadMaxAgeSeconds: 45 * 60,
});

export interface HealthSignal {
  severity: Exclude<HealthSeverity, 'ok'>;
  code: string;
  reason: string;
  /** When the problem started, as far as the data shows. */
  since: string | null;
  /** The last time the same thing was seen working, when known. */
  last_ok_at: string | null;
  device_id: string | null;
  account_id: string | null;
  source_id: string | null;
  job_id: string | null;
  operation_id: string | null;
  /** Dashboard page that shows the problem. */
  link: string;
}

export interface DealershipHealth {
  tenant_id: string;
  dealership_id: string;
  name: string;
  severity: HealthSeverity;
  signals: HealthSignal[];
  /** Last successful work of each kind. */
  last: { inbox_sync_at: string | null; inventory_run_at: string | null; listing_job_at: string | null; ghl_verification_at: string | null };
}

export interface HealthReport {
  generated_at: string;
  thresholds: HealthThresholds;
  dealerships: DealershipHealth[];
}

const LISTING_KINDS = ['CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING'];
const SESSION_CHECK_KINDS = ['SYNC_INBOX', 'CHECK_SESSION'];
const RANK: Record<HealthSeverity, number> = { critical: 0, warning: 1, ok: 2 };

/** Overrides that are finite positive numbers replace the default; anything else is ignored. */
export function healthThresholds(overrides: Partial<Record<keyof HealthThresholds, unknown>> = {}): HealthThresholds {
  const out: HealthThresholds = { ...DEFAULT_HEALTH_THRESHOLDS };
  for (const key of Object.keys(out) as (keyof HealthThresholds)[]) {
    const value = overrides[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) out[key] = key === 'crashLoopRestarts' || key === 'inboxFailedReadsInARow' ? Math.ceil(value) : value;
  }
  return out;
}

const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));
const short = (v: unknown, max = 120): string => {
  const text = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const minutes = (seconds: number): string => (seconds >= 7200 ? `${Math.round(seconds / 3600)} h` : `${Math.round(seconds / 60)} min`);
const str = (v: unknown, max = 64): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
const enc = encodeURIComponent;

function groupBy(rows: Row[], key = 'dealership_id'): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const r of rows) {
    const k = r[key] as string;
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

function signal(fields: Partial<HealthSignal> & Pick<HealthSignal, 'severity' | 'code' | 'reason' | 'link'>): HealthSignal {
  return {
    severity: fields.severity,
    code: fields.code,
    reason: fields.reason,
    since: fields.since ?? null,
    last_ok_at: fields.last_ok_at ?? null,
    device_id: fields.device_id ?? null,
    account_id: fields.account_id ?? null,
    source_id: fields.source_id ?? null,
    job_id: fields.job_id ?? null,
    operation_id: fields.operation_id ?? null,
    link: fields.link,
  };
}

/** The health of every dealership the staff member may see (the platform admin sees all), worst first. */
export async function healthReport(
  cloud: Cloud,
  staff: StaffPrincipal,
  opts: { thresholds?: Partial<HealthThresholds>; /** The clock the pilot limits are counted with (tests inject one). */ now?: Date } = {},
): Promise<HealthReport> {
  const db = cloud.db;
  const th = healthThresholds(opts.thresholds);
  const tenant = staff.role === 'platform_admin' ? null : staff.tenantId;
  const scope = '($1::text IS NULL OR tenant_id = $1)';

  const clock = await db.one('SELECT now() AS now');
  const now = new Date(iso(clock!['now']));
  const dealerships = await db.query(`SELECT dealership_id, tenant_id, name, timezone FROM dealerships WHERE ${scope} ORDER BY name, dealership_id`, [tenant]);

  const devices = groupBy(
    await db.query(
      `SELECT device_id, dealership_id, name, last_seen_at, paired_at, last_heartbeat -> 'accounts' AS hb_accounts,
              floor(extract(epoch FROM (now() - coalesce(last_seen_at, paired_at))))::int AS quiet_seconds
       FROM devices WHERE status = 'ACTIVE' AND ${scope} ORDER BY paired_at, device_id`,
      [tenant],
    ),
  );
  const restarts = new Map(
    (
      await db.query(
        `SELECT target, count(*)::int AS n, min(at) AS first_at, max(at) AS last_at FROM audit_events
         WHERE action = 'WORKER_RESTARTED' AND at > now() - make_interval(secs => $2) AND ${scope} GROUP BY target`,
        [tenant, th.restartWindowSeconds],
      )
    ).map((r) => [r['target'] as string, r]),
  );
  const accounts = groupBy(
    await db.query(
      `SELECT account_id, dealership_id, device_id, display_name, platform, status, status_reason, updated_at,
              floor(extract(epoch FROM (now() - created_at)))::int AS age_seconds
       FROM accounts WHERE status <> 'DISABLED' AND ${scope} ORDER BY created_at, account_id`,
      [tenant],
    ),
  );
  const lastCheck = new Map(
    (
      await db.query(
        `SELECT DISTINCT ON (account_id) account_id, job_id, kind, coalesce(finished_at, updated_at) AS at,
                floor(extract(epoch FROM (now() - coalesce(finished_at, updated_at))))::int AS age_seconds
         FROM jobs WHERE state = 'VERIFIED' AND kind = ANY($2::text[]) AND ${scope}
         ORDER BY account_id, coalesce(finished_at, updated_at) DESC, job_id`,
        [tenant, SESSION_CHECK_KINDS],
      )
    ).map((r) => [r['account_id'] as string, r]),
  );
  const lastInbox = new Map(
    (
      await db.query(
        `SELECT dealership_id, max(coalesce(finished_at, updated_at)) AS at FROM jobs
         WHERE state = 'VERIFIED' AND kind = 'SYNC_INBOX' AND ${scope} GROUP BY dealership_id`,
        [tenant],
      )
    ).map((r) => [r['dealership_id'] as string, r['at']]),
  );

  const sources = groupBy(
    await db.query(
      `SELECT source_id, dealership_id, name, refresh_interval_minutes, last_success_at, last_error_code, sync_rules
       FROM inventory_sources WHERE status = 'ACTIVE' AND ${scope} ORDER BY created_at, source_id`,
      [tenant],
    ),
  );
  const lastRun = new Map(
    (
      await db.query(
        `SELECT DISTINCT ON (source_id) source_id, run_id, state, error_code, finished_at FROM inventory_sync_runs
         WHERE state <> 'RUNNING' AND ${scope} ORDER BY source_id, finished_at DESC, started_at DESC, run_id DESC`,
        [tenant],
      )
    ).map((r) => [r['source_id'] as string, r]),
  );
  const lastGoodRun = new Map(
    (
      await db.query(`SELECT dealership_id, max(finished_at) AS at FROM inventory_sync_runs WHERE state = 'SUCCEEDED' AND ${scope} GROUP BY dealership_id`, [tenant])
    ).map((r) => [r['dealership_id'] as string, r['at']]),
  );

  const stuck = groupBy(
    await db.query(
      `SELECT job_id, dealership_id, account_id, device_id, operation_id, kind, state,
              CASE WHEN state = 'QUEUED' THEN created_at ELSE updated_at END AS since
       FROM jobs
       WHERE kind = ANY($2::text[]) AND ${scope}
         AND ((state = 'QUEUED' AND created_at < now() - make_interval(secs => $3))
           OR (state = 'CLAIMED' AND updated_at < now() - make_interval(secs => $4)))
       ORDER BY since, job_id`,
      [tenant, LISTING_KINDS, th.listingQueuedMaxSeconds, th.listingClaimedMaxSeconds],
    ),
  );
  // A failure stops counting once a later job for the same listing target was verified.
  const failed = groupBy(
    await db.query(
      `SELECT j.job_id, j.dealership_id, j.account_id, j.device_id, j.operation_id, j.kind, j.failure_reason,
              coalesce(j.finished_at, j.updated_at) AS at
       FROM jobs j
       WHERE j.kind = ANY($2::text[]) AND j.state = 'FAILED' AND ($1::text IS NULL OR j.tenant_id = $1)
         AND NOT EXISTS (SELECT 1 FROM accounts r WHERE r.account_id = j.account_id AND r.removed_at IS NOT NULL)
         AND coalesce(j.finished_at, j.updated_at) > now() - make_interval(secs => $3)
         AND NOT EXISTS (SELECT 1 FROM jobs v WHERE v.account_id = j.account_id AND v.target_key = j.target_key
                           AND v.state = 'VERIFIED' AND v.created_at > j.created_at)
       ORDER BY at DESC, j.job_id`,
      [tenant, LISTING_KINDS, th.failureWindowSeconds],
    ),
  );
  const unknown = groupBy(
    await db.query(
      `SELECT job_id, dealership_id, account_id, device_id, operation_id, kind, updated_at FROM jobs
       WHERE state = 'UNKNOWN' AND ${scope} AND NOT EXISTS (SELECT 1 FROM accounts r WHERE r.account_id = jobs.account_id AND r.removed_at IS NOT NULL) ORDER BY updated_at, job_id`,
      [tenant],
    ),
  );
  const lastListing = new Map(
    (
      await db.query(
        `SELECT dealership_id, max(coalesce(finished_at, updated_at)) AS at FROM jobs
         WHERE state = 'VERIFIED' AND kind = ANY($2::text[]) AND ${scope} GROUP BY dealership_id`,
        [tenant, LISTING_KINDS],
      )
    ).map((r) => [r['dealership_id'] as string, r['at']]),
  );

  const pauses = await db.query(
    `SELECT scope, dealership_id, reason, paused_at FROM work_controls
     WHERE resumed_at IS NULL AND (scope = 'PLATFORM' OR ($1::text IS NULL OR tenant_id = $1))`,
    [tenant],
  );
  const platformPause = pauses.find((p) => p['scope'] === 'PLATFORM');
  const dealershipPause = new Map(pauses.filter((p) => p['scope'] === 'DEALERSHIP').map((p) => [p['dealership_id'] as string, p]));

  const links = new Map(
    (
      await db.query(`SELECT link_id, dealership_id, verified_at FROM ghl_location_links WHERE state <> 'DISABLED' AND ${scope}`, [tenant])
    ).map((r) => [r['dealership_id'] as string, r]),
  );

  const pilot = await loadPilotFacts(cloud, tenant, th, opts.now ?? now);
  const replyBooking = await replyBookingSignals(cloud, tenant, th);
  // #502: account-level messaging health, kept apart from SESSION_CHECK_OVERDUE, posting health and readiness.
  const inboxReads = await inboxReadSignals(db, tenant, th);

  const out: DealershipHealth[] = [];
  for (const d of dealerships) {
    const dealershipId = d['dealership_id'] as string;
    const signals: HealthSignal[] = [];
    const sessionSeen = new Map<string, { session: string | null; browser: string | null; at: unknown; deviceId: string }>();

    // ---- boxes and workers ----
    for (const dev of devices.get(dealershipId) ?? []) {
      const deviceId = dev['device_id'] as string;
      const name = short(dev['name'], 60);
      const quiet = Number(dev['quiet_seconds']);
      if (quiet > th.deviceOfflineSeconds) {
        signals.push(
          signal({
            severity: 'critical',
            code: 'DEVICE_OFFLINE',
            reason: dev['last_seen_at']
              ? `Box ${name} sent no heartbeat for ${minutes(quiet)} (limit ${minutes(th.deviceOfflineSeconds)}).`
              : `Box ${name} has not sent a heartbeat since it was paired.`,
            since: isoOrNull(dev['last_seen_at'] ?? dev['paired_at']),
            last_ok_at: isoOrNull(dev['last_seen_at']),
            device_id: deviceId,
            link: '/admin/devices',
          }),
        );
      }
      const r = restarts.get(deviceId);
      const n = Number(r?.['n'] ?? 0);
      if (n >= th.crashLoopRestarts) {
        signals.push(
          signal({
            severity: 'critical',
            code: 'WORKER_CRASH_LOOP',
            reason: `The worker on box ${name} restarted ${n} times in the last ${minutes(th.restartWindowSeconds)}.`,
            since: isoOrNull(r!['first_at']),
            device_id: deviceId,
            link: '/admin/devices',
          }),
        );
      } else if (n > 0) {
        signals.push(
          signal({
            severity: 'warning',
            code: 'WORKER_RESTARTED',
            reason: `The worker on box ${name} restarted ${plural(n, 'time')} in the last ${minutes(th.restartWindowSeconds)}.`,
            since: isoOrNull(r!['last_at']),
            device_id: deviceId,
            link: '/admin/devices',
          }),
        );
      }
      const reported = Array.isArray(dev['hb_accounts']) ? (dev['hb_accounts'] as Record<string, unknown>[]) : [];
      for (const a of reported) {
        const id = str(a?.['account_id']);
        if (id) sessionSeen.set(id, { session: str(a['session_state'], 40), browser: str(a['browser'], 40), at: dev['last_seen_at'], deviceId });
      }
    }

    // ---- accounts ----
    for (const a of accounts.get(dealershipId) ?? []) {
      const accountId = a['account_id'] as string;
      const deviceId = a['device_id'] as string;
      const name = short(a['display_name'], 60);
      const seen = sessionSeen.get(accountId);
      const check = lastCheck.get(accountId);
      const lastOk = isoOrNull(check?.['at']);
      if (a['status'] === 'NEEDS_ATTENTION') {
        signals.push(
          signal({
            severity: 'critical',
            code: 'ACCOUNT_NEEDS_ATTENTION',
            reason: `${name} is paused until the salesperson looks at it${a['status_reason'] ? ` (${short(a['status_reason'], 60)})` : ''}.`,
            since: isoOrNull(a['updated_at']),
            last_ok_at: lastOk,
            device_id: deviceId,
            account_id: accountId,
            link: '/admin/accounts',
          }),
        );
      }
      if (seen?.session === 'LOGGED_OUT' || seen?.session === 'WRONG_ACCOUNT') {
        signals.push(
          signal({
            severity: 'critical',
            code: 'ACCOUNT_SIGNED_OUT',
            reason:
              seen.session === 'LOGGED_OUT'
                ? `${name} is signed out on its box. The salesperson has to sign in again.`
                : `${name}'s box is signed in to a different account. The salesperson has to fix it.`,
            since: isoOrNull(seen.at),
            last_ok_at: lastOk,
            device_id: seen.deviceId,
            account_id: accountId,
            link: '/admin/accounts',
          }),
        );
      } else if (seen?.session === 'CHALLENGED') {
        signals.push(
          signal({
            severity: 'critical',
            code: 'ACCOUNT_CHALLENGED',
            reason: `${name} hit a security check. The salesperson has to answer it; nothing is done automatically.`,
            since: isoOrNull(seen.at),
            last_ok_at: lastOk,
            device_id: seen.deviceId,
            account_id: accountId,
            link: '/admin/accounts',
          }),
        );
      }
      if (seen?.browser === 'CRASHED') {
        signals.push(
          signal({
            severity: 'critical',
            code: 'BROWSER_CRASHED',
            reason: `The browser for ${name} crashed, as the last heartbeat reports.`,
            since: isoOrNull(seen.at),
            device_id: seen.deviceId,
            account_id: accountId,
            link: '/admin/accounts',
          }),
        );
      }
      // pil-4e: a listed Facebook pilot account gets the same session-age signal as a testmarket account.
      const isPilot = pilot !== null && a['platform'] === PILOT_PLATFORM && pilot.ids.includes(accountId);
      if (a['status'] === 'READY' && (OPEN_PLATFORMS.has(a['platform'] as string) || isPilot)) {
        const age = check ? Number(check['age_seconds']) : Number(a['age_seconds']);
        if (age > th.sessionCheckMaxAgeSeconds) {
          signals.push(
            signal({
              severity: 'warning',
              code: 'SESSION_CHECK_OVERDUE',
              reason: check
                ? `${name} had no verified inbox sync or session check for ${minutes(age)} (limit ${minutes(th.sessionCheckMaxAgeSeconds)}).`
                : `${name} has never had a verified inbox sync or session check.`,
              since: lastOk,
              last_ok_at: lastOk,
              device_id: deviceId,
              account_id: accountId,
              job_id: (check?.['job_id'] as string | undefined) ?? null,
              link: '/admin/accounts',
            }),
          );
        }
      }
      if (pilot) signals.push(...pilotAccountSignals(pilot, a, name, isPilot, String(d['timezone']), th));
    }
    signals.push(...(inboxReads.get(dealershipId) ?? []));

    // ---- inventory sources ----
    for (const s of sources.get(dealershipId) ?? []) {
      const sourceId = s['source_id'] as string;
      const name = short(s['name'], 60);
      const run = lastRun.get(sourceId);
      const link = `/admin/inventory/sources/${enc(sourceId)}`;
      const code = s['last_error_code'] ?? (run?.['state'] === 'FAILED' ? (run['error_code'] ?? 'FAILED') : null);
      if (code !== null) {
        signals.push(
          signal({
            severity: 'critical',
            code: 'SOURCE_FAILED',
            reason: `Inventory source ${name} failed: ${short(code, 60)}.`,
            since: isoOrNull(run?.['finished_at']),
            last_ok_at: isoOrNull(s['last_success_at']),
            source_id: sourceId,
            link,
          }),
        );
      } else if (isSourceStale(s, now)) {
        signals.push(
          signal({
            severity: 'warning',
            code: 'SOURCE_STALE',
            reason: s['last_success_at'] ? `Inventory source ${name} has not synced for too long.` : `Inventory source ${name} has never synced.`,
            since: isoOrNull(s['last_success_at']),
            last_ok_at: isoOrNull(s['last_success_at']),
            source_id: sourceId,
            link,
          }),
        );
      }
    }

    // ---- listing and other jobs ----
    const lastListingAt = isoOrNull(lastListing.get(dealershipId));
    for (const state of ['QUEUED', 'CLAIMED']) {
      const jobs = (stuck.get(dealershipId) ?? []).filter((j) => j['state'] === state);
      if (jobs.length === 0) continue;
      const oldest = jobs[0]!;
      signals.push(
        signal({
          severity: 'warning',
          code: 'LISTING_JOB_STUCK',
          reason:
            state === 'QUEUED'
              ? `${plural(jobs.length, 'listing job')} waiting for the box for more than ${minutes(th.listingQueuedMaxSeconds)}.`
              : `${plural(jobs.length, 'listing job')} claimed by the box but not started for more than ${minutes(th.listingClaimedMaxSeconds)}.`,
          since: isoOrNull(oldest['since']),
          last_ok_at: lastListingAt,
          device_id: oldest['device_id'],
          account_id: oldest['account_id'],
          job_id: oldest['job_id'],
          operation_id: oldest['operation_id'],
          link: `/admin/jobs/${enc(oldest['job_id'])}`,
        }),
      );
    }
    const fails = failed.get(dealershipId) ?? [];
    if (fails.length > 0) {
      const latest = fails[0]!;
      signals.push(
        signal({
          severity: 'warning',
          code: 'LISTING_JOB_FAILED',
          reason: `${plural(fails.length, 'listing job')} failed in the last ${minutes(th.failureWindowSeconds)}. Latest: ${short(latest['kind'], 40)}, ${short(latest['failure_reason'], 80) || 'no reason given'}.`,
          since: isoOrNull(fails[fails.length - 1]!['at']),
          last_ok_at: lastListingAt,
          device_id: latest['device_id'],
          account_id: latest['account_id'],
          job_id: latest['job_id'],
          operation_id: latest['operation_id'],
          link: `/admin/jobs/${enc(latest['job_id'])}`,
        }),
      );
    }
    const unknownJobs = unknown.get(dealershipId) ?? [];
    if (unknownJobs.length > 0) {
      const oldest = unknownJobs[0]!;
      signals.push(
        signal({
          // D94: the unknown watch finds out by itself; when it cannot, its card asks staff.
          severity: 'warning',
          code: 'JOB_UNKNOWN',
          reason: `Meta Lister is checking what happened to ${plural(unknownJobs.length, 'job')}.`,
          since: isoOrNull(oldest['updated_at']),
          device_id: oldest['device_id'],
          account_id: oldest['account_id'],
          job_id: oldest['job_id'],
          operation_id: oldest['operation_id'],
          link: '/admin/exceptions',
        }),
      );
    }

    // ---- pauses (ops-3) ----
    const paused = dealershipPause.get(dealershipId);
    if (paused) {
      signals.push(
        signal({
          severity: 'warning',
          code: 'DEALERSHIP_PAUSED',
          reason: `Work for this dealership is paused${paused['reason'] ? `: ${short(paused['reason'], 120)}` : ''}.`,
          since: isoOrNull(paused['paused_at']),
          link: '/admin/dealerships',
        }),
      );
    }
    if (platformPause) {
      signals.push(
        signal({
          severity: 'warning',
          code: 'PLATFORM_PAUSED',
          reason: `All work on the platform is paused${platformPause['reason'] ? `: ${short(platformPause['reason'], 120)}` : ''}.`,
          since: isoOrNull(platformPause['paused_at']),
          link: '/admin/dealerships',
        }),
      );
    }

    // ---- GHL (read through getGhlStatus; nothing is checked or sent from here) ----
    const ghlLink = links.get(dealershipId);
    if (ghlLink) signals.push(...(await ghlSignals(cloud, staff, dealershipId, ghlLink, th)));
    signals.push(...(replyBooking.get(dealershipId) ?? []));

    signals.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
    out.push({
      tenant_id: d['tenant_id'],
      dealership_id: dealershipId,
      name: d['name'],
      severity: signals[0]?.severity ?? 'ok',
      signals,
      last: {
        inbox_sync_at: isoOrNull(lastInbox.get(dealershipId)),
        inventory_run_at: isoOrNull(lastGoodRun.get(dealershipId)),
        listing_job_at: lastListingAt,
        ghl_verification_at: isoOrNull(ghlLink?.['verified_at']),
      },
    });
  }

  out.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.name.localeCompare(b.name) || a.dealership_id.localeCompare(b.dealership_id));
  return { generated_at: iso(clock!['now']), thresholds: th, dealerships: out };
}

async function ghlSignals(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, ghlLink: Row, th: HealthThresholds): Promise<HealthSignal[]> {
  const link = `/admin/ghl/${enc(dealershipId)}`;
  const lastOk = isoOrNull(ghlLink['verified_at']);
  let status: GhlStatus;
  try {
    status = await getGhlStatus(cloud, staff, dealershipId);
  } catch {
    return [signal({ severity: 'warning', code: 'GHL_STATUS_UNREADABLE', reason: 'The GHL status could not be read. Open the GHL page.', last_ok_at: lastOk, link })];
  }
  const out: HealthSignal[] = [];
  const linkId = ghlLink['link_id'] as string;
  const db = cloud.db;
  if ((status.connection?.authErrors ?? 0) > 0) {
    out.push(signal({ severity: 'critical', code: 'GHL_AUTH', reason: 'The GHL token is invalid or needs to be replaced.', last_ok_at: lastOk, link }));
  }
  // The oldest operation in each state that needs a person, for its id and time. REJECTED only within the window.
  const ops = await db.query(
    `SELECT DISTINCT ON (state) state, ghl_op_id, updated_at, count(*) OVER (PARTITION BY state)::int AS n FROM ghl_operations
     WHERE link_id = $1 AND (state IN ('UNKNOWN', 'DIVERGED')
                             OR (state = 'REJECTED' AND coalesce(finished_at, updated_at) > now() - make_interval(secs => $2)))
     ORDER BY state, updated_at, ghl_op_id`,
    [linkId, th.failureWindowSeconds],
  );
  const op = new Map(ops.map((r) => [r['state'] as string, r]));
  const opSignal = (state: string, count: number, severity: HealthSignal['severity'], code: string, what: string) => {
    if (count <= 0) return;
    const row = op.get(state);
    out.push(signal({ severity, code, reason: `${plural(count, 'GHL operation')} ${what}`, since: isoOrNull(row?.['updated_at']), last_ok_at: lastOk, operation_id: row?.['ghl_op_id'] ?? null, link }));
  };
  opSignal('UNKNOWN', status.operations.unknown, 'critical', 'GHL_OPS_UNKNOWN', 'with no known outcome. They are checked by reading GHL, never sent again.');
  opSignal('DIVERGED', status.operations.diverged, 'critical', 'GHL_OPS_DIVERGED', 'where GHL differs from what we sent.');
  opSignal('REJECTED', Number(op.get('REJECTED')?.['n'] ?? 0), 'warning', 'GHL_OPS_REJECTED', `rejected by GHL in the last ${minutes(th.failureWindowSeconds)}.`);

  const unknownBookings = Number(status.operations.bookings['UNKNOWN'] ?? 0);
  if (unknownBookings > 0) {
    out.push(signal({ severity: 'critical', code: 'GHL_BOOKING_UNKNOWN', reason: `${plural(unknownBookings, 'booking')} with no known outcome in GHL.`, last_ok_at: lastOk, link }));
  }
  const failedBookings = await db.query(
    `SELECT appointment_id, failure_code, updated_at FROM ghl_appointments
     WHERE link_id = $1 AND state = 'FAILED' AND updated_at > now() - make_interval(secs => $2) ORDER BY updated_at DESC, appointment_id`,
    [linkId, th.failureWindowSeconds],
  );
  if (failedBookings.length > 0) {
    const latest = failedBookings[0]!;
    out.push(
      signal({
        severity: 'warning',
        code: 'GHL_BOOKING_FAILED',
        reason: `${plural(failedBookings.length, 'booking')} failed or could not be verified in the last ${minutes(th.failureWindowSeconds)}. Latest: ${short(latest['failure_code'], 60) || 'no reason given'}.`,
        since: isoOrNull(failedBookings[failedBookings.length - 1]!['updated_at']),
        last_ok_at: lastOk,
        link,
      }),
    );
  }
  const verification = status.connection?.lastVerification ?? null;
  const connection = str(verification?.['connection']);
  if (connection && connection !== 'OK') {
    out.push(
      signal({
        severity: 'warning',
        code: 'GHL_VERIFY_FAILED',
        reason: `The last GHL connection check did not pass: ${connection}.`,
        since: isoOrNull(str(verification?.['checked_at'])),
        last_ok_at: lastOk,
        link,
      }),
    );
  }
  for (const item of status.attention) {
    if (item.reason === 'GHL_AUTH_REQUIRED') continue; // counted in GHL_AUTH
    out.push(
      signal({
        severity: item.severity === 'critical' ? 'critical' : 'warning',
        code: 'GHL_ATTENTION',
        reason: `${short(item.reason, 64)}: ${short(item.summary, 160)}`,
        since: isoOrNull(item.openedAt),
        last_ok_at: lastOk,
        link,
      }),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Book and send (#482, D98). Read only: one REPLY_BOOKING signal per dealership, none when there is nothing to show.

/** A Book and send left booking, booked (reply not sent) or still being checked for longer than this needs a person. */
const REPLY_BOOKING_STUCK_SECONDS = 10 * 60;

/**
 * Per dealership: proposals not booked for good (BOOKING_FAILED, a final reason) in the failure window, a warning; and
 * drafts left in BOOKING, BOOKED or an unresolved BOOKING_FAILED for over 10 minutes, critical (a visit may be booked
 * with no reply to the buyer). Reads reply_drafts ids, states and times only; never the text, the slot or the buyer.
 */
async function replyBookingSignals(cloud: Cloud, tenant: string | null, th: HealthThresholds): Promise<Map<string, HealthSignal[]>> {
  const rows = await cloud.db.query(
    `SELECT r.dealership_id, r.account_id, r.updated_at,
            (r.state = 'BOOKING_FAILED' AND coalesce(r.reason_code, '') <> ALL($2::text[])) AS final
     FROM reply_drafts r
     WHERE ($1::text IS NULL OR r.tenant_id = $1)
       AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = r.account_id AND a.removed_at IS NOT NULL)
       AND ((r.state = 'BOOKING_FAILED' AND coalesce(r.reason_code, '') <> ALL($2::text[]) AND r.updated_at > now() - make_interval(secs => $3))
         OR ((r.state IN ('BOOKING', 'BOOKED') OR (r.state = 'BOOKING_FAILED' AND coalesce(r.reason_code, '') = ANY($2::text[])))
             AND r.updated_at < now() - make_interval(secs => $4)))
     ORDER BY r.updated_at, r.draft_id`,
    [tenant, [...RESUMABLE_BOOKING_FAILURES], th.failureWindowSeconds, REPLY_BOOKING_STUCK_SECONDS],
  );
  const out = new Map<string, HealthSignal[]>();
  for (const [dealershipId, list] of groupBy(rows)) {
    const failed = list.filter((r) => r['final'] === true);
    const stuck = list.filter((r) => r['final'] !== true);
    const first = (stuck[0] ?? failed[0])!;
    const reason = [
      stuck.length > 0
        ? `${plural(stuck.length, 'reply', 'replies')} with Book and send ${stuck.length === 1 ? 'has' : 'have'} not finished for over ${minutes(REPLY_BOOKING_STUCK_SECONDS)}: a visit may be booked with no reply to the buyer yet. Open it on the Replies page and press Check again or Send the reply; it never books twice.`
        : '',
      failed.length > 0
        ? `${plural(failed.length, 'visit')} ${failed.length === 1 ? 'was' : 'were'} not booked in the last ${minutes(th.failureWindowSeconds)}, so nothing was sent to ${failed.length === 1 ? 'that buyer' : 'those buyers'}. The Replies page says why.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');
    out.set(dealershipId, [
      signal({
        severity: stuck.length > 0 ? 'critical' : 'warning',
        code: 'REPLY_BOOKING',
        reason,
        since: isoOrNull(first['updated_at']),
        account_id: first['account_id'],
        link: '/admin/replies',
      }),
    ]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Facebook pilot accounts (pil-4e). Read only, like the rest: nothing here pauses, retries or changes an account; the
// stops stay where pil-4c and M10 put them. With no Facebook posting switch on (D47, facebook-posting.ts) nothing more
// is read and nothing is added, so the report is the same as before. Never read: acceptance_ref (only whether
// it is set), job payloads and results, reply text.

const PILOT_FAILURE_KINDS = [...LISTING_KINDS, 'SEND_REPLY'];
/** A failure reason is copied into a pilot signal only when it is a code; free text could hold a reply or a token. */
const CODE = /^[A-Z0-9_]{1,64}$/;

interface PilotFacts {
  ids: readonly string[];
  unattended: boolean;
  now: Date;
  policies: Map<string, Row>;
  usage: Map<string, Row[]>;
  failed: Map<string, Row[]>;
  held: Map<string, Row[]>;
  notListed: Map<string, Row[]>;
  unassigned: Map<string, Row>;
  /** The planner assigns a vehicle with no ACTIVE assignment in its dealership by itself (pil-4f: both settings on). */
  autoAssign: boolean;
  /**
   * #503: what the unattended policy refuses a new listing of the account now (unattendedRefusal, read only), for the
   * accounts with held vehicles the planner would assign by itself. Absent: it would let one through.
   */
  createRefusals: Map<string, string>;
}

async function loadPilotFacts(cloud: Cloud, tenant: string | null, th: HealthThresholds, now: Date): Promise<PilotFacts | null> {
  const ids = await pilotAccountIds(cloud.db);
  if (ids.length === 0) return null;
  const db = cloud.db;
  const scope = '($1::text IS NULL OR j.tenant_id = $1)';
  const policies = new Map(
    (
      await db.query(
        `SELECT account_id, mode, allowed_kinds, daily_ramp, replies_per_hour, activated_at,
                active_windows, active_from_minute, active_to_minute,
                btrim(coalesce(acceptance_ref, '')) <> '' AS has_acceptance
         FROM pilot_policies WHERE account_id = ANY($1::text[])`,
        [ids],
      )
    ).map((r) => [r['account_id'] as string, r]),
  );
  // Usage of the last 49 hours up to the clock, sorted into local days below (as admitUnattendedWork counts it).
  const usage = groupBy(
    await db.query(`SELECT pu.account_id, pu.kind, pu.used_at FROM pilot_usage pu WHERE pu.account_id = ANY($1::text[]) AND pu.used_at > $2::timestamptz AND pu.used_at <= $3::timestamptz AND NOT ${USAGE_NOT_SENT_SQL}`, [
      ids,
      new Date(now.getTime() - 49 * 3_600_000).toISOString(),
      now.toISOString(),
    ]),
    'account_id',
  );
  // The same window and the same "a later verified job settled it" rule as LISTING_JOB_FAILED, per account, replies too.
  const failed = groupBy(
    await db.query(
      `SELECT j.job_id, j.account_id, j.device_id, j.operation_id, j.kind, j.failure_reason, coalesce(j.finished_at, j.updated_at) AS at
       FROM jobs j
       WHERE j.kind = ANY($2::text[]) AND j.state = 'FAILED' AND j.account_id = ANY($3::text[]) AND ${scope}
         AND coalesce(j.finished_at, j.updated_at) > now() - make_interval(secs => $4)
         AND NOT EXISTS (SELECT 1 FROM jobs v WHERE v.account_id = j.account_id AND v.target_key = j.target_key
                           AND v.state = 'VERIFIED' AND v.created_at > j.created_at)
       ORDER BY at DESC, j.job_id`,
      [tenant, PILOT_FAILURE_KINDS, ids, th.failureWindowSeconds],
    ),
    'account_id',
  );
  // Jobs the unattended policy let through that claimJob now holds (pil-4d), by the very condition claimJob uses.
  // #458: reply_mode tells a reply held because its account is not in AUTO (automatic replies only in AUTO).
  const held = groupBy(
    await db.query(
      `SELECT j.job_id, j.account_id, j.device_id, j.operation_id, j.created_at, j.kind,
              (SELECT a.reply_mode FROM accounts a WHERE a.account_id = j.account_id) AS reply_mode
       FROM jobs j
       WHERE j.state = 'QUEUED' AND j.account_id = ANY($3::text[]) AND ${scope} AND ${unattendedHeldSql('j', '$2')}
       ORDER BY j.created_at, j.job_id`,
      [tenant, cloud.config.pilotUnattended, ids],
    ),
    'account_id',
  );
  // claimJob never hands out a job of a Facebook account outside the list: such a job waits for nothing.
  const notListed = groupBy(
    await db.query(
      `SELECT j.job_id, j.account_id, j.device_id, j.operation_id, j.created_at FROM jobs j JOIN accounts a ON a.account_id = j.account_id
       WHERE j.state = 'QUEUED' AND a.platform = $2 AND NOT (j.account_id = ANY($3::text[])) AND ${scope}
       ORDER BY j.created_at, j.job_id`,
      [tenant, PILOT_PLATFORM, ids],
    ),
    'account_id',
  );
  // A VEHICLE_NOT_ASSIGNED refusal is rolled back and not stored. What stays is the planner's held create plan that
  // names the pilot account as refused (ACCOUNT_PLATFORM_GATED) while the vehicle has no ACTIVE assignment to it; each
  // planner run refuses it again until staff assign the vehicle.
  // #503: the same code holds a vehicle with no ACTIVE assignment in its dealership (n_open) that the planner would assign
  // by itself (automatic assignment) when the account's policy refuses the create for its own reasons, such as being
  // outside the posting windows. since_taken: the oldest of the others (assigned to another account).
  const anyActiveAssignment = `EXISTS (SELECT 1 FROM pilot_assignments pd WHERE pd.dealership_id = p.dealership_id AND pd.vehicle_id = p.vehicle_id AND pd.status = 'ACTIVE')`;
  const unassigned = new Map(
    (
      await db.query(
        `SELECT acct.key AS account_id, count(DISTINCT p.vehicle_id)::int AS n, min(p.updated_at) AS since,
                count(DISTINCT p.vehicle_id) FILTER (WHERE NOT ${anyActiveAssignment})::int AS n_open,
                min(p.updated_at) FILTER (WHERE NOT ${anyActiveAssignment}) AS since_open,
                min(p.updated_at) FILTER (WHERE ${anyActiveAssignment}) AS since_taken
         FROM listing_plans p,
              jsonb_each(CASE WHEN jsonb_typeof(p.detail -> 'accounts') = 'object' THEN p.detail -> 'accounts' ELSE '{}'::jsonb END) AS acct
         WHERE p.state = 'HELD' AND p.intent = 'CREATE' AND ($1::text IS NULL OR p.tenant_id = $1)
           AND acct.key = ANY($2::text[]) AND acct.value @> '["ACCOUNT_PLATFORM_GATED"]'::jsonb
           AND NOT EXISTS (SELECT 1 FROM pilot_assignments pa WHERE pa.account_id = acct.key AND pa.vehicle_id = p.vehicle_id AND pa.status = 'ACTIVE')
         GROUP BY acct.key`,
        [tenant, ids],
      )
    ).map((r) => [r['account_id'] as string, r]),
  );
  // #503: for those vehicles, what the account's unattended policy refuses a new listing now, read only, as the planner
  // asks it before each create (posting windows, day limit, hourly cap, gaps, the stopped-creates brake, a pause).
  const autoAssign = cloud.config.pilotUnattended && cloud.config.pilotAutoAssign;
  const createRefusals = new Map<string, string>();
  const open = [...unassigned.values()].filter((r) => Number(r['n_open'] ?? 0) > 0).map((r) => r['account_id'] as string);
  if (autoAssign && open.length > 0) {
    for (const account of await db.query('SELECT account_id, tenant_id, dealership_id FROM accounts WHERE account_id = ANY($1::text[])', [open])) {
      const refusal = await unattendedRefusal(db, account, 'CREATE_LISTING', now);
      if (refusal !== null) createRefusals.set(account['account_id'] as string, refusal);
    }
  }
  return { ids, unattended: cloud.config.pilotUnattended, now, policies, usage, failed, held, notListed, unassigned, autoAssign, createRefusals };
}

const rampLimit = (ramp: unknown, day: number, kind: PolicyKind): number => {
  if (!Array.isArray(ramp) || ramp.length === 0) return 0;
  const limit = (ramp[Math.min(day, ramp.length) - 1] as Record<string, unknown> | undefined)?.[kind];
  return typeof limit === 'number' && Number.isFinite(limit) ? limit : 0;
};

const hhmm = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/**
 * #503: when new listings of an account outside its posting windows can start, from local day `day` and minute
 * `minute`: the next window start later today while today's limit of new listings (ramp day `rampDay`) is not used up,
 * else the first window of the next local day whose ramp allows a new listing ("tomorrow at 07:00", "on Fri, Nov 20 at
 * 07:00"). Null when no day of the ramp allows one. Only the windows and the day's limit are looked at, not the hourly
 * cap, the gap between new listings or the stopped-creates brake.
 */
function newListingsStart(policy: Row, rampDay: number, usedToday: number, day: number, minute: number): string | null {
  const starts = policyWindows(policy)
    .map((w) => w.from)
    .sort((x, y) => x - y);
  const ramp = policy['daily_ramp'];
  // After the ramp's last day every day is like it, so one day past both the ramp and today is enough.
  const days = Math.max((Array.isArray(ramp) ? ramp.length : 0) - rampDay, 0) + 1;
  for (let k = 0; k <= days; k++) {
    if (rampLimit(ramp, rampDay + k, 'CREATE_LISTING') <= (k === 0 ? usedToday : 0)) continue;
    const start = k === 0 ? starts.find((s) => s > minute) : starts[0];
    if (start === undefined) continue;
    if (k === 0) return `today at ${hhmm(start)}`;
    if (k === 1) return `tomorrow at ${hhmm(start)}`;
    const date = new Date((day + k) * 86_400_000).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
    return `on ${date} at ${hhmm(start)}`;
  }
  return null;
}

function pilotAccountSignals(pilot: PilotFacts, a: Row, name: string, isPilot: boolean, tz: string, th: HealthThresholds): HealthSignal[] {
  const accountId = a['account_id'] as string;
  const deviceId = a['device_id'] as string;
  const out: HealthSignal[] = [];
  const jobLink = (jobId: unknown) => `/admin/jobs/${enc(String(jobId))}`;

  if (!isPilot) {
    const waiting = a['platform'] === PILOT_PLATFORM ? (pilot.notListed.get(accountId) ?? []) : [];
    if (waiting.length > 0) {
      const oldest = waiting[0]!;
      out.push(
        signal({
          severity: 'warning',
          code: 'PILOT_ACCOUNT_NOT_LISTED',
          reason: `${plural(waiting.length, 'queued job')} for ${name}, a Facebook account not in the pilot list. The box is not given them; cancel them or list the account again.`,
          since: isoOrNull(oldest['created_at']),
          device_id: oldest['device_id'],
          account_id: accountId,
          job_id: oldest['job_id'],
          operation_id: oldest['operation_id'],
          link: jobLink(oldest['job_id']),
        }),
      );
    }
    return out;
  }

  const fails = pilot.failed.get(accountId) ?? [];
  if (fails.length > 0) {
    const latest = fails[0]!;
    const replies = fails.filter((f) => f['kind'] === 'SEND_REPLY').length;
    const reason = latest['failure_reason'];
    const code = typeof reason === 'string' && CODE.test(reason) ? reason : 'no failure code';
    out.push(
      signal({
        severity: 'warning',
        code: 'PILOT_JOBS_FAILED',
        reason: `${name}: ${plural(fails.length - replies, 'listing job')} and ${plural(replies, 'reply', 'replies')} failed in the last ${minutes(th.failureWindowSeconds)}. Latest: ${short(latest['kind'], 40)}, ${code}.`,
        since: isoOrNull(fails[fails.length - 1]!['at']),
        device_id: latest['device_id'],
        account_id: accountId,
        job_id: latest['job_id'],
        operation_id: latest['operation_id'],
        link: jobLink(latest['job_id']),
      }),
    );
  }

  const policy = pilot.policies.get(accountId);
  const inEffect = pilot.unattended && policy !== undefined && policy['mode'] === 'UNATTENDED' && policy['has_acceptance'] === true;
  if (policy && inEffect) {
    const kinds = Array.isArray(policy['allowed_kinds']) ? (policy['allowed_kinds'] as string[]) : [];
    const allowed = POLICY_KINDS.filter((k) => kinds.includes(k));
    const local = localTime(pilot.now, tz);
    const rampDay = policy['activated_at'] ? Math.max(1, local.day - localTime(new Date(iso(policy['activated_at'])), tz).day + 1) : 1;
    out.push(
      signal({
        severity: 'warning',
        code: 'PILOT_UNATTENDED_IN_EFFECT',
        reason: `${name} runs unattended (ramp day ${rampDay}) for ${allowed.length > 0 ? allowed.join(', ') : 'no kind of work'}. The system queues this work without a person.`,
        since: isoOrNull(policy['activated_at']),
        device_id: deviceId,
        account_id: accountId,
        link: '/admin/accounts',
      }),
    );
    const used = pilot.usage.get(accountId) ?? [];
    const usedToday = (kind: PolicyKind) => used.filter((u) => u['kind'] === kind && localTime(new Date(iso(u['used_at'])), tz).day === local.day).length;
    for (const kind of allowed) {
      const limit = rampLimit(policy['daily_ramp'], rampDay, kind);
      const today = usedToday(kind);
      if (limit > 0 && today >= limit) {
        out.push(
          signal({
            severity: 'warning',
            code: 'PILOT_DAILY_LIMIT_REACHED',
            reason: `${name} used today's ${kind} limit (${today} of ${limit}, ramp day ${rampDay}). More of it waits for the next local day.`,
            device_id: deviceId,
            account_id: accountId,
            link: '/admin/accounts',
          }),
        );
      }
    }
    const perHour = Number(policy['replies_per_hour'] ?? 0);
    if (allowed.includes('SEND_REPLY') && perHour > 0) {
      const lastHour = used.filter((u) => u['kind'] === 'SEND_REPLY' && new Date(iso(u['used_at'])).getTime() > pilot.now.getTime() - 3_600_000).length;
      if (lastHour >= perHour) {
        out.push(
          signal({
            severity: 'warning',
            code: 'PILOT_HOURLY_LIMIT_REACHED',
            reason: `${name} sent ${lastHour} of ${perHour} replies in the last hour. More replies wait until the hour has passed.`,
            device_id: deviceId,
            account_id: accountId,
            link: '/admin/accounts',
          }),
        );
      }
    }
    const loose = pilot.unassigned.get(accountId);
    // #503: a vehicle the planner would assign by itself is not "not assigned" while the account's policy refuses a new
    // listing now (outside its posting windows, at its day limit, waiting for spacing, ...): it waits, and nothing a
    // person assigns changes that. Only while the account could post now does it count, as before.
    const refusal = pilot.createRefusals.get(accountId) ?? null;
    const waiting = pilot.autoAssign && refusal !== null ? Number(loose?.['n_open'] ?? 0) : 0;
    const n = Number(loose?.['n'] ?? 0) - waiting;
    if (allowed.includes('CREATE_LISTING') && n > 0) {
      const one = n === 1;
      out.push(
        signal({
          severity: 'warning',
          code: 'PILOT_VEHICLE_NOT_ASSIGNED',
          reason: `${plural(n, 'vehicle')} waiting to be listed ${one ? 'is' : 'are'} not assigned to ${name}. ${name} lists ${one ? 'it' : 'them'} only once staff assign ${one ? 'it' : 'them'}.`,
          since: isoOrNull(waiting > 0 ? loose?.['since_taken'] : loose?.['since']),
          device_id: deviceId,
          account_id: accountId,
          link: '/admin/accounts',
        }),
      );
    }
    // Outside the posting windows the report says when new listings can start, in the dealership's time zone.
    const starts = waiting > 0 && refusal === 'PILOT_OUTSIDE_ACTIVE_HOURS' ? newListingsStart(policy, rampDay, usedToday('CREATE_LISTING'), local.day, local.minute) : null;
    if (allowed.includes('CREATE_LISTING') && starts !== null) {
      const one = waiting === 1;
      out.push(
        signal({
          severity: 'warning',
          code: 'PILOT_WAITING_FOR_WINDOW',
          reason: `${plural(waiting, 'vehicle')} waiting to be listed by ${name} ${one ? 'waits' : 'wait'} for the next posting window. New listings can start ${starts} (${tz} time). Nothing needs doing.`,
          since: isoOrNull(loose?.['since_open']),
          device_id: deviceId,
          account_id: accountId,
          link: '/admin/accounts',
        }),
      );
    }
  }

  const allHeld = pilot.held.get(accountId) ?? [];
  // #458: a reply held because its account is not in AUTO is told by the mode. It is not sent until replies are set
  // back to automatic, whatever the unattended setting and policy say. Every other held job keeps the unattended reason.
  const byMode = allHeld.filter((j) => j['kind'] === 'SEND_REPLY' && j['reply_mode'] !== 'AUTO');
  const held = allHeld.filter((j) => !byMode.includes(j));
  if (byMode.length > 0) {
    const oldest = byMode[0]!;
    const one = byMode.length === 1;
    const why = oldest['reply_mode'] === 'OFF' ? `replies are off for ${name}` : `${name}'s replies now need a person's approval`;
    out.push(
      signal({
        severity: 'warning',
        code: 'PILOT_JOBS_HELD',
        reason:
          `${plural(byMode.length, 'automatic reply', 'automatic replies')} for ${name} ${one ? 'is' : 'are'} waiting, because ${why}. ` +
          `${one ? 'It is' : 'They are'} not sent unless these replies are set back to automatic; staff can stop ${one ? 'it' : 'them'} with "${DONT_SEND_LABEL}".`,
        since: isoOrNull(oldest['created_at']),
        device_id: oldest['device_id'],
        account_id: accountId,
        job_id: oldest['job_id'],
        operation_id: oldest['operation_id'],
        link: jobLink(oldest['job_id']),
      }),
    );
  }
  if (held.length > 0) {
    const oldest = held[0]!;
    const one = held.length === 1;
    const why = pilot.unattended ? 'its policy is no longer unattended' : 'the cloud runs without the unattended setting';
    out.push(
      signal({
        severity: 'warning',
        code: 'PILOT_JOBS_HELD',
        reason: `${plural(held.length, 'unattended job')} for ${name} ${one ? 'waits' : 'wait'}, because ${why}. ${one ? 'It stays' : 'They stay'} queued until both are on again or staff cancel ${one ? 'it' : 'them'}.`,
        since: isoOrNull(oldest['created_at']),
        device_id: oldest['device_id'],
        account_id: accountId,
        job_id: oldest['job_id'],
        operation_id: oldest['operation_id'],
        link: jobLink(oldest['job_id']),
      }),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// AI model spending today (#489): the cloud's daily spending cap, one line for the Dreidas admin. Read-only.

export interface AiSpendItem {
  /** The UTC day counted, YYYY-MM-DD. */
  day: string;
  /** The daily cap in US dollars ("10.00"), or null when no cap is set. */
  cap_usd: string | null;
  /** Today's spend in US dollars: settled calls plus the worst case of calls still running. */
  spent_usd: string;
  calls: number;
  refused: number;
  /** critical: the cap was reached or a call was refused today; warning: 80% of the cap is used. */
  severity: HealthSeverity;
  reason: string;
}

const usd = (micros: number): string => (micros / 1_000_000).toFixed(2);

/** Today's AI model spending against the cap. The cap covers the whole cloud, so only the platform admin sees it. */
export async function aiSpendHealth(cloud: Cloud, staff: StaffPrincipal): Promise<AiSpendItem | null> {
  if (staff.role !== 'platform_admin') return null;
  const today = await modelSpendToday(cloud);
  const base = { day: today.day, spent_usd: usd(today.spentMicros), calls: today.calls, refused: today.refused };
  if (today.capMicros === null) {
    return { ...base, cap_usd: null, severity: 'ok', reason: 'No daily AI spending limit is set: AI model calls are not counted or limited.' };
  }
  const reached = today.refused > 0 || today.spentMicros >= today.capMicros;
  const severity: HealthSeverity = reached ? 'critical' : today.spentMicros >= today.capMicros * 0.8 ? 'warning' : 'ok';
  const refusedText = today.refused > 0 ? ' ' + plural(today.refused, 'call') + ' refused: the AI is paused until the next UTC day, and people write the replies.' : '';
  const reason = '$' + usd(today.spentMicros) + ' of $' + usd(today.capMicros) + ' used on ' + today.day + ' (UTC day, resets at 00:00 UTC), ' + plural(today.calls, 'call') + '.' + refusedText;
  return { ...base, cap_usd: usd(today.capMicros), severity, reason };
}

// ---------------------------------------------------------------------------------------------------------------
// Configuration check: setup mistakes that no failing job points at. Read-only, like the rest of this module.

export type ConfigFindingCode = 'DUPLICATE_DEALERSHIP_NAME' | 'SOURCE_WITHOUT_BOX' | 'BOX_WITHOUT_SOURCE' | 'NO_WEBSITE_ORIGINS';

export interface ConfigFinding {
  code: ConfigFindingCode;
  tenant_id: string;
  dealership_id: string;
  dealership_name: string;
  /** What is wrong, in one plain sentence built here from names and counts. */
  reason: string;
  /** The dashboard page where it is fixed. */
  link: string;
  source_id: string | null;
  device_id: string | null;
}

/**
 * Setup mistakes among the dealerships the staff member may see (the platform admin sees all):
 *  - two dealerships of one group with the same name (case and outer spaces aside): a box or a source easily lands on
 *    the wrong one;
 *  - an inventory source (not turned off) on a dealership with no active box, while the source is read through the box
 *    or while another dealership of the same group does have a box (the box, or the source, is probably on the wrong
 *    dealership);
 *  - an active box on a dealership with no inventory source (not turned off);
 *  - a dealership with no website address its box may open (dealership_origins), so the box opens no vehicle page.
 * Each finding links to the page that fixes it. Ordered by dealership name, then by kind.
 */
export async function configurationCheck(cloud: Cloud, staff: StaffPrincipal): Promise<ConfigFinding[]> {
  const db = cloud.db;
  const tenant = staff.role === 'platform_admin' ? null : staff.tenantId;
  const dealerships = await db.query(
    `SELECT d.dealership_id, d.tenant_id, d.name,
            (SELECT count(*) FROM devices v WHERE v.dealership_id = d.dealership_id AND v.tenant_id = d.tenant_id AND v.status = 'ACTIVE')::int AS boxes,
            (SELECT count(*) FROM inventory_sources s WHERE s.dealership_id = d.dealership_id AND s.tenant_id = d.tenant_id AND s.status <> 'DISABLED')::int AS sources,
            (SELECT count(*) FROM dealership_origins o WHERE o.dealership_id = d.dealership_id AND o.tenant_id = d.tenant_id)::int AS origins
       FROM dealerships d WHERE ($1::text IS NULL OR d.tenant_id = $1) ORDER BY d.name, d.dealership_id`,
    [tenant],
  );
  const findings: ConfigFinding[] = [];
  const add = (d: Row, code: ConfigFindingCode, reason: string, link: string, ids: { source_id?: string; device_id?: string } = {}) =>
    findings.push({
      code,
      tenant_id: d['tenant_id'] as string,
      dealership_id: d['dealership_id'] as string,
      dealership_name: String(d['name']),
      reason,
      link,
      source_id: ids.source_id ?? null,
      device_id: ids.device_id ?? null,
    });
  const tail = (id: unknown) => `…${String(id).slice(-6)}`;

  // Same name inside one group.
  const byName = new Map<string, Row[]>();
  for (const d of dealerships) {
    const key = `${String(d['tenant_id'])}\n${String(d['name']).trim().toLowerCase()}`;
    byName.set(key, [...(byName.get(key) ?? []), d]);
  }
  for (const same of byName.values()) {
    if (same.length < 2) continue;
    for (const d of same) {
      const others = same.filter((o) => o !== d).map((o) => tail(o['dealership_id']));
      add(
        d,
        'DUPLICATE_DEALERSHIP_NAME',
        `${plural(same.length, 'dealership')} of this group are named "${short(d['name'])}" (this one ends in ${tail(d['dealership_id'])}; the other: ${others.join(', ')}). Check which one has the box, the sources and the accounts, and keep to that one.`,
        '/admin/dealerships',
      );
    }
  }

  // Sources on a dealership that has no active box.
  const boxesElsewhere = new Map<string, Row[]>();
  for (const d of dealerships) if (Number(d['boxes']) > 0) boxesElsewhere.set(d['tenant_id'] as string, [...(boxesElsewhere.get(d['tenant_id'] as string) ?? []), d]);
  const sources = await db.query(
    `SELECT source_id, tenant_id, dealership_id, name, collector FROM inventory_sources
      WHERE status <> 'DISABLED' AND ($1::text IS NULL OR tenant_id = $1) ORDER BY created_at, source_id`,
    [tenant],
  );
  const dealershipOf = new Map(dealerships.map((d) => [d['dealership_id'] as string, d]));
  for (const s of sources) {
    const d = dealershipOf.get(s['dealership_id'] as string);
    if (!d || Number(d['boxes']) > 0) continue;
    const elsewhere = (boxesElsewhere.get(s['tenant_id'] as string) ?? []).filter((o) => o !== d);
    const viaBox = s['collector'] === 'BOX';
    if (!viaBox && elsewhere.length === 0) continue;
    const where = elsewhere.length > 0 ? ` Another dealership of this group has a box: ${elsewhere.map((o) => `"${short(o['name'], 60)}" (${tail(o['dealership_id'])})`).join(', ')}. The source or the box may be on the wrong dealership.` : '';
    add(
      d,
      'SOURCE_WITHOUT_BOX',
      `Inventory source "${short(s['name'], 60)}" is on a dealership with no active box${viaBox ? ', and it is set to be read through the box, so it reads nothing' : ''}.${where}`,
      `/admin/inventory/sources/${enc(s['source_id'] as string)}`,
      { source_id: s['source_id'] as string },
    );
  }

  // Boxes on a dealership without any source, and dealerships whose box may open no website.
  const boxes = await db.query(
    `SELECT device_id, tenant_id, dealership_id, name FROM devices WHERE status = 'ACTIVE' AND ($1::text IS NULL OR tenant_id = $1) ORDER BY paired_at, device_id`,
    [tenant],
  );
  for (const box of boxes) {
    const d = dealershipOf.get(box['dealership_id'] as string);
    if (!d || Number(d['sources']) > 0) continue;
    add(
      d,
      'BOX_WITHOUT_SOURCE',
      `Box "${short(box['name'], 60)}" is paired with this dealership, which has no inventory source. Add the dealership's website as a source, or check that the box is on the right dealership.`,
      `/admin/inventory/sources/new?dealership_id=${enc(d['dealership_id'] as string)}`,
      { device_id: box['device_id'] as string },
    );
  }
  for (const d of dealerships) {
    if (Number(d['origins']) > 0) continue;
    add(
      d,
      'NO_WEBSITE_ORIGINS',
      "No website address is listed for this dealership's box, so the box opens no vehicle page when it posts. Add the dealership's website address.",
      `/admin/dealerships/${enc(d['dealership_id'] as string)}/origins`,
    );
  }

  const order: ConfigFindingCode[] = ['DUPLICATE_DEALERSHIP_NAME', 'SOURCE_WITHOUT_BOX', 'BOX_WITHOUT_SOURCE', 'NO_WEBSITE_ORIGINS'];
  return findings.sort(
    (a, b) => a.dealership_name.localeCompare(b.dealership_name) || a.dealership_id.localeCompare(b.dealership_id) || order.indexOf(a.code) - order.indexOf(b.code),
  );
}
