import { HttpError } from '../../shared/http.js';
import type { Heartbeat } from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import { assertTenantAccess, iso, notFound } from './util.js';

// Box capacity history (task dev-box-capacity-history). The worker heartbeat already carries its host memory, load and
// which browsers run (src/worker/runner.ts heartbeat()); the cloud kept only the last heartbeat, so peaks were lost. Here
// each box gets at most one stored sample every SAMPLE_INTERVAL_MS, holding the LOWEST free memory and HIGHEST load seen
// since the previous sample. Cloud only: it works with every worker already deployed. How to read the numbers for sizing:
// docs/ops/BOX_CAPACITY.md.

/** One stored sample per box per this many milliseconds. */
export const SAMPLE_INTERVAL_MS = 5 * 60_000;
/** Samples older than this are deleted by the daily sweep. */
export const STATS_RETENTION_DAYS = 90;
/** The longest history the admin JSON returns. */
export const MAX_HISTORY_DAYS = 90;
const DEFAULT_HISTORY_DAYS = 7;
const SWEEP_EVERY_MS = 24 * 3_600_000;

// Sane bounds: far above any real box, far below anything that could overflow a column.
const MAX_MB = 4_000_000; // 4 TB
const MAX_LOAD = 10_000;
const MAX_COUNT = 10_000;

/** What one heartbeat says about the box, validated. Numbers only: nothing from the accounts list but the running count. */
export interface StatsSample {
  hostFreeMb: number;
  hostTotalMb: number;
  load1: number;
  workerRssMb: number | null;
  busyAccounts: number | null;
  browsersRunning: number;
}

function bounded(value: unknown, max: number, min = 0): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

/**
 * The numbers of one heartbeat, or null when its stats are missing or not believable (not a number, negative, infinite,
 * out of range, or more free memory than the host has). Never throws: a heartbeat is never refused because of its stats.
 */
export function parseStatsSample(heartbeat: Heartbeat): StatsSample | null {
  const stats = heartbeat.stats;
  if (!stats || typeof stats !== 'object') return null;
  const free = bounded(stats['host_free_mb'], MAX_MB);
  const total = bounded(stats['host_total_mb'], MAX_MB, 1);
  const load = Array.isArray(stats['load']) ? bounded(stats['load'][0], MAX_LOAD) : null;
  if (free === null || total === null || load === null || free > total) return null;
  // The worker's own numbers are optional (older builds): absent is fine, present but not believable is not.
  const rss = stats['rss_mb'] === undefined ? null : bounded(stats['rss_mb'], MAX_MB);
  const busy = stats['busy_accounts'] === undefined ? null : bounded(stats['busy_accounts'], MAX_COUNT);
  if ((stats['rss_mb'] !== undefined && rss === null) || (stats['busy_accounts'] !== undefined && busy === null)) return null;
  return {
    hostFreeMb: Math.round(free),
    hostTotalMb: Math.round(total),
    load1: load,
    workerRssMb: rss === null ? null : Math.round(rss),
    busyAccounts: busy === null ? null : Math.round(busy),
    browsersRunning: (Array.isArray(heartbeat.accounts) ? heartbeat.accounts : []).filter((a) => a?.browser === 'RUNNING').length,
  };
}

interface Pending {
  /** Milliseconds of the last stored sample; null until this process stores the box's first one (its first heartbeat). */
  lastStoredMs: number | null;
  sample: StatsSample | null;
}

/** Per cloud and box: the lowest/highest numbers since the last stored sample. Memory only; a restart loses at most 5 minutes. */
const pendingByCloud = new WeakMap<Cloud, Map<string, Pending>>();

const maxOf = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

function merge(into: StatsSample | null, next: StatsSample): StatsSample {
  if (!into) return { ...next };
  return {
    hostFreeMb: Math.min(into.hostFreeMb, next.hostFreeMb),
    hostTotalMb: next.hostTotalMb,
    load1: Math.max(into.load1, next.load1),
    workerRssMb: maxOf(into.workerRssMb, next.workerRssMb),
    busyAccounts: maxOf(into.busyAccounts, next.busyAccounts),
    browsersRunning: Math.max(into.browsersRunning, next.browsersRunning),
  };
}

/**
 * Called with every heartbeat. Bad or missing stats store nothing and change nothing; storing a sample never fails the
 * heartbeat (any error is swallowed: the next sample is only 5 minutes away). `nowMs` is for tests.
 */
export async function recordDeviceStats(cloud: Cloud, device: DevicePrincipal, heartbeat: Heartbeat, nowMs: number = Date.now()): Promise<void> {
  let pending: Pending | undefined;
  let stored: StatsSample | undefined;
  let previousStoredMs: number | null = null;
  try {
    const parsed = parseStatsSample(heartbeat);
    if (!parsed) return;
    let byDevice = pendingByCloud.get(cloud);
    if (!byDevice) pendingByCloud.set(cloud, (byDevice = new Map()));
    pending = byDevice.get(device.deviceId) ?? { lastStoredMs: null, sample: null };
    pending.sample = merge(pending.sample, parsed);
    byDevice.set(device.deviceId, pending);
    if (pending.lastStoredMs !== null && nowMs - pending.lastStoredMs < SAMPLE_INTERVAL_MS) return;
    // Decided before the first await, so two beats at once store one sample.
    const s = (stored = pending.sample);
    previousStoredMs = pending.lastStoredMs;
    pending.lastStoredMs = nowMs;
    pending.sample = null;
    await cloud.db.query(
      `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, worker_rss_mb, busy_accounts, browsers_running)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (device_id, at) DO NOTHING`,
      [device.deviceId, device.tenantId, device.dealershipId, new Date(nowMs), s.hostFreeMb, s.hostTotalMb, s.load1, s.workerRssMb, s.busyAccounts, s.browsersRunning],
    );
  } catch {
    // Statistics are a convenience: never let them refuse or slow a heartbeat. A failed insert does not lose the peak:
    // it goes back into the pending sample (merged with whatever beats added meanwhile) and the next heartbeat retries,
    // instead of waiting 5 minutes. Still one pending sample per box, so a database that stays down grows nothing.
    if (pending && stored) {
      pending.sample = pending.sample ? merge(stored, pending.sample) : stored;
      pending.lastStoredMs = previousStoredMs;
    }
  }
}

/** Deletes samples older than STATS_RETENTION_DAYS. Returns how many went. */
export async function pruneDeviceStats(cloud: Cloud, nowMs: number = Date.now()): Promise<number> {
  const rows = await cloud.db.query('DELETE FROM device_stats WHERE at < $1 RETURNING device_id', [new Date(nowMs - STATS_RETENTION_DAYS * 86_400_000)]);
  return rows.length;
}

/** A small daily sweep: once at start, then every 24 hours. The timer does not keep the process alive. */
export function startDeviceStatsSweep(cloud: Cloud, log: (message: string, data?: Record<string, unknown>) => void): { stop(): void } {
  const run = () =>
    pruneDeviceStats(cloud)
      .then((deleted) => {
        if (deleted > 0) log('device stats sweep', { deleted });
      })
      .catch((err) => log('device stats sweep failed', { error: String(err) }));
  void run();
  const timer = setInterval(() => void run(), SWEEP_EVERY_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

/** What the devices page and diagnostics say about one box. null = no sample in that span. */
export interface DeviceStatsSummary {
  lowFree24hMb: number | null;
  lowFree7dMb: number | null;
  busiestBrowsers7d: number | null;
  busiestLoad7d: number | null;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Low points and busiest moment per box, for the boxes of one tenant (null = all tenants, platform admins only) and
 * optionally one dealership. The callers pass the staff member's own tenant; a box outside it never appears.
 */
export async function summarizeDeviceStats(cloud: Cloud, scope: { tenantId: string | null; dealershipId?: string }): Promise<Map<string, DeviceStatsSummary>> {
  const rows = await cloud.db.query(
    `SELECT device_id,
            min(host_free_mb) FILTER (WHERE at >= now() - interval '24 hours') AS low_24h,
            min(host_free_mb) AS low_7d,
            max(browsers_running) AS max_browsers,
            max(load1) AS max_load
     FROM device_stats
     WHERE at >= now() - interval '7 days' AND ($1::text IS NULL OR tenant_id = $1) AND ($2::text IS NULL OR dealership_id = $2)
     GROUP BY device_id`,
    [scope.tenantId, scope.dealershipId ?? null],
  );
  return new Map(
    rows.map((r) => {
      const load = num(r['max_load']);
      return [
        String(r['device_id']),
        { lowFree24hMb: num(r['low_24h']), lowFree7dMb: num(r['low_7d']), busiestBrowsers7d: num(r['max_browsers']), busiestLoad7d: load === null ? null : round2(load) },
      ];
    }),
  );
}

export interface StatsHistory {
  device_id: string;
  days: number;
  samples: {
    at: string;
    host_free_mb: number;
    host_total_mb: number;
    load1: number;
    worker_rss_mb: number | null;
    busy_accounts: number | null;
    browsers_running: number;
  }[];
}

/** `?days=` of the admin JSON: a whole number from 1 to 90; absent means 7. */
export function parseHistoryDays(raw: string | null): number {
  const problem = new HttpError(400, 'INVALID_INPUT', `days must be a whole number from 1 to ${MAX_HISTORY_DAYS}`);
  if (raw === null) return DEFAULT_HISTORY_DAYS;
  if (!/^[0-9]{1,3}$/.test(raw)) throw problem;
  const days = Number(raw);
  if (days < 1 || days > MAX_HISTORY_DAYS) throw problem;
  return days;
}

/** The samples of one box, oldest first, for the sizing analysis. Another tenant's box is NOT_FOUND; operators are refused. */
export async function deviceStatsHistory(cloud: Cloud, staff: StaffPrincipal, deviceId: string, days: number): Promise<StatsHistory> {
  const device = await cloud.db.one('SELECT device_id, tenant_id FROM devices WHERE device_id = $1', [deviceId]);
  if (!device) throw notFound('NO_SUCH_DEVICE');
  assertTenantAccess(staff, device['tenant_id']);
  if (staff.role === 'operator') throw new HttpError(403, 'ADMIN_ONLY');
  const rows = await cloud.db.query(
    `SELECT at, host_free_mb, host_total_mb, load1, worker_rss_mb, busy_accounts, browsers_running
     FROM device_stats WHERE device_id = $1 AND at >= now() - make_interval(days => $2::int) ORDER BY at`,
    [deviceId, days],
  );
  return {
    device_id: deviceId,
    days,
    samples: rows.map((r) => ({
      at: iso(r['at']),
      host_free_mb: Number(r['host_free_mb']),
      host_total_mb: Number(r['host_total_mb']),
      load1: round2(Number(r['load1'])),
      worker_rss_mb: num(r['worker_rss_mb']),
      busy_accounts: num(r['busy_accounts']),
      browsers_running: Number(r['browsers_running']),
    })),
  };
}
