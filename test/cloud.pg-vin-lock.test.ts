import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { runInventorySync, type SyncResult } from '../src/cloud/inventory/sync/index.js';
import { createInventorySource } from '../src/cloud/services/inventory-sources.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { createVehicle } from '../src/cloud/services/vehicles.js';
import { openTestCloud, testDatabaseUrl, type TestCloud } from './helpers/cloud.js';
import { fixedRecords, isSameVinRead, isVehicleInsert, LOCK_VIN, lockRecord, offlineFetcher, watchDb } from './helpers/vin-lock.js';

/*
 * Issue #468 (concurrency audit R3, part of #452) on a real PostgreSQL server: one vehicle per VIN when two syncs of
 * one dealership, or a staff create and a sync, overlap. Runs only with TEST_DATABASE_URL (npm run test:pg; in CI the
 * Postgres job of the full-ci label): PGlite runs one transaction at a time, so nothing can overlap there
 * (test/cloud.inventory-vin-lock.test.ts proves the lock's place in each path on PGlite). Without the per-VIN lock the
 * second path reads before the first commits, finds no vehicle and inserts its own: two vehicles for one VIN, with
 * different stock numbers, which the planner can post twice. Synthetic data only.
 */

let t: TestCloud;
let dealerCount = 0;
let sourceCount = 0;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function within<T>(ms: number, promise: Promise<T>): Promise<T | 'TIMED_OUT'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<'TIMED_OUT'>((resolve) => (timer = setTimeout(() => resolve('TIMED_OUT'), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** True as soon as another client connection to this database waits for an advisory lock. */
async function anotherConnectionWaitsOnAnAdvisoryLock(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await t.cloud.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND backend_type = 'client backend' AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
    );
    if ((row?.n ?? 0) > 0) return true;
    await sleep(20);
  }
  return false;
}

async function newDealership(): Promise<string> {
  return (await createDealership(t.cloud, t.tenantId, `PG VIN Lock Motors ${++dealerCount}`))['dealership_id'] as string;
}

async function newSource(dealershipId: string): Promise<string> {
  const source = await createInventorySource(
    t.cloud,
    t.admin,
    {
      dealershipId,
      kind: 'website_structured',
      name: `Website ${++sourceCount}`,
      baseUrl: `https://pg-site-${sourceCount}.vin-lock.test/`,
      authorizationNote: 'GM approved reading our own public inventory pages (synthetic test dealership)',
      config: {},
    },
    { allowTestHosts: true },
  );
  return source['source_id'] as string;
}

function syncOne(cloud: TestCloud['cloud'], sourceId: string, stockNumber: string): Promise<SyncResult> {
  return runInventorySync(cloud, sourceId, 'MANUAL', { fetcher: offlineFetcher(), adapters: fixedRecords([lockRecord({ vin: LOCK_VIN, stockNumber })]) });
}

async function vehiclesOfVin(dealershipId: string): Promise<Row[]> {
  return t.cloud.db.query('SELECT vehicle_id, stock_number FROM vehicles WHERE dealership_id = $1 AND upper(vin) = $2 ORDER BY created_at', [dealershipId, LOCK_VIN]);
}

async function openCandidates(dealershipId: string): Promise<{ source_id: string; vehicle_id: string | null; codes: string[] }[]> {
  const rows = await t.cloud.db.query<{ source_id: string; vehicle_id: string | null; issues: { code: string }[] }>(
    "SELECT source_id, vehicle_id, issues FROM inventory_candidates WHERE dealership_id = $1 AND state = 'OPEN' ORDER BY source_id",
    [dealershipId],
  );
  return rows.map((r) => ({ source_id: r.source_id, vehicle_id: r.vehicle_id, codes: r.issues.map((i) => i.code) }));
}

describe.runIf(testDatabaseUrl() !== undefined)('#468 one vehicle per VIN under real concurrency (Postgres)', () => {
  beforeAll(async () => {
    t = await openTestCloud();
  });

  afterAll(async () => {
    await t?.close();
  });

  it('runs on a real Postgres connection pool', () => {
    expect(t.cloud.db.kind).toBe('pg');
  });

  it('two syncs of two sources, the first paused right after its same-VIN read: one vehicle and one IDENTITY_CONFLICT', async () => {
    const dealershipId = await newDealership();
    const sourceA = await newSource(dealershipId);
    const sourceB = await newSource(dealershipId);
    const gate = watchDb(t.cloud.db, { pauseAfter: isSameVinRead });

    // Run A reads "no vehicle with this VIN" and stops there, inside its transaction, holding the VIN lock.
    const first = syncOne({ ...t.cloud, db: gate.db }, sourceA, 'A100');
    let second: Promise<SyncResult> | null = null;
    let waited = false;
    try {
      expect(await within(30_000, gate.paused)).not.toBe('TIMED_OUT');
      // Run B, another source of the same dealership with the same VIN and another stock number, must wait for A.
      second = syncOne(t.cloud, sourceB, 'B200');
      waited = await anotherConnectionWaitsOnAnAdvisoryLock();
    } finally {
      gate.release();
    }
    const [a, b] = await Promise.all([first, second!]);

    expect(waited).toBe(true);
    expect(a).toMatchObject({ state: 'SUCCEEDED', counts: { created: 1, conflicts: 0 } });
    expect(b).toMatchObject({ state: 'SUCCEEDED', counts: { created: 0, conflicts: 1 } });
    const vehicles = await vehiclesOfVin(dealershipId);
    expect(vehicles.map((v) => v['stock_number'])).toEqual(['A100']);
    expect(await openCandidates(dealershipId)).toEqual([{ source_id: sourceB, vehicle_id: vehicles[0]!['vehicle_id'], codes: ['IDENTITY_CONFLICT'] }]);
  });

  it('a staff create paused after its INSERT, then a sync of the same VIN: the sync waits and holds an IDENTITY_CONFLICT', async () => {
    const dealershipId = await newDealership();
    const sourceId = await newSource(dealershipId);
    const gate = watchDb(t.cloud.db, { pauseAfter: isVehicleInsert });

    // The staff create holds the VIN lock and an uncommitted vehicle (stock S300).
    const staff = createVehicle({ ...t.cloud, db: gate.db }, t.admin, {
      dealershipId,
      vin: LOCK_VIN,
      stockNumber: 'S300',
      year: 2019,
      make: 'Subaru',
      model: 'Outback',
      mileage: 41_250,
      priceCents: 2_349_500,
    });
    let sync: Promise<SyncResult> | null = null;
    let waited = false;
    try {
      expect(await within(30_000, gate.paused)).not.toBe('TIMED_OUT');
      sync = syncOne(t.cloud, sourceId, 'B200');
      waited = await anotherConnectionWaitsOnAnAdvisoryLock();
    } finally {
      gate.release();
    }
    const [created, result] = await Promise.all([staff, sync!]);

    expect(waited).toBe(true);
    expect(result).toMatchObject({ state: 'SUCCEEDED', counts: { created: 0, linked: 0, conflicts: 1 } });
    const vehicles = await vehiclesOfVin(dealershipId);
    expect(vehicles).toEqual([{ vehicle_id: created['vehicle_id'], stock_number: 'S300' }]);
    expect(await openCandidates(dealershipId)).toEqual([{ source_id: sourceId, vehicle_id: created['vehicle_id'], codes: ['IDENTITY_CONFLICT'] }]);
  });

  it('three syncs of one VIN started together, round after round: always exactly one vehicle', async () => {
    for (let round = 1; round <= 5; round++) {
      const dealershipId = await newDealership();
      const sources = [await newSource(dealershipId), await newSource(dealershipId), await newSource(dealershipId)];
      const results = await Promise.all(sources.map((sourceId, i) => syncOne(t.cloud, sourceId, `R${round}-${i}`)));
      expect(results.map((r) => r.state), `round ${round}`).toEqual(['SUCCEEDED', 'SUCCEEDED', 'SUCCEEDED']);
      expect(results.reduce((n, r) => n + r.counts.created, 0), `round ${round}`).toBe(1);
      expect(results.reduce((n, r) => n + r.counts.conflicts, 0), `round ${round}`).toBe(2);
      expect(await vehiclesOfVin(dealershipId), `round ${round}`).toHaveLength(1);
    }
  });
});
