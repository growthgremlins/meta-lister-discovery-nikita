import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/cloud/db/db.js';
import { serveDealerSite, type DealerSite } from './helpers/dealer-site.js';
import { cleanEnv, runEntry, startEntry, waitUntil, within, type RunningEntry } from './helpers/entrypoints.js';

/*
 * Task pil-1-cloud-entrypoint: the deployable cloud (src/cloud/main.ts) runs inventory sync and the listing planner
 * only when META_LISTER_INVENTORY_SYNC=1 and META_LISTER_LISTING_PLANNER=1 are set. Every cloud here is a real child
 * process on a temporary PGlite folder. The dealer website is the synthetic fixture test/fixtures/dealer-sites/
 * ridgeline-motors on 127.0.0.1. A normal cloud cannot reach loopback (no setting opens it, checked below), so the "on"
 * case runs main.ts through test/helpers/cloud-entry-with-fixture-sites.ts, which only swaps in the test resolver and
 * the test-only loopback token. TESTMARKET ONLY: nothing reads a real website or touches Facebook.
 *
 * Off means off: a cloud without the switches gets a vehicle and 1-second intervals, and still plans nothing. The
 * planner's own timer is tested with sync off, so plans there can only come from its timed pass.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const MAIN = 'src/cloud/main.ts';
const WITH_FIXTURE_SITES = 'test/helpers/cloud-entry-with-fixture-sites.ts';
const HOST = 'www.ridgeline-motors.test';
const ADMIN = { email: 'ops@cloud-entry.test', password: 'cloud-entry-admin-password-1' };
const NOTE = 'Synthetic fixture dealership website served by the test (test/fixtures/dealer-sites); no real website is read.';
// Needed whenever sync is on. A reserved .test name: only the fixture site on 127.0.0.1 ever sees it.
const CONTACT = { META_LISTER_INVENTORY_CONTACT_URL: 'https://cloud-entry.test/inventory-bot' };
// Long enough for several passes of a 1-second planner, and longer than one 3.6-second tick (3600 read as milliseconds).
const PASSES_WAIT_MS = 5000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let site: DealerSite;

beforeAll(async () => {
  site = await serveDealerSite(path.resolve('test/fixtures/dealer-sites/ridgeline-motors'), { host: HOST });
});
afterAll(async () => {
  await site?.close();
});

const newDataDir = () => mkdtempSync(path.join(tmpdir(), 'meta-lister-cloud-entry-'));
const cloudEnv = (dataDir: string, extra: Record<string, string> = {}) =>
  cleanEnv({
    CLOUD_DATA_DIR: dataDir,
    CLOUD_HOST: '127.0.0.1',
    CLOUD_PORT: '0',
    BOOTSTRAP_ADMIN_EMAIL: ADMIN.email,
    BOOTSTRAP_ADMIN_PASSWORD: ADMIN.password,
    ...extra,
  });

async function call(base: string, token: string, method: string, p: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function ok(base: string, token: string, method: string, p: string, body?: unknown): Promise<Json> {
  const r = await call(base, token, method, p, body);
  if (r.status >= 300) throw new Error(`${method} ${p} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

/** Signs in as the bootstrap admin and creates a tenant and a dealership. */
async function newDealership(base: string): Promise<{ token: string; dealershipId: string }> {
  const { token } = await ok(base, '', 'POST', '/v1/admin/login', ADMIN);
  const tenant = await ok(base, token, 'POST', '/v1/admin/tenants', { name: 'Cloud entry test group' });
  const dealership = await ok(base, token, 'POST', '/v1/admin/dealerships', { tenant_id: tenant.tenant_id, name: 'Ridgeline Motors (test)' });
  return { token, dealershipId: dealership.dealership_id };
}

/** A new dealership with a website source for the fixture site. */
async function dealershipWithSource(base: string): Promise<{ token: string; dealershipId: string; sourceId: string }> {
  const { token, dealershipId } = await newDealership(base);
  const source = await ok(base, token, 'POST', '/v1/admin/inventory/sources', {
    dealership_id: dealershipId,
    kind: 'website_structured',
    name: 'Ridgeline Motors website',
    base_url: `${site.origin}/`,
    authorization_note: NOTE,
    config: { minDelayMs: 250 },
  });
  return { token, dealershipId, sourceId: source.source_id };
}

/** One vehicle entered by staff, with no photo. Any planner pass writes a CREATE plan for it (HELD: no photo, no account). */
async function addVehicle(base: string, token: string, dealershipId: string): Promise<string> {
  const vehicle = await ok(base, token, 'POST', '/v1/admin/vehicles', {
    dealership_id: dealershipId,
    vin: '1HGCM82633A004352',
    stock_number: 'CE-1',
    year: 2020,
    make: 'Honda',
    model: 'Accord',
    mileage: 42_000,
    price_cents: 1_999_900,
  });
  return vehicle.vehicle_id;
}

/** The one "cloud features" log line. */
function featuresLine(cloud: RunningEntry): Json {
  const line = cloud.output().split('\n').find((l) => l.includes('"msg":"cloud features"'));
  expect(line, 'the cloud logs which features are on').toBeDefined();
  return JSON.parse(line!);
}

/** Stops the cloud cleanly (the maintenance lock: it closes the planner, the sync and the database), then reads it. */
async function stopAndRead<T>(cloud: RunningEntry, dataDir: string, read: (db: Awaited<ReturnType<typeof openDb>>) => Promise<T>): Promise<T> {
  writeFileSync(path.join(dataDir, 'maintenance.lock'), 'test');
  expect(await within(cloud.exited, 20_000, 'the cloud to stop')).toBe(0);
  const db = await openDb({ kind: 'pglite', dataDir: path.join(dataDir, 'pglite') });
  try {
    return await read(db);
  } finally {
    await db.close();
  }
}

async function finishedRun(base: string, token: string, runId: string): Promise<Json> {
  let run: Json;
  await waitUntil(async () => {
    run = await ok(base, token, 'GET', `/v1/admin/inventory/runs/${runId}`);
    return run.state !== 'RUNNING';
  }, 150_000, `inventory run ${runId} to end`);
  return run;
}

describe('cloud entry point without the inventory and planner settings', () => {
  // The interval settings are allowed while their feature is off. At 1 s, a sync scheduler or a planner started anyway
  // would pass several times during the wait below, so the zero counts show that neither runs.
  const oneSecond = { META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: '1', META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS: '1' };
  for (const [label, extra] of [
    ['absent', oneSecond],
    ['set to 0', { ...oneSecond, META_LISTER_INVENTORY_SYNC: '0', META_LISTER_LISTING_PLANNER: '0' }],
  ] as const) {
    it(`reads no website and plans nothing when the settings are ${label}: run-now answers 503 SYNC_NOT_RUNNING`, async () => {
      const dataDir = newDataDir();
      const before = site.requests.length;
      const cloud = await startEntry(MAIN, cloudEnv(dataDir, extra), 'cloud listening');
      try {
        expect(featuresLine(cloud)).toMatchObject({ inventory_sync: 'off', listing_planner: 'off', ghl: 'off' });
        expect(featuresLine(cloud)).not.toHaveProperty('inventory_sync_interval_s');
        expect(featuresLine(cloud)).not.toHaveProperty('listing_planner_interval_s');
        const { token, dealershipId, sourceId } = await dealershipWithSource(cloud.url);
        const vehicleId = await addVehicle(cloud.url, token, dealershipId);
        const runNow = await call(cloud.url, token, 'POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
        expect(runNow).toEqual({ status: 503, json: { error: 'SYNC_NOT_RUNNING', message: 'inventory sync is not running in this cloud process' } });
        await sleep(PASSES_WAIT_MS);
        const counts = await stopAndRead(cloud, dataDir, async (db) => ({
          runs: (await db.query('SELECT 1 FROM inventory_sync_runs WHERE source_id = $1', [sourceId])).length,
          vehicles: (await db.query('SELECT vehicle_id FROM vehicles WHERE dealership_id = $1', [dealershipId])).map((v) => v['vehicle_id']),
          plans: (await db.query('SELECT 1 FROM listing_plans WHERE dealership_id = $1', [dealershipId])).length,
        }));
        expect(counts).toEqual({ runs: 0, vehicles: [vehicleId], plans: 0 });
        expect(site.requests.slice(before)).toEqual([]);
        expect(cloud.output()).not.toContain(ADMIN.password);
      } finally {
        await cloud.stop();
      }
    }, 120_000);
  }
});

describe('cloud entry point with META_LISTER_INVENTORY_SYNC=1 and META_LISTER_LISTING_PLANNER=1', () => {
  it('imports the fixture site vehicles on run-now, and the planner then plans them (testmarket only)', async () => {
    const dataDir = newDataDir();
    const before = site.requests.length;
    // Long intervals: the scheduler starts no run of its own, so the run-now below does the import, and the plans come
    // from the planner pass that follows a successful run.
    const env = cloudEnv(dataDir, {
      META_LISTER_INVENTORY_SYNC: '1',
      META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: '3600',
      META_LISTER_LISTING_PLANNER: '1',
      META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS: '3600',
      ...CONTACT,
      TEST_FIXTURE_SITE_HOSTS: HOST,
    });
    const cloud = await startEntry(WITH_FIXTURE_SITES, env, 'cloud listening');
    try {
      expect(featuresLine(cloud)).toMatchObject({
        inventory_sync: 'on',
        inventory_sync_interval_s: 3600,
        listing_planner: 'on',
        listing_planner_interval_s: 3600,
        ghl: 'off',
      });
      const { token, dealershipId, sourceId } = await dealershipWithSource(cloud.url);
      const started = await call(cloud.url, token, 'POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
      expect(started.status).toBe(202);
      const run = await finishedRun(cloud.url, token, started.json.run_id);
      expect(run).toMatchObject({ state: 'SUCCEEDED', complete: true, trigger: 'MANUAL' });
      expect(run.counts.created).toBeGreaterThan(0);
      // Read through the safe fetcher: robots.txt first, then the site's pages, with our User-Agent.
      expect(site.requests.slice(before)[0]).toBe('/robots.txt');

      const vehicles = (await ok(cloud.url, token, 'GET', '/v1/admin/vehicles')).filter((v: Json) => v.dealership_id === dealershipId);
      expect(vehicles.length).toBe(run.counts.created);
      // The planner runs after the successful run; give its pass a moment, then stop cleanly (the pass in progress ends first).
      await new Promise((resolve) => setTimeout(resolve, 2000));

      const plans = await stopAndRead(cloud, dataDir, (db) =>
        db.query("SELECT vehicle_id, tenant_id, intent, state, hold_reasons FROM listing_plans WHERE dealership_id = $1 AND intent = 'CREATE'", [dealershipId]),
      );
      // Every imported vehicle gets one CREATE plan. The fixture serves no photos and no account is ready, so each plan
      // is HELD with its reasons (NO_ACTIVE_PHOTO, for one) and nothing is queued for a worker.
      expect(plans.map((p) => p['vehicle_id']).sort()).toEqual(vehicles.map((v: Json) => v.vehicle_id).sort());
      for (const p of plans) {
        expect(p).toMatchObject({ state: 'HELD', tenant_id: vehicles[0].tenant_id });
        expect(p['hold_reasons'].length).toBeGreaterThan(0);
      }
      expect(cloud.output()).not.toContain(ADMIN.password);
    } finally {
      await cloud.stop();
    }
  }, 240_000);

  it('cannot reach a loopback fixture site from a normally started cloud, whatever test-like settings are set', async () => {
    const dataDir = newDataDir();
    const before = site.requests.length;
    const env = cloudEnv(dataDir, {
      META_LISTER_INVENTORY_SYNC: '1',
      META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: '3600',
      META_LISTER_LISTING_PLANNER: '1',
      ...CONTACT,
      NODE_ENV: 'test',
      META_LISTER_TEST_LOOPBACK: '1',
      META_LISTER_ALLOW_LOOPBACK: '1',
      TEST_FIXTURE_SITE_HOSTS: HOST,
    });
    const cloud = await startEntry(MAIN, env, 'cloud listening');
    try {
      const { token, dealershipId, sourceId } = await dealershipWithSource(cloud.url);
      const started = await call(cloud.url, token, 'POST', `/v1/admin/inventory/sources/${sourceId}/run`, {});
      expect(started.status).toBe(202);
      const run = await finishedRun(cloud.url, token, started.json.run_id);
      expect(run.state).toBe('FAILED');
      expect(site.requests.slice(before)).toEqual([]);
      const vehicles = (await ok(cloud.url, token, 'GET', '/v1/admin/vehicles')).filter((v: Json) => v.dealership_id === dealershipId);
      expect(vehicles).toEqual([]);
    } finally {
      await cloud.stop();
    }
  }, 240_000);
});

describe('cloud entry point with META_LISTER_LISTING_PLANNER=1 and sync off', () => {
  it('passes over every dealership each META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS, and not sooner', async () => {
    // Two clouds side by side with sync off, so a plan can only come from the planner's timed pass. At 1 s the vehicle
    // is planned during the wait. At 3600 s no pass comes during it. Seconds read as milliseconds would pass every
    // 3.6 s and fail the second case; the server's 60 s default would fail the first.
    const plansAfterWait = async (seconds: string) => {
      const dataDir = newDataDir();
      const env = cloudEnv(dataDir, { META_LISTER_LISTING_PLANNER: '1', META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS: seconds });
      const cloud = await startEntry(MAIN, env, 'cloud listening');
      try {
        expect(featuresLine(cloud)).toMatchObject({ inventory_sync: 'off', listing_planner: 'on', listing_planner_interval_s: Number(seconds), ghl: 'off' });
        const { token, dealershipId } = await newDealership(cloud.url);
        const vehicleId = await addVehicle(cloud.url, token, dealershipId);
        await sleep(PASSES_WAIT_MS);
        const plans = await stopAndRead(cloud, dataDir, (db) =>
          db.query('SELECT vehicle_id, intent, state FROM listing_plans WHERE dealership_id = $1', [dealershipId]),
        );
        return { vehicleId, plans };
      } finally {
        await cloud.stop();
      }
    };
    const [everySecond, everyHour] = await Promise.all([plansAfterWait('1'), plansAfterWait('3600')]);
    expect(everySecond.plans).toEqual([{ vehicle_id: everySecond.vehicleId, intent: 'CREATE', state: 'HELD' }]);
    expect(everyHour.plans).toEqual([]);
  }, 180_000);
});

describe('cloud entry point with META_LISTER_INVENTORY_SYNC=1 and the planner off', () => {
  it('looks for due sources each META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS, and not sooner', async () => {
    // A new source is due at once, so the scheduler's first tick starts a SCHEDULED run: at 1 s during the wait, at
    // 3600 s not (seconds read as milliseconds would tick at 3.6 s; the server's 60 s default would miss the 1 s case).
    const runsAfterWait = async (seconds: string) => {
      const dataDir = newDataDir();
      const env = cloudEnv(dataDir, {
        META_LISTER_INVENTORY_SYNC: '1',
        META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: seconds,
        ...CONTACT,
        TEST_FIXTURE_SITE_HOSTS: HOST,
      });
      const cloud = await startEntry(WITH_FIXTURE_SITES, env, 'cloud listening');
      try {
        expect(featuresLine(cloud)).toMatchObject({ inventory_sync: 'on', inventory_sync_interval_s: Number(seconds), listing_planner: 'off', ghl: 'off' });
        expect(featuresLine(cloud)).not.toHaveProperty('listing_planner_interval_s');
        const { sourceId } = await dealershipWithSource(cloud.url);
        await sleep(PASSES_WAIT_MS);
        // Stopping aborts a run still in progress; the run row stays, with its trigger.
        return await stopAndRead(cloud, dataDir, async (db) =>
          (await db.query('SELECT trigger FROM inventory_sync_runs WHERE source_id = $1', [sourceId])).map((r) => r['trigger']),
        );
      } finally {
        await cloud.stop();
      }
    };
    const [everySecond, everyHour] = await Promise.all([runsAfterWait('1'), runsAfterWait('3600')]);
    expect(everySecond).toEqual(['SCHEDULED']);
    expect(everyHour).toEqual([]);
  }, 180_000);
});

describe('cloud entry point refuses bad feature settings', () => {
  const cases: [Record<string, string>, RegExp][] = [
    [{ META_LISTER_INVENTORY_SYNC: 'yes' }, /META_LISTER_INVENTORY_SYNC must be 0 \(off\) or 1 \(on\)/],
    [{ META_LISTER_LISTING_PLANNER: '2' }, /META_LISTER_LISTING_PLANNER must be 0 \(off\) or 1 \(on\)/],
    [{ META_LISTER_INVENTORY_SYNC: '1', ...CONTACT, META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: '0' },/META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS must be a whole number of seconds from 1 to 86400/],
    [{ META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS: '1.5' }, /META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS must be a whole number/],
    [{ META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS: '-5' }, /META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS must be a whole number/],
    [{ META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS: '90000' }, /META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS must be a whole number/],
    [{ META_LISTER_INVENTORY_SYNC: '1', META_LISTER_INVENTORY_CONTACT_URL: 'not a web address' }, /META_LISTER_INVENTORY_CONTACT_URL must be an http\(s\) address/],
    // Changed on purpose 2026-12-01 (inventory sprint, docs/ops/INVENTORY_BOX_COLLECTION.md): sync without a contact
    // page is no longer refused. There is still no made-up default: without the page the cloud reads no website
    // itself (CLOUD_FETCH_NOT_CONFIGURED) and only box-collected sources are read (test/cloud.box-fetch.test.ts,
    // test/cloud.device-inventory-api.test.ts). The two cases that expected exit 2 for a missing page were removed.
  ];

  it('exits 2 with a plain message before touching the database', async () => {
    await Promise.all(
      cases.map(async ([extra, message]) => {
        const dataDir = newDataDir();
        await expect(runEntry(MAIN, cloudEnv(dataDir, extra), [], 30_000), JSON.stringify(extra)).rejects.toMatchObject({
          code: 2,
          stderr: expect.stringMatching(message),
        });
        expect(existsSync(path.join(dataDir, 'pglite')), JSON.stringify(extra)).toBe(false);
      }),
    );
  }, 120_000);
});
