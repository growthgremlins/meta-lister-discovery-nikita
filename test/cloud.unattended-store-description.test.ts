import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { HOLD_REASON_WORDS } from '../src/cloud/dashboard/listing-words.js';
import { NOT_SENT_CODE_WORDS } from '../src/cloud/dashboard/words.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import {
  beginSend,
  claimJob,
  completeJob,
  listingPlannerPrincipal,
  notSentCode,
  prepareListingCreate,
  recordEvents,
  requestListingCreate,
  systemRequestListingCreate,
  withSystemPilot,
} from '../src/cloud/services/jobs.js';
import { CREATE_NOT_SENT_TWICE, planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { allowStoppedCreatesAgain, assignPilotVehicle, localTime, setPilotPolicy, setPilotUnattended, stoppedCreatesToday } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { runUnknownWatch } from '../src/cloud/services/unknown-watch.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { CompletionReportSchema, DESCRIPTION_CHECK_UNATTENDED, PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * fix-unattended-store-description-sha. Live failure 2026-12-03 (cloud 92cc39d, box worker 1122d98): the planner's
 * unattended create of an inventory-synced car ended FAILED_NOT_SENT PRECONDITION_FAILED (STORE_DESCRIPTION_SHA_MISSING,
 * only in the box journal: the cloud's job result was null), and the listing stayed PENDING_CREATE for good. D47 (owner,
 * 2026-11-22): once Start warm-up is pressed, posts go out without a per-post approval, so nobody approves each car's
 * Store text: a gap between the str-3 gate as built and the decided behaviour, not a new owner decision.
 *
 * SIMULATED: every Facebook account is a row in the test database and every "send" a test completing a job by hand;
 * nothing talks to Facebook, the G10 or cloudhost. Clocks are injected. Results are testmarket only.
 */

let t: TestCloud;
let server: CloudServer;
let tenantAdmin: StaffPrincipal;
const OWNER = { email: 'owner@unattended-description.test', password: 'owner-pass-SECRET-desc' };
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: OWNER.email, role: 'tenant_admin', password: OWNER.password }));
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});

const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };
/** Day 1 of the ramp in America/Chicago: 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hoursFromBase: number) => new Date(BASE.getTime() + hoursFromBase * 3_600_000);
const id = (row: Row) => row['account_id'] as string;

/**
 * #439: the Posting controls page reads "today" at the real time in the dealership's zone, so a stop placed minutes
 * before now is yesterday's just after that zone's midnight, and the page read can fall on tomorrow just before it.
 * The zone where 40 minutes back and 15 minutes on are one day: Chicago (as Pilot Dealer), else Tokyo (14-15 hours ahead).
 */
function zoneWithRoomToday(now: Date): string {
  const zone = ['America/Chicago', 'Asia/Tokyo'].find(
    (z) => localTime(new Date(now.getTime() - 40 * 60_000), z).day === localTime(new Date(now.getTime() + 15 * 60_000), z).day,
  );
  if (!zone) throw new Error(`no dealership zone has room today at ${now.toISOString()}`);
  return zone;
}

async function dealership(timezone?: string): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Unattended Description Motors ${newId('x')}`, timezone))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, ROOMY);
  return d;
}

const beat = (device: DevicePrincipal, accountId: string) =>
  recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });

/** A READY Facebook account on its own online box, listed, with an UNATTENDED policy of one create a day (as Pilot Dealer). */
async function unattendedAccount(dealershipId: string): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Unattended Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `unattended.desc.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await beat(device, id(account));
  await setFacebookPostingList(t.cloud, [id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }], active_hours: '00:00-24:00' });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'fix-unattended-store-description-sha (SIMULATED)' }, BASE);
  return { device, account };
}

async function assignedVehicle(account: Row): Promise<Row> {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  return vehicle;
}

const createJobsOf = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'CREATE_LISTING' ORDER BY created_at, job_id", [accountId]);
const job = async (jobId: string) => (await t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]))!;
const listing = async (listingId: string) => (await t.cloud.db.one('SELECT * FROM listings WHERE listing_id = $1', [listingId]))!;
const openListings = (vehicleId: string) => t.cloud.db.query("SELECT * FROM listings WHERE vehicle_id = $1 AND status <> 'RETIRED' ORDER BY created_at", [vehicleId]);
const openPlanOf = async (vehicleId: string) =>
  (await t.cloud.db.one("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = 'CREATE' AND state IN ('PROPOSED', 'HELD', 'QUEUED')", [vehicleId]))!;

/** What a box does when the operator stops before Publish: claim, report FAILED_NOT_SENT PRECONDITION_FAILED. */
async function stopBeforeSend(device: DevicePrincipal, jobId: string, result: Record<string, unknown>, opts: { afterBeginSend?: boolean } = {}) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  if (opts.afterBeginSend) await beginSend(t.cloud, device, jobId, envelope!.attempt_no);
  return completeJob(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result });
}

/** A testmarket create a staff member asked for, claimed by its box. */
async function claimedTestmarketCreate() {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device, `desc.tm.${++counter}`);
  const vehicle = await addTestVehicle(t);
  const { job: created, listing: opened } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope.job_id).toBe(created.job_id);
  return { device, envelope, jobId: created.job_id as string, listingId: opened['listing_id'] as string };
}

describe('the unattended create marker (D47)', () => {
  it('the planner create of an unattended Facebook account carries description_check UNATTENDED_V1 and no hash, signed into the payload hash', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [created] = await createJobsOf(id(account));
    expect(created!['payload'].listing.description_check).toBe(DESCRIPTION_CHECK_UNATTENDED);
    expect(created!['payload'].listing).not.toHaveProperty('expected_description_sha256');
    expect(created!['payload'].listing.vehicle_id).toBe(vehicle['vehicle_id']);
    const envelope = await claimJob(t.cloud, device);
    expect((envelope!.payload as { listing: Record<string, unknown> }).listing['description_check']).toBe('UNATTENDED_V1');
  });

  it('an approved Store hash on the vehicle is carried and enforced: no marker', async () => {
    const d = await dealership();
    const { account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { storeDescriptionSha256: 'ab'.repeat(32) });
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [created] = await createJobsOf(id(account));
    expect(created!['payload'].listing.expected_description_sha256).toBe('ab'.repeat(32));
    expect(created!['payload'].listing).not.toHaveProperty('description_check');
  });

  it('a staff (SUPERVISED, pil-3) create of the same Facebook account carries no marker: it still needs the approved hash', async () => {
    const d = await dealership();
    const { account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    const prepared = await t.cloud.db.tx((tx) => prepareListingCreate(tx, account, vehicle['vehicle_id']));
    const pkg = (prepared.input.payload as { listing: Record<string, unknown> }).listing;
    expect(pkg).not.toHaveProperty('description_check');
    expect(pkg).not.toHaveProperty('expected_description_sha256');
  });

  it('a system create on testmarket carries no marker, even with the unattended pilot setting on', async () => {
    const d = await dealership();
    const { device } = await pairTestDevice(t, d);
    const account = await addTestAccount(t, device, `desc.tm.sys.${++counter}`);
    const vehicle = await addTestVehicle(t, d);
    t.cloud.config.pilotUnattended = true;
    const system = await withSystemPilot(t.cloud, listingPlannerPrincipal(t.tenantId, d), () => BASE);
    const request = await t.cloud.db.tx((tx) => systemRequestListingCreate(tx, system, { accountId: account.account_id, vehicleId: vehicle.vehicle_id }));
    expect(request.job['payload'].listing).not.toHaveProperty('description_check');
  });
});

describe('the precondition code in the cloud job result (today null)', () => {
  it('reads the code a new worker reports, and the one in an old worker\'s error string; free text is not stored', () => {
    expect(notSentCode({ error: 'Error: STORE_DESCRIPTION_SHA_MISSING', code: 'STORE_DESCRIPTION_SHA_MISSING' })).toBe('STORE_DESCRIPTION_SHA_MISSING');
    expect(notSentCode({ error: 'Error: STORE_DESCRIPTION_SHA_MISSING' })).toBe('STORE_DESCRIPTION_SHA_MISSING');
    expect(notSentCode({ error: 'PreconditionError: STORE_ROW_AMBIGUOUS' })).toBe('STORE_ROW_AMBIGUOUS');
    expect(notSentCode({ error: 'Error: the page at https://x.test/?token=abc had no form' })).toBeNull();
    expect(notSentCode({ code: 'not a code <b>' })).toBeNull();
    expect(notSentCode({})).toBeNull();
    expect(notSentCode(undefined)).toBeNull();
  });

  it('stores {code} on the FAILED job for a new worker\'s report', async () => {
    const c = await claimedTestmarketCreate();
    const done = await completeJob(t.cloud, c.device, c.jobId, {
      attempt_no: c.envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { error: 'Error: STORE_DESCRIPTION_SHA_MISSING', code: 'STORE_DESCRIPTION_SHA_MISSING' },
    });
    expect(done.state).toBe('FAILED');
    const row = await job(c.jobId);
    expect(row['failure_reason']).toBe('PRECONDITION_FAILED');
    expect(row['result']).toEqual({ code: 'STORE_DESCRIPTION_SHA_MISSING' });
  });

  it('an old worker (no code key) with the new cloud: the code still reaches the job result', async () => {
    const c = await claimedTestmarketCreate();
    await completeJob(t.cloud, c.device, c.jobId, {
      attempt_no: c.envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { error: 'Error: STORE_DESCRIPTION_SHA_MISSING' },
    });
    expect((await job(c.jobId))['result']).toEqual({ code: 'STORE_DESCRIPTION_SHA_MISSING' });
  });

  it('free text stays out of the result (null, as before), and a definite failure after MAYBE_SENT keeps its flag', async () => {
    const c = await claimedTestmarketCreate();
    await completeJob(t.cloud, c.device, c.jobId, {
      attempt_no: c.envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { error: 'Error: something in words' },
    });
    expect((await job(c.jobId))['result']).toBeNull();

    const m = await claimedTestmarketCreate();
    await beginSend(t.cloud, m.device, m.jobId, m.envelope.attempt_no);
    await completeJob(t.cloud, m.device, m.jobId, {
      attempt_no: m.envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { code: 'FORM_NOT_FOUND', detail: 'free text', after_maybe_sent: true },
    });
    expect((await job(m.jobId))['result']).toEqual({ code: 'FORM_NOT_FOUND', after_maybe_sent: true });
  });

  it('a new worker with an old cloud: the report with the new keys passes the completion schema the old cloud uses', () => {
    const report = { attempt_no: 1, outcome: 'VERIFIED', result: { external_listing_id: 'fb_1', description_sha256: 'cd'.repeat(32) } };
    expect(CompletionReportSchema.parse(report)).toEqual(report);
    const stopped = { attempt_no: 1, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { error: 'Error: X_Y', code: 'X_Y' } };
    expect(CompletionReportSchema.parse(stopped)).toEqual(stopped);
  });
});

describe('the typed description hash on the listing', () => {
  it('a VERIFIED create stores description_sha256 on its listing; a malformed one is not stored', async () => {
    const c = await claimedTestmarketCreate();
    await beginSend(t.cloud, c.device, c.jobId, c.envelope.attempt_no);
    await completeJob(t.cloud, c.device, c.jobId, {
      attempt_no: c.envelope.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: `tm_${++counter}`, description_sha256: 'cd'.repeat(32) },
    });
    const live = await listing(c.listingId);
    expect(live['status']).toBe('LIVE');
    expect(live['description_sha256']).toBe('cd'.repeat(32));
    expect((await job(c.jobId))['result']['description_sha256']).toBe('cd'.repeat(32));

    const bad = await claimedTestmarketCreate();
    await beginSend(t.cloud, bad.device, bad.jobId, bad.envelope.attempt_no);
    await completeJob(t.cloud, bad.device, bad.jobId, {
      attempt_no: bad.envelope.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: `tm_${++counter}`, description_sha256: 'NOT-A-HASH' },
    });
    expect((await listing(bad.listingId))['status']).toBe('LIVE');
    expect((await listing(bad.listingId))['description_sha256']).toBeNull();
  });

  it('the database refuses a malformed description_sha256', async () => {
    const c = await claimedTestmarketCreate();
    await expect(t.cloud.db.query('UPDATE listings SET description_sha256 = $2 WHERE listing_id = $1', [c.listingId, 'XYZ'])).rejects.toThrow();
  });
});

/** D94: the create ends UNKNOWN on the box, then three spaced looks read the selling page and do not find it. */
async function postedThenNeverFound(device: DevicePrincipal, jobId: string): Promise<void> {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  await beginSend(t.cloud, device, jobId, envelope!.attempt_no);
  await recordEvents(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, events: [{ seq: 1, type: 'MAYBE_SENT', at: new Date().toISOString() }] });
  await completeJob(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND', result: { found: false } });
  const ended = new Date((await job(jobId))['updated_at']).getTime();
  for (const minutes of [0, 15, 180]) {
    const now = new Date(ended + minutes * 60_000);
    expect((await runUnknownWatch(t.cloud, now)).checks, `the look after ${minutes} minutes`).toHaveLength(1);
    const look = (await claimJob(t.cloud, device))!;
    await completeJob(t.cloud, device, look.job_id, { attempt_no: look.attempt_no, outcome: 'VERIFIED', result: { present: false, absence_definitive: false } });
    await t.cloud.db.query('UPDATE jobs SET finished_at = $2 WHERE job_id = $1', [look.job_id, now]);
  }
  expect((await runUnknownWatch(t.cloud, new Date(ended + 181 * 60_000))).settled).toEqual([{ jobId, happened: false, because: 'LOOKED_AND_NOT_THERE' }]);
}

describe('the planner after a post that never went up (D94)', () => {
  it('its listing is closed and the car posts again on a new one under the same limits; never found twice at one vehicle version: held', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicleId = (await assignedVehicle(account))['vehicle_id'] as string;
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    await postedThenNeverFound(device, first!['job_id']);

    // It may have reached Facebook, so it still counts as the day's one post: nothing more today.
    expect((await planListings(t.cloud, d, at(5))).queued).toEqual([]);
    const firstListing = first!['payload'].listing.listing_id as string;
    expect((await listing(firstListing))['status']).toBe('RETIRED');
    expect((await t.cloud.db.one("SELECT data FROM audit_events WHERE action = 'LISTING_CLOSED' AND target = $1", [firstListing]))?.['data']).toMatchObject({ because: 'CREATE_NOT_SENT', job_id: first!['job_id'] });
    expect(await createJobsOf(id(account))).toHaveLength(1);

    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
    const second = (await createJobsOf(id(account)))[1]!;
    expect(second['payload'].listing.listing_id).not.toBe(firstListing);
    await postedThenNeverFound(device, second['job_id']);
    for (const hours of [48, 72]) expect((await planListings(t.cloud, d, at(hours))).queued).toEqual([]);
    expect((await openPlanOf(vehicleId))['hold_reasons']).toEqual([CREATE_NOT_SENT_TWICE]);
    expect(await createJobsOf(id(account))).toHaveLength(2);
  });
});

describe('the planner after a create stopped before sending (PRECONDITION_FAILED)', () => {
  it('a create stopped before sending uses up no limit: released, retried the same day after a short wait, held after two stops at one vehicle version, braked after three stops a day', async () => {
    // Owner decision 2026-12-03: "todays post didnt count because there wasnt a post".
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    const vehicleId = vehicle['vehicle_id'] as string;
    const stopped = { error: 'Error: STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE', code: 'STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE' };

    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    const firstListing = first!['payload'].listing.listing_id as string;
    expect((await stopBeforeSend(device, first!['job_id'], stopped)).state).toBe('FAILED');

    // Three minutes later: the listing is released (it never existed outside); the retry waits its short gap, not the day.
    expect((await planListings(t.cloud, d, at(0.05))).queued).toEqual([]);
    expect((await listing(firstListing))['status']).toBe('RETIRED');
    expect(await openListings(vehicleId)).toHaveLength(0);
    const closed = await t.cloud.db.one("SELECT data FROM audit_events WHERE action = 'LISTING_CLOSED' AND target = $1", [firstListing]);
    expect(closed?.['data']).toMatchObject({ vehicle_id: vehicleId, because: 'CREATE_NOT_SENT', job_id: first!['job_id'] });
    expect((await openPlanOf(vehicleId))['hold_reasons']).toContain('ACCOUNT_WAITING_SPACING');
    expect((await openPlanOf(vehicleId))['hold_reasons']).not.toContain('ACCOUNT_AT_DAILY_LIMIT');
    expect(await createJobsOf(id(account))).toHaveLength(1);

    // Half an hour later, the same day, with a daily limit of one: a new create on a new listing. Never two open listings.
    expect((await planListings(t.cloud, d, at(0.5))).queued).toHaveLength(1);
    const jobs = await createJobsOf(id(account));
    expect(jobs).toHaveLength(2);
    const secondListing = jobs[1]!['payload'].listing.listing_id as string;
    expect(secondListing).not.toBe(firstListing);
    expect(jobs[1]!['payload'].listing.description_check).toBe('UNATTENDED_V1');
    expect((await openListings(vehicleId)).map((l) => l['listing_id'])).toEqual([secondListing]);
    // A second run before the box claims it changes nothing: the queued create uses up the day's one new listing.
    expect((await planListings(t.cloud, d, at(0.6))).queued).toEqual([]);
    expect(await createJobsOf(id(account))).toHaveLength(2);
    expect(await openListings(vehicleId)).toHaveLength(1);

    // Stopped again at the same vehicle version: held, named, nothing new on later days.
    await stopBeforeSend(device, jobs[1]!['job_id'], stopped);
    expect((await planListings(t.cloud, d, at(1))).queued).toEqual([]);
    expect((await listing(secondListing))['status']).toBe('RETIRED');
    expect((await openPlanOf(vehicleId))['hold_reasons']).toEqual([CREATE_NOT_SENT_TWICE]);
    expect((await planListings(t.cloud, d, at(24))).queued).toEqual([]);
    expect(await createJobsOf(id(account))).toHaveLength(2);

    // The vehicle changes (here its price; a new Store text is a change too): planned again.
    await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: 2_299_500 });
    expect((await planListings(t.cloud, d, at(24.5))).queued).toHaveLength(1);
    expect(await createJobsOf(id(account))).toHaveLength(3);
    expect(await openListings(vehicleId)).toHaveLength(1);
  });

  it('the brake: after three creates stopped before sending in one day the account waits until tomorrow, and a sent create still counts', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    const vehicleId = vehicle['vehicle_id'] as string;
    const stopped = { error: 'Error: STORE_UNATTENDED_DESCRIPTION_EMPTY', code: 'STORE_UNATTENDED_DESCRIPTION_EMPTY' };
    // Three stops in one day; the price changes between them so the vehicle is not held as stopped twice.
    for (const [n, hour] of [[1, 0], [2, 0.5], [3, 1]] as const) {
      if (n > 1) await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: 2_000_000 + n * 100 });
      expect((await planListings(t.cloud, d, at(hour))).queued).toHaveLength(1);
      const jobs = await createJobsOf(id(account));
      expect(jobs).toHaveLength(n);
      await stopBeforeSend(device, jobs[n - 1]!['job_id'], stopped);
    }
    await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: 2_000_900 });
    expect((await planListings(t.cloud, d, at(1.5))).queued).toEqual([]);
    expect((await openPlanOf(vehicleId))['hold_reasons']).toContain('ACCOUNT_CREATES_STOPPED');
    expect(await createJobsOf(id(account))).toHaveLength(3);
    // Tomorrow it tries again.
    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
    const jobs = await createJobsOf(id(account));
    expect(jobs).toHaveLength(4);

    // That create is sent (VERIFIED): it uses up the day's one new listing, so a second car waits for tomorrow.
    const envelope = (await claimJob(t.cloud, device))!;
    expect(envelope.job_id).toBe(jobs[3]!['job_id']);
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    const sent = await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: `fb_brake_${++counter}` } });
    expect(sent.state).toBe('VERIFIED');
    const secondCar = (await assignedVehicle(account))['vehicle_id'] as string;
    expect((await planListings(t.cloud, d, at(24.5))).queued).toEqual([]);
    expect((await openPlanOf(secondCar))['hold_reasons']).toContain('ACCOUNT_AT_DAILY_LIMIT');
    expect(await createJobsOf(id(account))).toHaveLength(4);
    expect((await planListings(t.cloud, d, at(48))).queued).toHaveLength(1);
    expect(await createJobsOf(id(account))).toHaveLength(5);
  });

  it('a Dreidas admin lets a braked account try again today: three more stops brake it again; the clear is audited, admin-only, and refused when there is no brake', async () => {
    // Owner 2026-12-09: "we are posting for salesperson-c again, bypassing the 3 failed rule".
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    const vehicleId = vehicle['vehicle_id'] as string;
    const stopped = { error: 'Error: STORE_PHOTO_PICKER_ON', code: 'STORE_PHOTO_PICKER_ON' };
    let price = 2_100_000;
    const stopOnce = async (hour: number, n: number) => {
      await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: (price += 100) });
      expect((await planListings(t.cloud, d, at(hour))).queued).toHaveLength(1);
      const jobs = await createJobsOf(id(account));
      expect(jobs).toHaveLength(n);
      await stopBeforeSend(device, jobs[n - 1]!['job_id'], stopped);
    };

    // Nothing to let through before the brake.
    await expect(allowStoppedCreatesAgain(t.cloud, t.admin, id(account), at(0))).rejects.toMatchObject({ status: 409, code: 'NOT_BRAKED' });
    await stopOnce(0, 1);
    await stopOnce(0.5, 2);
    await stopOnce(1, 3);
    await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: (price += 100) });
    expect((await planListings(t.cloud, d, at(1.5))).queued).toEqual([]);
    expect((await openPlanOf(vehicleId))['hold_reasons']).toContain('ACCOUNT_CREATES_STOPPED');
    expect(await stoppedCreatesToday(t.cloud.db, id(account), 'America/Chicago', at(1.5))).toEqual({ today: 3, sinceClear: 3, braked: true, beforePublish: 0 });

    // A dealership admin may not; a Dreidas admin may, and it is audited with the day's count.
    await expect(allowStoppedCreatesAgain(t.cloud, tenantAdmin, id(account), at(1.6))).rejects.toMatchObject({ status: 403, code: 'PLATFORM_ADMIN_ONLY' });
    expect(await allowStoppedCreatesAgain(t.cloud, t.admin, id(account), at(1.6))).toEqual({ account_id: id(account), stopped_today: 3, stopped_before_publish: 0, cleared_at: at(1.6).toISOString() });
    const cleared = await t.cloud.db.one("SELECT actor_type, actor_id, data FROM audit_events WHERE action = 'PILOT_NOT_SENT_BRAKE_CLEARED' AND target = $1", [id(account)]);
    expect(cleared).toMatchObject({ actor_type: 'staff', actor_id: t.admin.userId, data: { account_id: id(account), stopped_today: 3, cleared_at: at(1.6).toISOString() } });
    expect(await stoppedCreatesToday(t.cloud.db, id(account), 'America/Chicago', at(1.7))).toEqual({ today: 3, sinceClear: 0, braked: false, beforePublish: 0 });

    // The same day: it tries again, and three more stops brake it again until tomorrow.
    expect((await planListings(t.cloud, d, at(1.7))).queued).toHaveLength(1);
    const fourth = (await createJobsOf(id(account)))[3]!;
    await stopBeforeSend(device, fourth['job_id'], stopped);
    await stopOnce(2, 5);
    await stopOnce(2.5, 6);
    await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: (price += 100) });
    expect((await planListings(t.cloud, d, at(3))).queued).toEqual([]);
    expect((await openPlanOf(vehicleId))['hold_reasons']).toContain('ACCOUNT_CREATES_STOPPED');
    expect(await createJobsOf(id(account))).toHaveLength(6);
    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
  });

  it('#374: a create stopped after it began, before Publish, uses up the day until a Dreidas admin lets it try again; then it posts once more, and a sent one or an unknown one still counts', async () => {
    // Owner 2026-12-09: "we need founder-b posting too" (two creates stopped TimeoutError before Publish used up his 2).
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const first = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, at(0))).queued).toHaveLength(1);
    const [job] = await createJobsOf(id(account));
    await stopBeforeSend(device, job!['job_id'], { code: 'STORE_UI_ERROR_BEFORE_PUBLISH', detail: 'TimeoutError@location-and-form-check', after_maybe_sent: true }, { afterBeginSend: true });

    // It counts (owner 2026-12-03): with a daily limit of one, a second car waits for tomorrow.
    const second = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, at(0.5))).queued).toEqual([]);
    expect((await openPlanOf(second['vehicle_id'] as string))['hold_reasons']).toContain('ACCOUNT_AT_DAILY_LIMIT');
    expect(await stoppedCreatesToday(t.cloud.db, id(account), 'America/Chicago', at(0.5))).toEqual({ today: 0, sinceClear: 0, braked: false, beforePublish: 1 });

    // A dealership admin may not; a Dreidas admin may, audited with the count.
    await expect(allowStoppedCreatesAgain(t.cloud, tenantAdmin, id(account), at(0.6))).rejects.toMatchObject({ status: 403, code: 'PLATFORM_ADMIN_ONLY' });
    expect(await allowStoppedCreatesAgain(t.cloud, t.admin, id(account), at(0.6))).toEqual({ account_id: id(account), stopped_today: 0, stopped_before_publish: 1, cleared_at: at(0.6).toISOString() });
    expect(await stoppedCreatesToday(t.cloud.db, id(account), 'America/Chicago', at(0.7))).toEqual({ today: 0, sinceClear: 0, braked: false, beforePublish: 0 });
    await expect(allowStoppedCreatesAgain(t.cloud, t.admin, id(account), at(0.7))).rejects.toMatchObject({ status: 409, code: 'NOT_BRAKED' });
    // The stopped car itself stays for a person to look at (as before); the second car goes now.
    expect((await planListings(t.cloud, d, at(0.7))).queued).toHaveLength(1);
    const jobs = await createJobsOf(id(account));
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!['payload'].listing.vehicle_id).toBe(second['vehicle_id']);
    expect(jobs[1]!['payload'].listing.vehicle_id).not.toBe(first['vehicle_id']);

    // That one is sent: it counts, and the clear gives nothing back (only creates stopped before Publish, before the clear).
    const envelope = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    expect((await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: `fb_374_${++counter}` } })).state).toBe('VERIFIED');
    const third = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, at(1))).queued).toEqual([]);
    expect((await openPlanOf(third['vehicle_id'] as string))['hold_reasons']).toContain('ACCOUNT_AT_DAILY_LIMIT');
    await expect(allowStoppedCreatesAgain(t.cloud, t.admin, id(account), at(1.1))).rejects.toMatchObject({ status: 409, code: 'NOT_BRAKED' });

    // The next day: one more, whose outcome is unknown (it may be on Facebook): a clear never gives that back either.
    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
    const unknown = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, unknown.job_id, unknown.attempt_no);
    await completeJob(t.cloud, device, unknown.job_id, { attempt_no: unknown.attempt_no, outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result: {} });
    await expect(allowStoppedCreatesAgain(t.cloud, t.admin, id(account), at(24.5))).rejects.toMatchObject({ status: 409, code: 'NOT_BRAKED' });
  });

  it('a create still in flight, one stopped after MAYBE_SENT, or one that failed for another reason is not released', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    const vehicleId = vehicle['vehicle_id'] as string;
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [only] = await createJobsOf(id(account));
    const listingId = only!['payload'].listing.listing_id as string;

    // CLAIMED: in flight.
    const envelope = (await claimJob(t.cloud, device))!;
    expect((await planListings(t.cloud, d, at(24))).queued).toEqual([]);
    expect((await listing(listingId))['status']).toBe('PENDING_CREATE');

    // A definite failure after MAYBE_SENT (the worker had begun publishing): stays as today, for a person to look at.
    await beginSend(t.cloud, device, only!['job_id'], envelope.attempt_no);
    await completeJob(t.cloud, device, only!['job_id'], {
      attempt_no: envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { code: 'FORM_NOT_FOUND', after_maybe_sent: true },
    });
    expect((await planListings(t.cloud, d, at(48))).queued).toEqual([]);
    expect((await listing(listingId))['status']).toBe('PENDING_CREATE');
    expect(await openListings(vehicleId)).toHaveLength(1);
    expect(await createJobsOf(id(account))).toHaveLength(1);
  });

  it('the live job as the old cloud stored it (result null, no code) is released after the upgrade, then posts once on a new listing', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    const firstListing = first!['payload'].listing.listing_id as string;
    await stopBeforeSend(device, first!['job_id'], {});
    await t.cloud.db.query('UPDATE jobs SET result = NULL WHERE job_id = $1', [first!['job_id']]); // what 92cc39d kept

    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
    expect((await listing(firstListing))['status']).toBe('RETIRED');
    const open = await openListings(vehicle['vehicle_id']);
    expect(open).toHaveLength(1);
    expect(open[0]!['listing_id']).not.toBe(firstListing);
    expect(await createJobsOf(id(account))).toHaveLength(2);
  });

  it('a testmarket create the box stopped with a code keeps today\'s behaviour: its plan fails, nothing is released or created again', async () => {
    const d = await dealership();
    const { device } = await pairTestDevice(t, d);
    const account = await addTestAccount(t, device, `desc.tm.plan.${++counter}`);
    const vehicle = await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [only] = await createJobsOf(account.account_id);
    await stopBeforeSend(device, only!['job_id'], { error: 'PreconditionError: STORE_FILL_TIMEOUT', code: 'STORE_FILL_TIMEOUT' });
    expect((await planListings(t.cloud, d, at(24))).queued).toEqual([]);
    expect((await planListings(t.cloud, d, at(48))).queued).toEqual([]);
    expect((await listing(only!['payload'].listing.listing_id))['status']).toBe('PENDING_CREATE');
    expect(await openListings(vehicle['vehicle_id'])).toHaveLength(1);
    expect(await createJobsOf(account.account_id)).toHaveLength(1);
  });

  // #454 (part 1) changed this: any stop before MAYBE_SENT never reached Publish, so a gate stop is released like a
  // precondition stop (the next day here, under the normal limits). It was "not released" before #454.
  it('another final not-sent reason (EXTERNAL_GATE_NOT_PASSED) never reached Publish either: the listing is released', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [only] = await createJobsOf(id(account));
    const envelope = (await claimJob(t.cloud, device))!;
    await completeJob(t.cloud, device, only!['job_id'], { attempt_no: envelope.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'EXTERNAL_GATE_NOT_PASSED' });
    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
    expect((await listing(only!['payload'].listing.listing_id))['status']).toBe('RETIRED');
    expect(await openListings(vehicle['vehicle_id'])).toHaveLength(1);
    expect(await createJobsOf(id(account))).toHaveLength(2);
  });
});

describe('the dashboard says why the box stopped', () => {
  async function signIn(): Promise<CookieClient> {
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    const res = await client.postForm('/admin/login', { email: OWNER.email, password: OWNER.password, csrf, next: '' });
    expect(res.status).toBe(303);
    expect(csrfToken(t.cloud, client.cookies.get('ml_staff')!)).toBeTruthy();
    return client;
  }

  it('a braked account\'s Posting controls say so; a Dreidas admin lets it try again today, a dealership admin only sees why', async () => {
    const now = Date.now();
    const d = await dealership(zoneWithRoomToday(new Date(now)));
    const { device, account } = await unattendedAccount(d);
    const vehicle = await assignedVehicle(account);
    const vehicleId = vehicle['vehicle_id'] as string;
    const stopped = { error: 'Error: STORE_PHOTO_PICKER_ON', code: 'STORE_PHOTO_PICKER_ON' };
    // Three stops in the last half hour (the page reads today at the real time, in a zone where that is still today,
    // #439), ten minutes apart as the retry gap wants.
    for (const [n, minutesAgo] of [[1, 33], [2, 22], [3, 11]] as const) {
      await updateVehicle(t.cloud, t.admin, vehicleId, { priceCents: 2_200_000 + n * 100 });
      expect((await planListings(t.cloud, d, new Date(now - minutesAgo * 60_000))).queued).toHaveLength(1);
      await stopBeforeSend(device, (await createJobsOf(id(account)))[n - 1]!['job_id'], stopped);
    }
    const posting = `/admin/accounts/${id(account)}/posting`;

    const owner = await signIn();
    const seen = await (await owner.request(posting)).text();
    expect(seen).toContain('data-testid="creates-stopped"');
    expect(seen).toContain('The box stopped 3 new listings on this account today before anything was sent.');
    expect(seen).not.toContain('data-testid="creates-try-again"');

    const admin = new CookieClient(server.url);
    const login = await admin.text('/admin/login');
    const loginCsrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    expect((await admin.postForm('/admin/login', { email: 'ops@dreidas.test', password: 'admin-pass-1', csrf: loginCsrf, next: '' })).status).toBe(303);
    const page = await (await admin.request(posting)).text();
    expect(page).toContain('data-testid="creates-try-again"');
    expect(page).toContain('Unattended, but new listings wait: the box stopped several new listings today before anything was sent');
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const res = await admin.postForm(`${posting}/stopped-again`, { csrf });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${posting}?done=tries-again`);
    const after = await (await admin.request(`${posting}?done=tries-again`)).text();
    expect(after).toContain('The box may try new listings on this account again today.');
    expect(after).not.toContain('data-testid="creates-stopped"');
    expect(await t.cloud.db.one("SELECT 1 AS ok FROM audit_events WHERE action = 'PILOT_NOT_SENT_BRAKE_CLEARED' AND target = $1", [id(account)])).toBeTruthy();
  });

  it('#374: a create stopped before Publish shows on Posting controls with its count; the Dreidas admin\'s press gives the day back', async () => {
    const now = Date.now();
    const d = await dealership(zoneWithRoomToday(new Date(now)));
    const { device, account } = await unattendedAccount(d);
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, new Date(now - 20 * 60_000))).queued).toHaveLength(1);
    const [job] = await createJobsOf(id(account));
    await stopBeforeSend(device, job!['job_id'], { code: 'STORE_UI_ERROR_BEFORE_PUBLISH', detail: 'TimeoutError@next', after_maybe_sent: true }, { afterBeginSend: true });
    const posting = `/admin/accounts/${id(account)}/posting`;
    const admin = new CookieClient(server.url);
    const login = await admin.text('/admin/login');
    const loginCsrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    expect((await admin.postForm('/admin/login', { email: 'ops@dreidas.test', password: 'admin-pass-1', csrf: loginCsrf, next: '' })).status).toBe(303);
    const page = await (await admin.request(posting)).text();
    expect(page).toContain("The box stopped 1 new listing on this account today after opening Facebook&#39;s form, before pressing Publish. Nothing was published, but it counts toward today&#39;s number.");
    expect(page).toContain('<span data-testid="today-CREATE_LISTING">1 of 1</span>');
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    expect((await admin.postForm(`${posting}/stopped-again`, { csrf })).status).toBe(303);
    const after = await (await admin.request(`${posting}?done=tries-again`)).text();
    expect(after).not.toContain('data-testid="creates-stopped"');
    expect(after).toContain('<span data-testid="today-CREATE_LISTING">0 of 1</span>');
  });

  it('the Problems page and the job page show the code in plain words; an unknown code shows as the code', async () => {
    const c = await claimedTestmarketCreate();
    await completeJob(t.cloud, c.device, c.jobId, {
      attempt_no: c.envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { error: 'Error: STORE_DESCRIPTION_SHA_MISSING' },
    });
    const other = await claimedTestmarketCreate();
    await completeJob(t.cloud, other.device, other.jobId, {
      attempt_no: other.envelope.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { code: 'SOME_NEW_CODE' },
    });
    const words = NOT_SENT_CODE_WORDS['STORE_DESCRIPTION_SHA_MISSING']!;
    expect(words).toBeTruthy();
    const client = await signIn();

    const problems = await (await client.request('/admin/exceptions')).text();
    expect(problems).toContain(`href="/admin/jobs/${c.jobId}"`);
    expect(problems).toContain(words.replace(/'/g, '&#39;'));
    expect(problems).toContain('SOME_NEW_CODE');

    const page = await (await client.request(`/admin/jobs/${c.jobId}`)).text();
    expect(page).toContain('Why the box stopped');
    expect(page).toContain(words.replace(/'/g, '&#39;'));
    expect(page).toContain('(STORE_DESCRIPTION_SHA_MISSING)');
  });

  it('has plain words for every code the unattended create can stop with, and for the new hold', () => {
    for (const code of [
      'STORE_DESCRIPTION_SHA_MISSING',
      'STORE_ROW_UNREADABLE',
      'STORE_UNATTENDED_DESCRIPTION_EMPTY',
      'STORE_UNATTENDED_DESCRIPTION_TOO_LONG',
      'STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE',
      'STORE_UNATTENDED_DESCRIPTION_NOT_WRITTEN',
    ]) {
      expect(NOT_SENT_CODE_WORDS[code], code).toBeTruthy();
    }
    expect(HOLD_REASON_WORDS[CREATE_NOT_SENT_TWICE]).toBeTruthy();
  });
});

describe('the Posting controls tests do not depend on the time of day (#439)', () => {
  it('their stops, up to 40 minutes back, and the page read, up to 15 minutes on, fall on one dealership day at any hour', () => {
    // 00:04 and 23:58 in Chicago failed before #439 (a stop 33 minutes back was yesterday's), 12:00 never did.
    for (const iso of ['2026-12-11T06:04:00Z', '2026-12-11T05:58:00Z', '2026-12-11T18:00:00Z', '2026-07-01T05:10:00Z']) {
      const now = new Date(iso);
      const zone = zoneWithRoomToday(now);
      expect(localTime(new Date(now.getTime() - 40 * 60_000), zone).day, iso).toBe(localTime(new Date(now.getTime() + 15 * 60_000), zone).day);
    }
    expect(zoneWithRoomToday(new Date('2026-12-11T18:00:00Z')), 'Chicago, as Pilot Dealer, whenever it has room').toBe('America/Chicago');
  });
});
