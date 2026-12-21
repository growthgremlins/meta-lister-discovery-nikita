import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership, pausePlatform, resumeDealership, resumePlatform } from '../src/cloud/services/controls.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { beginSend, claimJob, completeJob, previewListingWork, requestListingRetire, requestReconcile } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { approvePilotWork } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { runUnknownWatch } from '../src/cloud/services/unknown-watch.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { canonicalJson, sha256Hex } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * lst-3 (D41, gate P8): the listing planner retires the published Facebook pilot listing of a sold or removed vehicle
 * through the same gate as a create: the unattended pilot policy for RETIRE_LISTING when it is in effect, otherwise
 * nothing is planned and only a staff request with a pil-3 single-use owner approval makes the job. Pauses, stops and
 * a stale feed hold the plan.
 *
 * SIMULATED: every Facebook account here is a row in the test database and every "click" is a test completing a job by
 * hand; nothing talks to Facebook, the G10 or cloudhost. D40: no real Facebook unattended work until its acceptance
 * tests pass and the owner turns it on. Clocks are injected. Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@lst3.test', role: 'tenant_admin', password: 'owner-pass-SECRET-lst3' }),
  );
});

afterAll(async () => {
  await t.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});

const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };
/** Day 1 of the ramp in America/Chicago: 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hoursFromBase: number) => new Date(BASE.getTime() + hoursFromBase * 3_600_000);
const BOTH = { kinds: ['CREATE_LISTING', 'RETIRE_LISTING'], ramp: [{ CREATE_LISTING: 5, RETIRE_LISTING: 5 }] };

const id = (row: Row) => row['account_id'] as string;

async function dealership(): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Retire Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, ROOMY);
  return d;
}

const beat = (device: DevicePrincipal, accountId: string) =>
  recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });

interface PolicyOpts {
  kinds?: string[];
  ramp?: Record<string, number>[];
}

/** A READY Facebook pilot account on its own online box, the global setting on and its policy UNATTENDED. */
async function unattendedAccount(dealershipId: string, opts: PolicyOpts) {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Pilot Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `lst3.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await beat(device, id(account));
  await setFacebookPostingList(t.cloud, [id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(account), { allowed_kinds: opts.kinds, daily_ramp: opts.ramp, active_hours: '00:00-24:00' });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'lst-3 retire run 2026-11-19 (SIMULATED)' }, BASE);
  return { device, account };
}

const jobsOf = (accountId: string, kind: string) =>
  t.cloud.db.query('SELECT * FROM jobs WHERE account_id = $1 AND kind = $2 ORDER BY created_at, job_id', [accountId, kind]);
const usageOf = (accountId: string, kind: string) => t.cloud.db.query('SELECT * FROM pilot_usage WHERE account_id = $1 AND kind = $2', [accountId, kind]);
const retirePlansOf = (vehicleId: string) =>
  t.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = 'RETIRE' ORDER BY created_at, plan_id", [vehicleId]);
const listingOf = async (vehicleId: string) => (await t.cloud.db.one('SELECT * FROM listings WHERE vehicle_id = $1', [vehicleId]))!;
const operationOf = async (operationId: string) => (await t.cloud.db.one('SELECT * FROM business_operations WHERE operation_id = $1', [operationId]))!;

/** Hands the device's next job out and settles it VERIFIED (SIMULATED: no browser). */
async function claimAndVerify(device: DevicePrincipal, jobId: string, result: Record<string, unknown>) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result });
  return envelope!;
}

/** A pilot account with one LIVE (SIMULATED) listing the planner created under the unattended policy. */
async function liveFacebookListing(opts: PolicyOpts = BOTH) {
  const d = await dealership();
  const fb = await unattendedAccount(d, opts);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(fb.account), vehicleId: vehicle['vehicle_id'] });
  const run = await planListings(t.cloud, d, BASE);
  expect(run.queued).toHaveLength(1);
  const [create] = await jobsOf(id(fb.account), 'CREATE_LISTING');
  const externalId = `3400000000${String(++counter).padStart(5, '0')}`;
  await claimAndVerify(fb.device, create!['job_id'], { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}/` });
  // The next run settles the create plan; the listing is LIVE.
  await planListings(t.cloud, d, at(0.1));
  const listing = await listingOf(vehicle['vehicle_id']);
  expect(listing['status']).toBe('LIVE');
  return { ...fb, dealershipId: d, vehicle, listing, externalId, published: create!['payload']['listing'] };
}

const sell = (vehicleId: string) => updateVehicle(t.cloud, t.admin, vehicleId, { status: 'SOLD' });

describe('lst-3: the planner retires a sold vehicle\'s Facebook pilot listing under the unattended policy', () => {
  it('a sold vehicle\'s Facebook pilot listing gets exactly one RETIRE_LISTING plan and job, carrying the published vehicle', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);

    const run = await planListings(t.cloud, live.dealershipId, at(1));
    expect(run.queued).toHaveLength(1);
    const jobs = await jobsOf(id(live.account), 'RETIRE_LISTING');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ state: 'QUEUED', target_key: `listing:${live.listing['listing_id']}`, device_id: live.device.deviceId });
    // The envelope's optional vehicle (lst-3): exactly what the create published, for the worker's retireTarget.
    expect(jobs[0]!['payload']).toEqual({
      account: expect.objectContaining({ account_id: id(live.account), platform: 'facebook_marketplace' }),
      listing_id: live.listing['listing_id'],
      external_listing_id: live.externalId,
      vin: live.published['vin'],
      stock_number: live.published['stock_number'],
      vehicle: { year: live.published['year'], make: live.published['make'], model: live.published['model'], price_usd: live.published['price_usd'] },
    });
    expect(jobs[0]!['payload_hash']).toBe(sha256Hex(canonicalJson(jobs[0]!['payload'])));
    const plans = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ state: 'QUEUED', account_id: id(live.account), listing_id: live.listing['listing_id'] });
    expect((await listingOf(live.vehicle['vehicle_id']))['status']).toBe('RETIRING');
    // The policy counted it and audited it, under the planner's clock.
    const usage = await usageOf(id(live.account), 'RETIRE_LISTING');
    expect(usage).toHaveLength(1);
    expect(new Date(usage[0]!['used_at']).toISOString()).toBe(at(1).toISOString());
    expect(await t.cloud.db.query("SELECT 1 FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND target = $1", [jobs[0]!['job_id']])).toHaveLength(1);
  });

  it('no second retire job for the same listing: repeat runs, a VERIFIED retire and a staff request all reuse the one operation', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);
    await planListings(t.cloud, live.dealershipId, at(1));
    const again = await planListings(t.cloud, live.dealershipId, at(1.1));
    expect(again.queued).toEqual([]);
    const [job] = await jobsOf(id(live.account), 'RETIRE_LISTING');
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
    // A staff retire of the same listing while it is RETIRING returns the operation that is already there.
    const staff = await requestListingRetire(t.cloud, t.admin, live.listing['listing_id']);
    expect(staff.created).toBe(false);
    expect(staff.operation['operation_id']).toBe(job!['operation_id']);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);

    await claimAndVerify(live.device, job!['job_id'], { observed_status: 'SOLD' });
    expect((await listingOf(live.vehicle['vehicle_id']))['status']).toBe('RETIRED');
    await planListings(t.cloud, live.dealershipId, at(1.2));
    await planListings(t.cloud, live.dealershipId, at(30));
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
    expect(await usageOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
    const plans = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plans).toHaveLength(1);
    expect(['PROPOSED', 'HELD', 'QUEUED']).not.toContain(plans[0]!['state']);
    // Once RETIRED, a staff retire is refused outright: still one job.
    await expect(requestListingRetire(t.cloud, t.admin, live.listing['listing_id'])).rejects.toMatchObject({ code: 'LISTING_NOT_LIVE' });
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
  });

  it('a retire whose outcome is UNKNOWN is settled only by VERIFY_OPERATION and never retried blindly', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);
    await planListings(t.cloud, live.dealershipId, at(1));
    const [job] = await jobsOf(id(live.account), 'RETIRE_LISTING');
    const envelope = await claimJob(t.cloud, live.device);
    expect(envelope?.job_id).toBe(job!['job_id']);
    await beginSend(t.cloud, live.device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, live.device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });

    // The planner neither re-asks nor re-queues: the job stays UNKNOWN, the plan waits, the box gets nothing.
    for (const h of [1.5, 3, 30]) expect((await planListings(t.cloud, live.dealershipId, at(h))).queued).toEqual([]);
    const unknown = await jobsOf(id(live.account), 'RETIRE_LISTING');
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
    expect(await claimJob(t.cloud, live.device)).toBeNull();
    expect((await listingOf(live.vehicle['vehicle_id']))['status']).toBe('RETIRING');

    // Only a read settles it: VERIFY_OPERATION reports the listing sold.
    await requestReconcile(t.cloud, t.admin, job!['job_id']);
    const verify = (await claimJob(t.cloud, live.device))!;
    expect(verify.kind).toBe('VERIFY_OPERATION');
    expect(verify.payload).toMatchObject({ target_job_id: job!['job_id'], target_kind: 'RETIRE_LISTING' });
    await completeJob(t.cloud, live.device, verify.job_id, { attempt_no: verify.attempt_no, outcome: 'VERIFIED', result: { present: true, matches: true, target_result: { observed_status: 'SOLD' } } });
    expect((await listingOf(live.vehicle['vehicle_id']))['status']).toBe('RETIRED');
    expect((await operationOf(job!['operation_id']))['state']).toBe('DONE');

    await planListings(t.cloud, live.dealershipId, at(31));
    const after = await jobsOf(id(live.account), 'RETIRE_LISTING');
    expect(after).toHaveLength(1);
    expect(after[0]!['attempt_no']).toBe(1);
    const plans = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plans).toHaveLength(1);
    expect(['PROPOSED', 'HELD', 'QUEUED']).not.toContain(plans[0]!['state']);
  });

  /** The box takes the retire job, it ends UNKNOWN, and three spaced looks still see the listing up (D94). */
  async function triedAndStillUp(device: DevicePrincipal, jobId: string) {
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.job_id).toBe(jobId);
    await beginSend(t.cloud, device, jobId, envelope!.attempt_no);
    await completeJob(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
    const ended = new Date((await t.cloud.db.one('SELECT updated_at FROM jobs WHERE job_id = $1', [jobId]))!['updated_at']).getTime();
    for (const minutes of [0, 15, 180]) {
      const now = new Date(ended + minutes * 60_000);
      await runUnknownWatch(t.cloud, now);
      const look = (await claimJob(t.cloud, device))!;
      expect(look.kind).toBe('VERIFY_OPERATION');
      await completeJob(t.cloud, device, look.job_id, { attempt_no: look.attempt_no, outcome: 'VERIFIED', result: { present: false, matches: false, absence_definitive: false } });
      await t.cloud.db.query('UPDATE jobs SET finished_at = $2 WHERE job_id = $1', [look.job_id, now]);
    }
    expect((await runUnknownWatch(t.cloud, new Date(ended + 181 * 60_000))).settled).toEqual([{ jobId, happened: false, because: 'LOOKED_AND_NOT_THERE' }]);
  }

  it('D94: a retire that three looks show did not happen is asked for again under the same policy, three times in all', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);
    for (const n of [1, 2, 3]) {
      expect((await planListings(t.cloud, live.dealershipId, at(n))).queued, `try ${n}`).toHaveLength(1);
      const jobs = await jobsOf(id(live.account), 'RETIRE_LISTING');
      expect(jobs).toHaveLength(n);
      expect(await usageOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(n); // each try is admitted and counted
      await triedAndStillUp(live.device, jobs.at(-1)!['job_id']);
      expect((await listingOf(live.vehicle['vehicle_id']))['status']).toBe('LIVE');
    }
    for (const h of [4, 30]) expect((await planListings(t.cloud, live.dealershipId, at(h))).queued).toEqual([]);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(3);
  });

  it('D94: take-downs switched off in between: the retire that did not happen is held, and the box gets nothing', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);
    await planListings(t.cloud, live.dealershipId, at(1));
    const [job] = await jobsOf(id(live.account), 'RETIRE_LISTING');
    await triedAndStillUp(live.device, job!['job_id']);
    await setPilotPolicy(t.cloud, tenantAdmin, id(live.account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 5 }] });
    expect((await planListings(t.cloud, live.dealershipId, at(2))).queued).toEqual([]);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
    expect(await claimJob(t.cloud, live.device)).toBeNull();
    expect((await retirePlansOf(live.vehicle['vehicle_id'])).at(-1)).toMatchObject({ state: 'HELD' });
  });
});

describe('lst-3: pauses, stops and a stale feed hold the Facebook retire plan', () => {
  it('a dealership pause and a platform pause hold the plan: the run is paused and no job is made until resume', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);

    await pauseDealership(t.cloud, t.admin, live.dealershipId, 'lst-3 test: dealership pause');
    expect((await planListings(t.cloud, live.dealershipId, at(1))).paused).toBeTruthy();
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
    await resumeDealership(t.cloud, t.admin, live.dealershipId, 'lst-3 test: resume');

    await pausePlatform(t.cloud, t.admin, 'lst-3 test: platform pause');
    try {
      expect((await planListings(t.cloud, live.dealershipId, at(1.1))).paused).toBeTruthy();
      expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
    } finally {
      await resumePlatform(t.cloud, t.admin, 'lst-3 test: resume');
    }

    expect((await planListings(t.cloud, live.dealershipId, at(1.2))).queued).toHaveLength(1);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
  });

  it('a paused account holds the plan as ACCOUNT_NOT_READY, with no job and no usage', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);
    await pauseAccount(t.cloud.db, id(live.account), 'lst-3 test: checkpoint seen');

    await planListings(t.cloud, live.dealershipId, at(1));
    const [plan] = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plan).toMatchObject({ state: 'HELD', listing_id: live.listing['listing_id'] });
    expect(plan!['hold_reasons']).toContain('ACCOUNT_NOT_READY');
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
    expect(await usageOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
  });

  it('a stop (the account\'s unattended policy or the global setting turned off) holds the plan as ACCOUNT_PLATFORM_GATED', async () => {
    const live = await liveFacebookListing();
    await sell(live.vehicle['vehicle_id']);

    await setPilotUnattended(t.cloud, t.admin, id(live.account), { on: false, reason: 'lst-3 test: owner stop' });
    await planListings(t.cloud, live.dealershipId, at(1));
    let [plan] = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plan).toMatchObject({ state: 'HELD' });
    expect(plan!['hold_reasons']).toEqual(['ACCOUNT_PLATFORM_GATED']);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);

    await setPilotUnattended(t.cloud, t.admin, id(live.account), { on: true, acceptanceRef: 'lst-3 retire run 2026-11-19 (SIMULATED)' }, BASE);
    t.cloud.config.pilotUnattended = false;
    await planListings(t.cloud, live.dealershipId, at(1.1));
    [plan] = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plan).toMatchObject({ state: 'HELD' });
    expect(plan!['hold_reasons']).toEqual(['ACCOUNT_PLATFORM_GATED']);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);

    // Back on: the same plan is queued, once.
    t.cloud.config.pilotUnattended = true;
    expect((await planListings(t.cloud, live.dealershipId, at(1.2))).queued).toEqual([plan!['plan_id']]);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
  });

  it('a stale feed holds the plan as SOURCE_STALE (lst-1b), with no job', async () => {
    const live = await liveFacebookListing();
    const tenantId = t.tenantId;
    const sourceId = newId('src');
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id,
         refresh_interval_minutes, last_success_at)
       VALUES ($1, $2, $3, 'website_structured', 'Dealer site', $4, 'Recorded in the lst-3 test', $5, 360, $6)`,
      [sourceId, tenantId, live.dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId, new Date(BASE.getTime() - 10 * 24 * 3_600_000)],
    );
    const runId = newId('run');
    await t.cloud.db.query(
      `INSERT INTO inventory_sync_runs (run_id, tenant_id, dealership_id, source_id, trigger, state, complete, finished_at)
       VALUES ($1, $2, $3, $4, 'MANUAL', 'SUCCEEDED', true, $5)`,
      [runId, tenantId, live.dealershipId, sourceId, new Date(BASE.getTime() - 10 * 24 * 3_600_000)],
    );
    await t.cloud.db.query(
      `INSERT INTO inventory_vehicle_state (vehicle_id, tenant_id, dealership_id, source_id, source_key, state, last_seen_run_id, last_seen_at,
         missing_since, consecutive_missing_runs, facts_hash, photos_hash)
       VALUES ($1, $2, $3, $4, $5, 'PRESENT', $6, now(), NULL, 0, 'facts', 'photos')`,
      [live.vehicle['vehicle_id'], tenantId, live.dealershipId, sourceId, `key-${live.vehicle['vehicle_id']}`, runId],
    );
    await sell(live.vehicle['vehicle_id']);

    await planListings(t.cloud, live.dealershipId, at(1));
    const [plan] = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plan).toMatchObject({ state: 'HELD' });
    expect(plan!['hold_reasons']).toContain('SOURCE_STALE');
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
    expect(await usageOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
  });

  it('RETIRE_LISTING not in the allowed kinds, or a daily ramp of zero, holds the plan with no job', async () => {
    const notAllowed = await liveFacebookListing({ kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 5 }] });
    await sell(notAllowed.vehicle['vehicle_id']);
    await planListings(t.cloud, notAllowed.dealershipId, at(1));
    const [held] = await retirePlansOf(notAllowed.vehicle['vehicle_id']);
    expect(held).toMatchObject({ state: 'HELD' });
    expect(held!['hold_reasons']).toEqual(['ACCOUNT_PLATFORM_GATED']);
    expect(await jobsOf(id(notAllowed.account), 'RETIRE_LISTING')).toEqual([]);

    const atLimit = await liveFacebookListing({ kinds: ['CREATE_LISTING', 'RETIRE_LISTING'], ramp: [{ CREATE_LISTING: 5, RETIRE_LISTING: 0 }] });
    await sell(atLimit.vehicle['vehicle_id']);
    await planListings(t.cloud, atLimit.dealershipId, at(1));
    const [limited] = await retirePlansOf(atLimit.vehicle['vehicle_id']);
    expect(limited).toMatchObject({ state: 'HELD' });
    expect(limited!['hold_reasons']).toEqual(['ACCOUNT_AT_DAILY_LIMIT']);
    expect(await jobsOf(id(atLimit.account), 'RETIRE_LISTING')).toEqual([]);
    expect(await usageOf(id(atLimit.account), 'RETIRE_LISTING')).toEqual([]);
    expect((await listingOf(atLimit.vehicle['vehicle_id']))['status']).toBe('LIVE');
  });
});

describe('lst-3: with the unattended policy off, nothing is planned for Facebook; only a pil-3 approval makes the one job', () => {
  it('with the unattended policy off and no approval, nothing is planned for Facebook', async () => {
    const live = await liveFacebookListing();
    t.cloud.config.pilotUnattended = false;
    await sell(live.vehicle['vehicle_id']);

    for (const h of [1, 2]) expect((await planListings(t.cloud, live.dealershipId, at(h))).queued).toEqual([]);
    const plans = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ state: 'HELD', operation_id: null });
    expect(plans[0]!['hold_reasons']).toEqual(['ACCOUNT_PLATFORM_GATED']);
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
    expect((await listingOf(live.vehicle['vehicle_id']))['status']).toBe('LIVE');
    // Staff cannot retire it either without the owner's approval of this exact payload.
    await expect(requestListingRetire(t.cloud, t.admin, live.listing['listing_id'])).rejects.toMatchObject({ status: 409, code: 'PILOT_APPROVAL_REQUIRED' });
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
  });

  it('a pil-3 single-use approval is never used by the planner; the staff retire it covers makes the one job, and the plan steps aside', async () => {
    const live = await liveFacebookListing();
    t.cloud.config.pilotUnattended = false;
    await sell(live.vehicle['vehicle_id']);

    const preview = await previewListingWork(t.cloud, t.admin, { kind: 'RETIRE_LISTING', listingId: live.listing['listing_id'] });
    expect(preview.payload).toMatchObject({ external_listing_id: live.externalId, vehicle: { price_usd: live.published['price_usd'] } });
    const approval = await approvePilotWork(t.cloud, tenantAdmin, { accountId: id(live.account), kind: 'RETIRE_LISTING', payloadSha256: preview.payload_sha256 });

    await planListings(t.cloud, live.dealershipId, at(1));
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
    expect((await t.cloud.db.one('SELECT used_at FROM pilot_approvals WHERE approval_id = $1', [approval.approval_id]))!['used_at']).toBeNull();

    const staff = await requestListingRetire(t.cloud, t.admin, live.listing['listing_id']);
    expect(staff.created).toBe(true);
    expect(staff.operation['payload_hash']).toBe(preview.payload_sha256);
    expect((await t.cloud.db.one('SELECT used_at FROM pilot_approvals WHERE approval_id = $1', [approval.approval_id]))!['used_at']).not.toBeNull();

    await planListings(t.cloud, live.dealershipId, at(1.1));
    await planListings(t.cloud, live.dealershipId, at(1.2));
    expect(await jobsOf(id(live.account), 'RETIRE_LISTING')).toHaveLength(1);
    const plans = await retirePlansOf(live.vehicle['vehicle_id']);
    expect(plans).toHaveLength(1);
    expect(['PROPOSED', 'HELD', 'QUEUED']).not.toContain(plans[0]!['state']);
    expect(await usageOf(id(live.account), 'RETIRE_LISTING')).toEqual([]);
  });
});

describe('lst-3: testmarket planning is unchanged', () => {
  it('a sold testmarket vehicle gets one RETIRE_LISTING whose payload carries no vehicle field', async () => {
    const d = await dealership();
    const { device } = await pairTestDevice(t, d);
    const account = await addTestAccount(t, device);
    const vehicle = await addTestVehicle(t, d);
    const run = await planListings(t.cloud, d, BASE);
    expect(run.queued).toHaveLength(1);
    const [create] = await jobsOf(account['account_id'], 'CREATE_LISTING');
    await claimAndVerify(device, create!['job_id'], { external_listing_id: 'tm-ext-1' });
    await planListings(t.cloud, d, at(0.1));
    await sell(vehicle['vehicle_id']);

    expect((await planListings(t.cloud, d, at(1))).queued).toHaveLength(1);
    expect((await planListings(t.cloud, d, at(1.1))).queued).toEqual([]);
    const jobs = await jobsOf(account['account_id'], 'RETIRE_LISTING');
    expect(jobs).toHaveLength(1);
    const listing = await listingOf(vehicle['vehicle_id']);
    const payload = { account: jobs[0]!['payload']['account'], listing_id: listing['listing_id'], external_listing_id: 'tm-ext-1', vin: vehicle['vin'], stock_number: vehicle['stock_number'] };
    expect(jobs[0]!['payload']).toEqual(payload);
    expect(jobs[0]!['payload_hash']).toBe(sha256Hex(canonicalJson(payload)));
    expect(await usageOf(account['account_id'], 'RETIRE_LISTING')).toEqual([]);
  });
});
