import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { dealershipDiagnostics } from '../src/cloud/services/diagnostics.js';
import {
  parseStatsSample,
  pruneDeviceStats,
  recordDeviceStats,
  SAMPLE_INTERVAL_MS,
  STATS_RETENTION_DAYS,
} from '../src/cloud/services/device-stats.js';
import { createDealership, createStaffUser, createTenant, staffLogin } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, type Heartbeat } from '../src/shared/protocol.js';
import { openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;
let otherTenantId: string;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  const other = await createTenant(t.cloud, 'Other Tenant B');
  otherTenantId = other.tenant_id;
  await createDealership(t.cloud, other.tenant_id, 'Other Motors B');
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const T0 = Date.parse('2026-11-24T10:00:00Z');
const MIN = 60_000;

/** A heartbeat of three accounts, `running` of them with a running browser. */
function beat(stats: Record<string, unknown> | undefined, running = 0): Heartbeat {
  return {
    agent_version: 'test',
    protocol_version: PROTOCOL_VERSION,
    accounts: Array.from({ length: 3 }, (_, i) => ({
      account_id: `acc_${i}`,
      session_state: 'LOGGED_IN' as const,
      browser: i < running ? ('RUNNING' as const) : ('STOPPED' as const),
    })),
    ...(stats ? { stats } : {}),
  };
}

const good = (over: Record<string, unknown> = {}) => ({
  rss_mb: 200,
  host_free_mb: 9000,
  host_total_mb: 15890,
  load: [0.5, 0.4, 0.3],
  busy_accounts: 1,
  uptime_s: 100,
  ...over,
});

const samples = (deviceId: string) => t.cloud.db.query('SELECT * FROM device_stats WHERE device_id = $1 ORDER BY at', [deviceId]);

describe('parseStatsSample', () => {
  it('reads the numbers a worker sends and counts running browsers, nothing else from the accounts', () => {
    expect(parseStatsSample(beat(good(), 2))).toEqual({
      hostFreeMb: 9000,
      hostTotalMb: 15890,
      load1: 0.5,
      workerRssMb: 200,
      busyAccounts: 1,
      browsersRunning: 2,
    });
  });

  it('refuses stats that are missing, not numbers, negative, infinite or impossible', () => {
    expect(parseStatsSample(beat(undefined))).toBeNull();
    expect(parseStatsSample(beat({}))).toBeNull();
    expect(parseStatsSample(beat(good({ host_free_mb: '9000' })))).toBeNull();
    expect(parseStatsSample(beat(good({ host_free_mb: -1 })))).toBeNull();
    expect(parseStatsSample(beat(good({ host_free_mb: null })))).toBeNull();
    expect(parseStatsSample(beat(good({ host_total_mb: 0 })))).toBeNull();
    expect(parseStatsSample(beat(good({ host_total_mb: 99_000_000 })))).toBeNull();
    expect(parseStatsSample(beat(good({ host_free_mb: 20000 })))).toBeNull(); // more free than total
    expect(parseStatsSample(beat(good({ load: [Number.NaN, 0, 0] })))).toBeNull();
    expect(parseStatsSample(beat(good({ load: [Number.POSITIVE_INFINITY, 0, 0] })))).toBeNull();
    expect(parseStatsSample(beat(good({ load: [-0.1, 0, 0] })))).toBeNull();
    expect(parseStatsSample(beat(good({ load: [100000, 0, 0] })))).toBeNull();
    expect(parseStatsSample(beat(good({ load: 'high' })))).toBeNull();
    expect(parseStatsSample(beat(good({ load: [] })))).toBeNull();
    expect(parseStatsSample(beat(good({ rss_mb: -5 })))).toBeNull();
  });

  it('keeps a sample when the optional worker numbers are absent', () => {
    expect(parseStatsSample(beat({ host_free_mb: 100, host_total_mb: 200, load: [1, 1, 1] }))).toMatchObject({
      workerRssMb: null,
      busyAccounts: null,
    });
  });
});

describe('sampling from heartbeats', () => {
  it('stores the first heartbeat, then at most one sample every 5 minutes, carrying the lowest free memory and highest load', async () => {
    const { device } = await pairTestDevice(t);
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 9000, load: [0.5, 0, 0] }), 1), T0);
    expect(await samples(device.deviceId)).toHaveLength(1);
    // Inside the interval: nothing is stored, but the peak is remembered.
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 3000, load: [3.5, 0, 0] }), 3), T0 + 1 * MIN);
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 8000, load: [0.2, 0, 0] }), 1), T0 + 2 * MIN);
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 8500, load: [0.1, 0, 0] }), 0), T0 + SAMPLE_INTERVAL_MS - 1);
    expect(await samples(device.deviceId)).toHaveLength(1);
    // At the interval: one sample with the lowest free memory and highest load seen since the last one.
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 8800, load: [0.3, 0, 0] }), 1), T0 + SAMPLE_INTERVAL_MS);
    const rows = await samples(device.deviceId);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ host_free_mb: 3000, host_total_mb: 15890, browsers_running: 3, tenant_id: t.tenantId, dealership_id: t.dealershipId });
    expect(Number(rows[1]!['load1'])).toBeCloseTo(3.5);
    expect(new Date(rows[1]!['at']).getTime()).toBe(T0 + SAMPLE_INTERVAL_MS);
    // The carry-over starts again after a stored sample.
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 7000, load: [0.9, 0, 0] }), 1), T0 + 2 * SAMPLE_INTERVAL_MS);
    expect((await samples(device.deviceId))[2]).toMatchObject({ host_free_mb: 7000, browsers_running: 1 });
  });

  it('stores nothing for bad stats, never throws, and the heartbeat is still accepted', async () => {
    const { device } = await pairTestDevice(t);
    const answer = await recordHeartbeat(t.cloud, device, beat(good({ host_free_mb: 'lots', load: ['x'] }), 1));
    expect(answer.accounts).toBeDefined();
    await recordHeartbeat(t.cloud, device, beat(undefined));
    await recordDeviceStats(t.cloud, device, beat({ host_free_mb: -4 }), T0);
    expect(await samples(device.deviceId)).toHaveLength(0);
    expect((await t.cloud.db.one('SELECT last_seen_at FROM devices WHERE device_id = $1', [device.deviceId]))!['last_seen_at']).not.toBeNull();
  });

  it('a bad heartbeat does not disturb the carry-over of good ones', async () => {
    const { device } = await pairTestDevice(t);
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 9000 })), T0);
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 2000 })), T0 + MIN);
    await recordDeviceStats(t.cloud, device, beat({ host_free_mb: -1 }), T0 + 2 * MIN);
    await recordDeviceStats(t.cloud, device, beat(good({ host_free_mb: 9000 })), T0 + SAMPLE_INTERVAL_MS);
    expect((await samples(device.deviceId))[1]).toMatchObject({ host_free_mb: 2000 });
  });

  it('a failed insert keeps the peak and the next heartbeat stores it, and the failing database never refuses the heartbeat', async () => {
    const { device } = await pairTestDevice(t);
    let failures = 1;
    const flaky: Cloud = {
      ...t.cloud,
      db: new Proxy(t.cloud.db, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (sql: string, params?: unknown[]) => {
              if (sql.includes('INSERT INTO device_stats') && failures-- > 0) throw new Error('connection reset');
              return target.query(sql, params);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }),
    };
    // The first beat of the process carries the low point and its insert fails: nothing stored, nothing thrown.
    await expect(recordDeviceStats(flaky, device, beat(good({ host_free_mb: 2000, load: [4.5, 0, 0] }), 3), T0)).resolves.toBeUndefined();
    expect(await samples(device.deviceId)).toHaveLength(0);
    // One minute later, a calm beat: the sample is retried at once (not 5 minutes later) and still holds the earlier peak.
    await recordDeviceStats(flaky, device, beat(good({ host_free_mb: 9000, load: [0.1, 0, 0] }), 1), T0 + MIN);
    const rows = await samples(device.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ host_free_mb: 2000, browsers_running: 3 });
    expect(Number(rows[0]!['load1'])).toBeCloseTo(4.5);
    expect(new Date(rows[0]!['at']).getTime()).toBe(T0 + MIN);
    // After the retry succeeded the normal interval applies again.
    await recordDeviceStats(flaky, device, beat(good({ host_free_mb: 1000 }), 1), T0 + 2 * MIN);
    expect(await samples(device.deviceId)).toHaveLength(1);
  });

  it('samples through recordHeartbeat, and never stores an account name or id', async () => {
    const { device } = await pairTestDevice(t);
    await recordHeartbeat(t.cloud, device, beat(good(), 2));
    const rows = await samples(device.deviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ browsers_running: 2 });
    expect(JSON.stringify(rows)).not.toContain('acc_');
    const columns = (await t.cloud.db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'device_stats'")).map((r) => r['column_name']);
    expect(columns.sort()).toEqual(['at', 'browsers_running', 'busy_accounts', 'dealership_id', 'device_id', 'host_free_mb', 'host_total_mb', 'load1', 'tenant_id', 'worker_rss_mb']);
  });

  it('a heartbeat with odd stats objects still passes through recordHeartbeat', async () => {
    const { device } = await pairTestDevice(t);
    await expect(
      recordHeartbeat(t.cloud, device, { agent_version: 'x', protocol_version: PROTOCOL_VERSION, accounts: [], stats: { host_free_mb: { evil: true } } }),
    ).resolves.toBeDefined();
  });
});

describe('retention', () => {
  it('deletes samples older than 90 days and keeps newer ones', async () => {
    const { device } = await pairTestDevice(t);
    const now = Date.now();
    const insert = (daysAgo: number) =>
      t.cloud.db.query(
        `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, browsers_running)
         VALUES ($1, $2, $3, $4, 1000, 8000, 0.5, 0)`,
        [device.deviceId, device.tenantId, device.dealershipId, new Date(now - daysAgo * 86_400_000)],
      );
    await insert(STATS_RETENTION_DAYS + 1);
    await insert(STATS_RETENTION_DAYS + 30);
    await insert(STATS_RETENTION_DAYS - 1);
    await insert(1);
    expect(await pruneDeviceStats(t.cloud, now)).toBeGreaterThanOrEqual(2);
    expect(await samples(device.deviceId)).toHaveLength(2);
  });
});

async function login(email: string, password: string) {
  return (await staffLogin(t.cloud, email, password))!.token;
}

async function api(token: string, url: string) {
  const res = await fetch(server.url + url, { headers: { authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe('GET /v1/admin/devices/:id/stats', () => {
  it('answers platform admins and the tenant admins of that box; operators 403; another tenant and unknown ids 404; bad days 400', async () => {
    const { device } = await pairTestDevice(t);
    const now = Date.now();
    for (const [daysAgo, free] of [[0.5, 4000], [3, 2500], [20, 1000]] as const) {
      await t.cloud.db.query(
        `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, worker_rss_mb, busy_accounts, browsers_running)
         VALUES ($1, $2, $3, $4, $5, 15890, 1.5, 300, 1, 2)`,
        [device.deviceId, device.tenantId, device.dealershipId, new Date(now - daysAgo * 86_400_000), free],
      );
    }
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'a-admin@stats.test', role: 'tenant_admin', password: 'tenant-a-pass-1' });
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'a-op@stats.test', role: 'operator', password: 'tenant-a-pass-2' });
    await createStaffUser(t.cloud, { tenantId: otherTenantId, email: 'b-admin@stats.test', role: 'tenant_admin', password: 'tenant-b-pass-1' });
    const platform = await login('ops@dreidas.test', 'admin-pass-1');
    const tenantAdmin = await login('a-admin@stats.test', 'tenant-a-pass-1');
    const operator = await login('a-op@stats.test', 'tenant-a-pass-2');
    const otherAdmin = await login('b-admin@stats.test', 'tenant-b-pass-1');
    const path = `/v1/admin/devices/${device.deviceId}/stats`;

    const day = await api(platform, `${path}?days=1`);
    expect(day.status).toBe(200);
    expect(day.json).toMatchObject({ device_id: device.deviceId, days: 1 });
    expect(day.json.samples).toHaveLength(1);
    expect(day.json.samples[0]).toMatchObject({ host_free_mb: 4000, host_total_mb: 15890, load1: 1.5, worker_rss_mb: 300, busy_accounts: 1, browsers_running: 2 });
    expect(typeof day.json.samples[0].at).toBe('string');
    expect(Object.keys(day.json.samples[0]).sort()).toEqual(['at', 'browsers_running', 'busy_accounts', 'host_free_mb', 'host_total_mb', 'load1', 'worker_rss_mb']);
    expect((await api(tenantAdmin, `${path}?days=7`)).json.samples.map((s: { host_free_mb: number }) => s.host_free_mb)).toEqual([2500, 4000]); // oldest first
    expect((await api(tenantAdmin, `${path}?days=90`)).json.samples).toHaveLength(3);
    expect((await api(tenantAdmin, path)).json.days).toBe(7); // the default

    expect((await api(operator, path)).status).toBe(403);
    expect((await api(otherAdmin, path)).status).toBe(404);
    expect((await api(platform, '/v1/admin/devices/dev_nope/stats')).status).toBe(404);
    for (const bad of ['0', '91', '-1', 'x', '1.5', '']) expect((await api(platform, `${path}?days=${bad}`)).status).toBe(400);
    expect((await fetch(server.url + path)).status).toBe(401);
  });
});

describe('devices page and diagnostics', () => {
  async function signIn(email: string, password: string) {
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    const res = await client.postForm('/admin/login', { email, password, csrf, next: '' });
    expect(res.status).toBe(303);
    return client;
  }

  it('says in plain words how much memory is free now, the lowest in 24 h and 7 days, and the busiest moment', async () => {
    const { device } = await pairTestDevice(t);
    const now = Date.now();
    await recordHeartbeat(t.cloud, device, beat(good({ host_free_mb: 6543, host_total_mb: 15890 }), 1));
    // The first heartbeat stored a sample just now; add older ones.
    for (const [daysAgo, free, browsers, load] of [[0.2, 3100, 4, 2.25], [3, 1800, 6, 3.5], [10, 500, 9, 9]] as const) {
      await t.cloud.db.query(
        `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, browsers_running)
         VALUES ($1, $2, $3, $4, $5, 15890, $6, $7)`,
        [device.deviceId, device.tenantId, device.dealershipId, new Date(now - daysAgo * 86_400_000), free, load, browsers],
      );
    }
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'page@stats.test', role: 'operator', password: 'page-pass-1' });
    const page = await (await signIn('page@stats.test', 'page-pass-1')).text('/admin/devices');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Memory free now: 6.5 GB of 15.9 GB');
    expect(page.body).toContain('Lowest free memory: last 24 h 3.1 GB, last 7 days 1.8 GB');
    expect(page.body).toContain('Busiest: 6 browsers running at once, load 3.5');
  });

  it('says there is not enough data for a box with no samples, and shows nothing of another tenant', async () => {
    const mine = await pairTestDevice(t);
    const foreign = await createDealership(t.cloud, otherTenantId, 'Elsewhere Motors');
    const theirs = await pairTestDevice(t, foreign.dealership_id);
    await recordHeartbeat(t.cloud, theirs.device, beat(good({ host_free_mb: 1234 })));
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'scope@stats.test', role: 'tenant_admin', password: 'scope-pass-1' });
    const page = (await (await signIn('scope@stats.test', 'scope-pass-1')).text('/admin/devices')).body;
    expect(page).toContain(mine.device.deviceId);
    expect(page).not.toContain(theirs.device.deviceId);
    expect(page).toContain('Lowest free memory: not enough data yet');
    expect(page).not.toContain('1.2 GB');
  });

  it('puts the 24 h and 7 d low points on the diagnostics device line', async () => {
    const { device } = await pairTestDevice(t);
    const now = Date.now();
    await t.cloud.db.query(
      `INSERT INTO device_stats (device_id, tenant_id, dealership_id, at, host_free_mb, host_total_mb, load1, browsers_running)
       VALUES ($1, $2, $3, $4, 2200, 8000, 1, 3), ($1, $2, $3, $5, 900, 8000, 2, 5)`,
      [device.deviceId, device.tenantId, device.dealershipId, new Date(now - 2 * 3_600_000), new Date(now - 4 * 86_400_000)],
    );
    const bundle = await dealershipDiagnostics(t.cloud, t.admin, t.dealershipId);
    const line = bundle.devices.find((d) => d.device_id === device.deviceId)!;
    expect(line).toMatchObject({ host_free_low_24h_mb: 2200, host_free_low_7d_mb: 900, busiest_browsers_7d: 5, busiest_load_7d: 2 });
    const quiet = await pairTestDevice(t);
    const bundle2 = await dealershipDiagnostics(t.cloud, t.admin, t.dealershipId);
    expect(bundle2.devices.find((d) => d.device_id === quiet.device.deviceId)).toMatchObject({ host_free_low_24h_mb: null, host_free_low_7d_mb: null });
  });
});
