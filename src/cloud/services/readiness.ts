import { open } from 'node:fs/promises';
import { bearerToken, HttpError, sendJson, type RouteContext, type Router } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { DEFAULT_HEALTH_THRESHOLDS } from './health.js';
import { loopStates, type LoopName } from './loop-passes.js';
import { authenticateStaff } from './tenancy.js';

/*
 * The cloud's readiness report (#453): more than /healthz's HTTP 200. For the Dreidas admin only (staff of one dealership
 * group see their own health page), read only, and made of counts, ids, times and status words: no job payload, no buyer
 * or salesperson text, no setting value, no error text. Every check runs under its own time limit and its own catch: a
 * slow, failed or missing check is "degraded" with a plain summary, and the report itself never throws. "off" is a check
 * this cloud does not run (a loop it was not started with, no backup status file); it does not make the report degraded.
 */

export type CheckStatus = 'ok' | 'degraded' | 'off';

interface CheckBase {
  status: CheckStatus;
  /** One plain line for the dashboard. */
  summary: string;
  took_ms: number;
}

export interface DatabaseCheck extends CheckBase {
  round_trip_ms: number | null;
}

export interface BoxPoll {
  device_id: string;
  tenant_id: string;
  dealership_id: string;
  name: string | null;
  last_poll_at: string | null;
  poll_age_seconds: number | null;
  inventory_agent_seen_at: string | null;
  status: 'ok' | 'degraded';
}

export interface QueueAge {
  kind: string;
  state: 'QUEUED' | 'CLAIMED';
  count: number;
  oldest_at: string;
  oldest_age_seconds: number;
  status: 'ok' | 'degraded';
}

export interface LoopCheck extends CheckBase {
  interval_seconds: number | null;
  last_pass_finished_at: string | null;
  last_pass_ok: boolean | null;
  pass_age_seconds: number | null;
  running_since: string | null;
}

export interface BackupCheck extends CheckBase {
  result: 'ok' | 'failed' | 'refused' | null;
  backup: string | null;
  started_at: string | null;
  finished_at: string | null;
  age_seconds: number | null;
  cloud_stopped_seconds: number | null;
  bytes: number | null;
  backup_disk_free_kb: number | null;
  detail: string | null;
}

export interface ReadinessReport {
  status: 'ok' | 'degraded';
  generated_at: string;
  checks: {
    database: DatabaseCheck;
    boxes: CheckBase & { boxes: BoxPoll[] };
    job_queue: CheckBase & { queues: QueueAge[] };
    listing_planner: LoopCheck;
    inventory_scheduler: LoopCheck;
    backup: BackupCheck;
  };
}

export interface ReadinessThresholds {
  /** Each check's time limit. */
  checkTimeoutMs: number;
  /** A database round trip slower than this is degraded. */
  databaseSlowMs: number;
  /** A box silent for longer than this is degraded (the health page's "offline"). */
  boxSilentSeconds: number;
  /** A job CLAIMED (by the box, not yet started) for longer than this is degraded. */
  claimedMaxSeconds: number;
  /** A job QUEUED for longer than this is degraded: the queue is not moving. */
  queuedMaxSeconds: number;
  /** A loop's pass is late after max(3 intervals, this); a pass running longer than this hangs. */
  loopMinStaleSeconds: number;
  /** backup.sh runs every 6 h: a last backup older than this is degraded. */
  backupMaxAgeSeconds: number;
  /** Less free space than this on the backup disk is degraded. */
  backupDiskMinFreeKb: number;
}

export const DEFAULT_READINESS_THRESHOLDS: Readonly<ReadinessThresholds> = Object.freeze({
  checkTimeoutMs: 3_000,
  databaseSlowMs: 500,
  boxSilentSeconds: DEFAULT_HEALTH_THRESHOLDS.deviceOfflineSeconds,
  claimedMaxSeconds: DEFAULT_HEALTH_THRESHOLDS.listingClaimedMaxSeconds,
  queuedMaxSeconds: 24 * 3600,
  loopMinStaleSeconds: 5 * 60,
  backupMaxAgeSeconds: 7 * 3600,
  backupDiskMinFreeKb: 50 * 1024 * 1024,
});

/** Where the cloud reads backup.sh's status (CLOUD_BACKUP_STATUS_FILE); set by the server. */
export interface ReadinessSettings {
  backupStatusFile?: string;
}

const settings = new WeakMap<Cloud, ReadinessSettings>();
export function attachReadinessSettings(cloud: Cloud, value: ReadinessSettings): void {
  settings.set(cloud, value);
}
export function detachReadinessSettings(cloud: Cloud): void {
  settings.delete(cloud);
}

class CheckTimeout extends Error {}

function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new CheckTimeout()), ms);
    timer.unref?.();
    Promise.resolve()
      .then(work)
      .then(
        (value) => (clearTimeout(timer), resolve(value)),
        (err: unknown) => (clearTimeout(timer), reject(err)),
      );
  });
}

const seconds = (ms: number) => Math.max(0, Math.round(ms / 1000));
const toIso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const ago = (s: number) => (s >= 7200 ? `${Math.round(s / 3600)} h` : s >= 120 ? `${Math.round(s / 60)} min` : `${s} s`);

/** The report. Only the Dreidas admin (platform_admin) may read it. */
export async function readinessReport(
  cloud: Cloud,
  staff: StaffPrincipal,
  opts: { now?: Date; thresholds?: Partial<ReadinessThresholds> } = {},
): Promise<ReadinessReport> {
  if (staff.role !== 'platform_admin') throw new HttpError(403, 'PLATFORM_ADMIN_ONLY');
  const th: ReadinessThresholds = { ...DEFAULT_READINESS_THRESHOLDS, ...opts.thresholds };
  const now = opts.now ?? new Date();
  const limit = `no answer within ${th.checkTimeoutMs / 1000} s`;

  async function run<T extends CheckBase>(work: () => Promise<Omit<T, 'took_ms'>>, failed: (summary: string) => Omit<T, 'took_ms'>): Promise<T> {
    const started = Date.now();
    let body: Omit<T, 'took_ms'>;
    try {
      body = await withTimeout(work, th.checkTimeoutMs);
    } catch (err) {
      body = failed(err instanceof CheckTimeout ? limit : 'the check failed');
    }
    return { ...body, took_ms: Date.now() - started } as T;
  }

  const [database, boxes, job_queue, backup] = await Promise.all([
    run<DatabaseCheck>(
      async () => {
        const started = performance.now();
        await cloud.db.one('SELECT 1 AS ok');
        const ms = Math.round(performance.now() - started);
        return ms > th.databaseSlowMs
          ? { status: 'degraded', summary: `slow: one query took ${ms} ms`, round_trip_ms: ms }
          : { status: 'ok', summary: `one query in ${ms} ms`, round_trip_ms: ms };
      },
      (why) => ({ status: 'degraded', summary: `database: ${why}`, round_trip_ms: null }),
    ),
    run<CheckBase & { boxes: BoxPoll[] }>(
      async () => {
        const rows = await cloud.db.query(
          `SELECT device_id, tenant_id, dealership_id, name, last_seen_at, inventory_agent_seen_at
             FROM devices WHERE status = 'ACTIVE' ORDER BY tenant_id, dealership_id, device_id`,
        );
        const list: BoxPoll[] = rows.map((r) => {
          const last = toIso(r['last_seen_at']);
          const age = last ? seconds(now.getTime() - Date.parse(last)) : null;
          return {
            device_id: String(r['device_id']),
            tenant_id: String(r['tenant_id']),
            dealership_id: String(r['dealership_id']),
            name: r['name'] == null ? null : String(r['name']),
            last_poll_at: last,
            poll_age_seconds: age,
            inventory_agent_seen_at: toIso(r['inventory_agent_seen_at']),
            status: age !== null && age <= th.boxSilentSeconds ? 'ok' : 'degraded',
          };
        });
        const silent = list.filter((b) => b.status === 'degraded').length;
        if (list.length === 0) return { status: 'ok', summary: 'no active box', boxes: list };
        return silent > 0
          ? { status: 'degraded', summary: `${silent} of ${list.length} boxes silent for over ${ago(th.boxSilentSeconds)}`, boxes: list }
          : { status: 'ok', summary: `${list.length} boxes polling`, boxes: list };
      },
      (why) => ({ status: 'degraded', summary: `boxes: ${why}`, boxes: [] }),
    ),
    run<CheckBase & { queues: QueueAge[] }>(
      async () => {
        // QUEUED jobs wait since they were made; a CLAIMED one since the box took it (health.ts counts the same way).
        const rows = await cloud.db.query(
          `SELECT kind, state, count(*) AS n,
                  min(CASE WHEN state = 'CLAIMED' THEN updated_at ELSE created_at END) AS oldest
             FROM jobs WHERE state IN ('QUEUED', 'CLAIMED') GROUP BY kind, state ORDER BY kind, state`,
        );
        const queues: QueueAge[] = rows.map((r) => {
          const state = String(r['state']) as QueueAge['state'];
          const oldest = toIso(r['oldest']) ?? now.toISOString();
          const age = seconds(now.getTime() - Date.parse(oldest));
          const max = state === 'CLAIMED' ? th.claimedMaxSeconds : th.queuedMaxSeconds;
          return { kind: String(r['kind']), state, count: Number(r['n']), oldest_at: oldest, oldest_age_seconds: age, status: age > max ? 'degraded' : 'ok' };
        });
        const stuck = queues.filter((q) => q.status === 'degraded');
        const waiting = queues.reduce((n, q) => n + q.count, 0);
        if (stuck.length > 0) {
          const words = stuck.map((q) => `${q.kind} ${q.state} for ${ago(q.oldest_age_seconds)}`).join('; ');
          return { status: 'degraded', summary: `not moving: ${words}`, queues };
        }
        return { status: 'ok', summary: waiting === 0 ? 'nothing waiting' : `${waiting} jobs waiting, none too long`, queues };
      },
      (why) => ({ status: 'degraded', summary: `job queue: ${why}`, queues: [] }),
    ),
    run<BackupCheck>(
      () => backupCheck(settings.get(cloud)?.backupStatusFile, now, th),
      (why) => ({ ...NO_BACKUP, status: 'degraded', summary: `backup status: ${why}` }),
    ),
  ]);

  const loops = loopStates(cloud);
  const loopCheck = (name: LoopName, label: string): LoopCheck => {
    const started = Date.now();
    const state = loops.get(name);
    const base = { interval_seconds: null, last_pass_finished_at: null, last_pass_ok: null, pass_age_seconds: null, running_since: null };
    if (!state) return { ...base, status: 'off', summary: `this cloud does not run the ${label}`, took_ms: 0 };
    const t = now.getTime();
    const staleS = Math.max(3 * seconds(state.intervalMs), th.loopMinStaleSeconds);
    const fields = {
      interval_seconds: seconds(state.intervalMs),
      last_pass_finished_at: state.lastFinishedAt === null ? null : new Date(state.lastFinishedAt).toISOString(),
      last_pass_ok: state.lastOk,
      pass_age_seconds: state.lastFinishedAt === null ? null : seconds(t - state.lastFinishedAt),
      running_since: state.passStartedAt === null ? null : new Date(state.passStartedAt).toISOString(),
    };
    let status: CheckStatus = 'ok';
    let summary: string;
    if (state.passStartedAt !== null && seconds(t - state.passStartedAt) > th.loopMinStaleSeconds) {
      status = 'degraded';
      summary = `a pass has been running for ${ago(seconds(t - state.passStartedAt))}`;
    } else if (state.lastOk === false) {
      status = 'degraded';
      summary = `the last pass failed (${ago(fields.pass_age_seconds ?? 0)} ago)`;
    } else if (state.intervalMs <= 0) {
      summary = state.lastFinishedAt === null ? 'runs after inventory runs only; no pass yet' : `runs after inventory runs only; last pass ${ago(fields.pass_age_seconds ?? 0)} ago`;
    } else if (state.lastFinishedAt === null) {
      const since = seconds(t - state.watchedSince);
      if (since > staleS) {
        status = 'degraded';
        summary = `no pass in the ${ago(since)} since the cloud started`;
      } else summary = 'just started: no pass yet';
    } else if ((fields.pass_age_seconds ?? 0) > staleS) {
      status = 'degraded';
      summary = `the last pass was ${ago(fields.pass_age_seconds ?? 0)} ago (every ${ago(fields.interval_seconds)})`;
    } else summary = `last pass ${ago(fields.pass_age_seconds ?? 0)} ago (every ${ago(fields.interval_seconds)})`;
    return { ...fields, status, summary, took_ms: Date.now() - started };
  };
  const listing_planner = loopCheck('listing_planner', 'listing planner');
  const inventory_scheduler = loopCheck('inventory_scheduler', 'inventory scheduler');

  const checks = { database, boxes, job_queue, listing_planner, inventory_scheduler, backup };
  const degraded = Object.values(checks).some((c) => c.status === 'degraded');
  return { status: degraded ? 'degraded' : 'ok', generated_at: now.toISOString(), checks };
}

const NO_BACKUP = {
  result: null,
  backup: null,
  started_at: null,
  finished_at: null,
  age_seconds: null,
  cloud_stopped_seconds: null,
  bytes: null,
  backup_disk_free_kb: null,
  detail: null,
} as const;

/** backup.sh's status/backup.json is small; anything larger is not it. */
const MAX_STATUS_BYTES = 16 * 1024;

async function readSmall(file: string): Promise<string | null> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(MAX_STATUS_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_STATUS_BYTES) throw new Error('too large');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

async function backupCheck(file: string | undefined, now: Date, th: ReadinessThresholds): Promise<Omit<BackupCheck, 'took_ms'>> {
  if (!file) return { ...NO_BACKUP, status: 'off', summary: 'no backup status file is set for this cloud (CLOUD_BACKUP_STATUS_FILE)' };
  let text: string | null;
  let parsed: unknown;
  try {
    text = await readSmall(file);
    if (text === null) return { ...NO_BACKUP, status: 'degraded', summary: 'no backup status yet: backup.sh has not written status/backup.json' };
    parsed = JSON.parse(text);
  } catch {
    return { ...NO_BACKUP, status: 'degraded', summary: 'the backup status cannot be read' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...NO_BACKUP, status: 'degraded', summary: 'the backup status cannot be read' };
  const s = parsed as Record<string, unknown>;
  const result: BackupCheck['result'] = s['result'] === 'ok' || s['result'] === 'failed' || s['result'] === 'refused' ? s['result'] : null;
  const backup = typeof s['backup'] === 'string' && /^backups\/[A-Za-z0-9._-]{1,80}$/.test(s['backup']) && !s['backup'].includes('..') ? s['backup'] : null;
  const finished = typeof s['finished_at'] === 'string' ? toIso(s['finished_at']) : null;
  const detail =
    typeof s['detail'] === 'string' && s['detail'].trim() !== ''
      ? s['detail'].replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200)
      : null;
  const fields = {
    result,
    backup,
    started_at: typeof s['started_at'] === 'string' ? toIso(s['started_at']) : null,
    finished_at: finished,
    age_seconds: finished ? seconds(now.getTime() - Date.parse(finished)) : null,
    cloud_stopped_seconds: count(s['cloud_stopped_seconds']),
    bytes: count(s['bytes']),
    backup_disk_free_kb: count(s['backup_disk_free_kb']),
    detail,
  };
  const problems: string[] = [];
  if (result === null) problems.push('the last backup result is unknown');
  else if (result !== 'ok') problems.push(`the last backup ${result}${detail ? `: ${detail}` : ''}`);
  if (finished === null) problems.push('no finish time');
  else if ((fields.age_seconds ?? 0) > th.backupMaxAgeSeconds) problems.push(`the last backup finished ${ago(fields.age_seconds ?? 0)} ago`);
  if (fields.backup_disk_free_kb !== null && fields.backup_disk_free_kb < th.backupDiskMinFreeKb)
    problems.push(`the backup disk has ${Math.round(fields.backup_disk_free_kb / 1024 / 1024)} GB free`);
  if (problems.length > 0) return { ...fields, status: 'degraded', summary: problems.join('; ') };
  const free = fields.backup_disk_free_kb === null ? '' : `, ${Math.round(fields.backup_disk_free_kb / 1024 / 1024)} GB free on the backup disk`;
  return { ...fields, status: 'ok', summary: `last backup verified ${ago(fields.age_seconds ?? 0)} ago${free}` };
}

/** GET /v1/admin/readiness: the report as JSON (200 whether ok or degraded); 401 without staff sign-in, 403 below admin. */
export function readinessRoutes(router: Router, cloud: Cloud): void {
  router.get('/v1/admin/readiness', async (ctx: RouteContext) => {
    const token = bearerToken(ctx.req);
    const staff = token ? await authenticateStaff(cloud, token) : null;
    if (!staff) throw new HttpError(401, 'STAFF_AUTH_REQUIRED');
    sendJson(ctx.res, 200, await readinessReport(cloud, staff));
  });
}
