import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createSafeFetcher } from '../src/cloud/inventory/fetch/index.js';
import { LOOPBACK_FOR_TESTS } from '../src/cloud/inventory/fetch/test-only.js';
import { missing, type ExtractionResult, type InventorySource } from '../src/cloud/inventory/model.js';
import { inventorySyncFor } from '../src/cloud/inventory/sync/index.js';
import { startCloudServer } from '../src/cloud/server.js';
import { pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { beginSend, claimJob, completeJob, reapExpiredLeases, requestListingCreate, requestListingRetire, requestReconcile } from '../src/cloud/services/jobs.js';
import {
  planAllDealerships,
  planListings,
  setListingPolicy,
  startListingPlanner,
  type PlanRun,
} from '../src/cloud/services/listing-planner/index.js';
import { createDealership, createTenant } from '../src/cloud/services/tenancy.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { dnsStub } from './helpers/dns-stub.js';
import { waitUntil } from './helpers/entrypoints.js';

/*
 * Listing changes (program task lst-1b-change-planning): the planner turns inventory changes into update and retire
 * operations, supersedes queued work that a newer version made pointless, holds work while the feed is unhealthy or an
 * outcome is unknown, and never creates a second operation for a target that is in flight. Testmarket only: every
 * account points at the local test-app address the helpers use, and the one server here listens on localhost port 0.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

/** Policy for tests that are not about caps: no ramp and caps high enough to stay out of the way. */
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };

async function dealership(c: TestCloud = t, tenantId = c.tenantId): Promise<string> {
  const row = await createDealership(c.cloud, tenantId, `Change Motors ${newId('x')}`);
  await setListingPolicy(c.cloud, c.admin, row['dealership_id'], ROOMY);
  return row['dealership_id'];
}

async function seller(dealershipId: string, c: TestCloud = t): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(c, dealershipId);
  const account = await addTestAccount(c, device);
  return { device, account };
}

const plan = async (planId: string, c: TestCloud = t) => (await c.cloud.db.one('SELECT * FROM listing_plans WHERE plan_id = $1', [planId]))!;
const job = async (jobId: string) => (await t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]))!;
const op = async (operationId: string) => (await t.cloud.db.one('SELECT * FROM business_operations WHERE operation_id = $1', [operationId]))!;
const listing = async (listingId: string) => (await t.cloud.db.one('SELECT * FROM listings WHERE listing_id = $1', [listingId]))!;
const opsOf = (listingId: string, c: TestCloud = t) =>
  c.cloud.db.query('SELECT * FROM business_operations WHERE target_key = $1 ORDER BY created_at, operation_id', [`listing:${listingId}`]);
const jobsOf = (listingId: string) => t.cloud.db.query('SELECT * FROM jobs WHERE target_key = $1 ORDER BY created_at, job_id', [`listing:${listingId}`]);
const openPlansOf = (vehicleId: string, intent: string, c: TestCloud = t) =>
  c.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = $2 AND state IN ('PROPOSED', 'HELD', 'QUEUED') ORDER BY created_at, plan_id", [
    vehicleId,
    intent,
  ]);
const plansOf = (vehicleId: string, intent: string) =>
  t.cloud.db.query('SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = $2 ORDER BY created_at, plan_id', [vehicleId, intent]);

async function onlyOpenPlan(vehicleId: string, intent: string, c: TestCloud = t): Promise<Row> {
  const plans = await openPlansOf(vehicleId, intent, c);
  expect(plans).toHaveLength(1);
  return plans[0]!;
}

/** Everything a planner run could write for a dealership, down to updated_at, so a repeat run can be compared. */
async function snapshot(dealershipId: string, c: TestCloud = t) {
  const rows = (sql: string) => c.cloud.db.query(sql, [dealershipId]);
  return {
    plans: await rows('SELECT plan_id, state, hold_reasons, account_id, listing_id, operation_id, detail, updated_at FROM listing_plans WHERE dealership_id = $1 ORDER BY plan_id'),
    listings: await rows('SELECT listing_id, status, verified_vehicle_version, updated_at FROM listings WHERE dealership_id = $1 ORDER BY listing_id'),
    operations: await rows('SELECT operation_id, state, updated_at FROM business_operations WHERE dealership_id = $1 ORDER BY operation_id'),
    jobs: await rows('SELECT job_id, state, failure_reason, updated_at FROM jobs WHERE dealership_id = $1 ORDER BY job_id'),
    plannerAudits: await rows(
      `SELECT a.action, a.target FROM audit_events a
       WHERE a.actor_type = 'system' AND a.actor_id = 'listing-planner'
         AND (a.target IN (SELECT plan_id FROM listing_plans WHERE dealership_id = $1)
              OR a.target IN (SELECT listing_id FROM listings WHERE dealership_id = $1)
              OR a.target IN (SELECT job_id FROM jobs WHERE dealership_id = $1))
       ORDER BY a.target, a.action`,
    ),
  };
}

/** A repeat run with nothing new to do writes nothing at all. */
async function expectQuietRun(dealershipId: string, c: TestCloud = t): Promise<PlanRun> {
  const before = await snapshot(dealershipId, c);
  const run = await planListings(c.cloud, dealershipId);
  expect(run.queued).toEqual([]);
  expect(run.cancelledJobs).toEqual([]);
  expect(run.closed).toEqual([]);
  expect(run.settled).toEqual([]);
  expect(await snapshot(dealershipId, c)).toEqual(before);
  return run;
}

/** The test app's worker side: claim the device's next job, begin the send and report it verified. */
async function verifyNextJob(device: DevicePrincipal, externalListingId = newId('ext'), c: TestCloud = t) {
  const envelope = (await claimJob(c.cloud, device))!;
  expect(envelope).not.toBeNull();
  await beginSend(c.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(c.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: externalListingId } });
  return envelope;
}

/** Claim the device's next job and leave it CLAIMED, SENDING or UNKNOWN. */
async function stall(device: DevicePrincipal, state: 'CLAIMED' | 'SENDING' | 'UNKNOWN') {
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope).not.toBeNull();
  if (state !== 'CLAIMED') await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  if (state === 'UNKNOWN') {
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
  }
  return envelope;
}

/** Reconcile an UNKNOWN job the way staff and the worker do: a read-only VERIFY job reports what it found. */
async function reconcile(device: DevicePrincipal, unknownJobId: string, result: Record<string, unknown>) {
  await requestReconcile(t.cloud, t.admin, unknownJobId);
  const verify = (await claimJob(t.cloud, device))!;
  expect(verify.kind).toBe('VERIFY_OPERATION');
  await completeJob(t.cloud, device, verify.job_id, { attempt_no: verify.attempt_no, outcome: 'VERIFIED', result });
}

/** Plans the dealership, verifies every create it queued on the device and settles the plans: the listings are LIVE. */
async function goLive(dealershipId: string, device: DevicePrincipal, c: TestCloud = t): Promise<void> {
  const run = await planListings(c.cloud, dealershipId);
  expect(run.queued.length).toBeGreaterThan(0);
  for (const _ of run.queued) await verifyNextJob(device, newId('ext'), c);
  const settled = await planListings(c.cloud, dealershipId);
  expect(settled.settled.sort()).toEqual([...run.queued].sort());
}

const liveListingOf = async (vehicleId: string, c: TestCloud = t) =>
  (await c.cloud.db.one("SELECT * FROM listings WHERE vehicle_id = $1 AND status = 'LIVE' ORDER BY created_at, listing_id LIMIT 1", [vehicleId]))!;

/** A dealership with one seller and one vehicle whose listing is LIVE at version 1. */
async function liveSetup(c: TestCloud = t) {
  const d = await dealership(c);
  const { device, account } = await seller(d, c);
  const vehicle = await addTestVehicle(c, d);
  await goLive(d, device, c);
  const live = await liveListingOf(vehicle['vehicle_id'], c);
  expect(live).toMatchObject({ status: 'LIVE', verified_vehicle_version: 1 });
  return { d, device, account, vehicle, vehicleId: vehicle['vehicle_id'] as string, listingId: live['listing_id'] as string };
}

let price = 2_000_000;
const bump = (vehicleId: string, c: TestCloud = t) => updateVehicle(c.cloud, c.admin, vehicleId, { priceCents: (price += 10_000) });

async function inventorySource(dealershipId: string) {
  const tenantId = (await t.cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]))!['tenant_id'];
  const sourceId = newId('src');
  await t.cloud.db.query(
    `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
       refresh_interval_minutes, last_success_at)
     VALUES ($1, $2, $3, 'website_structured', 'Dealer site', $4, 'Recorded in the change-planning test', $5, 360, now())`,
    [sourceId, tenantId, dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId],
  );
  const source = { tenantId, dealershipId, sourceId, runId: '' };
  source.runId = await addRun(source, 'SUCCEEDED', 0);
  return source;
}

/** A finished sync run of the source, `seconds` after now: the latest finished run decides whether the feed is healthy. */
async function addRun(source: { tenantId: string; dealershipId: string; sourceId: string }, state: 'SUCCEEDED' | 'PARTIAL' | 'FAILED', seconds: number) {
  const runId = newId('run');
  await t.cloud.db.query(
    `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, started_at, heartbeat_at, finished_at)
     VALUES ($1, $2, $3, $4, 'SCHEDULED', $5, $6, now() + make_interval(secs => $7), now() + make_interval(secs => $7), now() + make_interval(secs => $7))`,
    [runId, source.tenantId, source.dealershipId, source.sourceId, state, state !== 'FAILED', seconds],
  );
  return runId;
}

async function trackVehicle(vehicle: Row, source: { sourceId: string; runId: string }, state: 'PRESENT' | 'GONE' = 'PRESENT', lastSeenAt: Date | null = null) {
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
      state === 'PRESENT' ? 0 : 3,
      lastSeenAt,
    ],
  );
}

const markGone = (vehicleId: string) =>
  t.cloud.db.query("UPDATE inventory_vehicle_state SET state = 'GONE', missing_since = now(), consecutive_missing_runs = 3 WHERE vehicle_id = $1", [vehicleId]);

describe('updates', () => {
  it('a price change on a LIVE listing gives exactly one update, and nothing more once it is verified', async () => {
    const { d, device, account, vehicleId, listingId } = await liveSetup();
    await bump(vehicleId);

    const run = await planListings(t.cloud, d);
    expect(run.queued).toHaveLength(1);
    const update = await plan(run.queued[0]!);
    expect(update).toMatchObject({ intent: 'UPDATE', state: 'QUEUED', listing_id: listingId, account_id: account['account_id'], vehicle_version: 2 });
    const updates = (await opsOf(listingId)).filter((o) => o['kind'] === 'UPDATE_LISTING');
    expect(updates.map((o) => o['operation_key'])).toEqual([`update_listing:${listingId}:v2`]);
    expect(update['operation_id']).toBe(updates[0]!['operation_id']);
    expect((await jobsOf(listingId)).filter((j) => j['kind'] === 'UPDATE_LISTING').map((j) => j['state'])).toEqual(['QUEUED']);

    await expectQuietRun(d);

    const envelope = await verifyNextJob(device);
    expect(envelope.kind).toBe('UPDATE_LISTING');
    expect((envelope.payload as any).listing.vehicle_version).toBe(2);
    const settle = await planListings(t.cloud, d);
    expect(settle.settled).toEqual([update['plan_id']]);
    expect(settle.queued).toEqual([]);
    expect((await plan(update['plan_id']))['state']).toBe('DONE');
    expect(await listing(listingId)).toMatchObject({ status: 'LIVE', verified_vehicle_version: 2 });
    await expectQuietRun(d);
    expect((await opsOf(listingId)).filter((o) => o['kind'] === 'UPDATE_LISTING')).toHaveLength(1);
  });

  it('#374: a LIVE listing of a car with only stock pictures still gets its new price', async () => {
    const { d, vehicleId, listingId } = await liveSetup();
    await t.cloud.db.query("UPDATE vehicle_photos SET source_url = 'https://pictures.dealer.com/generic-toyota-OEM_VIN_STOCK_PHOTOS/0123456789abcdef.png' WHERE vehicle_id = $1", [vehicleId]);
    await bump(vehicleId);
    const run = await planListings(t.cloud, d);
    expect(run.queued).toHaveLength(1);
    expect(await plan(run.queued[0]!)).toMatchObject({ intent: 'UPDATE', state: 'QUEUED', listing_id: listingId, hold_reasons: [] });
  });

  it('two quick changes cancel the older QUEUED update and plan one update for the latest version', async () => {
    const { d, device, vehicleId, listingId } = await liveSetup();
    await bump(vehicleId);
    const first = await planListings(t.cloud, d);
    expect(first.queued).toHaveLength(1);
    const v2 = await plan(first.queued[0]!);
    const v2Job = (await jobsOf(listingId)).find((j) => j['kind'] === 'UPDATE_LISTING')!;

    await bump(vehicleId);
    const second = await planListings(t.cloud, d);
    expect(second.cancelledJobs).toEqual([v2Job['job_id']]);
    expect(await job(v2Job['job_id'])).toMatchObject({ state: 'CANCELLED', failure_reason: 'SUPERSEDED' });
    expect((await op(v2['operation_id']))['state']).toBe('CANCELLED');
    const superseded = await plan(v2['plan_id']);
    expect(superseded['state']).toBe('SUPERSEDED');
    expect(superseded['detail']['closed_because']).toBe('NEWER_VEHICLE_VERSION');
    expect(superseded['finished_at']).not.toBeNull();
    expect(second.closed).toContain(v2['plan_id']);

    expect(second.queued).toHaveLength(1);
    const v3 = await onlyOpenPlan(vehicleId, 'UPDATE');
    expect(v3).toMatchObject({ plan_id: second.queued[0], state: 'QUEUED', vehicle_version: 3 });
    expect((await op(v3['operation_id']))['operation_key']).toBe(`update_listing:${listingId}:v3`);
    await expectQuietRun(d);

    // The worker only ever sees the latest version.
    const envelope = await verifyNextJob(device);
    expect((envelope.payload as any).listing.vehicle_version).toBe(3);
    expect(await claimJob(t.cloud, device)).toBeNull();
    expect((await planListings(t.cloud, d)).settled).toEqual([v3['plan_id']]);
    expect((await listing(listingId))['verified_vehicle_version']).toBe(3);
  });

  it('a change while the update is SENDING waits, then plans the next version after VERIFIED', async () => {
    const { d, device, vehicleId, listingId } = await liveSetup();
    await bump(vehicleId);
    const first = await planListings(t.cloud, d);
    const v2 = await plan(first.queued[0]!);
    const sending = await stall(device, 'SENDING');
    const before = await job(sending.job_id);

    await bump(vehicleId);
    const operationsBefore = (await opsOf(listingId)).length;
    const waiting = await planListings(t.cloud, d);
    expect(waiting.queued).toEqual([]);
    expect(waiting.cancelledJobs).toEqual([]);
    expect(waiting.waiting).toEqual([{ listingId, jobId: sending.job_id, state: 'SENDING' }]);
    expect(await job(sending.job_id)).toEqual(before);
    expect(await opsOf(listingId)).toHaveLength(operationsBefore);
    await expectQuietRun(d);

    await completeJob(t.cloud, device, sending.job_id, { attempt_no: sending.attempt_no, outcome: 'VERIFIED', result: {} });
    expect((await listing(listingId))['verified_vehicle_version']).toBe(2);
    const after = await planListings(t.cloud, d);
    expect(after.settled).toEqual([v2['plan_id']]);
    expect(after.queued).toHaveLength(1);
    const v3 = await plan(after.queued[0]!);
    expect(v3).toMatchObject({ intent: 'UPDATE', state: 'QUEUED', vehicle_version: 3, listing_id: listingId });
    expect((await op(v3['operation_id']))['operation_key']).toBe(`update_listing:${listingId}:v3`);
    await expectQuietRun(d);
  });
});

describe('unknown outcomes', () => {
  it('an UNKNOWN create holds the update as WAITING_RECONCILIATION, and the same plan is queued once it is reconciled', async () => {
    const d = await dealership();
    const { device, account } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    const vehicleId: string = vehicle['vehicle_id'];
    const created = await planListings(t.cloud, d);
    expect(created.queued).toHaveLength(1);
    const create = await stall(device, 'UNKNOWN');
    const listingId: string = (create.payload as any).listing.listing_id;
    expect((await listing(listingId))['status']).toBe('UNKNOWN');

    await bump(vehicleId);
    const operationsBefore = (await opsOf(listingId)).length;
    const held = await planListings(t.cloud, d);
    expect(held.queued).toEqual([]);
    expect(held.waiting).toEqual([{ listingId, jobId: create.job_id, state: 'UNKNOWN' }]);
    const waiting = await onlyOpenPlan(vehicleId, 'UPDATE');
    expect(waiting).toMatchObject({
      state: 'HELD',
      hold_reasons: ['WAITING_RECONCILIATION'],
      listing_id: listingId,
      account_id: account['account_id'],
      operation_id: null,
    });
    expect(held.held).toContain(waiting['plan_id']);
    expect(await opsOf(listingId)).toHaveLength(operationsBefore);
    await expectQuietRun(d);

    await reconcile(device, create.job_id, { present: true, matches: true, target_result: { external_listing_id: 'ext-reconciled' } });
    expect(await listing(listingId)).toMatchObject({ status: 'LIVE', verified_vehicle_version: 1 });
    const after = await planListings(t.cloud, d);
    expect(after.settled).toEqual(created.queued);
    expect(after.queued).toEqual([waiting['plan_id']]);
    const queued = await plan(waiting['plan_id']);
    expect(queued).toMatchObject({ state: 'QUEUED', hold_reasons: [], vehicle_version: 2 });
    expect((await op(queued['operation_id']))['operation_key']).toBe(`update_listing:${listingId}:v2`);
    await expectQuietRun(d);
  });

  it('D88: an UNKNOWN create holds only its own listing; the same account still gets the next vehicle and nothing is retried', async () => {
    const d = await dealership();
    const { device, account } = await seller(d);
    const first = await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d)).queued).toHaveLength(1);
    const create = await stall(device, 'UNKNOWN');
    const listingId: string = (create.payload as any).listing.listing_id;

    const second = await addTestVehicle(t, d);
    await bump(first['vehicle_id']);
    const run = await planListings(t.cloud, d);
    // The account is not held: the second vehicle's create is queued for it.
    expect(run.queued).toHaveLength(1);
    expect(await onlyOpenPlan(second['vehicle_id'], 'CREATE')).toMatchObject({ state: 'QUEUED', account_id: account['account_id'], hold_reasons: [] });
    // The UNKNOWN listing waits for its reconciliation, and its create is never sent again.
    expect(run.waiting).toEqual([{ listingId, jobId: create.job_id, state: 'UNKNOWN' }]);
    expect(await onlyOpenPlan(first['vehicle_id'], 'UPDATE')).toMatchObject({ state: 'HELD', hold_reasons: ['WAITING_RECONCILIATION'], operation_id: null });
    const handed = await claimJob(t.cloud, device);
    expect(handed?.job_id).not.toBe(create.job_id);
    expect((handed?.payload as any).listing.vehicle_id).toBe(second['vehicle_id']);
  });

  it('an UNKNOWN update blocks every new operation for the listing until reconciliation finds it absent', async () => {
    const { d, device, vehicleId, listingId } = await liveSetup();
    await bump(vehicleId);
    const v2 = await plan((await planListings(t.cloud, d)).queued[0]!);
    const unknown = await stall(device, 'UNKNOWN');
    expect((await op(v2['operation_id']))['state']).toBe('IN_DOUBT');

    await bump(vehicleId);
    const operationsBefore = (await opsOf(listingId)).length;
    const blocked = await planListings(t.cloud, d);
    expect(blocked.queued).toEqual([]);
    expect(blocked.cancelledJobs).toEqual([]);
    expect(blocked.waiting).toEqual([{ listingId, jobId: unknown.job_id, state: 'UNKNOWN' }]);
    expect(await opsOf(listingId)).toHaveLength(operationsBefore);
    expect((await job(unknown.job_id))['state']).toBe('UNKNOWN');
    await expectQuietRun(d);
    expect(await opsOf(listingId)).toHaveLength(operationsBefore);

    // Definitively absent: the v2 operation gets a fresh QUEUED job, which the planner now cancels for v3.
    await reconcile(device, unknown.job_id, { present: false, absence_definitive: true });
    const requeued = (await jobsOf(listingId)).filter((j) => j['kind'] === 'UPDATE_LISTING' && j['state'] === 'QUEUED');
    expect(requeued).toHaveLength(1);
    const after = await planListings(t.cloud, d);
    expect(after.cancelledJobs).toEqual([requeued[0]!['job_id']]);
    expect((await job(requeued[0]!['job_id']))['state']).toBe('CANCELLED');
    expect((await op(v2['operation_id']))['state']).toBe('CANCELLED');
    expect((await plan(v2['plan_id']))['state']).toBe('SUPERSEDED');
    expect(after.queued).toHaveLength(1);
    const v3 = await plan(after.queued[0]!);
    expect(v3).toMatchObject({ vehicle_version: 3, state: 'QUEUED' });
    expect((await op(v3['operation_id']))['operation_key']).toBe(`update_listing:${listingId}:v3`);
    await expectQuietRun(d);
  });

  it('never cancels, duplicates or changes a CLAIMED, SENDING or UNKNOWN job, for a change or a sale', async () => {
    const setups = [];
    for (const state of ['CLAIMED', 'SENDING', 'UNKNOWN'] as const) {
      const s = await liveSetup();
      await bump(s.vehicleId);
      expect((await planListings(t.cloud, s.d)).queued).toHaveLength(1);
      const stalled = await stall(s.device, state);
      setups.push({ ...s, state, jobId: stalled.job_id });
    }
    const jobsBefore = new Map<string, Row[]>();
    const opsBefore = new Map<string, number>();
    for (const s of setups) {
      jobsBefore.set(s.listingId, await jobsOf(s.listingId));
      opsBefore.set(s.listingId, (await opsOf(s.listingId)).length);
      expect((await job(s.jobId))['state']).toBe(s.state);
    }

    for (const change of ['price', 'sold'] as const) {
      for (const s of setups) {
        if (change === 'price') await bump(s.vehicleId);
        else await updateVehicle(t.cloud, t.admin, s.vehicleId, { status: 'SOLD' });
        const run = await planListings(t.cloud, s.d);
        expect(run.queued).toEqual([]);
        expect(run.cancelledJobs).toEqual([]);
        expect(run.waiting).toEqual([{ listingId: s.listingId, jobId: s.jobId, state: s.state }]);
        expect(await jobsOf(s.listingId)).toEqual(jobsBefore.get(s.listingId));
        expect(await opsOf(s.listingId)).toHaveLength(opsBefore.get(s.listingId)!);
        await expectQuietRun(s.d);
      }
    }

    // Only the UNKNOWN listing records why the retire waits; the CLAIMED and SENDING ones simply wait their turn.
    for (const s of setups) {
      const retires = await openPlansOf(s.vehicleId, 'RETIRE');
      if (s.state === 'UNKNOWN') {
        expect(retires).toHaveLength(1);
        expect(retires[0]).toMatchObject({ state: 'HELD', hold_reasons: ['WAITING_RECONCILIATION'], listing_id: s.listingId, operation_id: null });
      } else {
        expect(retires).toEqual([]);
      }
      expect((await listing(s.listingId))['status']).toBe('LIVE');
    }
  });
});

describe('retirements', () => {
  it('a vehicle GONE from the feed retires its LIVE listing and cancels its QUEUED create', async () => {
    const d = await dealership();
    await setListingPolicy(t.cloud, t.admin, d, { listingsPerVehicle: 2 });
    const a = await seller(d);
    const b = await seller(d);
    const source = await inventorySource(d);
    const vehicle = await addTestVehicle(t, d);
    const vehicleId: string = vehicle['vehicle_id'];
    await trackVehicle(vehicle, source);

    const created = await planListings(t.cloud, d);
    expect(created.queued).toHaveLength(2);
    await verifyNextJob(a.device);
    expect((await planListings(t.cloud, d)).settled).toHaveLength(1);
    const liveA = await liveListingOf(vehicleId);
    expect(liveA['account_id']).toBe(a.account['account_id']);
    const pendingB = (await t.cloud.db.one("SELECT * FROM listings WHERE vehicle_id = $1 AND status = 'PENDING_CREATE'", [vehicleId]))!;
    expect(pendingB['account_id']).toBe(b.account['account_id']);
    const createB = (await jobsOf(pendingB['listing_id']))[0]!;
    expect(createB['state']).toBe('QUEUED');
    const createPlanB = (await openPlansOf(vehicleId, 'CREATE'))[0]!;
    expect(createPlanB).toMatchObject({ state: 'QUEUED', listing_id: pendingB['listing_id'] });

    await markGone(vehicleId);
    const run = await planListings(t.cloud, d);

    expect(run.queued).toHaveLength(1);
    const retire = await plan(run.queued[0]!);
    expect(retire).toMatchObject({ intent: 'RETIRE', state: 'QUEUED', listing_id: liveA['listing_id'], account_id: a.account['account_id'] });
    expect((await op(retire['operation_id']))['operation_key']).toBe(`retire_listing:${liveA['listing_id']}`);
    expect((await listing(liveA['listing_id']))['status']).toBe('RETIRING');

    expect(run.cancelledJobs).toEqual([createB['job_id']]);
    expect(await job(createB['job_id'])).toMatchObject({ state: 'CANCELLED', failure_reason: 'VEHICLE_GONE' });
    expect((await op(createB['operation_id']))['state']).toBe('CANCELLED');
    const cancelledPlan = await plan(createPlanB['plan_id']);
    expect(cancelledPlan['state']).toBe('CANCELLED');
    expect(cancelledPlan['detail']['closed_because']).toBe('VEHICLE_GONE');
    expect(run.closed).toEqual([createPlanB['plan_id']]);
    expect((await listing(pendingB['listing_id']))['status']).toBe('RETIRED');
    expect(await claimJob(t.cloud, b.device)).toBeNull();
    await expectQuietRun(d);

    const envelope = await verifyNextJob(a.device);
    expect(envelope.kind).toBe('RETIRE_LISTING');
    expect((await listing(liveA['listing_id']))['status']).toBe('RETIRED');
    const settle = await planListings(t.cloud, d);
    expect(settle.settled).toEqual([retire['plan_id']]);
    expect((await plan(retire['plan_id']))['state']).toBe('DONE');
    await expectQuietRun(d);
    expect(await openPlansOf(vehicleId, 'CREATE')).toEqual([]);
  });

  it('a SOLD vehicle retires its LIVE listing and leaves a listing staff already retire alone', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    const sold = await addTestVehicle(t, d);
    const staffRetired = await addTestVehicle(t, d);
    await goLive(d, device);
    const soldListing = await liveListingOf(sold['vehicle_id']);
    const staffListing = await liveListingOf(staffRetired['vehicle_id']);
    await requestListingRetire(t.cloud, t.admin, staffListing['listing_id']);
    expect((await listing(staffListing['listing_id']))['status']).toBe('RETIRING');
    const staffOps = await opsOf(staffListing['listing_id']);

    await updateVehicle(t.cloud, t.admin, sold['vehicle_id'], { status: 'SOLD' });
    await updateVehicle(t.cloud, t.admin, staffRetired['vehicle_id'], { status: 'SOLD' });
    const run = await planListings(t.cloud, d);
    expect(run.queued).toHaveLength(1);
    expect(await plan(run.queued[0]!)).toMatchObject({ intent: 'RETIRE', listing_id: soldListing['listing_id'], state: 'QUEUED' });
    expect((await listing(soldListing['listing_id']))['status']).toBe('RETIRING');
    expect(await opsOf(staffListing['listing_id'])).toEqual(staffOps);
    expect(await plansOf(staffRetired['vehicle_id'], 'RETIRE')).toEqual([]);
    expect(await plansOf(sold['vehicle_id'], 'UPDATE')).toEqual([]);
    await expectQuietRun(d);
  });

  it('a create the reaper requeued is cancelled in the same pass that keeps the held retire of the other listing', async () => {
    const d = await dealership();
    await setListingPolicy(t.cloud, t.admin, d, { listingsPerVehicle: 2 });
    const a = await seller(d);
    const b = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    const vehicleId: string = vehicle['vehicle_id'];
    expect((await planListings(t.cloud, d)).queued).toHaveLength(2);
    const claimed = await stall(a.device, 'CLAIMED');
    await verifyNextJob(b.device);
    expect((await planListings(t.cloud, d)).settled).toHaveLength(1);
    const liveB = await liveListingOf(vehicleId);
    expect(liveB['account_id']).toBe(b.account['account_id']);
    const pendingA = (await t.cloud.db.one("SELECT * FROM listings WHERE vehicle_id = $1 AND status = 'PENDING_CREATE'", [vehicleId]))!;
    expect(pendingA['created_at'] <= liveB['created_at']).toBe(true);

    await pauseAccount(t.cloud.db, b.account['account_id'], 'CHECKPOINT');
    await updateVehicle(t.cloud, t.admin, vehicleId, { status: 'SOLD' });
    const first = await planListings(t.cloud, d);
    expect(first.waiting).toEqual([{ listingId: pendingA['listing_id'], jobId: claimed.job_id, state: 'CLAIMED' }]);
    expect(first.cancelledJobs).toEqual([]);
    const retire = await onlyOpenPlan(vehicleId, 'RETIRE');
    expect(retire).toMatchObject({ state: 'HELD', hold_reasons: ['ACCOUNT_NOT_READY'], listing_id: liveB['listing_id'] });
    expect(first.held).toContain(retire['plan_id']);

    // The claim's lease runs out before it sent anything: the reaper puts the create back in the queue.
    await t.cloud.db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1", [claimed.job_id]);
    expect((await reapExpiredLeases(t.cloud)).requeued).toBeGreaterThanOrEqual(1);
    expect((await job(claimed.job_id))['state']).toBe('QUEUED');

    const second = await planListings(t.cloud, d);
    expect(second.cancelledJobs).toEqual([claimed.job_id]);
    expect(await job(claimed.job_id)).toMatchObject({ state: 'CANCELLED', failure_reason: 'VEHICLE_SOLD' });
    expect((await listing(pendingA['listing_id']))['status']).toBe('RETIRED');
    expect(second.held).toContain(retire['plan_id']);
    expect(await openPlansOf(vehicleId, 'RETIRE')).toEqual([expect.objectContaining({ plan_id: retire['plan_id'], state: 'HELD' })]);
    await expectQuietRun(d);

    await setAccountReady(t.cloud, t.admin, b.account['account_id']);
    const resumed = await planListings(t.cloud, d);
    expect(resumed.queued).toEqual([retire['plan_id']]);
    expect((await listing(liveB['listing_id']))['status']).toBe('RETIRING');
  });
});

describe('in-transit vehicles (inv-in-transit-status)', () => {
  /** What the inventory sync does when the dealer's website shows the car on its way from the factory. */
  const turnInTransit = (vehicleId: string) =>
    t.cloud.db.query("UPDATE vehicles SET status = 'IN_TRANSIT', price_cents = price_cents + 100, version = version + 1, updated_at = now() WHERE vehicle_id = $1", [vehicleId]);
  const arrive = (vehicleId: string) => t.cloud.db.query("UPDATE vehicles SET status = 'IN_STOCK', updated_at = now() WHERE vehicle_id = $1", [vehicleId]);

  it('an in-transit vehicle is never planned or assigned, and is planned once it arrives', async () => {
    const d = await dealership();
    await seller(d);
    const source = await inventorySource(d);
    const vehicle = await addTestVehicle(t, d);
    const vehicleId: string = vehicle['vehicle_id'];
    await trackVehicle(vehicle, source);
    await turnInTransit(vehicleId);

    const run = await planListings(t.cloud, d);
    expect(run.skipped).toEqual([{ vehicleId, reason: 'VEHICLE_NOT_IN_STOCK' }]);
    expect(run.queued).toEqual([]);
    expect(run.held).toEqual([]);
    expect(await openPlansOf(vehicleId, 'CREATE')).toEqual([]);
    expect(await t.cloud.db.query('SELECT * FROM listings WHERE vehicle_id = $1', [vehicleId])).toEqual([]);
    await expectQuietRun(d);

    await arrive(vehicleId);
    const arrived = await planListings(t.cloud, d);
    expect(arrived.queued).toHaveLength(1);
    expect(await plan(arrived.queued[0]!)).toMatchObject({ intent: 'CREATE', state: 'QUEUED' });
  });

  it('a LIVE listing of a vehicle that turns in transit is left alone, never retired or updated; a QUEUED create is cancelled', async () => {
    const d = await dealership();
    await setListingPolicy(t.cloud, t.admin, d, { listingsPerVehicle: 2 });
    const a = await seller(d);
    await seller(d);
    const source = await inventorySource(d);
    const vehicle = await addTestVehicle(t, d);
    const vehicleId: string = vehicle['vehicle_id'];
    await trackVehicle(vehicle, source);

    expect((await planListings(t.cloud, d)).queued).toHaveLength(2);
    await verifyNextJob(a.device);
    expect((await planListings(t.cloud, d)).settled).toHaveLength(1);
    const liveA = await liveListingOf(vehicleId);
    const pendingB = (await t.cloud.db.one("SELECT * FROM listings WHERE vehicle_id = $1 AND status = 'PENDING_CREATE'", [vehicleId]))!;
    const createB = (await jobsOf(pendingB['listing_id']))[0]!;
    const createPlanB = (await openPlansOf(vehicleId, 'CREATE'))[0]!;
    const opsA = await opsOf(liveA['listing_id']);

    await turnInTransit(vehicleId);
    const run = await planListings(t.cloud, d);

    // The live listing: no retire, no update, nothing asked of it.
    expect(run.queued).toEqual([]);
    expect(await listing(liveA['listing_id'])).toMatchObject({ status: 'LIVE', verified_vehicle_version: 1 });
    expect(await opsOf(liveA['listing_id'])).toEqual(opsA);
    expect(await plansOf(vehicleId, 'RETIRE')).toEqual([]);
    expect(await plansOf(vehicleId, 'UPDATE')).toEqual([]);
    // The create that never went out is cancelled, its listing closed.
    expect(run.cancelledJobs).toEqual([createB['job_id']]);
    expect(await job(createB['job_id'])).toMatchObject({ state: 'CANCELLED', failure_reason: 'VEHICLE_IN_TRANSIT' });
    expect(await plan(createPlanB['plan_id'])).toMatchObject({ state: 'CANCELLED', detail: expect.objectContaining({ closed_because: 'VEHICLE_IN_TRANSIT' }) });
    expect((await listing(pendingB['listing_id']))['status']).toBe('RETIRED');
    expect(run.skipped).toEqual([{ vehicleId, reason: 'VEHICLE_NOT_IN_STOCK' }]);
    await expectQuietRun(d);

    // A vehicle that is then sold or gone is retired as before.
    await arrive(vehicleId);
    const back = await planListings(t.cloud, d);
    const intents = await Promise.all(back.queued.map(async (id) => (await plan(id))['intent']));
    expect(intents.sort()).toEqual(['CREATE', 'UPDATE']);
  });

  it('a staff create of an in-transit vehicle is refused before any row exists', async () => {
    const d = await dealership();
    const { account } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    await turnInTransit(vehicle['vehicle_id']);
    await expect(requestListingCreate(t.cloud, t.admin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] })).rejects.toMatchObject({
      status: 409,
      code: 'VEHICLE_IN_TRANSIT',
    });
    expect(await t.cloud.db.query('SELECT * FROM listings WHERE vehicle_id = $1', [vehicle['vehicle_id']])).toEqual([]);
  });
});

describe('feed health', () => {
  it('a FAILED or PARTIAL last run holds creates and retires as SOURCE_STALE until a healthy run; updates and staff actions go on', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    const source = await inventorySource(d);
    const gone = await addTestVehicle(t, d);
    const changed = await addTestVehicle(t, d);
    const byStaff = await addTestVehicle(t, d);
    for (const v of [gone, changed, byStaff]) await trackVehicle(v, source);
    await goLive(d, device);
    const goneListing = await liveListingOf(gone['vehicle_id']);
    const changedListing = await liveListingOf(changed['vehicle_id']);
    const staffListing = await liveListingOf(byStaff['vehicle_id']);

    await addRun(source, 'FAILED', 10);
    await markGone(gone['vehicle_id']);
    await bump(changed['vehicle_id']);
    const fresh = await addTestVehicle(t, d);
    // Seen before the freshness window: a car seen within it would be posted on its own sighting (#444).
    await trackVehicle(fresh, source, 'PRESENT', new Date(Date.now() - 13 * 60 * 60_000));

    const held = await planListings(t.cloud, d);
    const retire = await onlyOpenPlan(gone['vehicle_id'], 'RETIRE');
    expect(retire).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'], listing_id: goneListing['listing_id'], operation_id: null });
    expect((await listing(goneListing['listing_id']))['status']).toBe('LIVE');
    expect((await opsOf(goneListing['listing_id'])).filter((o) => o['kind'] === 'RETIRE_LISTING')).toEqual([]);
    const create = await onlyOpenPlan(fresh['vehicle_id'], 'CREATE');
    expect(create).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
    expect(held.held).toEqual(expect.arrayContaining([retire['plan_id'], create['plan_id']]));
    // An update is not about whether the car is still there, so it goes ahead.
    expect(held.queued).toHaveLength(1);
    expect(await plan(held.queued[0]!)).toMatchObject({ intent: 'UPDATE', listing_id: changedListing['listing_id'] });
    // Staff dashboard actions still work while the feed is unhealthy.
    const staffRetire = await requestListingRetire(t.cloud, t.admin, staffListing['listing_id']);
    expect(staffRetire.created).toBe(true);
    await expectQuietRun(d);

    await addRun(source, 'PARTIAL', 20);
    await expectQuietRun(d);
    expect((await plan(retire['plan_id']))['state']).toBe('HELD');

    await addRun(source, 'SUCCEEDED', 30);
    const released = await planListings(t.cloud, d);
    expect(released.queued.sort()).toEqual([retire['plan_id'], create['plan_id']].sort());
    expect(await plan(retire['plan_id'])).toMatchObject({ state: 'QUEUED', intent: 'RETIRE', hold_reasons: [] });
    expect((await listing(goneListing['listing_id']))['status']).toBe('RETIRING');
    expect(await plan(create['plan_id'])).toMatchObject({ state: 'QUEUED', intent: 'CREATE' });
    expect(await plansOf(byStaff['vehicle_id'], 'RETIRE')).toEqual([]);
    await expectQuietRun(d);
  });

  it('a source that has not succeeded for too long holds a retire, and a fresh success releases it', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    const source = await inventorySource(d);
    const vehicle = await addTestVehicle(t, d);
    await trackVehicle(vehicle, source);
    await goLive(d, device);
    const live = await liveListingOf(vehicle['vehicle_id']);

    await t.cloud.db.query("UPDATE inventory_sources SET last_success_at = now() - interval '7 days' WHERE source_id = $1", [source.sourceId]);
    await markGone(vehicle['vehicle_id']);
    await planListings(t.cloud, d);
    const retire = await onlyOpenPlan(vehicle['vehicle_id'], 'RETIRE');
    expect(retire).toMatchObject({ state: 'HELD', hold_reasons: ['SOURCE_STALE'] });
    await expectQuietRun(d);

    await t.cloud.db.query('UPDATE inventory_sources SET last_success_at = now() WHERE source_id = $1', [source.sourceId]);
    const released = await planListings(t.cloud, d);
    expect(released.queued).toEqual([retire['plan_id']]);
    expect((await listing(live['listing_id']))['status']).toBe('RETIRING');
  });
});

describe('accounts and final failures', () => {
  it('a paused account holds its update in place and its unqueued create moves to another eligible account', async () => {
    const d = await dealership();
    const a = await seller(d);
    const kept = await addTestVehicle(t, d);
    await goLive(d, a.device);
    const keptListing = await liveListingOf(kept['vehicle_id']);
    await bump(kept['vehicle_id']);
    await pauseAccount(t.cloud.db, a.account['account_id'], 'CHECKPOINT');
    const fresh = await addTestVehicle(t, d);

    const paused = await planListings(t.cloud, d);
    expect(paused.queued).toEqual([]);
    const update = await onlyOpenPlan(kept['vehicle_id'], 'UPDATE');
    expect(update).toMatchObject({ state: 'HELD', hold_reasons: ['ACCOUNT_NOT_READY'], account_id: a.account['account_id'], listing_id: keptListing['listing_id'] });
    expect((await opsOf(keptListing['listing_id'])).filter((o) => o['kind'] === 'UPDATE_LISTING')).toEqual([]);
    const create = await onlyOpenPlan(fresh['vehicle_id'], 'CREATE');
    expect(create['state']).toBe('HELD');
    expect(create['hold_reasons']).toContain('NO_ELIGIBLE_ACCOUNT');
    await expectQuietRun(d);

    const b = await seller(d);
    const moved = await planListings(t.cloud, d);
    expect(moved.queued).toEqual([create['plan_id']]);
    expect(await plan(create['plan_id'])).toMatchObject({ state: 'QUEUED', account_id: b.account['account_id'] });
    // The LIVE listing stays where it is: its update waits for its own account.
    expect(await plan(update['plan_id'])).toMatchObject({ state: 'HELD', account_id: a.account['account_id'] });
    expect((await listing(keptListing['listing_id']))['account_id']).toBe(a.account['account_id']);
    await expectQuietRun(d);

    await setAccountReady(t.cloud, t.admin, a.account['account_id']);
    const resumed = await planListings(t.cloud, d);
    expect(resumed.queued).toEqual([update['plan_id']]);
    const queued = await plan(update['plan_id']);
    expect(queued).toMatchObject({ state: 'QUEUED', vehicle_version: 2, account_id: a.account['account_id'] });
    expect((await op(queued['operation_id']))['operation_key']).toBe(`update_listing:${keptListing['listing_id']}:v2`);
    await expectQuietRun(d);
  });

  it('a create that failed for a final reason marks its plan FAILED and is not created again', async () => {
    const d = await dealership();
    const { device } = await seller(d);
    const vehicle = await addTestVehicle(t, d);
    const run = await planListings(t.cloud, d);
    const create = (await claimJob(t.cloud, device))!;
    await completeJob(t.cloud, device, create.job_id, { attempt_no: create.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    const operationsBefore = (await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM business_operations WHERE dealership_id = $1', [d]))!.n;

    const settle = await planListings(t.cloud, d);
    expect(settle.settled).toEqual(run.queued);
    expect(settle.queued).toEqual([]);
    const failed = await plan(run.queued[0]!);
    expect(failed['state']).toBe('FAILED');
    expect(failed['detail']['failure_reason']).toBe('PRECONDITION_FAILED');
    await expectQuietRun(d);
    expect((await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM business_operations WHERE dealership_id = $1', [d]))!.n).toBe(operationsBefore);
    expect(await openPlansOf(vehicle['vehicle_id'], 'CREATE')).toEqual([]);
  });

  it('an update that failed for a final reason is not requested again; a newer version is', async () => {
    const { d, device, vehicleId, listingId } = await liveSetup();
    await bump(vehicleId);
    const run = await planListings(t.cloud, d);
    const update = (await claimJob(t.cloud, device))!;
    await completeJob(t.cloud, device, update.job_id, { attempt_no: update.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'INVALID_PAYLOAD' });

    const settle = await planListings(t.cloud, d);
    expect(settle.settled).toEqual(run.queued);
    expect(settle.queued).toEqual([]);
    const failed = await plan(run.queued[0]!);
    expect(failed['state']).toBe('FAILED');
    expect(failed['detail']['failure_reason']).toBe('INVALID_PAYLOAD');
    const operationsBefore = (await opsOf(listingId)).length;
    await expectQuietRun(d);
    expect(await opsOf(listingId)).toHaveLength(operationsBefore);
    expect(await openPlansOf(vehicleId, 'UPDATE')).toEqual([]);

    await bump(vehicleId);
    const next = await planListings(t.cloud, d);
    expect(next.queued).toHaveLength(1);
    expect((await op((await plan(next.queued[0]!))['operation_id']))['operation_key']).toBe(`update_listing:${listingId}:v3`);
  });
});

describe('scope and wiring', () => {
  let w: TestCloud;
  beforeAll(async () => {
    w = await openTestCloud();
  });
  afterAll(async () => {
    await w.close();
  });

  it('plans one dealership without touching another tenant, and planAllDealerships plans both', async () => {
    const other = (await createTenant(w.cloud, `Other ${newId('t')}`))['tenant_id'];
    const mine = await liveSetup(w);
    const d2 = await dealership(w, other);
    const s2 = await seller(d2, w);
    const v2 = await addTestVehicle(w, d2);
    await goLive(d2, s2.device, w);
    const theirs = await liveListingOf(v2['vehicle_id'], w);
    await bump(mine.vehicleId, w);
    await bump(v2['vehicle_id'], w);

    const before = await snapshot(d2, w);
    const run = await planListings(w.cloud, mine.d);
    expect(run.queued).toHaveLength(1);
    const queued = await plan(run.queued[0]!, w);
    expect(queued).toMatchObject({ tenant_id: w.tenantId, dealership_id: mine.d, listing_id: mine.listingId });
    expect(await snapshot(d2, w)).toEqual(before);

    const all = await planAllDealerships(w.cloud);
    expect(all.failures).toEqual([]);
    const theirRun = all.runs.find((r) => r.dealershipId === d2)!;
    expect(theirRun.queued).toHaveLength(1);
    expect(await plan(theirRun.queued[0]!, w)).toMatchObject({ tenant_id: other, dealership_id: d2, listing_id: theirs['listing_id'], intent: 'UPDATE' });
    expect(all.runs.find((r) => r.dealershipId === mine.d)!.queued).toEqual([]);
  });

  it('plans after a successful sync run and not after a failed one', async () => {
    const { d, vehicleId, listingId } = await liveSetup(w);
    const sourceId = newId('src');
    await w.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
         refresh_interval_minutes)
       VALUES ($1, $2, $3, 'website_structured', 'Dealer site', $4, 'Recorded in the change-planning test', $5, 360)`,
      [sourceId, w.tenantId, d, `https://${sourceId.toLowerCase()}.dealer.test/`, w.admin.userId],
    );
    let healthy = false;
    const adapter: InventorySource = {
      kind: 'website_structured',
      validateConfig: (raw) => ({ ok: true, config: raw }),
      run: async (): Promise<ExtractionResult> => {
        if (!healthy) throw new Error('the dealer site did not answer');
        const blank = {
          vin: missing(), stockNumber: missing(), year: missing(), make: missing(), model: missing(), trim: missing(), condition: missing(),
          mileage: missing(), priceCents: missing(), features: missing(), description: missing(), exteriorColor: missing(),
          interiorColor: missing(), photos: missing(), sourceUrl: missing(), availability: missing(), observedAt: new Date().toISOString(),
        };
        return { vehicles: [{ sourceKey: 'unidentified-1', vehicle: blank, evidence: { urls: [] } }], errors: [], pagesFetched: 1, complete: true };
      },
    };
    const fetcher = createSafeFetcher({
      contactUrl: 'https://dreidas.example/inventory-bot',
      resolver: dnsStub({}).resolve,
      allowLoopbackForTests: LOOPBACK_FOR_TESTS,
      totalTimeoutMs: 2000,
    });
    const server = await startCloudServer({
      cloud: w.cloud,
      port: 0,
      host: '127.0.0.1',
      reaperIntervalMs: 0,
      logger: silentLogger,
      inventorySync: { fetcher, intervalMs: 0, jitterMs: 0, adapters: { website_structured: adapter } },
      listingPlanner: { intervalMs: 0 },
    });
    try {
      await bump(vehicleId, w);
      const failedRun = await inventorySyncFor(w.cloud)!.runNow(w.admin, sourceId);
      expect((await failedRun.finished).state).toBe('FAILED');
      expect(await openPlansOf(vehicleId, 'UPDATE', w)).toEqual([]);

      healthy = true;
      const goodRun = await inventorySyncFor(w.cloud)!.runNow(w.admin, sourceId);
      expect((await goodRun.finished).state).toBe('SUCCEEDED');
      const update = await onlyOpenPlan(vehicleId, 'UPDATE', w);
      expect(update).toMatchObject({ state: 'QUEUED', listing_id: listingId, vehicle_version: 2 });
    } finally {
      await server.close();
    }
  });

  it('a periodic planner loop plans changes and stops on close', async () => {
    const { vehicleId } = await liveSetup(w);
    const loop = startListingPlanner({ cloud: w.cloud, intervalMs: 20, logger: silentLogger });
    try {
      await bump(vehicleId, w);
      await waitUntil(async () => (await openPlansOf(vehicleId, 'UPDATE', w)).length === 1, 10_000, 'the loop to plan the update');
    } finally {
      await loop.close();
    }
    const planned = (await openPlansOf(vehicleId, 'UPDATE', w))[0]!;
    expect(planned['vehicle_version']).toBe(2);
    await bump(vehicleId, w);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await loop.planDealership(planned['dealership_id']);
    expect(await openPlansOf(vehicleId, 'UPDATE', w)).toEqual([expect.objectContaining({ plan_id: planned['plan_id'], state: 'QUEUED', vehicle_version: 2 })]);
  });
});
