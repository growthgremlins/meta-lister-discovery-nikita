import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { approveAllPlans, planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { createVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

/*
 * Issue #382: the listing planner gives its posting slots to the newest model year first (2027 before older stock),
 * then in import order within a year. Approve-all in APPROVE mode approves in the same order. Testmarket only: every
 * account points at the local test app address the helpers use, and nothing in this file talks to any network.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

const HOUR = 3_600_000;
const later = (base: Date, ms: number) => new Date(base.getTime() + ms);

/** Caps high enough to stay out of the way, no ramp. */
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };
/** A cap that admits exactly one create a day. */
const ONE_A_DAY = { ...ROOMY, dailyCreateCapPerAccount: 1 };

/** A dealership of its own with one READY account, so no other test's vehicles or accounts are seen. */
async function dealershipWithSeller(patch: Record<string, unknown>): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Year Order Motors ${newId('x')}`))['dealership_id'];
  const { device } = await pairTestDevice(t, d);
  await addTestAccount(t, device);
  await setListingPolicy(t.cloud, t.admin, d, patch);
  return d;
}

let vinSeed = 820000;
let importClock = Date.parse('2026-11-01T00:00:00Z');

/** A complete, listable vehicle of the given model year, imported one minute after the previous one. */
async function vehicleOfYear(dealershipId: string, year: number): Promise<Row> {
  const n = ++vinSeed;
  const vehicle = await createVehicle(t.cloud, t.admin, {
    dealershipId,
    vin: `3VWFE21C04M${String(n).padStart(6, '0')}`,
    stockNumber: `Y${n}`,
    year,
    make: 'Toyota',
    model: 'Camry',
    trim: 'SE',
    mileage: 42115,
    priceCents: 2_399_500,
    description: 'One owner. Dealer-supplied description.',
    photos: [{ contentType: 'image/png', bytes: solidPng(8, 6, [200, 30, 30]) }],
  });
  // The import time is set explicitly, so the order never rests on two inserts landing on different clock ticks.
  importClock += 60_000;
  await t.cloud.db.query('UPDATE vehicles SET created_at = $2 WHERE vehicle_id = $1', [vehicle['vehicle_id'], new Date(importClock)]);
  return vehicle;
}

async function onlyOpenPlan(vehicleId: string): Promise<Row> {
  const plans = await t.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND state IN ('PROPOSED', 'HELD', 'QUEUED')", [vehicleId]);
  expect(plans).toHaveLength(1);
  return plans[0]!;
}

/** The vehicle of each plan id, in the order given. */
async function vehiclesOfPlans(planIds: string[]): Promise<string[]> {
  const rows = await t.cloud.db.query<{ plan_id: string; vehicle_id: string }>('SELECT plan_id, vehicle_id FROM listing_plans WHERE plan_id = ANY($1::text[])', [planIds]);
  const byPlan = new Map(rows.map((r) => [r.plan_id, r.vehicle_id]));
  return planIds.map((id) => byPlan.get(id)!);
}

describe('posting order: newest model year first (#382)', () => {
  it('gives a one-create cap to the 2027 vehicle even when it was imported after the 2024 vehicle', async () => {
    const d = await dealershipWithSeller(ONE_A_DAY);
    const older2024 = await vehicleOfYear(d, 2024);
    const newer2027 = await vehicleOfYear(d, 2027);

    const run = await planListings(t.cloud, d, new Date());

    expect(run.queued).toHaveLength(1);
    expect(await vehiclesOfPlans(run.queued)).toEqual([newer2027['vehicle_id']]);
    expect(await onlyOpenPlan(newer2027['vehicle_id'])).toMatchObject({ state: 'QUEUED' });
    expect(await onlyOpenPlan(older2024['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'] });
  });

  it('within one model year gives the slot to the older import, as before', async () => {
    const d = await dealershipWithSeller(ONE_A_DAY);
    const first2027 = await vehicleOfYear(d, 2027);
    const second2027 = await vehicleOfYear(d, 2027);

    const run = await planListings(t.cloud, d, new Date());

    expect(await vehiclesOfPlans(run.queued)).toEqual([first2027['vehicle_id']]);
    expect(await onlyOpenPlan(second2027['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'] });
  });

  it('queues a whole pass newest year first, then by import time within a year', async () => {
    const d = await dealershipWithSeller(ROOMY);
    const a2024 = await vehicleOfYear(d, 2024);
    const b2027 = await vehicleOfYear(d, 2027);
    const c2026 = await vehicleOfYear(d, 2026);
    const d2027 = await vehicleOfYear(d, 2027);
    const e2024 = await vehicleOfYear(d, 2024);

    const run = await planListings(t.cloud, d, new Date());

    // run.queued is in the order the planner requested the operations, which is the order the box claims them.
    expect(await vehiclesOfPlans(run.queued)).toEqual([b2027, d2027, c2026, a2024, e2024].map((v) => v['vehicle_id']));
  });

  it('approve-all gives a one-create cap to the 2027 vehicle even when the 2024 vehicle was proposed a run earlier', async () => {
    const d = await dealershipWithSeller({ ...ONE_A_DAY, approvalMode: 'APPROVE' });
    const t0 = new Date();
    await vehicleOfYear(d, 2024);
    const [plan2024] = (await planListings(t.cloud, d, t0)).proposed;
    await vehicleOfYear(d, 2027);
    const [plan2027] = (await planListings(t.cloud, d, later(t0, HOUR))).proposed.filter((id) => id !== plan2024);
    expect(plan2024).toBeTruthy();
    expect(plan2027).toBeTruthy();

    const result = await approveAllPlans(t.cloud, t.admin, d, later(t0, 2 * HOUR));

    expect(result.approved.map((a) => a.planId)).toEqual([plan2027]);
    expect(result.refused).toEqual([{ planId: plan2024, reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'] }]);
  });
});
