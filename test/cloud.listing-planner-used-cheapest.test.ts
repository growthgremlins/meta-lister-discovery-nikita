import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/cloud/db/db.js';
import { HOLD_REASON_WORDS } from '../src/cloud/dashboard/listing-words.js';
import { approveAllPlans, DEFAULT_LISTING_POLICY, getListingPolicy, planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { createDealership } from '../src/cloud/services/tenancy.js';
import { createVehicle, updateVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

/*
 * D92 (owner, 2026-12-09): a dealership can post used cars only, the cheapest first. Two fields of its listing policy;
 * a dealership that sets neither posts as before (#382). Testmarket only: nothing in this file talks to any network.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

const HOUR = 3_600_000;
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };
const ONE_A_DAY = { ...ROOMY, dailyCreateCapPerAccount: 1 };
const USED_CHEAPEST = { vehicleCondition: 'USED', vehicleOrder: 'LOWEST_PRICE' };

async function dealershipWithSeller(patch: Record<string, unknown>): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Used Motors ${newId('x')}`))['dealership_id'];
  const { device } = await pairTestDevice(t, d);
  await addTestAccount(t, device);
  await setListingPolicy(t.cloud, t.admin, d, patch);
  return d;
}

let vinSeed = 830000;

const photo = (n: number) => ({ contentType: 'image/png', bytes: solidPng(8, 6, [n % 256, Math.floor(n / 256) % 256, 30]) });

async function car(dealershipId: string, condition: 'NEW' | 'USED' | 'CERTIFIED' | null, priceCents: number, year = 2020, photos = [photo(200)]): Promise<string> {
  const n = ++vinSeed;
  const vehicle: Row = await createVehicle(t.cloud, t.admin, {
    dealershipId,
    vin: `3VWFE21C04M${String(n).padStart(6, '0')}`,
    stockNumber: `U${n}`,
    year,
    make: 'Toyota',
    model: 'Camry',
    trim: 'SE',
    mileage: 42115,
    priceCents,
    description: 'One owner. Dealer-supplied description.',
    photos,
  });
  await t.cloud.db.query('UPDATE vehicles SET condition = $2 WHERE vehicle_id = $1', [vehicle['vehicle_id'], condition]);
  return vehicle['vehicle_id'];
}

async function onlyOpenPlan(vehicleId: string): Promise<Row> {
  const plans = await t.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND state IN ('PROPOSED', 'HELD', 'QUEUED')", [vehicleId]);
  expect(plans).toHaveLength(1);
  return plans[0]!;
}

async function vehiclesOfPlans(planIds: string[]): Promise<string[]> {
  const rows = await t.cloud.db.query<{ plan_id: string; vehicle_id: string }>('SELECT plan_id, vehicle_id FROM listing_plans WHERE plan_id = ANY($1::text[])', [planIds]);
  const byPlan = new Map(rows.map((r) => [r.plan_id, r.vehicle_id]));
  return planIds.map((id) => byPlan.get(id)!);
}

describe('used cars only, cheapest first (D92)', () => {
  it('is off by default: the stored row and the defaults say any car, newest year first', async () => {
    const d = await dealershipWithSeller(ROOMY);
    expect(DEFAULT_LISTING_POLICY).toMatchObject({ vehicle_condition: 'ANY', vehicle_order: 'NEWEST_YEAR' });
    expect(await getListingPolicy(t.cloud, t.admin, d)).toMatchObject({ vehicle_condition: 'ANY', vehicle_order: 'NEWEST_YEAR' });
    await expect(setListingPolicy(t.cloud, t.admin, d, { vehicleCondition: 'NEW' })).rejects.toMatchObject({ status: 400 });
    await expect(setListingPolicy(t.cloud, t.admin, d, { vehicleOrder: 'price_cents; DROP' })).rejects.toMatchObject({ status: 400 });
  });

  it('queues used and certified cars from the lowest price up, and holds new cars and cars of unknown condition', async () => {
    const d = await dealershipWithSeller({ ...ROOMY, ...USED_CHEAPEST });
    const new2027 = await car(d, 'NEW', 900_000, 2027);
    const used18k = await car(d, 'USED', 1_800_000, 2024);
    const certified15k = await car(d, 'CERTIFIED', 1_500_000, 2022);
    const used11k = await car(d, 'USED', 1_174_300, 2017);
    const unknown = await car(d, null, 800_000);

    const run = await planListings(t.cloud, d, new Date());

    expect(await vehiclesOfPlans(run.queued)).toEqual([used11k, certified15k, used18k]);
    for (const held of [new2027, unknown]) expect(await onlyOpenPlan(held)).toMatchObject({ state: 'HELD', account_id: null, operation_id: null, hold_reasons: ['NOT_A_USED_CAR'] });
    expect(HOLD_REASON_WORDS['NOT_A_USED_CAR']).toMatch(/used/i);

    // Nothing changed: the second run keeps every hold and queues nothing (the settled pass reads the same policy).
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
    expect(await onlyOpenPlan(new2027)).toMatchObject({ state: 'HELD', hold_reasons: ['NOT_A_USED_CAR'] });

    // Switched back, the held cars are planned.
    await setListingPolicy(t.cloud, t.admin, d, { vehicleCondition: 'ANY' });
    expect(await vehiclesOfPlans((await planListings(t.cloud, d, new Date())).queued)).toEqual([unknown, new2027]);
  });

  it('switching it on leaves a new car already queued and the updates of a new car already listed alone', async () => {
    const d = await dealershipWithSeller(ROOMY);
    const queued = await car(d, 'NEW', 3_000_000, 2027);
    expect((await planListings(t.cloud, d, new Date())).queued).toHaveLength(1);
    await setListingPolicy(t.cloud, t.admin, d, USED_CHEAPEST);
    const run = await planListings(t.cloud, d, new Date());
    expect(run).toMatchObject({ cancelledJobs: [], closed: [], held: [] });
    expect(await onlyOpenPlan(queued)).toMatchObject({ state: 'QUEUED' });

    await t.cloud.db.query("UPDATE jobs SET state = 'VERIFIED', finished_at = now() WHERE operation_id = (SELECT operation_id FROM listing_plans WHERE vehicle_id = $1)", [queued]);
    await t.cloud.db.query("UPDATE business_operations SET state = 'DONE' WHERE operation_id = (SELECT operation_id FROM listing_plans WHERE vehicle_id = $1)", [queued]);
    await t.cloud.db.query("UPDATE listings SET status = 'LIVE', external_listing_id = '1234567890', verified_vehicle_version = 1 WHERE vehicle_id = $1", [queued]);
    await updateVehicle(t.cloud, t.admin, queued, { priceCents: 2_950_000 });
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(queued)).toMatchObject({ intent: 'UPDATE', state: 'QUEUED', hold_reasons: [] });
  });

  it('approve-all gives a one-create cap to the cheapest car even when the dearer one was proposed a run earlier', async () => {
    const d = await dealershipWithSeller({ ...ONE_A_DAY, ...USED_CHEAPEST, approvalMode: 'APPROVE' });
    const t0 = Date.now();
    await car(d, 'USED', 2_000_000, 2025);
    const [dear] = (await planListings(t.cloud, d, new Date(t0))).proposed;
    await car(d, 'USED', 1_200_000, 2016);
    const [cheap] = (await planListings(t.cloud, d, new Date(t0 + HOUR))).proposed.filter((id) => id !== dear);
    const result = await approveAllPlans(t.cloud, t.admin, d, new Date(t0 + 2 * HOUR));
    expect(result.approved.map((a) => a.planId)).toEqual([cheap]);
    expect(result.refused.map((r) => r.planId)).toEqual([dear]);
  });
});

describe('the cover background of a car without one of its own (#374)', () => {
  const queuedListing = async (vehicleId: string) =>
    (await t.cloud.db.one<{ pkg: Record<string, unknown> }>("SELECT j.payload->'listing' AS pkg FROM jobs j WHERE j.kind = 'CREATE_LISTING' AND j.payload->'listing'->>'vehicle_id' = $1", [vehicleId]))!.pkg;

  it('Street on the policy: its create gets the Street background on the cover photo, without photo 2 (D67: mostly the same shot); a car with its own setting keeps it', async () => {
    const d = await dealershipWithSeller({ ...ROOMY, defaultBackground: 'curb' });
    const bare = await car(d, 'USED', 900_000, 2020, [1, 2, 3, 4].map(photo));
    const two = await car(d, 'USED', 910_000, 2020, [5, 6].map(photo));
    const own = await car(d, 'USED', 950_000);
    await updateVehicle(t.cloud, t.admin, own, { bgScene: 'curb', bgPhotoIndexes: [1, 2] });
    await planListings(t.cloud, d, new Date());
    expect(await queuedListing(bare)).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1], omit_photo_indexes: [2] });
    // A car with few photos keeps them all.
    expect(await queuedListing(two)).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1] });
    expect(await queuedListing(two)).not.toHaveProperty('omit_photo_indexes');
    expect(await queuedListing(own)).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [1, 2] });
    // Nothing is written on the vehicle itself, so the paid photo check (D67) does not start for it.
    expect(await t.cloud.db.one('SELECT bg_scene, bg_photo_indexes FROM vehicles WHERE vehicle_id = $1', [bare])).toEqual({ bg_scene: null, bg_photo_indexes: null });
  });

  it('no background on the policy (the default): the package has none, as before', async () => {
    const d = await dealershipWithSeller(ROOMY);
    const bare = await car(d, 'USED', 900_000);
    await planListings(t.cloud, d, new Date());
    expect(Object.keys(await queuedListing(bare)).filter((k) => k.startsWith('bg_'))).toEqual([]);
  });
});

describe('a picture many cars share, the dealership\'s ad (#374)', () => {
  const queuedListing = async (vehicleId: string) =>
    (await t.cloud.db.one<{ pkg: Record<string, unknown> }>("SELECT j.payload->'listing' AS pkg FROM jobs j WHERE j.kind = 'CREATE_LISTING' AND j.payload->'listing'->>'vehicle_id' = $1", [vehicleId]))!.pkg;
  const AD = 60_000;
  const SHARED = 59_000;

  async function cars(patch: Record<string, unknown>) {
    const d = await dealershipWithSeller({ ...ROOMY, ...patch });
    const ids: string[] = [];
    // The ad is photo 3 of five cars; another picture is on two of them only.
    for (let i = 0; i < 5; i++) ids.push(await car(d, 'USED', 900_000 + i * 100, 2020, [1000 + i * 10, 1001 + i * 10, AD, i < 2 ? SHARED : 1003 + i * 10, 1004 + i * 10].map(photo)));
    await updateVehicle(t.cloud, t.admin, ids[0]!, { bgScene: 'curb', bgPhotoIndexes: [1, 2] });
    await planListings(t.cloud, d, new Date());
    return ids;
  }

  it('is left out of a new listing when the policy says so; a picture on two cars stays', async () => {
    const [own, bare] = await cars({ defaultBackground: 'curb', leaveOutSharedPhotos: true });
    expect(await queuedListing(own!)).toMatchObject({ bg_photo_indexes: [1, 2], omit_photo_indexes: [3] });
    expect(await queuedListing(bare!)).toMatchObject({ bg_photo_indexes: [1], omit_photo_indexes: [2, 3] });
  });

  it('stays in by default', async () => {
    const [own, bare] = await cars({ defaultBackground: 'curb' });
    expect(await queuedListing(own!)).not.toHaveProperty('omit_photo_indexes');
    expect(await queuedListing(bare!)).toMatchObject({ omit_photo_indexes: [2] });
  });

  it('another dealership\'s cars do not count, and without a background nothing can be left out (the Store\'s picker does it)', async () => {
    const d = await dealershipWithSeller({ ...ROOMY, defaultBackground: 'curb', leaveOutSharedPhotos: true });
    const alone = await car(d, 'USED', 900_000, 2020, [2000, 2001, AD, 2003].map(photo));
    await planListings(t.cloud, d, new Date());
    expect(await queuedListing(alone)).toMatchObject({ omit_photo_indexes: [2] });
    const [own, bare] = await cars({ leaveOutSharedPhotos: true });
    expect(await queuedListing(own!)).toMatchObject({ omit_photo_indexes: [3] });
    expect(await queuedListing(bare!)).not.toHaveProperty('omit_photo_indexes');
  });

  it('an ad as the cover is left out too, and the first photo of the car takes the background', async () => {
    const d = await dealershipWithSeller({ ...ROOMY, defaultBackground: 'curb', leaveOutSharedPhotos: true });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await car(d, 'USED', 900_000 + i * 100, 2020, [AD, 3001 + i * 10, 3002 + i * 10, 3003 + i * 10].map(photo)));
    await updateVehicle(t.cloud, t.admin, ids[0]!, { bgScene: 'curb', bgPhotoIndexes: [1] });
    await planListings(t.cloud, d, new Date());
    for (const id of ids.slice(0, 2)) expect(await queuedListing(id)).toMatchObject({ bg_scene: 'curb', bg_photo_indexes: [2], omit_photo_indexes: [1] });
  });

  it('photos are numbered as the Store shows them: the maker\'s stock pictures do not count', async () => {
    const d = await dealershipWithSeller({ ...ROOMY, defaultBackground: 'curb' });
    const mixed = await car(d, 'USED', 900_000, 2020, [4001, 4002, 4003, 4004].map(photo));
    await t.cloud.db.query("UPDATE vehicle_photos SET source_url = 'https://images.dealer.com/autodata/us/640/' || position || '.jpg' WHERE vehicle_id = $1 AND position > (SELECT min(position) FROM vehicle_photos WHERE vehicle_id = $1)", [mixed]);
    await planListings(t.cloud, d, new Date());
    expect(await queuedListing(mixed)).toMatchObject({ bg_photo_indexes: [1] });
    expect(await queuedListing(mixed)).not.toHaveProperty('omit_photo_indexes');
  });

  describe('a car with no picture but the ad (#409, live at Pilot Dealer 2026-12-10)', () => {
    const STOCK = 'https://pictures.dealer.com/generic-toyota-OEM_VIN_STOCK_PHOTOS/0123456789abcdef0123456789abcdef.png';

    /** Four cars with photos of their own and the ad, one car with only the ad, one with the ad and a stock picture. */
    async function lot(patch: Record<string, unknown>, seed: number) {
      const d = await dealershipWithSeller({ ...ROOMY, ...USED_CHEAPEST, ...patch });
      const adOnly = await car(d, 'USED', 800_000, 2016, [photo(AD)]);
      const adAndStock = await car(d, 'USED', 810_000, 2016, [photo(AD), photo(seed + 900)]);
      await t.cloud.db.query('UPDATE vehicle_photos SET source_url = $2 WHERE vehicle_id = $1 AND position = (SELECT max(position) FROM vehicle_photos WHERE vehicle_id = $1)', [adAndStock, STOCK]);
      const own: string[] = [];
      for (let i = 0; i < 4; i++) own.push(await car(d, 'USED', 900_000 + i * 100, 2020, [seed + i * 10, seed + 1 + i * 10, AD].map(photo)));
      return { d, adOnly, adAndStock, own };
    }

    it('is held, the next car takes its turn, and it is posted once it has a photo of its own', async () => {
      const { d, adOnly, adAndStock, own } = await lot({ defaultBackground: 'curb', leaveOutSharedPhotos: true }, 5000);
      expect(await vehiclesOfPlans((await planListings(t.cloud, d, new Date())).queued)).toEqual(own);
      for (const id of [adOnly, adAndStock]) expect(await onlyOpenPlan(id)).toMatchObject({ state: 'HELD', account_id: null, operation_id: null, hold_reasons: ['ONLY_SHARED_PHOTOS'] });
      expect(HOLD_REASON_WORDS['ONLY_SHARED_PHOTOS']).toMatch(/ad picture/);

      // Nothing changed: the settled pass reads the same facts and leaves the plan row alone.
      const before = await onlyOpenPlan(adOnly);
      expect((await planListings(t.cloud, d, new Date(Date.now() + HOUR))).queued).toEqual([]);
      expect(await onlyOpenPlan(adOnly)).toEqual(before);

      // The website has a photo of the car now.
      await t.cloud.db.query('UPDATE vehicle_photos SET sha256 = $2 WHERE vehicle_id = $1', [adOnly, 'a'.repeat(64)]);
      expect(await vehiclesOfPlans((await planListings(t.cloud, d, new Date())).queued)).toEqual([adOnly]);
      expect(await onlyOpenPlan(adAndStock)).toMatchObject({ state: 'HELD', hold_reasons: ['ONLY_SHARED_PHOTOS'] });
    });

    it('is posted as before when the policy keeps such pictures', async () => {
      const { d, adOnly, adAndStock, own } = await lot({ defaultBackground: 'curb' }, 6000);
      expect(await vehiclesOfPlans((await planListings(t.cloud, d, new Date())).queued)).toEqual([adOnly, adAndStock, ...own]);
    });

    it('that is already listed still gets its new price, and is not taken down', async () => {
      const { d, adOnly } = await lot({ defaultBackground: 'curb' }, 7000);
      await planListings(t.cloud, d, new Date());
      await t.cloud.db.query("UPDATE jobs SET state = 'VERIFIED', finished_at = now() WHERE operation_id = (SELECT operation_id FROM listing_plans WHERE vehicle_id = $1)", [adOnly]);
      await t.cloud.db.query("UPDATE business_operations SET state = 'DONE' WHERE operation_id = (SELECT operation_id FROM listing_plans WHERE vehicle_id = $1)", [adOnly]);
      await t.cloud.db.query("UPDATE listings SET status = 'LIVE', external_listing_id = '1234567891', verified_vehicle_version = 1 WHERE vehicle_id = $1", [adOnly]);
      await setListingPolicy(t.cloud, t.admin, d, { leaveOutSharedPhotos: true });
      await updateVehicle(t.cloud, t.admin, adOnly, { priceCents: 790_000 });
      await planListings(t.cloud, d, new Date());
      expect(await onlyOpenPlan(adOnly)).toMatchObject({ intent: 'UPDATE', state: 'QUEUED', hold_reasons: [] });
    });
  });
});
