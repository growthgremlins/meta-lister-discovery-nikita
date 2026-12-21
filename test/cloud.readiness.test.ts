// The cloud's readiness report (#453): more than HTTP 200. Database round trip, last poll per box, the oldest QUEUED and
// CLAIMED job by kind, the listing planner's and the inventory scheduler's last pass, and the last backup as backup.sh
// wrote it to status/backup.json. Staff-only (the Dreidas admin), read only, no secrets and no buyer data; a slow, failed
// or missing check reports degraded and never throws. SIMULATED: synthetic dealerships and boxes on in-memory PGlite, a
// backup status file in a temp folder, the cloud on 127.0.0.1 port 0. Nothing talks to cloudhost, Facebook or GHL.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, DevicePrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { requestListingCreate } from '../src/cloud/services/jobs.js';
import { startListingPlanner } from '../src/cloud/services/listing-planner/index.js';
import { loopStates, watchLoop, unwatchLoop } from '../src/cloud/services/loop-passes.js';
import { attachReadinessSettings, detachReadinessSettings, readinessReport, type ReadinessReport } from '../src/cloud/services/readiness.js';
import { createDealership, createStaffUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

const NOW = new Date('2026-12-12T12:00:00.000Z');
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const BUYER_TEXT = 'Hi, is the Camry still available? Call me at 555-0142, Jordan';

let t: TestCloud;
let server: CloudServer;
let adminToken: string;
let tenantToken: string;
let statusDir: string;
let statusFile: string;

/** A cloud object of its own over the same database: its own loop and settings registry, so tests do not meet. */
const freshCloud = (db = t.cloud.db): Cloud => ({ ...t.cloud, db });

function writeBackupStatus(fields: Record<string, unknown> | string): void {
  writeFileSync(statusFile, typeof fields === 'string' ? fields : `${JSON.stringify(fields)}\n`);
}
const okBackup = (over: Record<string, unknown> = {}) => ({
  result: 'ok',
  backup: 'backups/20261212-060000',
  started_at: ago(3700),
  finished_at: ago(3600),
  cloud_stopped_seconds: 41,
  bytes: 5_100_000_000,
  backup_disk_free_kb: 800 * 1024 * 1024,
  detail: 'checked against SHA256SUMS on the backup disk',
  ...over,
});

async function beat(device: DevicePrincipal) {
  await recordHeartbeat(t.cloud, device, { agent_version: '0.9.0', protocol_version: PROTOCOL_VERSION, accounts: [], stats: { rss_mb: 100 } });
}

/** A healthy cloud: every box just polled, both loops just passed, a backup verified an hour ago, nothing queued. */
async function healthyCloud(): Promise<Cloud> {
  const cloud = freshCloud();
  attachReadinessSettings(cloud, { backupStatusFile: statusFile });
  writeBackupStatus(okBackup());
  for (const name of ['listing_planner', 'inventory_scheduler'] as const) {
    const loop = watchLoop(cloud, name, 60_000, NOW.getTime() - 3600_000);
    loop.began(NOW.getTime() - 31_000);
    loop.ended(true, NOW.getTime() - 30_000);
  }
  return cloud;
}

const report = (cloud: Cloud, thresholds = {}): Promise<ReadinessReport> => readinessReport(cloud, t.admin, { now: NOW, thresholds });

beforeAll(async () => {
  t = await openTestCloud();
  statusDir = mkdtempSync(path.join(tmpdir(), 'meta-lister-readiness-'));
  statusFile = path.join(statusDir, 'backup.json');
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger, readiness: { backupStatusFile: statusFile } });
  adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
  await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'readiness-tenant@synthetic.test', role: 'tenant_admin', password: 'readiness-tenant-1' });
  tenantToken = (await staffLogin(t.cloud, 'readiness-tenant@synthetic.test', 'readiness-tenant-1'))!.token;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
  rmSync(statusDir, { recursive: true, force: true });
});

describe('a healthy cloud', () => {
  it('is ok, with every check and its numbers', async () => {
    const cloud = await healthyCloud();
    // The boxes' heartbeats are written with the database clock: the box check is judged by a clock that matches.
    await sql("UPDATE devices SET last_seen_at = $1 WHERE status = 'ACTIVE'", [ago(10)]);
    const r = await report(cloud);
    expect(r.status, JSON.stringify(r.checks, null, 1)).toBe('ok');
    expect(r.generated_at).toBe(NOW.toISOString());
    expect(r.checks.database.status).toBe('ok');
    expect(r.checks.database.round_trip_ms).toBeGreaterThanOrEqual(0);
    expect(r.checks.listing_planner).toMatchObject({ status: 'ok', interval_seconds: 60, last_pass_ok: true, last_pass_finished_at: ago(30), running_since: null });
    expect(r.checks.inventory_scheduler.status).toBe('ok');
    expect(r.checks.backup).toMatchObject({
      status: 'ok',
      result: 'ok',
      backup: 'backups/20261212-060000',
      finished_at: ago(3600),
      age_seconds: 3600,
      cloud_stopped_seconds: 41,
      bytes: 5_100_000_000,
      backup_disk_free_kb: 800 * 1024 * 1024,
    });
    for (const check of Object.values(r.checks)) {
      expect(typeof check.summary).toBe('string');
      expect(check.took_ms).toBeGreaterThanOrEqual(0);
    }
  });
});

const sql = (text: string, params: unknown[] = []) => t.cloud.db.query(text, params);

describe('boxes: last poll per box', () => {
  it('lists every active box with its last poll; a silent one is degraded, a revoked one is left out', async () => {
    const dealershipId = (await createDealership(t.cloud, t.tenantId, 'Readiness Motors')).dealership_id;
    const { device: live } = await pairTestDevice(t, dealershipId);
    const { device: silent } = await pairTestDevice(t, dealershipId);
    const { device: revoked } = await pairTestDevice(t, dealershipId);
    await beat(live);
    await sql('UPDATE devices SET last_seen_at = $2 WHERE device_id = $1', [live.deviceId, ago(20)]);
    await sql('UPDATE devices SET last_seen_at = $2 WHERE device_id = $1', [silent.deviceId, ago(600)]);
    await sql("UPDATE devices SET status = 'REVOKED', revoked_at = now() WHERE device_id = $1", [revoked.deviceId]);
    const r = await report(await healthyCloud());
    const boxes = r.checks.boxes;
    const byId = new Map(boxes.boxes.map((b) => [b.device_id, b]));
    expect(byId.get(live.deviceId)).toMatchObject({ status: 'ok', dealership_id: dealershipId, tenant_id: t.tenantId, last_poll_at: ago(20), poll_age_seconds: 20 });
    expect(byId.get(silent.deviceId)).toMatchObject({ status: 'degraded', poll_age_seconds: 600 });
    expect(byId.has(revoked.deviceId)).toBe(false);
    expect(boxes.status).toBe('degraded');
    expect(boxes.summary).toMatch(/silent/i);
    expect(r.status).toBe('degraded');
    // Back to healthy once it polls again.
    await sql('UPDATE devices SET last_seen_at = $2 WHERE device_id = $1', [silent.deviceId, ago(5)]);
    const after = await report(await healthyCloud());
    expect(after.checks.boxes.boxes.find((b) => b.device_id === silent.deviceId)?.status).toBe('ok');
  });

  it('a box that never polled is degraded', async () => {
    const dealershipId = (await createDealership(t.cloud, t.tenantId, 'Readiness Never Motors')).dealership_id;
    const { device } = await pairTestDevice(t, dealershipId);
    await sql('UPDATE devices SET last_seen_at = NULL WHERE device_id = $1', [device.deviceId]);
    const box = (await report(await healthyCloud())).checks.boxes.boxes.find((b) => b.device_id === device.deviceId);
    expect(box).toMatchObject({ status: 'degraded', last_poll_at: null, poll_age_seconds: null });
    await sql("UPDATE devices SET status = 'REVOKED', revoked_at = now() WHERE device_id = $1", [device.deviceId]);
  });
});

describe('job queue: the oldest QUEUED and CLAIMED job by kind', () => {
  it('reports count and age per kind and state; an old CLAIMED or a day-old QUEUED job is degraded', async () => {
    await sql("UPDATE devices SET last_seen_at = $1 WHERE status = 'ACTIVE'", [ago(1)]);
    const dealershipId = (await createDealership(t.cloud, t.tenantId, 'Readiness Queue Motors')).dealership_id;
    const { device } = await pairTestDevice(t, dealershipId);
    await sql('UPDATE devices SET last_seen_at = $2 WHERE device_id = $1', [device.deviceId, ago(1)]);
    const account = await addTestAccount(t, device);
    const vehicle = await addTestVehicle(t, dealershipId);
    const job = (await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle['vehicle_id'] as string })).job;
    const jobId = job['job_id'] as string;
    // A buyer's words in the payload must never reach the report.
    await sql(`UPDATE jobs SET payload = jsonb_set(payload, '{buyer_note}', to_jsonb($2::text)), created_at = $3 WHERE job_id = $1`, [jobId, BUYER_TEXT, ago(1200)]);

    let r = await report(await healthyCloud());
    const queued = r.checks.job_queue.queues.find((q) => q.kind === 'CREATE_LISTING' && q.state === 'QUEUED');
    expect(queued).toMatchObject({ count: 1, oldest_at: ago(1200), oldest_age_seconds: 1200, status: 'ok' });
    expect(r.checks.job_queue.status).toBe('ok');
    expect(JSON.stringify(r)).not.toContain('555-0142');
    expect(JSON.stringify(r)).not.toContain('Jordan');

    // A day and more waiting: the queue is not moving.
    await sql('UPDATE jobs SET created_at = $2 WHERE job_id = $1', [jobId, ago(25 * 3600)]);
    r = await report(await healthyCloud());
    expect(r.checks.job_queue.status).toBe('degraded');
    expect(r.checks.job_queue.queues.find((q) => q.kind === 'CREATE_LISTING' && q.state === 'QUEUED')?.status).toBe('degraded');

    // Claimed by the box and not started for longer than the health threshold (30 min).
    await sql("UPDATE jobs SET state = 'CLAIMED', updated_at = $2, created_at = $3 WHERE job_id = $1", [jobId, ago(45 * 60), ago(50 * 60)]);
    r = await report(await healthyCloud());
    const claimed = r.checks.job_queue.queues.find((q) => q.kind === 'CREATE_LISTING' && q.state === 'CLAIMED');
    expect(claimed).toMatchObject({ count: 1, oldest_age_seconds: 45 * 60, status: 'degraded' });
    expect(r.checks.job_queue.summary).toMatch(/CLAIMED/);
    expect(r.status).toBe('degraded');
    await sql("UPDATE jobs SET state = 'CANCELLED', finished_at = now() WHERE job_id = $1", [jobId]);
    expect((await report(await healthyCloud())).checks.job_queue.status).toBe('ok');
  });
});

describe('the listing planner and the inventory scheduler: last pass', () => {
  it('off when this cloud does not run the loop', async () => {
    const cloud = freshCloud();
    const r = await report(cloud);
    expect(r.checks.listing_planner).toMatchObject({ status: 'off', interval_seconds: null, last_pass_finished_at: null });
    expect(r.checks.inventory_scheduler.status).toBe('off');
  });

  it('degraded when the last pass is late, a pass hangs, the last pass failed, or none came since the start', async () => {
    const cases: Array<{ label: string; set: (loop: ReturnType<typeof watchLoop>) => void; status: 'ok' | 'degraded'; says: RegExp }> = [
      { label: 'just started, no pass yet', set: () => undefined, status: 'ok', says: /no pass yet/i },
      { label: 'late', set: (l) => (l.began(NOW.getTime() - 3601_000), l.ended(true, NOW.getTime() - 3600_000)), status: 'degraded', says: /60 min ago/ },
      { label: 'hanging', set: (l) => (l.ended(true, NOW.getTime() - 900_000), l.began(NOW.getTime() - 899_000)), status: 'degraded', says: /running for 15 min/ },
      { label: 'failed', set: (l) => (l.began(NOW.getTime() - 20_000), l.ended(false, NOW.getTime() - 10_000)), status: 'degraded', says: /failed/i },
    ];
    for (const c of cases) {
      const cloud = freshCloud();
      const loop = watchLoop(cloud, 'listing_planner', 60_000, NOW.getTime() - 120_000);
      c.set(loop);
      const check = (await report(cloud)).checks.listing_planner;
      expect(check.status, c.label).toBe(c.status);
      expect(check.summary, c.label).toMatch(c.says);
    }
    const quiet = freshCloud();
    watchLoop(quiet, 'inventory_scheduler', 60_000, NOW.getTime() - 3600_000);
    const check = (await report(quiet)).checks.inventory_scheduler;
    expect(check.status).toBe('degraded');
    expect(check.summary).toMatch(/no pass/i);
  });

  it('the planner loop reports its passes; the server watches the loops it runs and lets go when it closes', async () => {
    const cloud = freshCloud();
    const recorder = watchLoop(cloud, 'listing_planner', 0);
    const planner = startListingPlanner({ cloud, intervalMs: 0, logger: silentLogger, passes: recorder });
    await planner.runOnce();
    const state = loopStates(cloud).get('listing_planner');
    expect(state?.lastOk).toBe(true);
    expect(state?.lastFinishedAt).toBeGreaterThan(0);
    expect(state?.passStartedAt).toBeNull();
    await planner.close();
    unwatchLoop(cloud, recorder);
    expect(loopStates(cloud).has('listing_planner')).toBe(false);

    const own = freshCloud();
    const s = await startCloudServer({ cloud: own, reaperIntervalMs: 0, logger: silentLogger, listingPlanner: { intervalMs: 0 } });
    try {
      expect(loopStates(own).get('listing_planner')?.intervalMs).toBe(0);
      expect(loopStates(own).has('inventory_scheduler')).toBe(false);
      const check = (await report(own)).checks.listing_planner;
      expect(check.status).toBe('ok');
      expect(check.summary).toMatch(/after inventory runs only/i);
    } finally {
      await s.close();
    }
    expect(loopStates(own).has('listing_planner')).toBe(false);
  });
});

describe('backups: status/backup.json from backup.sh', () => {
  const cases: Array<{ label: string; write: Record<string, unknown> | string | null; status: 'ok' | 'degraded'; says: RegExp }> = [
    { label: 'missing file', write: null, status: 'degraded', says: /no backup status/i },
    { label: 'not JSON', write: '{"result":"ok", oops', status: 'degraded', says: /cannot be read/i },
    { label: 'failed', write: okBackup({ result: 'failed', detail: 'the copy on the backup disk does not match SHA256SUMS' }), status: 'degraded', says: /failed.*SHA256SUMS/ },
    { label: 'refused', write: okBackup({ result: 'refused', detail: 'backups/ is not the link to /srv/data' }), status: 'degraded', says: /refused/ },
    { label: 'too old', write: okBackup({ finished_at: ago(8 * 3600) }), status: 'degraded', says: /8 h ago/ },
    { label: 'no finish time', write: okBackup({ finished_at: null }), status: 'degraded', says: /no finish time/i },
    { label: 'backup disk low', write: okBackup({ backup_disk_free_kb: 20 * 1024 * 1024 }), status: 'degraded', says: /20 GB free/ },
    { label: 'unknown result', write: okBackup({ result: 'maybe' }), status: 'degraded', says: /unknown/i },
  ];
  for (const c of cases) {
    it(`${c.label}: ${c.status}`, async () => {
      const cloud = await healthyCloud();
      if (c.write === null) rmSync(statusFile, { force: true });
      else writeBackupStatus(c.write);
      const r = await report(cloud);
      expect(r.checks.backup.status, r.checks.backup.summary).toBe(c.status);
      expect(r.checks.backup.summary).toMatch(c.says);
      expect(r.status).toBe('degraded');
    });
  }

  it('off without a status file setting; odd values are dropped and the detail is cut short', async () => {
    const cloud = freshCloud();
    expect((await report(cloud)).checks.backup).toMatchObject({ status: 'off', result: null, finished_at: null });
    attachReadinessSettings(cloud, { backupStatusFile: statusFile });
    writeBackupStatus(okBackup({ backup: '../../etc/passwd', bytes: -5, cloud_stopped_seconds: 'forty', detail: `line one\nline two\u0007 ${'x'.repeat(500)}` }));
    const check = (await report(cloud)).checks.backup;
    expect(check.status).toBe('ok');
    expect(check.backup).toBeNull();
    expect(check.bytes).toBeNull();
    expect(check.cloud_stopped_seconds).toBeNull();
    expect(check.detail).not.toMatch(/[\n\u0007]/);
    expect(check.detail!.length).toBeLessThanOrEqual(200);
    detachReadinessSettings(cloud);
    expect((await report(cloud)).checks.backup.status).toBe('off');
  });

  it('a status file far too large is not read', async () => {
    const cloud = await healthyCloud();
    writeBackupStatus(JSON.stringify({ ...okBackup(), padding: 'x'.repeat(200_000) }));
    const check = (await report(cloud)).checks.backup;
    expect(check.status).toBe('degraded');
    expect(check.summary).toMatch(/cannot be read/i);
  });
});

describe('a slow or broken check reports degraded and never throws', () => {
  it('a database that does not answer: degraded within the timeout, the other checks still answer', async () => {
    const hang = () => new Promise<never>(() => undefined);
    const db = { ...t.cloud.db, kind: t.cloud.db.kind, one: hang, query: hang } as typeof t.cloud.db;
    const cloud = freshCloud(db);
    attachReadinessSettings(cloud, { backupStatusFile: statusFile });
    writeBackupStatus(okBackup());
    const started = Date.now();
    const r = await readinessReport(cloud, t.admin, { now: NOW, thresholds: { checkTimeoutMs: 200 } });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.status).toBe('degraded');
    expect(r.checks.database).toMatchObject({ status: 'degraded', round_trip_ms: null });
    expect(r.checks.database.summary).toMatch(/no answer within 0\.2 s/i);
    expect(r.checks.boxes).toMatchObject({ status: 'degraded', boxes: [] });
    expect(r.checks.job_queue).toMatchObject({ status: 'degraded', queues: [] });
    expect(r.checks.backup.status).toBe('ok');
  });

  it('a database that fails: degraded, with no error text from the database', async () => {
    const fail = () => Promise.reject(new Error('relation "devices" does not exist at character 42 password=hunter2'));
    const db = { ...t.cloud.db, kind: t.cloud.db.kind, one: fail, query: fail } as typeof t.cloud.db;
    const r = await readinessReport(freshCloud(db), t.admin, { now: NOW });
    expect(r.status).toBe('degraded');
    for (const check of [r.checks.database, r.checks.boxes, r.checks.job_queue]) expect(check.status).toBe('degraded');
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(JSON.stringify(r)).not.toContain('relation');
  });

  it('a slow database answer counts as degraded', async () => {
    const slowOne = async <T>(text: string, params?: unknown[]) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return t.cloud.db.one<T>(text, params);
    };
    const db = { ...t.cloud.db, kind: t.cloud.db.kind, one: slowOne, query: t.cloud.db.query.bind(t.cloud.db) } as typeof t.cloud.db;
    const check = (await readinessReport(freshCloud(db), t.admin, { now: NOW, thresholds: { databaseSlowMs: 20 } })).checks.database;
    expect(check.status).toBe('degraded');
    expect(check.round_trip_ms).toBeGreaterThanOrEqual(20);
    expect(check.summary).toMatch(/slow/i);
  });
});

describe('who may read it', () => {
  it('the service refuses anyone but the Dreidas admin', async () => {
    const tenantStaff = { kind: 'staff' as const, userId: 'u_x', tenantId: t.tenantId, role: 'tenant_admin' as const };
    await expect(readinessReport(t.cloud, tenantStaff)).rejects.toMatchObject({ status: 403 });
  });

  it('GET /v1/admin/readiness: 401 without a token, 403 for tenant staff, the report for the platform admin', async () => {
    const none = await fetch(`${server.url}/v1/admin/readiness`);
    expect(none.status).toBe(401);
    const tenant = await fetch(`${server.url}/v1/admin/readiness`, { headers: { authorization: `Bearer ${tenantToken}` } });
    expect(tenant.status).toBe(403);
    expect(await tenant.json()).toMatchObject({ error: 'PLATFORM_ADMIN_ONLY' });
    writeBackupStatus(okBackup({ finished_at: new Date().toISOString() }));
    const res = await fetch(`${server.url}/v1/admin/readiness`, { headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ReadinessReport;
    expect(['ok', 'degraded']).toContain(body.status);
    expect(Object.keys(body.checks).sort()).toEqual(['backup', 'boxes', 'database', 'inventory_scheduler', 'job_queue', 'listing_planner']);
    // The server was started with the status file: the backup check reads it.
    expect(body.checks.backup.result).toBe('ok');
    const text = JSON.stringify(body);
    for (const secret of [adminToken, tenantToken, 'admin-pass-1', BUYER_TEXT]) expect(text).not.toContain(secret);
  });
});
