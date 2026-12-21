import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { HOLD_REASON_WORDS } from '../src/cloud/dashboard/listing-words.js';
import type { Row } from '../src/cloud/db/db.js';
import { accountTarget, createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { revokeDevice } from '../src/cloud/services/devices.js';
import {
  beginSend,
  claimJob,
  completeJob,
  LISTING_PLANNER_ACTOR_ID,
  listingPlannerPrincipal,
  requestListingCreate,
  requestListingRetire,
  requestListingUpdate,
  systemRequestListingCreate,
  systemRequestListingRetire,
  systemRequestListingUpdate,
} from '../src/cloud/services/jobs.js';
import {
  accountProblems,
  chooseAccounts,
  DEFAULT_LISTING_POLICY,
  effectiveDailyCap,
  getListingPolicy,
  planListings,
  setListingPolicy,
  vehicleHoldReasons,
  type AccountFacts,
  type VehicleFacts,
} from '../src/cloud/services/listing-planner/index.js';
import { setAccountEnabled } from '../src/cloud/services/onboarding.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { buildListingPackage, createVehicle, mayListWithoutMileage, NEW_WITHOUT_MILEAGE_HOLD, updateVehicle } from '../src/cloud/services/vehicles.js';
import { canonicalJson, sha256Hex } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { solidPng } from './helpers/png.js';

/*
 * The listing planner (program task lst-1a-planner-core). Testmarket only: every account here points at the local test
 * app address the helpers use, and nothing in this file talks to any network.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (base: Date, ms: number) => new Date(base.getTime() + ms);

/** Policy for tests that are not about caps: no ramp and caps high enough to stay out of the way. */
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };

/** Every test gets a dealership of its own, so the planner never sees another test's vehicles or accounts. */
async function dealership(tenantId = t.tenantId): Promise<string> {
  const row = await createDealership(t.cloud, tenantId, `Planner Motors ${newId('x')}`);
  return row['dealership_id'];
}

async function seller(dealershipId: string): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  return { device, account };
}

const policy = (dealershipId: string, patch: Record<string, unknown>) => setListingPolicy(t.cloud, t.admin, dealershipId, patch);
const plansOf = (vehicleId: string) => t.cloud.db.query('SELECT * FROM listing_plans WHERE vehicle_id = $1 ORDER BY created_at, plan_id', [vehicleId]);
const openPlansOf = (vehicleId: string) =>
  t.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND state IN ('PROPOSED', 'HELD', 'QUEUED') ORDER BY created_at, plan_id", [vehicleId]);
const vehicleRow = async (vehicleId: string) => (await t.cloud.db.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!;

async function onlyOpenPlan(vehicleId: string): Promise<Row> {
  const plans = await openPlansOf(vehicleId);
  expect(plans).toHaveLength(1);
  return plans[0]!;
}

/** Row counts that a repeated planner run must leave alone. */
async function counts(dealershipId: string) {
  const n = async (sql: string) => (await t.cloud.db.one<{ n: number }>(sql, [dealershipId]))!.n;
  return {
    plans: await n('SELECT count(*)::int AS n FROM listing_plans WHERE dealership_id = $1'),
    listings: await n('SELECT count(*)::int AS n FROM listings WHERE dealership_id = $1'),
    operations: await n('SELECT count(*)::int AS n FROM business_operations WHERE dealership_id = $1'),
    jobs: await n('SELECT count(*)::int AS n FROM jobs WHERE dealership_id = $1'),
    plannerAudits: await n(
      `SELECT count(*)::int AS n FROM audit_events a
       WHERE a.actor_type = 'system' AND a.actor_id = 'listing-planner'
         AND (a.target IN (SELECT plan_id FROM listing_plans WHERE dealership_id = $1)
              OR a.target IN (SELECT listing_id FROM listings WHERE dealership_id = $1))`,
    ),
  };
}

async function workOfAccount(accountId: string) {
  const n = async (table: string) => (await t.cloud.db.one<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE account_id = $1`, [accountId]))!.n;
  return { listings: await n('listings'), operations: await n('business_operations'), jobs: await n('jobs'), plans: await n('listing_plans') };
}

/** The test app's worker side: claim the device's next job, begin the send and report it verified. */
async function verifyNextJob(device: DevicePrincipal, externalListingId: string) {
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope).not.toBeNull();
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: externalListingId } });
  return envelope;
}

async function inventorySource(dealershipId: string, opts: { lastSuccessAt: Date | null }) {
  const tenantId = (await t.cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]))!['tenant_id'];
  const sourceId = newId('src');
  await t.cloud.db.query(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
       refresh_interval_minutes, last_success_at)
     VALUES ($1, $2, $3, 'website_structured', 'Dealer site', $4, 'Recorded in the planner test', $5, 360, $6)`,
    [sourceId, tenantId, dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId, opts.lastSuccessAt],
  );
  const runId = newId('run');
  await t.cloud.db.query(
    `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, finished_at)
     VALUES ($1, $2, $3, $4, 'MANUAL', 'SUCCEEDED', true, now())`,
    [runId, tenantId, dealershipId, sourceId],
  );
  return { tenantId, sourceId, runId };
}

async function trackVehicle(
  vehicle: Row,
  source: { sourceId: string; runId: string },
  state: 'PRESENT' | 'MISSING' | 'GONE',
  opts: { lastSeenAt?: Date } = {},
) {
  await t.cloud.db.query(
    `INSERT INTO inventory_vehicle_state (vehicle_id, tenant_id, dealership_id, source_id, source_key, state, last_seen_run_id, last_seen_at,
       missing_since, consecutive_missing_runs, facts_hash, photos_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($10::timestamptz, now()), $8, $9, 'facts', 'photos')`,
    [
      vehicle['vehicle_id'],
      vehicle['tenant_id'],
      vehicle['dealership_id'],
      source.sourceId,
      `key-${vehicle['vehicle_id']}`,
      state,
      source.runId,
      state === 'PRESENT' ? null : new Date(),
      state === 'PRESENT' ? 0 : 2,
      opts.lastSeenAt ?? null,
    ],
  );
}

/** A source that was never read completely: its latest run was cut short (Cloudflare, #444), as Toyota of Westfield's. */
async function cutShortSource(dealershipId: string, errorCode = 'BLOCKED_BY_SITE') {
  const tenantId = (await t.cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]))!['tenant_id'];
  const sourceId = newId('src');
  await t.cloud.db.query(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
       refresh_interval_minutes, last_success_at, last_error_code)
     VALUES ($1, $2, $3, 'website_structured', 'Dealer site', $4, 'Recorded in the planner test', $5, 360, NULL, $6)`,
    [sourceId, tenantId, dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId, errorCode],
  );
  const runId = newId('run');
  const complete = errorCode.startsWith('MASS_');
  await t.cloud.db.query(
    `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, error_code, finished_at)
     VALUES ($1, $2, $3, $4, 'MANUAL', 'PARTIAL', $5, $6, now())`,
    [runId, tenantId, dealershipId, sourceId, complete, errorCode],
  );
  return { tenantId, sourceId, runId };
}

/** What the run read on the vehicle's page: its availability (SOLD, PENDING_SALE, AVAILABLE). */
async function sawOnPage(vehicle: Row, source: { tenantId: string; sourceId: string; runId: string }, availability: string) {
  await t.cloud.db.query(
    `INSERT INTO inventory_observations (observation_id, tenant_id, dealership_id, source_id, run_id, source_key, normalized, content_hash, observed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $1, now())`,
    [newId('obs'), source.tenantId, vehicle['dealership_id'], source.sourceId, source.runId, `key-${vehicle['vehicle_id']}`, JSON.stringify({ availability: { value: availability } })],
  );
}

async function candidate(vehicle: Row, source: { sourceId: string; runId: string }, state: 'OPEN' | 'RESOLVED', code = 'IDENTITY_CONFLICT') {
  await t.cloud.db.query(
    `INSERT INTO inventory_candidates (candidate_id, tenant_id, dealership_id, source_id, source_key, last_run_id, vin, issues, state, vehicle_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
    [
      newId('cand'),
      vehicle['tenant_id'],
      vehicle['dealership_id'],
      source.sourceId,
      `cand-${newId('k')}`,
      source.runId,
      vehicle['vin'],
      JSON.stringify([{ code, detail: 'the source disagrees on identity fields' }]),
      state,
      vehicle['vehicle_id'],
    ],
  );
}

let vinSeed = 500000;
const nextVin = () => `2T1BURHE0KC${String(++vinSeed).padStart(6, '0')}`;

describe('migration 0012_listing_plans', () => {
  it('keeps one open plan per vehicle, intent and account and explains every hold', async () => {
    const d = await dealership();
    const vehicle = await addTestVehicle(t, d);
    const insert = (state: string, holdReasons: unknown[], extra: { finishedAt?: Date; vehicleId?: string; intent?: string } = {}) =>
      t.cloud.db.query(
        `INSERT INTO listing_plans (plan_id, tenant_id, dealership_id, vehicle_id, intent, state, hold_reasons, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [newId('lpl'), t.tenantId, d, extra.vehicleId ?? vehicle['vehicle_id'], extra.intent ?? 'CREATE', state, JSON.stringify(holdReasons), extra.finishedAt ?? null],
      );
    await insert('HELD', ['PRICE_MISSING']);
    await expect(insert('HELD', ['NO_ACTIVE_PHOTO'])).rejects.toThrow(/listing_plans_one_open/);
    await expect(insert('PROPOSED', [])).rejects.toThrow(/listing_plans_one_open/);
    await insert('CANCELLED', ['PRICE_MISSING'], { finishedAt: new Date() }); // closed plans do not count, and keep their last reasons
    await insert('HELD', ['PRICE_MISSING'], { intent: 'RETIRE' }); // another intent is another plan
    await expect(insert('HELD', [], { intent: 'UPDATE' })).rejects.toThrow(/listing_plans_hold_reasons/);
    await expect(insert('QUEUED', [], { intent: 'UPDATE' })).rejects.toThrow(/listing_plans_work_named/);
    await expect(insert('DONE', [], { intent: 'UPDATE' })).rejects.toThrow(/listing_plans_work_named|listing_plans_finished/);
    await expect(insert('CANCELLED', [], { intent: 'UPDATE' })).rejects.toThrow(/listing_plans_finished/);
    await expect(insert('HELD', ['X'], { intent: 'PUBLISH' })).rejects.toThrow(/listing_plans_intent/);
    // A plan stays in its vehicle's tenant and dealership: a vehicle of another dealership is refused by the database.
    const other = await addTestVehicle(t, await dealership());
    await expect(insert('HELD', ['PRICE_MISSING'], { vehicleId: other['vehicle_id'], intent: 'UPDATE' })).rejects.toThrow(/foreign key/);
  });

  it('refuses a pinned policy without an account and an account of another dealership', async () => {
    const d = await dealership();
    const foreign = await seller(await dealership());
    const insert = (strategy: string, pinned: string | null) =>
      t.cloud.db.query('INSERT INTO listing_policies (dealership_id, tenant_id, assignment_strategy, pinned_account_id) VALUES ($1, $2, $3, $4)', [
        d,
        t.tenantId,
        strategy,
        pinned,
      ]);
    await expect(insert('PINNED', null)).rejects.toThrow(/listing_policies_pinned_named/);
    await expect(insert('PINNED', foreign.account['account_id'])).rejects.toThrow(/foreign key/);
    await expect(insert('BUSIEST', null)).rejects.toThrow(/listing_policies_strategy/);
    await insert('LEAST_LOADED', null);
    const row = (await t.cloud.db.one('SELECT * FROM listing_policies WHERE dealership_id = $1', [d]))!;
    expect(row).toMatchObject({
      listings_per_vehicle: DEFAULT_LISTING_POLICY.listings_per_vehicle,
      max_open_listings_per_account: DEFAULT_LISTING_POLICY.max_open_listings_per_account,
      daily_create_cap_per_account: DEFAULT_LISTING_POLICY.daily_create_cap_per_account,
      ramp_initial_daily_cap: DEFAULT_LISTING_POLICY.ramp_initial_daily_cap,
      ramp_step: DEFAULT_LISTING_POLICY.ramp_step,
      ramp_step_days: DEFAULT_LISTING_POLICY.ramp_step_days,
    });
  });
});

describe('request cores shared by staff and the listing planner', () => {
  it('give a system create the operation key, target, payload hash and dedupe of a staff create', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    const system = listingPlannerPrincipal(t.tenantId, d);
    const viaSystem = await t.cloud.db.tx((tx) => systemRequestListingCreate(tx, system, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] }));
    const listingId = viaSystem.listing['listing_id'];
    expect(viaSystem.created).toBe(true);
    expect(viaSystem.listing['status']).toBe('PENDING_CREATE');
    expect(viaSystem.operation['operation_key']).toBe(`create_listing:${listingId}`);
    expect(viaSystem.operation['target_key']).toBe(`listing:${listingId}`);
    const expected = { account: accountTarget(account), listing: await buildListingPackage(t.cloud.db, vehicle, listingId) };
    expect(viaSystem.operation['payload_hash']).toBe(sha256Hex(canonicalJson(expected)));
    expect(viaSystem.job['payload_hash']).toBe(viaSystem.operation['payload_hash']);
    expect(viaSystem.job['state']).toBe('QUEUED');

    const viaStaff = await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
    expect(viaStaff.created).toBe(false);
    expect(viaStaff.listing['listing_id']).toBe(listingId);
    expect(viaStaff.operation['operation_id']).toBe(viaSystem.operation['operation_id']);
    expect(viaStaff.job['job_id']).toBe(viaSystem.job['job_id']);
    const requested = await t.cloud.db.query("SELECT actor_type, actor_id FROM audit_events WHERE action = 'LISTING_REQUESTED' AND target = $1", [listingId]);
    expect(requested).toEqual([{ actor_type: 'system', actor_id: LISTING_PLANNER_ACTOR_ID }]);
  });

  it('dedupe a system create onto a staff one made first', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    const viaStaff = await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
    const viaSystem = await t.cloud.db.tx((tx) =>
      systemRequestListingCreate(tx, listingPlannerPrincipal(t.tenantId, d), { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] }),
    );
    expect(viaSystem.created).toBe(false);
    expect(viaSystem.operation['operation_id']).toBe(viaStaff.operation['operation_id']);
    expect(viaSystem.operation['payload_hash']).toBe(viaStaff.operation['payload_hash']);
    expect(viaSystem.job['job_id']).toBe(viaStaff.job['job_id']);
  });

  it('give system updates and retirements the keys and payload hashes of staff ones', async () => {
    const d = await dealership();
    const { device, account } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    const system = listingPlannerPrincipal(t.tenantId, d);
    const created = await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
    const listingId = created.listing['listing_id'];
    await verifyNextJob(device, 'tm-parity-1');
    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { priceCents: 2_100_000 });
    const v2 = await vehicleRow(vehicle['vehicle_id']);
    expect(v2['version']).toBe(2);

    const update = await t.cloud.db.tx((tx) => systemRequestListingUpdate(tx, system, listingId));
    expect(update.created).toBe(true);
    expect(update.operation['operation_key']).toBe(`update_listing:${listingId}:v2`);
    expect(update.operation['target_key']).toBe(`listing:${listingId}`);
    const updatePayload = { account: accountTarget(account), listing: await buildListingPackage(t.cloud.db, v2, listingId), external_listing_id: 'tm-parity-1' };
    expect(update.operation['payload_hash']).toBe(sha256Hex(canonicalJson(updatePayload)));
    const staffUpdate = await requestListingUpdate(t.cloud, t.admin, listingId);
    expect(staffUpdate.created).toBe(false);
    expect(staffUpdate.operation['operation_id']).toBe(update.operation['operation_id']);

    const retire = await t.cloud.db.tx((tx) => systemRequestListingRetire(tx, system, listingId));
    expect(retire.created).toBe(true);
    expect(retire.operation['operation_key']).toBe(`retire_listing:${listingId}`);
    expect(retire.operation['target_key']).toBe(`listing:${listingId}`);
    const retirePayload = {
      account: accountTarget(account),
      listing_id: listingId,
      external_listing_id: 'tm-parity-1',
      vin: vehicle['vin'],
      stock_number: vehicle['stock_number'],
    };
    expect(retire.operation['payload_hash']).toBe(sha256Hex(canonicalJson(retirePayload)));
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [listingId]))!['status']).toBe('RETIRING');
    const staffRetire = await requestListingRetire(t.cloud, t.admin, listingId);
    expect(staffRetire.created).toBe(false);
    expect(staffRetire.operation['operation_id']).toBe(retire.operation['operation_id']);
  });

  it('keep the system principal inside its own dealership', async () => {
    const d = await dealership();
    const d2 = await dealership();
    const own = await seller(d);
    const foreign = await seller(d2);
    const ownVehicle = await addTestVehicle(t, d);
    const foreignVehicle = await addTestVehicle(t, d2);
    const system = listingPlannerPrincipal(t.tenantId, d);
    const create = (accountId: string, vehicleId: string) => t.cloud.db.tx((tx) => systemRequestListingCreate(tx, system, { accountId, vehicleId }));
    await expect(create(foreign.account['account_id'], foreignVehicle['vehicle_id'])).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_ACCOUNT' });
    await expect(create(own.account['account_id'], foreignVehicle['vehicle_id'])).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_VEHICLE' });
    const foreignListing = await requestListingCreate(t.cloud, t.admin, { accountId: foreign.account['account_id'], vehicleId: foreignVehicle['vehicle_id'] });
    await expect(t.cloud.db.tx((tx) => systemRequestListingUpdate(tx, system, foreignListing.listing['listing_id']))).rejects.toMatchObject({ status: 404 });
    await expect(t.cloud.db.tx((tx) => systemRequestListingRetire(tx, system, foreignListing.listing['listing_id']))).rejects.toMatchObject({ status: 404 });
    expect(await workOfAccount(own.account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });
    void ownVehicle;
  });

  it('refuse an account that is not READY before any row exists', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    await setAccountEnabled(t.cloud, t.admin, account['account_id'], false);
    await expect(
      t.cloud.db.tx((tx) => systemRequestListingCreate(tx, listingPlannerPrincipal(t.tenantId, d), { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] })),
    ).rejects.toMatchObject({ status: 409, code: 'ACCOUNT_NOT_READY' });
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });
  });
});

describe('the testmarket gate', () => {
  it('never creates work for an account on another platform', async () => {
    const d = await dealership();
    const { device } = await pairTestDevice(t, d);
    const fb = await createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'Gated Seller', platform: 'facebook_marketplace', externalHandle: 'gated1' });
    await setAccountReady(t.cloud, t.admin, fb['account_id']); // READY, so the platform is the only thing in the way
    await policy(d, ROOMY);
    const vehicle = await addTestVehicle(t, d);

    const run = await planListings(t.cloud, d, new Date());
    expect(run.queued).toEqual([]);
    const plan = await onlyOpenPlan(vehicle['vehicle_id']);
    expect(plan).toMatchObject({ state: 'HELD', account_id: null, listing_id: null, operation_id: null });
    expect(plan['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_PLATFORM_GATED']);
    expect(plan['detail']).toEqual({ accounts: { [fb['account_id']]: ['ACCOUNT_PLATFORM_GATED'] } });
    expect(await workOfAccount(fb['account_id'])).toEqual({ listings: 0, operations: 0, jobs: 0, plans: 0 });

    // The system request path refuses it too, before a listing, operation or job exists.
    await expect(
      t.cloud.db.tx((tx) => systemRequestListingCreate(tx, listingPlannerPrincipal(t.tenantId, d), { accountId: fb['account_id'], vehicleId: vehicle['vehicle_id'] })),
    ).rejects.toMatchObject({ status: 409, code: 'PLATFORM_NOT_OPEN' });
    expect(await workOfAccount(fb['account_id'])).toEqual({ listings: 0, operations: 0, jobs: 0, plans: 0 });

    // A testmarket account added later gets the vehicle, although the gated one is less loaded and older.
    const { account: testmarket } = await seller(d);
    const second = await planListings(t.cloud, d, new Date());
    expect(second.queued).toEqual([plan['plan_id']]);
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ plan_id: plan['plan_id'], state: 'QUEUED', account_id: testmarket['account_id'] });
    expect(await workOfAccount(fb['account_id'])).toEqual({ listings: 0, operations: 0, jobs: 0, plans: 0 });
  });
});

describe('#444: a car whose own page was just read is posted although the website read was cut short', () => {
  const HOURS = 60 * 60_000;

  it('queues a car seen within the freshness window and holds one seen before it', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const source = await cutShortSource(d);
    const justSeen = await addTestVehicle(t, d);
    await trackVehicle(justSeen, source, 'PRESENT');
    await sawOnPage(justSeen, source, 'AVAILABLE');
    const noAvailability = await addTestVehicle(t, d);
    await trackVehicle(noAvailability, source, 'PRESENT');
    // 2 refresh intervals of 360 minutes (staleAfterIntervals) = 12 hours.
    const longAgo = await addTestVehicle(t, d);
    await trackVehicle(longAgo, source, 'PRESENT', { lastSeenAt: new Date(Date.now() - 13 * HOURS) });

    await planListings(t.cloud, d, new Date());
    for (const ok of [justSeen, noAvailability]) {
      expect(await onlyOpenPlan(ok['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'], hold_reasons: [] });
    }
    expect(await onlyOpenPlan(longAgo['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
  });

  it('holds a car whose page said sold or sale pending in that read (a sold page in a cut-short read is never applied)', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    const source = await cutShortSource(d);
    const sold = await addTestVehicle(t, d);
    await trackVehicle(sold, source, 'PRESENT');
    await sawOnPage(sold, source, 'SOLD');
    const pending = await addTestVehicle(t, d);
    await trackVehicle(pending, source, 'PRESENT');
    await sawOnPage(pending, source, 'PENDING_SALE');

    await planListings(t.cloud, d, new Date());
    for (const held of [sold, pending]) expect(await onlyOpenPlan(held['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
    // The settled pass judges the same facts on the next run.
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
  });

  it('holds every car of a source whose last read looked wrong (MASS_DISAPPEARANCE_HOLD, MASS_REMOVAL_HOLD)', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    for (const code of ['MASS_DISAPPEARANCE_HOLD', 'MASS_REMOVAL_HOLD']) {
      const source = await cutShortSource(d, code);
      const seen = await addTestVehicle(t, d);
      await trackVehicle(seen, source, 'PRESENT');
      await sawOnPage(seen, source, 'AVAILABLE');
      await planListings(t.cloud, d, new Date());
      expect(await onlyOpenPlan(seen['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
    }
  });

  it('releases a car held SOURCE_STALE once a cut-short read sees it again (the settled pass does not keep the old hold)', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const source = await cutShortSource(d);
    const car = await addTestVehicle(t, d);
    await trackVehicle(car, source, 'PRESENT', { lastSeenAt: new Date(Date.now() - 13 * HOURS) });
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(car['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
    await t.cloud.db.query('UPDATE inventory_vehicle_state SET last_seen_at = now() WHERE vehicle_id = $1', [car['vehicle_id']]);
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(car['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'], hold_reasons: [] });
  });
});

describe('vehicle eligibility', () => {
  it('queues only complete, in-stock, present and fresh vehicles and explains the rest', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const fresh = await inventorySource(d, { lastSuccessAt: new Date() });
    const stale = await inventorySource(d, { lastSuccessAt: null });

    const manual = await addTestVehicle(t, d);
    const synced = await addTestVehicle(t, d);
    await trackVehicle(synced, fresh, 'PRESENT');
    const sold = await addTestVehicle(t, d);
    await updateVehicle(t.cloud, t.admin, sold['vehicle_id'], { status: 'SOLD' });
    const missing = await addTestVehicle(t, d);
    await trackVehicle(missing, fresh, 'MISSING');
    const gone = await addTestVehicle(t, d);
    await trackVehicle(gone, fresh, 'GONE');
    const staleOne = await addTestVehicle(t, d);
    // Seen before the freshness window: a car seen within it would be posted on its own sighting (#444).
    await trackVehicle(staleOne, stale, 'PRESENT', { lastSeenAt: new Date(Date.now() - 13 * 60 * 60_000) });
    const noPhoto = await createVehicle(t.cloud, t.admin, {
      dealershipId: d,
      vin: nextVin(),
      stockNumber: `NP${vinSeed}`,
      year: 2020,
      make: 'Honda',
      model: 'Civic',
      mileage: 1000,
      priceCents: 1_500_000,
      photos: [],
    });
    const retiredPhoto = await addTestVehicle(t, d);
    await t.cloud.db.query('UPDATE vehicle_photos SET retired_at = now() WHERE vehicle_id = $1', [retiredPhoto['vehicle_id']]);
    const noPrice = await createVehicle(t.cloud, t.admin, {
      dealershipId: d,
      vin: nextVin(),
      stockNumber: `PR${vinSeed}`,
      year: 2020,
      make: 'Honda',
      model: 'Civic',
      mileage: 1000,
      priceCents: 0,
      photos: [{ contentType: 'image/png', bytes: solidPng(4, 4, [10, 10, 200]) }],
    });
    const badVin = await addTestVehicle(t, d);
    await t.cloud.db.query("UPDATE vehicles SET vin = 'NOT-A-VIN' WHERE vehicle_id = $1", [badVin['vehicle_id']]);
    const noMake = await addTestVehicle(t, d);
    await t.cloud.db.query("UPDATE vehicles SET make = '  ' WHERE vehicle_id = $1", [noMake['vehicle_id']]);
    const conflicted = await addTestVehicle(t, d);
    await trackVehicle(conflicted, fresh, 'PRESENT');
    await candidate(conflicted, fresh, 'OPEN');
    const resolved = await addTestVehicle(t, d);
    await trackVehicle(resolved, fresh, 'PRESENT');
    await candidate(resolved, fresh, 'RESOLVED');
    const otherIssue = await addTestVehicle(t, d);
    await candidate(otherIssue, fresh, 'OPEN', 'DUPLICATE_IN_SOURCE');
    const twoProblems = await createVehicle(t.cloud, t.admin, {
      dealershipId: d,
      vin: nextVin(),
      stockNumber: `TP${vinSeed}`,
      year: 2019,
      make: 'Ford',
      model: 'Focus',
      mileage: 5,
      priceCents: 0,
      photos: [],
    });

    const run = await planListings(t.cloud, d, new Date());

    for (const ok of [manual, synced, resolved, otherIssue]) {
      expect(await onlyOpenPlan(ok['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'], hold_reasons: [] });
    }
    const held = async (vehicle: Row) => {
      const plan = await onlyOpenPlan(vehicle['vehicle_id']);
      expect(plan).toMatchObject({ state: 'HELD', account_id: null, operation_id: null });
      return plan['hold_reasons'];
    };
    expect(await held(staleOne)).toEqual(['SOURCE_STALE']);
    expect(await held(noPhoto)).toEqual(['NO_ACTIVE_PHOTO']);
    expect(await held(retiredPhoto)).toEqual(['NO_ACTIVE_PHOTO']);
    expect(await held(noPrice)).toEqual(['PRICE_MISSING']);
    expect(await held(badVin)).toEqual(['VIN_INVALID']);
    expect(await held(noMake)).toEqual(['YEAR_MAKE_MODEL_MISSING']);
    expect(await held(conflicted)).toEqual(['IDENTITY_CONFLICT_OPEN']);
    expect(await held(twoProblems)).toEqual(['PRICE_MISSING', 'NO_ACTIVE_PHOTO']);
    for (const skipped of [sold, missing, gone]) expect(await plansOf(skipped['vehicle_id'])).toEqual([]);
    expect(run.skipped).toEqual(
      expect.arrayContaining([
        { vehicleId: sold['vehicle_id'], reason: 'VEHICLE_NOT_IN_STOCK' },
        { vehicleId: missing['vehicle_id'], reason: 'INVENTORY_NOT_PRESENT' },
        { vehicleId: gone['vehicle_id'], reason: 'INVENTORY_NOT_PRESENT' },
      ]),
    );
    expect(run.queued).toHaveLength(4);
    expect(run.held).toHaveLength(8);
    // Held vehicles got no listing, operation or job; queued ones got exactly one each.
    expect((await counts(d)).listings).toBe(4);
    expect((await counts(d)).jobs).toBe(4);

    // Fixing a held vehicle queues the same plan on the next run; selling a held one cancels its plan.
    const plan = await onlyOpenPlan(noPrice['vehicle_id']);
    await updateVehicle(t.cloud, t.admin, noPrice['vehicle_id'], { priceCents: 1_250_000 });
    const heldPlan = await onlyOpenPlan(noPhoto['vehicle_id']);
    await updateVehicle(t.cloud, t.admin, noPhoto['vehicle_id'], { status: 'SOLD' });
    const next = await planListings(t.cloud, d, new Date());
    expect(next.queued).toEqual([plan['plan_id']]);
    expect(await onlyOpenPlan(noPrice['vehicle_id'])).toMatchObject({ plan_id: plan['plan_id'], state: 'QUEUED', hold_reasons: [] });
    expect(await openPlansOf(noPhoto['vehicle_id'])).toEqual([]);
    expect((await plansOf(noPhoto['vehicle_id']))[0]).toMatchObject({ plan_id: heldPlan['plan_id'], state: 'CANCELLED' });
    expect(next.closed).toEqual([heldPlan['plan_id']]);
  });

  it('#374: holds a car whose only photos are the maker\'s stock pictures until the dealership photographs it (live 2026-12-09)', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const STOCK = 'https://pictures.dealer.com/generic-toyota-OEM_VIN_STOCK_PHOTOS/0123456789abcdef0123456789abcdef.png';
    const OWN = 'https://pictures.dealer.com/p/fixturedealer/0123/0123456789abcdef0123456789abcdefx.jpg';
    const from = (vehicle: Row, url: string | null) => t.cloud.db.query('UPDATE vehicle_photos SET source_url = $2 WHERE vehicle_id = $1', [vehicle['vehicle_id'], url]);
    const stock = await addTestVehicle(t, d);
    await from(stock, STOCK);
    const modelPicture = await addTestVehicle(t, d);
    await from(modelPicture, 'https://images.dealer.com/autodata/us/640/color/2024/USD40TOC021A0/218.jpg');
    const own = await addTestVehicle(t, d);
    await from(own, OWN);
    const otherSite = await addTestVehicle(t, d);
    await from(otherSite, 'https://images.other-dealer-host.test/car/1.jpg');
    const manual = await addTestVehicle(t, d);
    await from(manual, null);

    await planListings(t.cloud, d, new Date());
    for (const ok of [own, otherSite, manual]) expect(await onlyOpenPlan(ok['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'] });
    expect(await onlyOpenPlan(stock['vehicle_id'])).toMatchObject({ state: 'HELD', account_id: null, operation_id: null, hold_reasons: ['ONLY_STOCK_PHOTOS'] });
    expect(await onlyOpenPlan(modelPicture['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['ONLY_STOCK_PHOTOS'] });
    expect(HOLD_REASON_WORDS['ONLY_STOCK_PHOTOS']).toMatch(/photo/);
    // A second run with nothing changed keeps the hold (the settled pass reads the same facts).
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
    expect(await onlyOpenPlan(stock['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['ONLY_STOCK_PHOTOS'] });

    await from(stock, OWN);
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(stock['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
  });

  /** An inventory source whose reader takes both colors (website_json), and its records of vehicles. */
  async function colorSource(d: string) {
    const source = await inventorySource(d, { lastSuccessAt: new Date() });
    const kind = (k: string) => t.cloud.db.query('UPDATE inventory_sources SET kind = $2 WHERE source_id = $1', [source.sourceId, k]);
    await kind('website_json');
    const at = (field: string) => ({ url: 'https://dealer.test/all-inventory/', locator: `WIS.inventory[0].trackingAttributes[name=${field}].value` });
    const seen = (field: string, value: string) => ({ value, provenance: 'observed', evidence: { ...at(field), snippet: value } });
    const none = (field: string) => ({ value: null, provenance: 'missing', evidence: at(field) });
    /** The vehicle's newest inventory record, read by a run of its own. */
    const record = async (vehicle: Row, normalized: object) => {
      const runId = newId('run');
      await t.cloud.db.query(
        `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, finished_at) VALUES ($1, $2, $3, $4, 'MANUAL', 'SUCCEEDED', true, now())`,
        [runId, source.tenantId, d, source.sourceId],
      );
      await t.cloud.db.query(
        `INSERT INTO inventory_observations (observation_id, tenant_id, dealership_id, source_id, run_id, source_key, normalized, content_hash, observed_at)
         SELECT $1, $2, $3, $4, $5, s.source_key, $6::jsonb, $1, clock_timestamp() FROM inventory_vehicle_state s WHERE s.vehicle_id = $7`,
        [newId('obs'), source.tenantId, d, source.sourceId, runId, JSON.stringify(normalized), vehicle['vehicle_id']],
      );
    };
    const tracked = async (make?: string) => {
      const vehicle = await addTestVehicle(t, d);
      if (make) await t.cloud.db.query('UPDATE vehicles SET make = $2 WHERE vehicle_id = $1', [vehicle['vehicle_id'], make]);
      await trackVehicle(vehicle, source, 'PRESENT');
      return vehicle;
    };
    return { kind, seen, none, record, tracked };
  }

  it('#374: holds a car whose website gives no outside or no inside color (Facebook takes neither); a source that reads no color holds nothing', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    const { kind, seen, none, record, tracked } = await colorSource(d);
    const both = await tracked('Nissan');
    await record(both, { exteriorColor: seen('exteriorColor', 'Gun'), interiorColor: seen('interiorColor', 'Charcoal') });
    const noInside = await tracked();
    await record(noInside, { exteriorColor: seen('exteriorColor', 'Gray'), interiorColor: none('interiorColor') });
    const notRead = await tracked();
    await record(notRead, { exteriorColor: { value: null, provenance: 'missing' }, interiorColor: { value: null, provenance: 'missing' } });

    await planListings(t.cloud, d, new Date());
    for (const ok of [both, notRead]) expect(await onlyOpenPlan(ok['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
    expect(await onlyOpenPlan(noInside['vehicle_id'])).toMatchObject({ state: 'HELD', account_id: null, operation_id: null, hold_reasons: ['COLOR_MISSING'] });
    expect(HOLD_REASON_WORDS['COLOR_MISSING']).toMatch(/color/);
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
    expect(await onlyOpenPlan(noInside['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['COLOR_MISSING'] });

    // A source of another kind may never give an inside color: it is not judged.
    const other = await tracked();
    await record(other, { exteriorColor: seen('exteriorColor', 'Gray'), interiorColor: none('interiorColor') });
    await kind('website_structured');
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(other['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
    await kind('website_json');
    // The website has it now: the newest record decides.
    const later = await tracked();
    await record(later, { exteriorColor: none('exteriorColor'), interiorColor: seen('interiorColor', 'Black') });
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(later['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['COLOR_MISSING'] });
    await record(later, { exteriorColor: seen('exteriorColor', 'Gray'), interiorColor: seen('interiorColor', 'Black') });
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(later['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
  });

  it('#417: holds a car whose color name neither the Store nor the box can give to Facebook (live 2026-12-10 15:03Z: Electric)', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    const { kind, seen, none, record, tracked } = await colorSource(d);
    const colors = (outside: string, inside: string) => ({ exteriorColor: seen('exteriorColor', outside), interiorColor: seen('interiorColor', inside) });
    const electric = await tracked();
    await record(electric, colors('Electric', 'Black'));
    const java = await tracked();
    await record(java, colors('White', 'Java'));
    // #419: the website cuts these names. 'Ice' was white on every photo, 'Pearl' white on some cars and red on others.
    const pearl = await tracked();
    await record(pearl, colors('Pearl', 'Black'));
    const ice = await tracked();
    await record(ice, colors('Ice', 'Cement'));
    const byStore = await tracked();
    await record(byStore, colors('Silver Sky/Midnight Black', 'Graphite'));
    const byBox = await tracked();
    await record(byBox, colors('Underground', 'Boulder SofTex/fabric mixed media trim'));
    const missingToo = await tracked();
    await record(missingToo, { exteriorColor: seen('exteriorColor', 'Electric'), interiorColor: none('interiorColor') });

    await planListings(t.cloud, d, new Date());
    for (const ok of [byStore, byBox, ice]) expect(await onlyOpenPlan(ok['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
    for (const held of [electric, java, pearl]) expect(await onlyOpenPlan(held['vehicle_id'])).toMatchObject({ state: 'HELD', account_id: null, operation_id: null, hold_reasons: ['COLOR_NOT_KNOWN'] });
    expect(await onlyOpenPlan(missingToo['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['COLOR_MISSING'] });
    expect(HOLD_REASON_WORDS['COLOR_NOT_KNOWN']).toMatch(/color/);
    // A second run with nothing changed keeps the hold (the settled pass reads the same facts).
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
    expect(await onlyOpenPlan(electric['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['COLOR_NOT_KNOWN'] });

    // The newest record decides.
    await record(electric, colors('Electric Storm Blue', 'Black'));
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(electric['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
    // #457: a name is judged whatever kind of source stored it.
    const other = await tracked();
    await record(other, colors('Electric', 'Black'));
    await kind('website_structured');
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(other['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['COLOR_NOT_KNOWN'] });
  });

  // #457, live 2026-12-12 02:21Z on the home test box: a 2008 Lexus IS 250 of a DealerInspire site was planned and its
  // create stopped on the form with STORE_COLOR_NOT_KNOWN:Interior color (name LA27), after it counted toward the day.
  // The hold looked at the names of a website_json source only. The records here are shaped as structured.ts stores them
  // (a website_html record differs only in its locator).
  it.each(['website_structured', 'website_html'])('#457: holds a car of a %s source whose stored color name the form cannot take (LA27)', async (sourceKind) => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    const { kind, record, tracked } = await colorSource(d);
    await kind(sourceKind);
    // structured.ts: schema.org color and vehicleInteriorColor of the car's own page, always with evidence.
    const at = (name: string) => ({ url: 'https://dealer.test/inventory/used-2008-lexus-is-250/', locator: `json-ld[1].${name}` });
    const seen = (name: string, value: string) => ({ value, provenance: 'observed', evidence: { ...at(name), snippet: value } });
    const none = (name: string) => ({ value: null, provenance: 'missing', evidence: at(name) });
    const trimCode = await tracked('Lexus');
    await record(trimCode, { exteriorColor: seen('color', 'Black'), interiorColor: seen('vehicleInteriorColor', 'LA27') });
    const outsideCode = await tracked('Lexus');
    await record(outsideCode, { exteriorColor: seen('color', '1G1'), interiorColor: seen('vehicleInteriorColor', 'Black') });
    const usable = await tracked('Lexus');
    await record(usable, { exteriorColor: seen('color', 'Obsidian Black'), interiorColor: seen('vehicleInteriorColor', 'Light Gray Leather') });
    // The page has no inside color: this reader's record says so on every such site, so it holds nothing (as before).
    const noInside = await tracked('Lexus');
    await record(noInside, { exteriorColor: seen('color', 'Black'), interiorColor: none('vehicleInteriorColor') });
    const noOutside = await tracked('Lexus');
    await record(noOutside, { exteriorColor: none('color'), interiorColor: none('vehicleInteriorColor') });
    // A reader whose field map names no color leaves both without evidence (blankVehicle).
    const notRead = await tracked('Lexus');
    await record(notRead, { exteriorColor: { value: null, provenance: 'missing' }, interiorColor: { value: null, provenance: 'missing' } });
    // A car the source has no record of yet.
    const noRecord = await tracked('Lexus');

    await planListings(t.cloud, d, new Date());
    for (const held of [trimCode, outsideCode]) expect(await onlyOpenPlan(held['vehicle_id'])).toMatchObject({ state: 'HELD', account_id: null, operation_id: null, hold_reasons: ['COLOR_NOT_KNOWN'] });
    for (const ok of [usable, noInside, noOutside, notRead, noRecord]) expect(await onlyOpenPlan(ok['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
    // A second run with nothing changed keeps the hold (the settled pass reads the same facts).
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
    expect(await onlyOpenPlan(trimCode['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['COLOR_NOT_KNOWN'] });
    // The newest record decides: the page names a color now.
    await record(trimCode, { exteriorColor: seen('color', 'Black'), interiorColor: seen('vehicleInteriorColor', 'Black') });
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(trimCode['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
  });

  it('#457: a name that is not known leaves a listing of a website_structured source that is up alone: its new price still goes out', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    await policy(d, ROOMY);
    const { kind, seen, record, tracked } = await colorSource(d);
    await kind('website_structured');
    const vehicle = await tracked('Lexus');
    await record(vehicle, { exteriorColor: seen('exteriorColor', 'Black'), interiorColor: seen('interiorColor', 'Black') });
    const now = new Date();
    await planListings(t.cloud, d, now);
    await verifyNextJob(device, 'tm-color-457');
    await record(vehicle, { exteriorColor: seen('exteriorColor', 'Black'), interiorColor: seen('interiorColor', 'LA27') });
    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { priceCents: 1_999_900 });

    expect((await planListings(t.cloud, d, later(now, HOUR))).held).toEqual([]);
    expect((await plansOf(vehicle['vehicle_id'])).map((p) => [p['intent'], p['state'], p['hold_reasons']])).toEqual([
      ['CREATE', 'DONE', []],
      ['UPDATE', 'QUEUED', []],
    ]);
  });

  it('#417: a color name that is not known leaves a listing that is up alone: its new price still goes out', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    await policy(d, ROOMY);
    const { seen, record, tracked } = await colorSource(d);
    const vehicle = await tracked();
    await record(vehicle, { exteriorColor: seen('exteriorColor', 'Blue'), interiorColor: seen('interiorColor', 'Black') });
    const now = new Date();
    await planListings(t.cloud, d, now);
    await verifyNextJob(device, 'tm-color-1');
    await record(vehicle, { exteriorColor: seen('exteriorColor', 'Electric'), interiorColor: seen('interiorColor', 'Black') });
    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { priceCents: 1_999_900 });

    expect((await planListings(t.cloud, d, later(now, HOUR))).held).toEqual([]);
    expect((await plansOf(vehicle['vehicle_id'])).map((p) => [p['intent'], p['state'], p['hold_reasons']])).toEqual([
      ['CREATE', 'DONE', []],
      ['UPDATE', 'QUEUED', []],
    ]);
  });

  it('names each vehicle problem in a fixed order', () => {
    const good: VehicleFacts = {
      vin: '1M8GDM9AXKP042788',
      year: 2021,
      make: 'Toyota',
      model: 'Camry',
      priceCents: 1,
      mileage: 0,
      activePhotos: 1,
      openIdentityConflict: false,
      sourceStale: false,
    };
    expect(vehicleHoldReasons(good)).toEqual([]);
    expect(vehicleHoldReasons({ ...good, mileage: null })).toEqual(['MILEAGE_MISSING']);
    expect(vehicleHoldReasons({ ...good, activePhotos: 20, stockPhotos: 20 })).toEqual(['ONLY_STOCK_PHOTOS']);
    expect(vehicleHoldReasons({ ...good, activePhotos: 20, stockPhotos: 19 })).toEqual([]);
    expect(vehicleHoldReasons({ ...good, activePhotos: 3, stockPhotos: 2, sharedPhotos: 1 })).toEqual(['ONLY_SHARED_PHOTOS']);
    expect(vehicleHoldReasons({ ...good, activePhotos: 3, stockPhotos: 1, sharedPhotos: 1 })).toEqual([]);
    expect(vehicleHoldReasons({ ...good, activePhotos: 0, stockPhotos: 0 })).toEqual(['NO_ACTIVE_PHOTO']);
    expect(vehicleHoldReasons({ ...good, colorMissing: true })).toEqual(['COLOR_MISSING']);
    expect(vehicleHoldReasons({ ...good, exteriorColor: 'Electric', interiorColor: 'Black' })).toEqual(['COLOR_NOT_KNOWN']);
    expect(vehicleHoldReasons({ ...good, exteriorColor: 'Electric', interiorColor: null, colorMissing: true })).toEqual(['COLOR_MISSING']);
    expect(vehicleHoldReasons({ ...good, exteriorColor: 'Blue', interiorColor: null })).toEqual([]);
    expect(vehicleHoldReasons({ ...good, mileage: -1 })).toEqual(['MILEAGE_MISSING']);
    expect(vehicleHoldReasons({ ...good, year: null })).toEqual(['YEAR_MAKE_MODEL_MISSING']);
    expect(vehicleHoldReasons({ ...good, model: '' })).toEqual(['YEAR_MAKE_MODEL_MISSING']);
    expect(vehicleHoldReasons({ ...good, vin: '1M8GDM9AXKP04278O' })).toEqual(['VIN_INVALID']); // the letter O is never in a VIN
    expect(vehicleHoldReasons({ ...good, priceCents: null })).toEqual(['PRICE_MISSING']);
    expect(vehicleHoldReasons({ ...good, sourceStale: null })).toEqual([]); // a manual vehicle has no source to be stale
    expect(
      vehicleHoldReasons({ vin: '', year: 0, make: '', model: '', priceCents: 0, mileage: null, activePhotos: 0, openIdentityConflict: true, sourceStale: true }),
    ).toEqual(['VIN_INVALID', 'YEAR_MAKE_MODEL_MISSING', 'PRICE_MISSING', 'MILEAGE_MISSING', 'NO_ACTIVE_PHOTO', 'IDENTITY_CONFLICT_OPEN', 'SOURCE_STALE']);
  });
});

describe('a source\'s first import', () => {
  /** A source that never finished a run, with one RUNNING whose last heartbeat was at `heartbeatAt`. */
  // Sightings before the freshness window, so only a living first import can release these cars (a car seen within it
  // would be posted on its own sighting, #444).
  const SEEN_LONG_AGO = new Date(Date.now() - 13 * 60 * 60_000);

  async function firstImport(dealershipId: string, heartbeatAt: Date) {
    const tenantId = (await t.cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]))!['tenant_id'];
    const sourceId = newId('src');
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id, refresh_interval_minutes)
       VALUES ($1, $2, $3, 'website_structured', 'Dealer site', $4, 'Recorded in the planner test', $5, 360)`,
      [sourceId, tenantId, dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId],
    );
    const runId = newId('run');
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, started_at, heartbeat_at)
       VALUES ($1, $2, $3, $4, 'SCHEDULED', 'RUNNING', $5, $5)`,
      [runId, tenantId, dealershipId, sourceId, heartbeatAt],
    );
    return { tenantId, sourceId, runId };
  }

  it('plans the vehicles already committed while the first run is alive, and holds them again if that run dies', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const now = new Date();
    const source = await firstImport(d, now);

    const ready = await addTestVehicle(t, d);
    await trackVehicle(ready, source, 'PRESENT', { lastSeenAt: SEEN_LONG_AGO });
    // Every check of the vehicle's own still applies during a first import.
    const noPhoto = await createVehicle(t.cloud, t.admin, { dealershipId: d, vin: nextVin(), stockNumber: `FI${vinSeed}`, year: 2021, make: 'Honda', model: 'Civic', mileage: 10, priceCents: 1_800_000, photos: [] });
    await trackVehicle(noPhoto, source, 'PRESENT', { lastSeenAt: SEEN_LONG_AGO });
    const missing = await addTestVehicle(t, d);
    await trackVehicle(missing, source, 'MISSING', { lastSeenAt: SEEN_LONG_AGO });

    const run = await planListings(t.cloud, d, now);
    expect(await onlyOpenPlan(ready['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'], hold_reasons: [] });
    expect(await onlyOpenPlan(noPhoto['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ACTIVE_PHOTO'] });
    expect(run.skipped).toEqual([{ vehicleId: missing['vehicle_id'], reason: 'INVENTORY_NOT_PRESENT' }]);

    // The heartbeat is still within the engine's timeout (10 minutes): a vehicle committed later is planned too.
    const later9 = await addTestVehicle(t, d);
    await trackVehicle(later9, source, 'PRESENT', { lastSeenAt: SEEN_LONG_AGO });
    await planListings(t.cloud, d, later(now, 9 * 60_000));
    expect(await onlyOpenPlan(later9['vehicle_id'])).toMatchObject({ state: 'QUEUED' });

    // The run stops heartbeating: it is no longer trusted, even before recovery marks it ABANDONED.
    const afterDeath = await addTestVehicle(t, d);
    await trackVehicle(afterDeath, source, 'PRESENT', { lastSeenAt: SEEN_LONG_AGO });
    await planListings(t.cloud, d, later(now, 11 * 60_000));
    expect(await onlyOpenPlan(afterDeath['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });

    // Recovery abandons it (as recoverStaleRuns does): still held, and a retry of a source with that history is no
    // longer a first import to be trusted mid-run.
    await t.cloud.db.query("UPDATE inventory_sync_runs SET state = 'ABANDONED', error_code = 'HEARTBEAT_TIMEOUT', finished_at = now() WHERE run_id = $1", [source.runId]);
    await t.cloud.db.query("UPDATE inventory_sources SET last_error_code = 'ABANDONED' WHERE source_id = $1", [source.sourceId]);
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, started_at, heartbeat_at)
       VALUES ($1, $2, $3, $4, 'RECOVERY', 'RUNNING', $5, $5)`,
      [newId('run'), source.tenantId, d, source.sourceId, later(now, 12 * 60_000)],
    );
    await planListings(t.cloud, d, later(now, 12 * 60_000));
    expect(await onlyOpenPlan(afterDeath['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
  });

  it('is not a first import once any run of the source has finished', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    const now = new Date();
    const source = await firstImport(d, now);
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, error_code, started_at, heartbeat_at, finished_at)
       VALUES ($1, $2, $3, $4, 'SCHEDULED', 'FAILED', 'FETCH_FAILED', $5, $5, $5)`,
      [newId('run'), source.tenantId, d, source.sourceId, later(now, -HOUR)],
    );
    const vehicle = await addTestVehicle(t, d);
    await trackVehicle(vehicle, source, 'PRESENT', { lastSeenAt: SEEN_LONG_AGO });
    await planListings(t.cloud, d, now);
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
  });

  it('leaves the retire rule as strict as before: nothing is retired on a source that never succeeded', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    await policy(d, ROOMY);
    const now = new Date();
    const vehicle = await addTestVehicle(t, d);
    await planListings(t.cloud, d, now);
    await verifyNextJob(device, 'ext-first-import-1');
    const listing = (await t.cloud.db.one('SELECT * FROM listings WHERE vehicle_id = $1', [vehicle['vehicle_id']]))!;
    expect(listing['status']).toBe('LIVE');

    // The same vehicle is then tracked by a source in its first import, which no longer shows it.
    const source = await firstImport(d, now);
    await trackVehicle(vehicle, source, 'GONE');
    const fresh = await addTestVehicle(t, d);
    await trackVehicle(fresh, source, 'PRESENT');
    await planListings(t.cloud, d, now);
    const retire = (await t.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = 'RETIRE'", [vehicle['vehicle_id']]))[0]!;
    expect(retire).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'], listing_id: listing['listing_id'], operation_id: null });
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [listing['listing_id']]))!['status']).toBe('LIVE');
    // ...while the create of a present vehicle of that same source goes ahead.
    expect(await onlyOpenPlan(fresh['vehicle_id'])).toMatchObject({ state: 'QUEUED', intent: 'CREATE' });
  });
});

describe('a new car without a mileage', () => {
  const good: VehicleFacts = {
    vin: '1M8GDM9AXKP042788',
    year: 2026,
    make: 'Toyota',
    model: 'Camry',
    priceCents: 3_000_000,
    mileage: null,
    activePhotos: 1,
    openIdentityConflict: false,
    sourceStale: false,
  };

  it('is held for its mileage unless it may be listed without one; a mileage that is there is still checked', () => {
    expect(vehicleHoldReasons({ ...good })).toEqual(['MILEAGE_MISSING']);
    expect(vehicleHoldReasons({ ...good, listWithoutMileage: false })).toEqual(['MILEAGE_MISSING']);
    expect(vehicleHoldReasons({ ...good, listWithoutMileage: true })).toEqual([]);
    expect(vehicleHoldReasons({ ...good, listWithoutMileage: true, mileage: -1 })).toEqual(['MILEAGE_MISSING']);
    expect(vehicleHoldReasons({ ...good, listWithoutMileage: true, mileage: 12 })).toEqual([]);
  });

  it('may be listed without a mileage only when it is NEW and its source has the rule on', () => {
    const on = { listNewWithoutMileage: true };
    expect(mayListWithoutMileage({ condition: 'NEW' }, on)).toBe(true);
    expect(mayListWithoutMileage({ condition: 'NEW' }, {})).toBe(false); // the rule's default is off
    expect(mayListWithoutMileage({ condition: 'NEW' }, { listNewWithoutMileage: false })).toBe(false);
    expect(mayListWithoutMileage({ condition: 'NEW' }, null)).toBe(false); // no source tracks it
    for (const condition of ['USED', 'CERTIFIED', null]) expect(mayListWithoutMileage({ condition }, on)).toBe(false);
  });

  /** A vehicle its source showed as NEW without a mileage, as the inventory sync stores it. */
  async function newWithoutMileage(d: string) {
    const source = await inventorySource(d, { lastSuccessAt: new Date() });
    const vehicle = await addTestVehicle(t, d);
    await t.cloud.db.query("UPDATE vehicles SET mileage = NULL, condition = 'NEW' WHERE vehicle_id = $1", [vehicle['vehicle_id']]);
    await trackVehicle(vehicle, source, 'PRESENT');
    return { source, vehicle: await vehicleRow(vehicle['vehicle_id']) };
  }
  const setRule = (sourceId: string, on: boolean) =>
    t.cloud.db.query('UPDATE inventory_sources SET sync_rules = $2::jsonb WHERE source_id = $1', [sourceId, JSON.stringify({ listNewWithoutMileage: on })]);

  it('is held by default (MILEAGE_MISSING) and nothing is packaged, by the planner or for staff', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const { vehicle } = await newWithoutMileage(d);

    const run = await planListings(t.cloud, d, new Date());
    expect(run.queued).toEqual([]);
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', intent: 'CREATE', hold_reasons: ['MILEAGE_MISSING'] });
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });

    // The package itself refuses, whoever asks: a 0 never stands in for a mileage nobody gave.
    await expect(buildListingPackage(t.cloud.db, vehicle, 'lst_mileage_null')).rejects.toMatchObject({ status: 409, code: 'MILEAGE_MISSING', message: NEW_WITHOUT_MILEAGE_HOLD });
    await expect(requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] })).rejects.toMatchObject({ code: 'MILEAGE_MISSING' });
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });
  });

  it('is planned once the rule is on: the package says 0, with no invented line in the description', async () => {
    const d = await dealership();
    const { device, account } = await seller(d);
    await policy(d, ROOMY);
    const { source, vehicle } = await newWithoutMileage(d);
    await planListings(t.cloud, d, new Date());
    const held = await onlyOpenPlan(vehicle['vehicle_id']);
    expect(held['state']).toBe('HELD');

    await setRule(source.sourceId, true);
    const run = await planListings(t.cloud, d, new Date());
    expect(run.queued).toEqual([held['plan_id']]);
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'] });
    const envelope = (await claimJob(t.cloud, device))!;
    const pkg = (envelope.payload as { listing: { mileage: number; description: string } }).listing;
    expect(pkg.mileage).toBe(0);
    expect(pkg.description).not.toContain('Mileage');
    expect(pkg.description).toContain(`VIN: ${vehicle['vin']}`);
  });

  it('with the rule on, a vehicle without a mileage that is not NEW is still held', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    const { source, vehicle } = await newWithoutMileage(d);
    await setRule(source.sourceId, true);
    await t.cloud.db.query("UPDATE vehicles SET condition = 'USED' WHERE vehicle_id = $1", [vehicle['vehicle_id']]);
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['MILEAGE_MISSING'] });
    await expect(buildListingPackage(t.cloud.db, await vehicleRow(vehicle['vehicle_id']), 'lst_used_null')).rejects.toMatchObject({ code: 'MILEAGE_MISSING', message: 'The mileage is missing.' });
  });

  it('a stored mileage is packaged as it is, and the database still refuses a negative one', async () => {
    const d = await dealership();
    const vehicle = await addTestVehicle(t, d);
    const stored = await buildListingPackage(t.cloud.db, vehicle, 'lst_mileage_stored');
    expect(stored.mileage).toBe(vehicle['mileage']);
    expect(stored.description).toContain('Mileage: ');
    await expect(t.cloud.db.query('UPDATE vehicles SET mileage = -1 WHERE vehicle_id = $1', [vehicle['vehicle_id']])).rejects.toThrow();
    await expect(t.cloud.db.query("UPDATE vehicles SET condition = 'UNKNOWN' WHERE vehicle_id = $1", [vehicle['vehicle_id']])).rejects.toThrow();
  });
});

describe('account eligibility', () => {
  it('names each account problem in a fixed order', () => {
    const ok: AccountFacts = {
      platform: 'testmarket',
      status: 'READY',
      deviceStatus: 'ACTIVE',
      deviceRevokedAt: null,
      listsVehicle: false,
      openListings: 9,
      maxOpenListings: 10,
      createsInWindow: 1,
      dailyCap: 2,
    };
    expect(accountProblems(ok)).toEqual([]);
    expect(accountProblems({ ...ok, platform: 'facebook_marketplace' })).toEqual(['ACCOUNT_PLATFORM_GATED']);
    expect(accountProblems({ ...ok, status: 'NEEDS_ATTENTION' })).toEqual(['ACCOUNT_NOT_READY']);
    expect(accountProblems({ ...ok, deviceStatus: 'REVOKED' })).toEqual(['DEVICE_REVOKED']);
    expect(accountProblems({ ...ok, deviceRevokedAt: new Date() })).toEqual(['DEVICE_REVOKED']);
    expect(accountProblems({ ...ok, listsVehicle: true })).toEqual(['ACCOUNT_LISTS_VEHICLE']);
    expect(accountProblems({ ...ok, openListings: 10 })).toEqual(['ACCOUNT_AT_OPEN_LIMIT']);
    expect(accountProblems({ ...ok, createsInWindow: 2 })).toEqual(['ACCOUNT_AT_DAILY_LIMIT']);
    expect(accountProblems({ ...ok, dailyCap: 0, maxOpenListings: 0, status: 'DISABLED', platform: 'other' })).toEqual([
      'ACCOUNT_PLATFORM_GATED',
      'ACCOUNT_NOT_READY',
      'ACCOUNT_AT_OPEN_LIMIT',
      'ACCOUNT_AT_DAILY_LIMIT',
    ]);
  });

  it('holds the plan while the only account is not READY and queues it once it is', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, ROOMY);
    const vehicle = await addTestVehicle(t, d);
    await setAccountEnabled(t.cloud, t.admin, account['account_id'], false);

    await planListings(t.cloud, d, new Date());
    const plan = await onlyOpenPlan(vehicle['vehicle_id']);
    expect(plan).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_NOT_READY'] });
    expect(plan['detail']).toEqual({ accounts: { [account['account_id']]: ['ACCOUNT_NOT_READY'] } });
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });

    await setAccountEnabled(t.cloud, t.admin, account['account_id'], true); // NEEDS_ATTENTION until it signs in again
    await setAccountReady(t.cloud, t.admin, account['account_id']);
    const run = await planListings(t.cloud, d, new Date());
    expect(run.queued).toEqual([plan['plan_id']]);
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ plan_id: plan['plan_id'], state: 'QUEUED', account_id: account['account_id'] });
  });

  it('holds the plan when the account computer is revoked', async () => {
    const d = await dealership();
    const { device, account } = await seller(d);
    await policy(d, ROOMY);
    const vehicle = await addTestVehicle(t, d);
    await revokeDevice(t.cloud, t.admin, device.deviceId);

    await planListings(t.cloud, d, new Date());
    const plan = await onlyOpenPlan(vehicle['vehicle_id']);
    // revokeDevice also flags the account NEEDS_ATTENTION, so both reasons show.
    expect(plan).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_NOT_READY', 'DEVICE_REVOKED'] });
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });
  });

  it('holds when the computer is revoked even if the account still reads READY', async () => {
    const d = await dealership();
    const { device, account } = await seller(d);
    await policy(d, ROOMY);
    const vehicle = await addTestVehicle(t, d);
    await t.cloud.db.query("UPDATE devices SET status = 'REVOKED', revoked_at = now() WHERE device_id = $1", [device.deviceId]);

    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'DEVICE_REVOKED'] });
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 0, operations: 0, jobs: 0 });
  });

  it('holds a plan when the dealership has no account at all', async () => {
    const d = await dealership();
    const vehicle = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT'], detail: { accounts: {} } });
  });
});

describe('assignment strategies', () => {
  const assigned = async (vehicles: Row[]) => {
    const out: string[] = [];
    for (const v of vehicles) out.push((await onlyOpenPlan(v['vehicle_id']))['account_id']);
    return out;
  };

  it('LEAST_LOADED gives each vehicle the account with the fewest open listings, oldest first on a tie', async () => {
    const d = await dealership();
    const a = (await seller(d)).account;
    const b = (await seller(d)).account;
    await policy(d, { ...ROOMY, assignmentStrategy: 'LEAST_LOADED' });
    const preListed = await addTestVehicle(t, d);
    await requestListingCreate(t.cloud, t.admin, { accountId: a['account_id'], vehicleId: preListed['vehicle_id'] }); // A starts with one
    const vehicles = [await addTestVehicle(t, d), await addTestVehicle(t, d), await addTestVehicle(t, d)];

    const run = await planListings(t.cloud, d, new Date());
    expect(await assigned(vehicles)).toEqual([b['account_id'], a['account_id'], b['account_id']]);
    expect(run.skipped).toEqual([{ vehicleId: preListed['vehicle_id'], reason: 'ALREADY_LISTED' }]);
    expect(await plansOf(preListed['vehicle_id'])).toEqual([]);
  });

  it('ROUND_ROBIN takes turns and remembers whose turn is next', async () => {
    const d = await dealership();
    const a = (await seller(d)).account;
    const b = (await seller(d)).account;
    const c = (await seller(d)).account;
    await policy(d, { ...ROOMY, assignmentStrategy: 'ROUND_ROBIN' });
    const first = [await addTestVehicle(t, d), await addTestVehicle(t, d), await addTestVehicle(t, d), await addTestVehicle(t, d)];
    await planListings(t.cloud, d, new Date());
    expect(await assigned(first)).toEqual([a['account_id'], b['account_id'], c['account_id'], a['account_id']]);

    await setAccountEnabled(t.cloud, t.admin, b['account_id'], false); // B's turn is skipped while it is not READY
    const second = [await addTestVehicle(t, d), await addTestVehicle(t, d)];
    await planListings(t.cloud, d, new Date());
    expect(await assigned(second)).toEqual([c['account_id'], a['account_id']]);
  });

  it('PINNED gives every vehicle to the pinned account and holds when it cannot take one', async () => {
    const d = await dealership();
    const a = (await seller(d)).account;
    const b = (await seller(d)).account;
    await policy(d, { ...ROOMY, assignmentStrategy: 'PINNED', pinnedAccountId: b['account_id'] });
    const vehicles = [await addTestVehicle(t, d), await addTestVehicle(t, d)];
    await planListings(t.cloud, d, new Date());
    expect(await assigned(vehicles)).toEqual([b['account_id'], b['account_id']]);

    await setAccountEnabled(t.cloud, t.admin, b['account_id'], false);
    const next = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    // A is READY and idle, but the policy pins B: the plan waits instead of going elsewhere.
    expect(await onlyOpenPlan(next['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_NOT_READY'] });
    expect(await workOfAccount(a['account_id'])).toMatchObject({ listings: 0, jobs: 0 });
  });

  it('spreads one vehicle over several accounts when the policy asks for more than one listing', async () => {
    const d = await dealership();
    const a = (await seller(d)).account;
    const b = (await seller(d)).account;
    await policy(d, { ...ROOMY, listingsPerVehicle: 3 });
    const vehicle = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    const open = await openPlansOf(vehicle['vehicle_id']);
    expect(open.filter((p) => p['state'] === 'QUEUED').map((p) => p['account_id']).sort()).toEqual([a['account_id'], b['account_id']].sort());
    // The third listing has no account left: both already list this vehicle.
    const held = open.filter((p) => p['state'] === 'HELD');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ account_id: null, hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_LISTS_VEHICLE'] });
    const again = await planListings(t.cloud, d, new Date());
    expect(again.queued).toEqual([]);
    expect(await openPlansOf(vehicle['vehicle_id'])).toHaveLength(3);
  });

  it('chooses accounts without the database', () => {
    const c = (accountId: string, eligible: boolean, openListings = 0, createsInWindow = 0) => ({ accountId, eligible, openListings, createsInWindow });
    const pool = [c('a', true, 2), c('b', false, 0), c('c', true, 1, 1), c('d', true, 1, 0)];
    expect(chooseAccounts(pool, { strategy: 'LEAST_LOADED', need: 2, cursor: null, pinnedAccountId: null })).toEqual(['d', 'c']);
    expect(chooseAccounts(pool, { strategy: 'ROUND_ROBIN', need: 1, cursor: 'a', pinnedAccountId: null })).toEqual(['c']);
    expect(chooseAccounts(pool, { strategy: 'ROUND_ROBIN', need: 2, cursor: 'd', pinnedAccountId: null })).toEqual(['a', 'c']);
    expect(chooseAccounts(pool, { strategy: 'ROUND_ROBIN', need: 1, cursor: 'gone', pinnedAccountId: null })).toEqual(['a']);
    expect(chooseAccounts(pool, { strategy: 'PINNED', need: 2, cursor: null, pinnedAccountId: 'c' })).toEqual(['c']);
    expect(chooseAccounts(pool, { strategy: 'PINNED', need: 1, cursor: null, pinnedAccountId: 'b' })).toEqual([]);
  });
});

describe('caps and the injected clock', () => {
  it('stops at the per-account limit of open listings', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, { ...ROOMY, maxOpenListingsPerAccount: 1 });
    const v1 = await addTestVehicle(t, d);
    const v2 = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(v1['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: account['account_id'] });
    expect(await onlyOpenPlan(v2['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_OPEN_LIMIT'] });
  });

  it('counts creates in a rolling day by the planner clock', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, { ...ROOMY, dailyCreateCapPerAccount: 2 });
    const vehicles = [await addTestVehicle(t, d), await addTestVehicle(t, d), await addTestVehicle(t, d), await addTestVehicle(t, d)];
    const t0 = new Date();
    const states = async () => Promise.all(vehicles.map(async (v) => (await onlyOpenPlan(v['vehicle_id']))['state']));

    expect((await planListings(t.cloud, d, t0)).queued).toHaveLength(2);
    expect(await states()).toEqual(['QUEUED', 'QUEUED', 'HELD', 'HELD']);
    expect((await onlyOpenPlan(vehicles[2]!['vehicle_id']))['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT']);
    expect((await onlyOpenPlan(vehicles[0]!['vehicle_id']))['queued_at']).toEqual(t0);

    expect((await planListings(t.cloud, d, later(t0, HOUR))).queued).toEqual([]);
    expect((await planListings(t.cloud, d, later(t0, DAY))).queued).toEqual([]); // exactly one day later the first two still count
    expect((await planListings(t.cloud, d, later(t0, DAY + 1000))).queued).toHaveLength(2);
    expect(await states()).toEqual(['QUEUED', 'QUEUED', 'QUEUED', 'QUEUED']);
    expect(await workOfAccount(account['account_id'])).toMatchObject({ listings: 4, jobs: 4 });
  });

  it('counts a staff create against the daily cap as well', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, { ...ROOMY, dailyCreateCapPerAccount: 1 });
    const byStaff = await addTestVehicle(t, d);
    await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: byStaff['vehicle_id'] });
    const vehicle = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    expect(await onlyOpenPlan(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'] });
  });

  it('ramps a new account up step by step', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, { ...ROOMY, dailyCreateCapPerAccount: 5, rampInitialDailyCap: 1, rampStep: 1, rampStepDays: 7 });
    const vehicles: Row[] = [];
    for (let i = 0; i < 5; i++) vehicles.push(await addTestVehicle(t, d));
    const t0 = new Date();
    expect((await planListings(t.cloud, d, t0)).queued).toHaveLength(1); // day 0: 1 a day
    expect((await planListings(t.cloud, d, later(t0, DAY + 1000))).queued).toHaveLength(1); // day 1: still 1
    expect((await planListings(t.cloud, d, later(t0, 8 * DAY))).queued).toHaveLength(2); // day 8: 2 a day
    expect((await planListings(t.cloud, d, later(t0, 8 * DAY + HOUR))).queued).toEqual([]);
    expect((await planListings(t.cloud, d, later(t0, 9 * DAY + HOUR))).queued).toHaveLength(1);
  });

  it('computes the ramped cap without the database', () => {
    const base = { ...DEFAULT_LISTING_POLICY, daily_create_cap_per_account: 4, ramp_initial_daily_cap: 1, ramp_step: 1, ramp_step_days: 7 };
    const t0 = new Date('2026-11-01T00:00:00Z');
    expect(effectiveDailyCap(base, null, t0)).toBe(1);
    expect(effectiveDailyCap(base, t0, later(t0, 6 * DAY))).toBe(1);
    expect(effectiveDailyCap(base, t0, later(t0, 7 * DAY))).toBe(2);
    expect(effectiveDailyCap(base, t0, later(t0, 70 * DAY))).toBe(4); // never above the daily cap
    expect(effectiveDailyCap({ ...base, ramp_initial_daily_cap: null }, t0, t0)).toBe(4); // no ramp
    expect(effectiveDailyCap(base, later(t0, DAY), t0)).toBe(1); // a clock behind the first create counts as day 0
  });
});

describe('re-planning', () => {
  it('creates nothing new when run again', async () => {
    const d = await dealership();
    await seller(d);
    await policy(d, ROOMY);
    await addTestVehicle(t, d);
    await addTestVehicle(t, d);
    const unready = await createVehicle(t.cloud, t.admin, {
      dealershipId: d,
      vin: nextVin(),
      stockNumber: `RP${vinSeed}`,
      year: 2018,
      make: 'Mazda',
      model: '3',
      mileage: 70000,
      priceCents: 0,
      photos: [],
    });
    const now = new Date();
    const first = await planListings(t.cloud, d, now);
    expect(first.queued).toHaveLength(2);
    expect(first.held).toHaveLength(1);
    const before = await counts(d);
    const plansBefore = await t.cloud.db.query('SELECT * FROM listing_plans WHERE dealership_id = $1 ORDER BY plan_id', [d]);

    const second = await planListings(t.cloud, d, later(now, 1000));
    expect(second.queued).toEqual([]);
    expect(second.held).toEqual(first.held);
    expect(await counts(d)).toEqual(before);
    expect(await t.cloud.db.query('SELECT * FROM listing_plans WHERE dealership_id = $1 ORDER BY plan_id', [d])).toEqual(plansBefore);
    void unready;
  });

  it('closes a queued plan from its operation outcome without touching the job or listing', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    await policy(d, ROOMY);
    const vehicle = await addTestVehicle(t, d);
    const now = new Date();
    const [planId] = (await planListings(t.cloud, d, now)).queued;
    await verifyNextJob(device, 'tm-settle-1');
    const listing = (await t.cloud.db.one('SELECT * FROM listings WHERE vehicle_id = $1', [vehicle['vehicle_id']]))!;
    const job = (await t.cloud.db.one('SELECT * FROM jobs WHERE dealership_id = $1', [d]))!;

    const run = await planListings(t.cloud, d, later(now, HOUR));
    expect(run.settled).toEqual([planId]);
    expect(run.skipped).toEqual([{ vehicleId: vehicle['vehicle_id'], reason: 'ALREADY_LISTED' }]);
    expect((await plansOf(vehicle['vehicle_id']))[0]).toMatchObject({ plan_id: planId, state: 'DONE', finished_at: later(now, HOUR) });
    expect(await t.cloud.db.one('SELECT * FROM listings WHERE vehicle_id = $1', [vehicle['vehicle_id']])).toEqual(listing);
    expect(await t.cloud.db.one('SELECT * FROM jobs WHERE dealership_id = $1', [d])).toEqual(job);
    expect((await planListings(t.cloud, d, later(now, 2 * HOUR))).settled).toEqual([]);
  });

  it('supersedes a held plan once staff listed the vehicle by hand', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    await policy(d, { ...ROOMY, maxOpenListingsPerAccount: 0 });
    const vehicle = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    const held = await onlyOpenPlan(vehicle['vehicle_id']);
    expect(held['state']).toBe('HELD');
    await requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });
    const run = await planListings(t.cloud, d, new Date());
    expect(run.closed).toEqual([held['plan_id']]);
    expect((await plansOf(vehicle['vehicle_id']))[0]).toMatchObject({ plan_id: held['plan_id'], state: 'SUPERSEDED' });
  });
});

describe('work already in flight', () => {
  it('never changes CLAIMED, SENDING or UNKNOWN jobs and never marks anything sent, verified, live or retired', async () => {
    const d = await dealership();
    const claimed = await seller(d);
    const sending = await seller(d);
    const unknown = await seller(d);
    await policy(d, ROOMY);
    const v1 = await addTestVehicle(t, d);
    const v2 = await addTestVehicle(t, d);
    const v3 = await addTestVehicle(t, d);
    await requestListingCreate(t.cloud, t.admin, { accountId: claimed.account['account_id'], vehicleId: v1['vehicle_id'] });
    await requestListingCreate(t.cloud, t.admin, { accountId: sending.account['account_id'], vehicleId: v2['vehicle_id'] });
    await requestListingCreate(t.cloud, t.admin, { accountId: unknown.account['account_id'], vehicleId: v3['vehicle_id'] });
    await claimJob(t.cloud, claimed.device);
    const s = (await claimJob(t.cloud, sending.device))!;
    await beginSend(t.cloud, sending.device, s.job_id, s.attempt_no);
    const u = (await claimJob(t.cloud, unknown.device))!;
    await beginSend(t.cloud, unknown.device, u.job_id, u.attempt_no);
    await completeJob(t.cloud, unknown.device, u.job_id, { attempt_no: u.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
    const fresh = [await addTestVehicle(t, d), await addTestVehicle(t, d), await addTestVehicle(t, d)];

    const jobsBefore = await t.cloud.db.query('SELECT * FROM jobs WHERE dealership_id = $1 ORDER BY job_id', [d]);
    const listingsBefore = await t.cloud.db.query('SELECT * FROM listings WHERE dealership_id = $1 ORDER BY listing_id', [d]);
    expect(jobsBefore.map((j) => j['state']).sort()).toEqual(['CLAIMED', 'SENDING', 'UNKNOWN']);

    const run = await planListings(t.cloud, d, new Date());
    expect(run.queued).toHaveLength(3);
    const jobsAfter = await t.cloud.db.query('SELECT * FROM jobs WHERE dealership_id = $1 ORDER BY job_id', [d]);
    const listingsAfter = await t.cloud.db.query('SELECT * FROM listings WHERE dealership_id = $1 ORDER BY listing_id', [d]);
    for (const before of jobsBefore) expect(jobsAfter.find((j) => j['job_id'] === before['job_id'])).toEqual(before);
    for (const before of listingsBefore) expect(listingsAfter.find((l) => l['listing_id'] === before['listing_id'])).toEqual(before);
    const added = jobsAfter.filter((j) => !jobsBefore.some((b) => b['job_id'] === j['job_id']));
    expect(added.map((j) => j['state'])).toEqual(['QUEUED', 'QUEUED', 'QUEUED']);
    const addedListings = listingsAfter.filter((l) => !listingsBefore.some((b) => b['listing_id'] === l['listing_id']));
    expect(addedListings.map((l) => l['status'])).toEqual(['PENDING_CREATE', 'PENDING_CREATE', 'PENDING_CREATE']);
    // D88: the account with an UNKNOWN outcome is not held; only its UNKNOWN listing waits (its job is untouched above).
    expect(added.some((j) => j['account_id'] === unknown.account['account_id'])).toBe(true);
    const active = await t.cloud.db.query("SELECT account_id, count(*)::int AS n FROM jobs WHERE state IN ('CLAIMED', 'SENDING') GROUP BY account_id");
    for (const row of active) expect(row['n']).toBeLessThanOrEqual(1);
    for (const v of fresh) expect((await onlyOpenPlan(v['vehicle_id']))['state']).toBe('QUEUED');
  });
});

describe('dealership isolation', () => {
  it('plans one dealership with its own accounts only', async () => {
    const tenant2 = await createTenant(t.cloud, 'Planner Tenant B');
    const d1 = await dealership();
    const sameTenant = await dealership();
    const otherTenant = await dealership(tenant2['tenant_id']);
    const a1 = (await seller(d1)).account;
    const aSame = (await seller(sameTenant)).account;
    const aOther = (await seller(otherTenant)).account;
    const v1 = await addTestVehicle(t, d1);
    const vSame = await addTestVehicle(t, sameTenant);
    const vOther = await addTestVehicle(t, otherTenant);
    await policy(d1, ROOMY);
    await policy(d1, { assignmentStrategy: 'LEAST_LOADED' });

    const run = await planListings(t.cloud, d1, new Date());
    expect(run.queued).toHaveLength(1);
    expect(await onlyOpenPlan(v1['vehicle_id'])).toMatchObject({ account_id: a1['account_id'], tenant_id: t.tenantId, dealership_id: d1 });
    expect(await plansOf(vSame['vehicle_id'])).toEqual([]);
    expect(await plansOf(vOther['vehicle_id'])).toEqual([]);
    for (const other of [aSame, aOther]) expect(await workOfAccount(other['account_id'])).toEqual({ listings: 0, operations: 0, jobs: 0, plans: 0 });

    // The other tenant's planner run sees its own vehicle and account and nothing of tenant A.
    await planListings(t.cloud, otherTenant, new Date());
    expect(await onlyOpenPlan(vOther['vehicle_id'])).toMatchObject({ account_id: aOther['account_id'], tenant_id: tenant2['tenant_id'] });
    expect(await openPlansOf(v1['vehicle_id'])).toHaveLength(1);
    await expect(planListings(t.cloud, 'dlr_missing', new Date())).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_DEALERSHIP' });
  });
});

describe('listing policy', () => {
  it('starts from the documented defaults and keeps each dealership its own', async () => {
    const d = await dealership();
    const stored = await getListingPolicy(t.cloud, t.admin, d);
    expect(stored).toMatchObject({ ...DEFAULT_LISTING_POLICY, dealership_id: d, tenant_id: t.tenantId });
    expect(DEFAULT_LISTING_POLICY.assignment_strategy).toBe('LEAST_LOADED');
    expect(DEFAULT_LISTING_POLICY.listings_per_vehicle).toBe(1);
    const updated = await policy(d, { dailyCreateCapPerAccount: 3 });
    expect(updated).toMatchObject({ daily_create_cap_per_account: 3, assignment_strategy: 'LEAST_LOADED' });
    expect(await getListingPolicy(t.cloud, t.admin, await dealership())).toMatchObject({ daily_create_cap_per_account: DEFAULT_LISTING_POLICY.daily_create_cap_per_account });
    const audits = await t.cloud.db.query("SELECT actor_type, actor_id, data FROM audit_events WHERE action = 'LISTING_POLICY_UPDATED' AND target = $1", [d]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_type: 'staff', actor_id: t.admin.userId });
  });

  it('validates the policy and refuses other tenants and foreign pinned accounts', async () => {
    const d = await dealership();
    const foreign = await seller(await dealership());
    await expect(policy(d, { assignmentStrategy: 'PINNED' })).rejects.toMatchObject({ status: 400, code: 'PINNED_ACCOUNT_REQUIRED' });
    await expect(policy(d, { assignmentStrategy: 'PINNED', pinnedAccountId: foreign.account['account_id'] })).rejects.toMatchObject({
      status: 404,
      code: 'NO_SUCH_ACCOUNT',
    });
    await expect(policy(d, { listingsPerVehicle: 0 })).rejects.toMatchObject({ status: 400 });
    await expect(policy(d, { dailyCreateCapPerAccount: -1 })).rejects.toMatchObject({ status: 400 });
    await expect(policy(d, { surprise: true })).rejects.toMatchObject({ status: 400 });
    const tenant2 = await createTenant(t.cloud, 'Policy Tenant B');
    const user = await createStaffUser(t.cloud, { tenantId: tenant2['tenant_id'], email: `owner-${newId('u')}@dreidas.test`, role: 'tenant_admin', password: 'tenant-pass-1' });
    const outsider = principalForUser(user);
    await expect(getListingPolicy(t.cloud, outsider, d)).rejects.toMatchObject({ status: 404 });
    await expect(setListingPolicy(t.cloud, outsider, d, { dailyCreateCapPerAccount: 9 })).rejects.toMatchObject({ status: 404 });
    expect(await getListingPolicy(t.cloud, t.admin, d)).toMatchObject({ daily_create_cap_per_account: DEFAULT_LISTING_POLICY.daily_create_cap_per_account });
  });
});
