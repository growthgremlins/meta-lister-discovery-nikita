import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { ONLINE_WITHIN_SECONDS } from '../dashboard/devices-page.js';
import { getGhlStatus } from '../ghl/index.js';
import { isSourceStale } from '../inventory/sync/freshness.js';
import { summarizeDeviceStats } from './device-stats.js';
import { assertTenantAccess, iso, notFound } from './util.js';

/*
 * Support bundle for one dealership (issue #31): what support needs to see in one place, and nothing secret.
 * Every column is chosen by name. Never selected: job payloads and results, device public keys, the raw heartbeat
 * (its stats are free-form data from the box), tokens, code hashes, photos. From the heartbeat only known fields are
 * copied, and only when they have the expected type. Inventory sources: never the URL, config, authorization note or
 * a run's error detail (they can hold keys or a person's words); run counts only when they are numbers. GHL: counts,
 * states and reason codes from getGhlStatus; never attention summaries, contact or buyer data, or the token.
 */

export type WaitReason = 'DEVICE_REVOKED' | 'DEVICE_OFFLINE' | 'ACCOUNT_NOT_READY' | 'ACCOUNT_BUSY' | 'TARGET_UNKNOWN' | 'READY_TO_CLAIM';

export interface DiagnosticsBundle {
  generated_at: string;
  dealership: { dealership_id: string; tenant_id: string; name: string; timezone: string };
  devices: {
    device_id: string;
    name: string;
    status: string;
    online: boolean;
    last_seen_at: string | null;
    seconds_since_heartbeat: number | null;
    agent_version: string | null;
    protocol_version: number | null;
    release: { name: string; version: string } | null;
    worker_rss_mb: number | null;
    host_free_mb: number | null;
    host_total_mb: number | null;
    /** Lowest free memory in the stored 5-minute samples (device_stats); null when there is none in that span. */
    host_free_low_24h_mb: number | null;
    host_free_low_7d_mb: number | null;
    /** Most browsers running at once and highest one-minute load in the last 7 days. */
    busiest_browsers_7d: number | null;
    busiest_load_7d: number | null;
  }[];
  accounts: {
    account_id: string;
    display_name: string;
    device_id: string;
    status: string;
    status_reason: string | null;
    last_session_state: string | null;
    browser: string | null;
  }[];
  jobs_by_state: Record<string, number>;
  unknown_jobs: { job_id: string; kind: string; account_id: string; failure_reason: string | null; updated_at: string }[];
  /** The oldest QUEUED job of each account, and why it has not been handed out. `reasons` lists every cause. */
  waiting: {
    job_id: string;
    kind: string;
    account_id: string;
    device_id: string;
    account_status: string;
    queued_since: string;
    queued_seconds: number;
    reason: WaitReason;
    reasons: WaitReason[];
  }[];
  recent_failed: { job_id: string; kind: string; account_id: string; failure_reason: string | null; finished_at: string | null }[];
  /** Builds of the ACTIVE computers: the reported release as name@version, else the agent version. */
  versions: { mismatch: boolean; by_device: Record<string, string> };
  inventory_sources: {
    source_id: string;
    name: string;
    kind: string;
    status: string;
    refresh_interval_minutes: number;
    last_success_at: string | null;
    last_error_code: string | null;
    stale: boolean;
    /** The newest runs first, at most RECENT_RUNS_LIMIT. */
    last_runs: {
      run_id: string;
      trigger: string;
      state: string;
      complete: boolean;
      counts: Record<string, number>;
      error_code: string | null;
      started_at: string;
      finished_at: string | null;
    }[];
  }[];
  plans_by_state: Record<string, number>;
  /** Null when the dealership has no GHL link; { error } when the status could not be read. */
  ghl: GhlSummary | { error: 'GHL_STATUS_UNREADABLE' } | null;
}

export interface GhlSummary {
  location_id: string;
  state: string;
  write_mode: string;
  last_verification: { connection: string | null; checked_at: string | null } | null;
  auth_errors: number;
  operations: { unknown: number; diverged: number; rejected: number };
  lead_sync: Record<string, number>;
  bookings: Record<string, number>;
  configuration_missing: string[];
  attention: { reason: string; severity: string; opened_at: string }[];
}

const RECENT_FAILED_LIMIT = 20;
const RECENT_RUNS_LIMIT = 5;
const str = (v: unknown, max = 120): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : iso(v));

/** Only number values with short keys: run counts are plain tallies, anything else is dropped. */
function numbersOnly(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const n = num(v);
    if (k.length <= 40 && n !== null) out[k] = n;
  }
  return out;
}

async function inventorySources(cloud: Cloud, dealershipId: string, now: Date): Promise<DiagnosticsBundle['inventory_sources']> {
  const sources = await cloud.db.query(
    `SELECT source_id, name, kind, status, refresh_interval_minutes, last_success_at, last_error_code, sync_rules
     FROM inventory_sources WHERE dealership_id = $1 ORDER BY created_at, source_id`,
    [dealershipId],
  );
  if (sources.length === 0) return [];
  const runs = await cloud.db.query(
    `SELECT source_id, run_id, trigger, state, complete, counts, error_code, started_at, finished_at FROM (
       SELECT r.source_id, r.run_id, r.trigger, r.state, r.complete, r.counts, r.error_code, r.started_at, r.finished_at,
              row_number() OVER (PARTITION BY r.source_id ORDER BY r.started_at DESC, r.run_id DESC) AS rn
       FROM inventory_sync_runs r WHERE r.dealership_id = $1) x
     WHERE rn <= ${RECENT_RUNS_LIMIT} ORDER BY source_id, started_at DESC, run_id DESC`,
    [dealershipId],
  );
  return sources.map((s) => ({
    source_id: s['source_id'],
    name: s['name'],
    kind: s['kind'],
    status: s['status'],
    refresh_interval_minutes: Number(s['refresh_interval_minutes']),
    last_success_at: isoOrNull(s['last_success_at']),
    last_error_code: str(s['last_error_code'], 80),
    stale: isSourceStale(s, now),
    last_runs: runs
      .filter((r) => r['source_id'] === s['source_id'])
      .map((r) => ({
        run_id: r['run_id'],
        trigger: r['trigger'],
        state: r['state'],
        complete: r['complete'] === true,
        counts: numbersOnly(r['counts']),
        error_code: str(r['error_code'], 80),
        started_at: iso(r['started_at']),
        finished_at: isoOrNull(r['finished_at']),
      })),
  }));
}

async function ghlSummary(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<DiagnosticsBundle['ghl']> {
  let status;
  try {
    status = await getGhlStatus(cloud, staff, dealershipId);
  } catch {
    // A broken GHL read must not hide the rest of the bundle; the code says what happened, nothing more.
    return { error: 'GHL_STATUS_UNREADABLE' };
  }
  const c = status.connection;
  if (!c) return null;
  const verification = c.lastVerification;
  return {
    location_id: c.locationId,
    state: c.state,
    write_mode: c.writeMode,
    last_verification: verification ? { connection: str(verification['connection'], 40), checked_at: isoOrNull(str(verification['checked_at'], 40)) } : null,
    auth_errors: c.authErrors,
    operations: { unknown: status.operations.unknown, diverged: status.operations.diverged, rejected: status.operations.failed },
    lead_sync: numbersOnly(status.operations.leadSync),
    bookings: numbersOnly(status.operations.bookings),
    configuration_missing: (status.configuration?.missing ?? []).filter((m) => str(m, 60) !== null),
    // Reason codes and times only: the summary text can name a buyer.
    attention: status.attention.map((a) => ({ reason: a.reason, severity: a.severity, opened_at: iso(a.openedAt) })),
  };
}

function releaseOf(heartbeat: Record<string, unknown> | null): { name: string; version: string } | null {
  const release = heartbeat?.['release'] as Record<string, unknown> | undefined;
  const name = str(release?.['name']);
  const version = str(release?.['version'], 64);
  return name && version ? { name, version } : null;
}

export async function dealershipDiagnostics(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<DiagnosticsBundle> {
  const db = cloud.db;
  const dealership = await db.one('SELECT dealership_id, tenant_id, name, timezone, now() AS now FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  assertTenantAccess(staff, dealership['tenant_id']);

  const deviceRows = await db.query(
    `SELECT device_id, name, status, agent_version, protocol_version, last_seen_at,
            floor(extract(epoch FROM (now() - last_seen_at)))::int AS seen_seconds_ago,
            last_heartbeat -> 'release' AS hb_release, last_heartbeat -> 'stats' -> 'rss_mb' AS hb_rss_mb,
            last_heartbeat -> 'stats' -> 'host_free_mb' AS hb_host_free_mb, last_heartbeat -> 'stats' -> 'host_total_mb' AS hb_host_total_mb,
            last_heartbeat -> 'accounts' AS hb_accounts
     FROM devices WHERE dealership_id = $1 ORDER BY paired_at, device_id`,
    [dealershipId],
  );
  const capacity = await summarizeDeviceStats(cloud, { tenantId: dealership['tenant_id'], dealershipId });
  const devices: DiagnosticsBundle['devices'] = deviceRows.map((d) => {
    const seconds = num(d['seen_seconds_ago']);
    const low = capacity.get(String(d['device_id']));
    return {
      device_id: d['device_id'],
      name: d['name'],
      status: d['status'],
      online: d['status'] === 'ACTIVE' && seconds !== null && seconds <= ONLINE_WITHIN_SECONDS,
      last_seen_at: isoOrNull(d['last_seen_at']),
      seconds_since_heartbeat: seconds,
      agent_version: d['agent_version'] ?? null,
      protocol_version: d['protocol_version'] ?? null,
      release: releaseOf({ release: d['hb_release'] }),
      worker_rss_mb: num(d['hb_rss_mb']),
      host_free_mb: num(d['hb_host_free_mb']),
      host_total_mb: num(d['hb_host_total_mb']),
      host_free_low_24h_mb: low?.lowFree24hMb ?? null,
      host_free_low_7d_mb: low?.lowFree7dMb ?? null,
      busiest_browsers_7d: low?.busiestBrowsers7d ?? null,
      busiest_load_7d: low?.busiestLoad7d ?? null,
    };
  });
  const deviceById = new Map(devices.map((d) => [d.device_id, d]));

  // What each box last said about each of its accounts.
  const sessionSeen = new Map<string, { session_state: string | null; browser: string | null }>();
  for (const d of deviceRows) {
    const accounts = Array.isArray(d['hb_accounts']) ? (d['hb_accounts'] as Record<string, unknown>[]) : [];
    for (const a of accounts) {
      const id = str(a?.['account_id'], 64);
      if (id) sessionSeen.set(`${d['device_id']}|${id}`, { session_state: str(a['session_state'], 40), browser: str(a['browser'], 40) });
    }
  }
  const accountRows = await db.query(
    'SELECT account_id, display_name, device_id, status, status_reason FROM accounts WHERE dealership_id = $1 ORDER BY created_at, account_id',
    [dealershipId],
  );
  const accounts: DiagnosticsBundle['accounts'] = accountRows.map((a) => {
    const seen = sessionSeen.get(`${a['device_id']}|${a['account_id']}`);
    return {
      account_id: a['account_id'],
      display_name: a['display_name'],
      device_id: a['device_id'],
      status: a['status'],
      status_reason: a['status_reason'] ?? null,
      last_session_state: seen?.session_state ?? null,
      browser: seen?.browser ?? null,
    };
  });
  const accountById = new Map(accounts.map((a) => [a.account_id, a]));

  const counts = await db.query('SELECT state, count(*)::int AS n FROM jobs WHERE dealership_id = $1 GROUP BY state ORDER BY state', [dealershipId]);
  const jobs_by_state = Object.fromEntries(counts.map((c) => [c['state'], c['n']]));

  const unknown_jobs = (
    await db.query("SELECT job_id, kind, account_id, failure_reason, updated_at FROM jobs WHERE dealership_id = $1 AND state = 'UNKNOWN' ORDER BY updated_at, job_id", [dealershipId])
  ).map((j) => ({ job_id: j['job_id'], kind: j['kind'], account_id: j['account_id'], failure_reason: j['failure_reason'] ?? null, updated_at: iso(j['updated_at']) }));

  const oldest = await db.query(
    `SELECT DISTINCT ON (j.account_id) j.job_id, j.kind, j.account_id, j.device_id, j.created_at,
            floor(extract(epoch FROM (now() - j.created_at)))::int AS queued_seconds,
            EXISTS (SELECT 1 FROM jobs b WHERE b.account_id = j.account_id AND b.state IN ('CLAIMED', 'SENDING')) AS account_busy,
            (j.kind <> 'VERIFY_OPERATION' AND EXISTS (
               SELECT 1 FROM jobs u WHERE u.account_id = j.account_id AND u.target_key = j.target_key AND u.state = 'UNKNOWN')) AS target_unknown
     FROM jobs j WHERE j.dealership_id = $1 AND j.state = 'QUEUED'
     ORDER BY j.account_id, j.created_at, j.job_id`,
    [dealershipId],
  );
  const waiting: DiagnosticsBundle['waiting'] = oldest
    .map((j: Row) => {
      const device = deviceById.get(j['device_id']);
      const account = accountById.get(j['account_id']);
      // The same conditions claimJob checks, plus whether the box is there to ask at all.
      const reasons: WaitReason[] = [];
      if (!device || device.status !== 'ACTIVE') reasons.push('DEVICE_REVOKED');
      else if (!device.online) reasons.push('DEVICE_OFFLINE');
      if (account?.status !== 'READY') reasons.push('ACCOUNT_NOT_READY');
      if (j['account_busy']) reasons.push('ACCOUNT_BUSY');
      if (j['target_unknown']) reasons.push('TARGET_UNKNOWN');
      if (reasons.length === 0) reasons.push('READY_TO_CLAIM');
      return {
        job_id: j['job_id'],
        kind: j['kind'],
        account_id: j['account_id'],
        device_id: j['device_id'],
        account_status: account?.status ?? 'UNKNOWN_ACCOUNT',
        queued_since: iso(j['created_at']),
        queued_seconds: num(j['queued_seconds']) ?? 0,
        reason: reasons[0]!,
        reasons,
      };
    })
    .sort((a, b) => b.queued_seconds - a.queued_seconds || a.job_id.localeCompare(b.job_id));

  const recent_failed = (
    await db.query(
      `SELECT job_id, kind, account_id, failure_reason, finished_at FROM jobs WHERE dealership_id = $1 AND state = 'FAILED'
       ORDER BY finished_at DESC NULLS LAST, job_id LIMIT ${RECENT_FAILED_LIMIT}`,
      [dealershipId],
    )
  ).map((j) => ({ job_id: j['job_id'], kind: j['kind'], account_id: j['account_id'], failure_reason: j['failure_reason'] ?? null, finished_at: isoOrNull(j['finished_at']) }));

  const planCounts = await db.query('SELECT state, count(*)::int AS n FROM listing_plans WHERE dealership_id = $1 GROUP BY state ORDER BY state', [dealershipId]);
  const plans_by_state = Object.fromEntries(planCounts.map((c) => [c['state'], c['n']]));
  const inventory_sources = await inventorySources(cloud, dealershipId, new Date(iso(dealership['now'])));
  const ghl = await ghlSummary(cloud, staff, dealershipId);

  const by_device: Record<string, string> = {};
  for (const d of devices) {
    // The whole build, not just the version: two builds of one version differ in their release name (git sha).
    const build = d.release ? `${d.release.name}@${d.release.version}` : d.agent_version;
    if (d.status === 'ACTIVE' && build) by_device[d.device_id] = build;
  }

  return {
    generated_at: iso(dealership['now']),
    dealership: { dealership_id: dealership['dealership_id'], tenant_id: dealership['tenant_id'], name: dealership['name'], timezone: dealership['timezone'] },
    devices,
    accounts,
    jobs_by_state,
    unknown_jobs,
    waiting,
    recent_failed,
    versions: { mismatch: new Set(Object.values(by_device)).size > 1, by_device },
    inventory_sources,
    plans_by_state,
    ghl,
  };
}
