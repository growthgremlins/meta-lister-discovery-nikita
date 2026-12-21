import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { HOLD_REASON_WORDS } from '../src/cloud/dashboard/listing-words.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import {
  beginSend,
  claimJob,
  completeJob,
  listingPlannerPrincipal,
  reapExpiredLeases,
  recordEvents,
  systemRequestListingCreate,
  tryPilotWork,
  withSystemPilot,
} from '../src/cloud/services/jobs.js';
import {
  CREATE_NOT_SENT_TWICE,
  CREATE_OUTCOME_UNKNOWN,
  CREATE_STOPPED_DURING_PUBLISH,
  planListings,
  setListingPolicy,
} from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, JOB_NEVER_REACHED_PUBLISH_SQL, JOB_NOT_SENT_SQL, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * #454 (part 1): a stranded PENDING_CREATE listing. Live 2026-12-12: 13 listings PENDING_CREATE with a FAILED create and
 * nothing queued, because the planner released only a PRECONDITION_FAILED create while the limits, the release and the
 * brake each read "never sent" differently. One predicate now decides: a create that provably never reached Publish is
 * released and the car planned again under the normal limits (two per vehicle version, three stops a day, ten minutes
 * between); a create that may have reached Publish is never released and its car is held, saying which of the two
 * unresolved cases it is.
 *
 * SIMULATED: every Facebook account is a row in the test database and every "send" a test completing a job by hand;
 * nothing talks to Facebook, the G10 or cloudhost. Clocks are injected. Results are testmarket-harness only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@stranded-create.test', role: 'tenant_admin', password: 'owner-pass-stranded' }));
});

afterAll(async () => {
  await t?.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
  t.cloud.config.maxNotSentRetries = 3;
});

const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };
/** Day 1 of the ramp in America/Chicago: 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hoursFromBase: number) => new Date(BASE.getTime() + hoursFromBase * 3_600_000);
const id = (row: Row) => row['account_id'] as string;

async function dealership(): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Stranded Create Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, ROOMY);
  return d;
}

/** A READY Facebook account on its own online box, listed, with an UNATTENDED policy of one create a day (as Pilot Dealer). */
async function unattendedAccount(dealershipId: string): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Stranded Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `stranded.create.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }], active_hours: '00:00-24:00' });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: '#454 stranded create (SIMULATED)' }, BASE);
  return { device, account };
}

async function assignedVehicle(account: Row): Promise<string> {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  return vehicle['vehicle_id'] as string;
}

const createJobsOf = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'CREATE_LISTING' ORDER BY created_at, job_id", [accountId]);
const job = async (jobId: string) => (await t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]))!;
const listing = async (listingId: string) => (await t.cloud.db.one('SELECT * FROM listings WHERE listing_id = $1', [listingId]))!;
const openListings = (vehicleId: string) => t.cloud.db.query("SELECT * FROM listings WHERE vehicle_id = $1 AND status <> 'RETIRED' ORDER BY created_at", [vehicleId]);
const openPlansOf = (vehicleId: string) =>
  t.cloud.db.query("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = 'CREATE' AND state IN ('PROPOSED', 'HELD', 'QUEUED') ORDER BY created_at", [vehicleId]);
const listingOf = (jobRow: Row) => jobRow['payload'].listing.listing_id as string;

/** How a box ended one create attempt, as the cloud records it. */
interface Stop {
  reason: string;
  /** The cloud acknowledged begin-send (SENDING, audited JOB_BEGIN_SEND) before the report. */
  afterBeginSend?: boolean;
  /** Best-effort worker events the cloud received for the attempt. */
  events?: string[];
  result?: Record<string, unknown>;
  /** What a cloud before 03b30fc (2026-12-03) kept of a not-sent report: no result at all. */
  resultDropped?: boolean;
}

/** The box claims the job and reports it FAILED_NOT_SENT the way `stop` says. */
async function stopCreate(device: DevicePrincipal, jobId: string, stop: Stop): Promise<void> {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  if (stop.afterBeginSend) await beginSend(t.cloud, device, jobId, envelope!.attempt_no);
  const events = (stop.events ?? []).map((type, i) => ({ seq: i + 1, type, at: new Date().toISOString() }));
  if (events.length > 0) await recordEvents(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, events });
  const done = await completeJob(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: stop.reason, ...(stop.result ? { result: stop.result } : {}) });
  expect(done.state, `${stop.reason} ends the job`).toBe('FAILED');
  if (stop.resultDropped) await t.cloud.db.query('UPDATE jobs SET result = NULL WHERE job_id = $1', [jobId]);
}

describe('a create that never reached Publish is released, whatever stopped it, and the car is planned again under the limits', () => {
  // Every not-sent report the box gives before its journal reaches MAYBE_SENT (src/worker/executor.ts). The retries of a
  // non-final reason are used up at once here (maxNotSentRetries 0), as after three tries on the live box.
  const NEVER_REACHED_PUBLISH: Stop[] = [
    { reason: 'NETWORK_BEFORE_SEND', result: { error: 'Error: net::ERR_CONNECTION_RESET' } },
    { reason: 'BROWSER_ERROR_BEFORE_SEND', result: { error: 'Error: SCREEN_UNAVAILABLE' } },
    { reason: 'WORKER_ERROR_BEFORE_SEND' },
    { reason: 'WORKER_RESTART_BEFORE_SEND' },
    { reason: 'EXTERNAL_GATE_NOT_PASSED' },
    { reason: 'INVALID_PAYLOAD' },
    { reason: 'UNSUPPORTED_JOB' },
    { reason: 'PRECONDITION_FAILED', result: { code: 'STORE_PHOTO_PICKER_ON' } },
    // After begin-send but before MAYBE_SENT: the box never got the acknowledgement, the lease ran short, the profile
    // was not its own any more. Its journal proves nothing was sent.
    { reason: 'BEGIN_SEND_UNACKED', afterBeginSend: true },
    { reason: 'LEASE_EXPIRED_BEFORE_SEND', afterBeginSend: true },
    { reason: 'BROWSER_ERROR_BEFORE_SEND', afterBeginSend: true },
    { reason: 'BEGIN_SEND_REFUSED' },
  ];

  it.each(NEVER_REACHED_PUBLISH)('$reason (after begin-send: $afterBeginSend)', async (stop) => {
    t.cloud.config.maxNotSentRetries = 0;
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicleId = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    await stopCreate(device, first!['job_id'], stop);

    // Half an hour later, the same day, with a daily limit of one: its listing is closed and the car goes again on a
    // new listing. The stopped create was no post, so it used up nothing.
    expect((await planListings(t.cloud, d, at(0.5))).queued).toHaveLength(1);
    expect((await listing(listingOf(first!)))['status']).toBe('RETIRED');
    const closed = await t.cloud.db.one("SELECT data FROM audit_events WHERE action = 'LISTING_CLOSED' AND target = $1", [listingOf(first!)]);
    expect(closed?.['data']).toMatchObject({ vehicle_id: vehicleId, because: 'CREATE_NOT_SENT', job_id: first!['job_id'] });
    const jobs = await createJobsOf(id(account));
    expect(jobs).toHaveLength(2);
    expect(listingOf(jobs[1]!)).not.toBe(listingOf(first!));
    expect((await openListings(vehicleId)).map((l) => l['listing_id'])).toEqual([listingOf(jobs[1]!)]);
  });

  it('a claimed create whose box went quiet (the reaper, LEASE_EXPIRED_BEFORE_SEND) is released too', async () => {
    t.cloud.config.maxNotSentRetries = 0;
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicleId = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    expect((await claimJob(t.cloud, device))?.job_id).toBe(first!['job_id']);
    await t.cloud.db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 minute' WHERE job_id = $1", [first!['job_id']]);
    expect((await reapExpiredLeases(t.cloud)).failed).toBe(1);
    expect((await job(first!['job_id']))['failure_reason']).toBe('LEASE_EXPIRED_BEFORE_SEND');

    expect((await planListings(t.cloud, d, at(0.5))).queued).toHaveLength(1);
    expect((await listing(listingOf(first!)))['status']).toBe('RETIRED');
    expect(await openListings(vehicleId)).toHaveLength(1);
    expect(await createJobsOf(id(account))).toHaveLength(2);
  });

  it('the brakes stay: the retry waits ten minutes, and two stops at one vehicle version hold the car CREATE_NOT_SENT_TWICE', async () => {
    t.cloud.config.maxNotSentRetries = 0;
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicleId = await assignedVehicle(account);
    const stop: Stop = { reason: 'NETWORK_BEFORE_SEND' };
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    await stopCreate(device, (await createJobsOf(id(account)))[0]!['job_id'], stop);
    // Three minutes on: released, but the account waits the ten minutes between a stop and the next try.
    expect((await planListings(t.cloud, d, at(0.05))).queued).toEqual([]);
    expect(await openListings(vehicleId)).toHaveLength(0);
    expect((await openPlansOf(vehicleId))[0]!['hold_reasons']).toContain('ACCOUNT_WAITING_SPACING');

    expect((await planListings(t.cloud, d, at(0.5))).queued).toHaveLength(1);
    await stopCreate(device, (await createJobsOf(id(account)))[1]!['job_id'], stop);
    for (const hours of [1, 24, 48]) expect((await planListings(t.cloud, d, at(hours))).queued).toEqual([]);
    expect((await openPlansOf(vehicleId)).map((p) => p['hold_reasons'])).toEqual([[CREATE_NOT_SENT_TWICE]]);
    expect(await createJobsOf(id(account))).toHaveLength(2);
    expect(await openListings(vehicleId)).toHaveLength(0);
  });
});

describe('a create that may have reached Publish is never released: its car is held as an unresolved publication', () => {
  const MAYBE_PUBLISHED: { name: string; stop: Stop }[] = [
    {
      name: 'the box says it stopped after MAYBE_SENT (after_maybe_sent)',
      stop: { reason: 'PRECONDITION_FAILED', afterBeginSend: true, events: ['MAYBE_SENT', 'ACTION_NOT_CONFIRMED'], result: { code: 'STORE_UI_ERROR_BEFORE_PUBLISH', after_maybe_sent: true } },
    },
    {
      name: 'the flag is missing but the MAYBE_SENT event arrived (an old worker or cloud)',
      stop: { reason: 'PRECONDITION_FAILED', afterBeginSend: true, events: ['MAYBE_SENT'], result: { code: 'FORM_NOT_FOUND' } },
    },
    {
      name: 'only the ACTION_NOT_CONFIRMED event arrived (MAYBE_SENT lost), the old cloud dropped the result',
      stop: { reason: 'PRECONDITION_FAILED', afterBeginSend: true, events: ['ACTION_NOT_CONFIRMED'], resultDropped: true },
    },
    {
      name: 'no flag and no event at all, but the box stopped it after begin-send and the old cloud dropped the result',
      stop: { reason: 'PRECONDITION_FAILED', afterBeginSend: true, resultDropped: true },
    },
    {
      name: 'a not-sent reason that contradicts a MAYBE_SENT event',
      stop: { reason: 'BROWSER_ERROR_BEFORE_SEND', afterBeginSend: true, events: ['MAYBE_SENT'] },
    },
  ];

  it.each(MAYBE_PUBLISHED)('$name', async ({ stop }) => {
    t.cloud.config.maxNotSentRetries = 0;
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicleId = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    await stopCreate(device, first!['job_id'], stop);

    for (const hours of [0.5, 24, 48]) {
      expect((await planListings(t.cloud, d, at(hours))).queued, `the pass ${hours} hours on`).toEqual([]);
      expect((await listing(listingOf(first!)))['status']).toBe('PENDING_CREATE');
      expect(await createJobsOf(id(account))).toHaveLength(1);
      const plans = await openPlansOf(vehicleId);
      expect(plans.map((p) => [p['state'], p['hold_reasons']])).toEqual([['HELD', [CREATE_STOPPED_DURING_PUBLISH]]]);
      expect(plans[0]!['detail']).toEqual({ listing_id: listingOf(first!), job_id: first!['job_id'] });
    }
    expect(await t.cloud.db.one("SELECT 1 AS one FROM audit_events WHERE action = 'LISTING_CLOSED' AND target = $1", [listingOf(first!)])).toBeUndefined();
  });

  it('it counts as a post for the limits, the same as for the release: a MAYBE_SENT event without the flag uses up the day', async () => {
    t.cloud.config.maxNotSentRetries = 0;
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    await stopCreate(device, (await createJobsOf(id(account)))[0]!['job_id'], { reason: 'PRECONDITION_FAILED', afterBeginSend: true, events: ['MAYBE_SENT'], result: { code: 'FORM_NOT_FOUND' } });

    const second = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, at(0.5))).queued).toEqual([]);
    expect((await openPlansOf(second))[0]!['hold_reasons']).toContain('ACCOUNT_AT_DAILY_LIMIT');
    expect(await createJobsOf(id(account))).toHaveLength(1);
    // Tomorrow the second car goes; the first stays held.
    expect((await planListings(t.cloud, d, at(24))).queued).toHaveLength(1);
    expect(await createJobsOf(id(account))).toHaveLength(2);
  });

  it('an UNKNOWN create is never released or posted again; held CREATE_OUTCOME_UNKNOWN once no queued plan stands for it', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const vehicleId = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const [first] = await createJobsOf(id(account));
    const envelope = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await recordEvents(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, events: [{ seq: 1, type: 'MAYBE_SENT', at: new Date().toISOString() }] });
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NOT_VERIFIED_AFTER_SEND', result: {} });

    // The planner's own create: its QUEUED plan stays the car's one open create plan while the looks decide.
    for (const hours of [1, 24, 48]) {
      expect((await planListings(t.cloud, d, at(hours))).queued).toEqual([]);
      expect((await listing(listingOf(first!)))['status']).toBe('UNKNOWN');
      expect((await openPlansOf(vehicleId)).map((p) => p['state'])).toEqual(['QUEUED']);
    }
    expect(await createJobsOf(id(account))).toHaveLength(1);

    // A create asked for outside the planner (no plan of its own) whose outcome is unknown: the car is held and says so.
    const other = await assignedVehicle(account);
    const system = await withSystemPilot(t.cloud, listingPlannerPrincipal(t.tenantId, d), () => at(48.1));
    const asked = await t.cloud.db.tx((tx) => tryPilotWork(tx, () => systemRequestListingCreate(tx, system, { accountId: id(account), vehicleId: other })));
    expect('done' in asked).toBe(true);
    const otherJob = (await createJobsOf(id(account)))[1]!;
    const claimed = (await claimJob(t.cloud, device))!;
    expect(claimed.job_id).toBe(otherJob['job_id']);
    await beginSend(t.cloud, device, claimed.job_id, claimed.attempt_no);
    await completeJob(t.cloud, device, claimed.job_id, { attempt_no: claimed.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND', result: {} });
    for (const hours of [48.2, 72]) {
      expect((await planListings(t.cloud, d, at(hours))).queued).toEqual([]);
      const plans = await openPlansOf(other);
      expect(plans.map((p) => [p['state'], p['hold_reasons']])).toEqual([['HELD', [CREATE_OUTCOME_UNKNOWN]]]);
      expect(plans[0]!['detail']).toEqual({ listing_id: listingOf(otherJob), job_id: otherJob['job_id'] });
    }
    expect(await createJobsOf(id(account))).toHaveLength(2);
  });
});

describe('one predicate', () => {
  it('the limits read the same "never reached Publish" as the release', () => {
    expect(JOB_NOT_SENT_SQL).toBe(JOB_NEVER_REACHED_PUBLISH_SQL);
  });

  it('the dashboard has plain words for both unresolved holds, and they say the car is not posted again by itself', () => {
    for (const reason of [CREATE_STOPPED_DURING_PUBLISH, CREATE_OUTCOME_UNKNOWN]) {
      expect(HOLD_REASON_WORDS[reason], reason).toMatch(/Facebook/);
      expect(HOLD_REASON_WORDS[reason], reason).toMatch(/not posted again/);
    }
    expect(HOLD_REASON_WORDS[CREATE_STOPPED_DURING_PUBLISH]).not.toBe(HOLD_REASON_WORDS[CREATE_OUTCOME_UNKNOWN]);
  });
});
