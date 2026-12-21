import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Db, Row } from '../src/cloud/db/db.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership, pausePlatform, resumeDealership, resumePlatform } from '../src/cloud/services/controls.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { scheduleInboxSyncs } from '../src/cloud/services/inbox-schedule.js';
import { beginSend, claimJob, completeJob, listingPlannerPrincipal, requestInboxSync, requestListingCreate, withSystemPilot } from '../src/cloud/services/jobs.js';
import { planVehicle } from '../src/cloud/services/listing-planner/planner.js';
import { approvePlan, planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, endPilotAssignment, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingFor, setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * pil-4d: the listing planner, the inbox scheduler and the automatic reply use the unattended pilot policy of pil-4a.
 * SIMULATED: every Facebook account here is a row in the test database, every "send" is a test completing a job by
 * hand; nothing talks to Facebook, the G10 or cloudhost. D40: no real Facebook unattended work until its acceptance
 * tests pass and the owner turns it on. Clocks are injected. Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@pilot4d.test', role: 'tenant_admin', password: 'owner-pass-SECRET-4d' }),
  );
});

afterAll(async () => {
  await t.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
  t.cloud.config.pilotAutoAssign = false;
});

const MINUTE = 60_000;
const INBOX = { intervalMs: 15 * MINUTE, jitterMs: 0 };
/** Caps of the dealership's listing policy high enough to stay out of the way: the pilot policy is what is tested. */
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };

/** Day 1 of the ramp in America/Chicago (UTC-6 in November): 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hoursFromBase: number) => new Date(BASE.getTime() + hoursFromBase * 3_600_000);

function clock(start: Date) {
  let now = start;
  return { now: () => now, set: (d: Date) => (now = d) };
}

const id = (row: Row) => row['account_id'] as string;

async function dealership(): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Pilot Wiring Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, ROOMY);
  return d;
}

/** The box says it is alive and the account is signed in. */
const beat = (device: DevicePrincipal, accountId: string) =>
  recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });

/** A READY Facebook account on its own online box. */
async function addFacebookAccount(dealershipId: string): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Pilot Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `pilot4d.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await beat(device, id(account));
  return { device, account };
}

interface PolicyOpts {
  kinds?: string[];
  ramp?: Record<string, number>[];
  repliesPerHour?: number;
  activeHours?: string;
  createsPerHour?: number;
  gaps?: number[];
}

/** The global setting on, the account listed and its policy UNATTENDED with an acceptance_ref. */
async function unattendedAccount(dealershipId: string, opts: PolicyOpts = {}) {
  const fb = await addFacebookAccount(dealershipId);
  await setFacebookPostingList(t.cloud, [id(fb.account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(fb.account), {
    allowed_kinds: opts.kinds ?? ['CREATE_LISTING', 'SEND_REPLY'],
    daily_ramp: opts.ramp ?? [{ CREATE_LISTING: 5, SEND_REPLY: 10 }],
    active_hours: opts.activeHours ?? '00:00-24:00',
    ...(opts.repliesPerHour !== undefined ? { replies_per_hour: opts.repliesPerHour } : {}),
    ...(opts.createsPerHour !== undefined ? { creates_per_hour: opts.createsPerHour } : {}),
    ...(opts.gaps !== undefined ? { create_gap_minutes: opts.gaps } : {}),
  });
  await setPilotUnattended(t.cloud, t.admin, id(fb.account), { on: true, acceptanceRef: 'pil-4d wiring run 2026-11-19 (SIMULATED)' }, BASE);
  return fb;
}

async function assignedVehicle(account: Row): Promise<Row> {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  return vehicle;
}

const jobsOf = (accountId: string, kind: string) =>
  t.cloud.db.query('SELECT * FROM jobs WHERE account_id = $1 AND kind = $2 ORDER BY created_at, job_id', [accountId, kind]);
const usageOf = (accountId: string, kind: string) => t.cloud.db.query('SELECT * FROM pilot_usage WHERE account_id = $1 AND kind = $2', [accountId, kind]);
const openPlanOf = async (vehicleId: string) =>
  (await t.cloud.db.one("SELECT * FROM listing_plans WHERE vehicle_id = $1 AND state IN ('PROPOSED', 'HELD', 'QUEUED')", [vehicleId]))!;
const busyJobs = async (accountId: string) =>
  (await t.cloud.db.one<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE account_id = $1 AND state IN ('CLAIMED', 'SENDING')", [accountId]))!.n;

/** Hands the job out and settles it VERIFIED (SIMULATED: no browser). */
async function claimAndVerify(device: DevicePrincipal, jobId: string, externalId = `fb_sim_${++counter}`) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, jobId, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
}

/** A pilot account with one live (SIMULATED) listing the planner created, for inbox threads to point at. */
async function liveUnattendedListing(opts: PolicyOpts = {}) {
  const d = await dealership();
  const fb = await unattendedAccount(d, opts);
  // #458 (owner, 2026-12-12): automatic replies only in AUTO; these threads are about automatic replies.
  await t.cloud.db.query("UPDATE accounts SET reply_mode = 'AUTO' WHERE account_id = $1", [id(fb.account)]);
  const vehicle = await assignedVehicle(fb.account);
  const run = await planListings(t.cloud, d, BASE);
  expect(run.queued).toHaveLength(1);
  const [job] = await jobsOf(id(fb.account), 'CREATE_LISTING');
  const externalId = `fb_sim_live_${++counter}`;
  await claimAndVerify(fb.device, job!['job_id'], externalId);
  return { ...fb, dealershipId: d, vehicle, externalId };
}

const thread = (externalListingId: string, n: number): InboxThread => ({
  external_thread_id: `fbt_${externalListingId}_${n}`,
  external_listing_id: externalListingId,
  buyer_handle: `Buyer ${n}`,
  messages: [{ external_message_id: `fbm_${externalListingId}_${n}`, direction: 'IN', body: 'Is this still available?', sent_at: '2026-11-18T15:00:00.000Z' }],
});

describe('with the unattended policy in effect', () => {
  it('the planner queues a CREATE_LISTING for the assigned vehicle and none for an unassigned one', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    const assigned = await assignedVehicle(account);
    const unassigned = await addTestVehicle(t, d);

    const run = await planListings(t.cloud, d, BASE);
    expect(run.queued).toHaveLength(1);
    const jobs = await jobsOf(id(account), 'CREATE_LISTING');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ state: 'QUEUED', tenant_id: t.tenantId, dealership_id: d, device_id: device.deviceId });
    expect(jobs[0]!['payload']['listing']).toMatchObject({ vehicle_id: assigned['vehicle_id'] });
    expect(await openPlanOf(assigned['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: id(account) });
    const held = await openPlanOf(unassigned['vehicle_id']);
    expect(held).toMatchObject({ state: 'HELD', account_id: null, listing_id: null });
    expect(held['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_PLATFORM_GATED']);

    // The policy counted it and audited it, under the planner's clock.
    const usage = await usageOf(id(account), 'CREATE_LISTING');
    expect(usage).toHaveLength(1);
    expect(new Date(usage[0]!['used_at']).toISOString()).toBe(BASE.toISOString());
    const audits = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND target = $1", [jobs[0]!['job_id']]);
    expect(audits).toHaveLength(1);

    // A second run with nothing changed queues nothing.
    const again = await planListings(t.cloud, d, at(0.1));
    expect(again.queued).toEqual([]);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(1);
    // The box gets it.
    expect((await claimJob(t.cloud, device))?.job_id).toBe(jobs[0]!['job_id']);
  });

  it('the planner stays within the daily ramp and the active hours, holds instead of failing, and goes on with the next vehicle', async () => {
    const d = await dealership();
    const { account } = await unattendedAccount(d, { ramp: [{ CREATE_LISTING: 1 }], activeHours: '08:00-18:00' });
    const first = await assignedVehicle(account);
    const second = await assignedVehicle(account);

    // 10:00 local: one create, the ramp's limit for day 1; the second vehicle waits, and the run does not fail.
    const run = await planListings(t.cloud, d, BASE);
    expect(run.queued).toHaveLength(1);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await openPlanOf(first['vehicle_id'])).toMatchObject({ state: 'QUEUED' });
    const waiting = await openPlanOf(second['vehicle_id']);
    expect(waiting).toMatchObject({ state: 'HELD', listing_id: null, operation_id: null });
    expect(waiting['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT']);
    expect(await t.cloud.db.query("SELECT * FROM listings WHERE vehicle_id = $1", [second['vehicle_id']])).toHaveLength(0);

    // Day 1 at 20:00 local and day 2 at 07:00 local: outside the active hours, still nothing (the day 1 limit is
    // also gone by day 2, so only the hours hold it).
    expect((await planListings(t.cloud, d, at(10))).queued).toEqual([]);
    expect((await planListings(t.cloud, d, at(24 - 3))).queued).toEqual([]);
    expect((await openPlanOf(second['vehicle_id']))['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_PLATFORM_GATED']);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(1);
    // Day 2 at 09:00 local: the second one is queued.
    expect((await planListings(t.cloud, d, at(24 - 1))).queued).toHaveLength(1);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(2);
    expect(await usageOf(id(account), 'CREATE_LISTING')).toHaveLength(2);
  });

  it('D48: the hourly create cap and the minimum gap hold the next vehicle (ACCOUNT_WAITING_SPACING) and it is planned later', async () => {
    const d = await dealership();
    // The hourly cap: one create per 60 minutes, the daily ramp would allow five.
    const capped = (await unattendedAccount(d, { ramp: [{ CREATE_LISTING: 5 }], createsPerHour: 1 })).account;
    await assignedVehicle(capped);
    const second = await assignedVehicle(capped);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const waiting = await openPlanOf(second['vehicle_id']);
    expect(waiting).toMatchObject({ state: 'HELD', listing_id: null, operation_id: null });
    expect(waiting['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_WAITING_SPACING']);
    expect((await planListings(t.cloud, d, new Date(at(1).getTime() - 60_000))).queued).toEqual([]);
    expect((await planListings(t.cloud, d, at(1))).queued).toHaveLength(1);
    expect(await jobsOf(id(capped), 'CREATE_LISTING')).toHaveLength(2);
  });

  it('D48: a minimum gap of 90 minutes holds the next create until the gap has passed', async () => {
    const d = await dealership();
    const spaced = (await unattendedAccount(d, { ramp: [{ CREATE_LISTING: 5 }], gaps: [90] })).account;
    await assignedVehicle(spaced);
    const second = await assignedVehicle(spaced);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    expect((await planListings(t.cloud, d, at(1))).queued).toEqual([]);
    expect((await openPlanOf(second['vehicle_id']))['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_WAITING_SPACING']);
    expect((await planListings(t.cloud, d, at(1.5))).queued).toHaveLength(1);
    expect(await usageOf(id(spaced), 'CREATE_LISTING')).toHaveLength(2);
  });

  it('in APPROVE mode a staff approval queues through the same policy, and one beyond the ramp is refused and changes nothing', async () => {
    const d = await dealership();
    await setListingPolicy(t.cloud, t.admin, d, { ...ROOMY, approvalMode: 'APPROVE' });
    const { account } = await unattendedAccount(d, { ramp: [{ CREATE_LISTING: 1 }] });
    await assignedVehicle(account);
    const second = await assignedVehicle(account);
    const run = await planListings(t.cloud, d, BASE);
    expect(run.proposed).toHaveLength(2);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(0);

    expect((await approvePlan(t.cloud, tenantAdmin, run.proposed[0]!, BASE)).queued).toEqual([run.proposed[0]]);
    expect(await usageOf(id(account), 'CREATE_LISTING')).toHaveLength(1);
    await expect(approvePlan(t.cloud, tenantAdmin, run.proposed[1]!, at(0.1))).rejects.toMatchObject({
      status: 409,
      reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'],
    });
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await usageOf(id(account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await t.cloud.db.query('SELECT * FROM listings WHERE vehicle_id = $1', [second['vehicle_id']])).toHaveLength(0);
    expect(await openPlanOf(second['vehicle_id'])).toMatchObject({ plan_id: run.proposed[1], state: 'PROPOSED' });
  });

  it('the inbox scheduler queues SYNC_INBOX for the pilot account, and the box gets it', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    await scheduleInboxSyncs(t.cloud, INBOX);
    const jobs = await jobsOf(id(account), 'SYNC_INBOX');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ state: 'QUEUED', device_id: device.deviceId });
    // The next tick, with that job live, asks for nothing more.
    await scheduleInboxSyncs(t.cloud, INBOX);
    expect(await jobsOf(id(account), 'SYNC_INBOX')).toHaveLength(1);
    expect((await claimJob(t.cloud, device))?.job_id).toBe(jobs[0]!['job_id']);
  });

  it('a system SEND_REPLY goes through the policy and counts against its hourly limit, under an injected clock', async () => {
    const { device, account, externalId } = await liveUnattendedListing({ repliesPerHour: 2 });
    const time = clock(at(0.5));
    const report = { account_id: id(account), threads: [thread(externalId, 1), thread(externalId, 2), thread(externalId, 3)] };

    // Three new buyers within the hour: two replies, the third waits. Its message and lead are still stored.
    const first = await ingestInbox(t.cloud, device, report, { now: time.now });
    expect(first).toMatchObject({ new_messages: 3, new_leads: 3 });
    expect(first.reply_jobs).toHaveLength(2);
    expect(await t.cloud.db.query('SELECT * FROM leads WHERE account_id = $1', [id(account)])).toHaveLength(3);
    expect(await jobsOf(id(account), 'SEND_REPLY')).toHaveLength(2);
    expect(await usageOf(id(account), 'SEND_REPLY')).toHaveLength(2);

    // The same report again within the hour: nothing new.
    time.set(at(1.2));
    expect((await ingestInbox(t.cloud, device, report, { now: time.now })).reply_jobs).toEqual([]);
    expect(await jobsOf(id(account), 'SEND_REPLY')).toHaveLength(2);

    // An hour after the first two, the third buyer gets the reply.
    time.set(at(1.51));
    const later = await ingestInbox(t.cloud, device, report, { now: time.now });
    expect(later.reply_jobs).toHaveLength(1);
    const replies = await jobsOf(id(account), 'SEND_REPLY');
    expect(replies.map((j) => j['payload']['external_thread_id']).sort()).toEqual([1, 2, 3].map((n) => `fbt_${externalId}_${n}`));
    expect(await usageOf(id(account), 'SEND_REPLY')).toHaveLength(3);
    const audits = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND data->>'kind' = 'SEND_REPLY' AND data->>'account_id' = $1", [
      id(account),
    ]);
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits)).not.toContain('Is this still available?');
  });

  it("auto_reply is the account's own flag: off on the pilot account, no automatic reply although the policy allows it", async () => {
    const { device, account, externalId } = await liveUnattendedListing({ repliesPerHour: 5 });
    // A testmarket account of the same dealership keeps its own flag on; the pilot account's is turned off.
    const { device: tmDevice } = await pairTestDevice(t, account['dealership_id']);
    const testmarket = await createAccount(t.cloud, t.admin, { deviceId: tmDevice.deviceId, displayName: 'TM Seller', platform: 'testmarket' });
    expect(testmarket['auto_reply']).toBe(true);
    await t.cloud.db.query('UPDATE accounts SET auto_reply = false WHERE account_id = $1', [id(account)]);
    const r = await ingestInbox(t.cloud, device, { account_id: id(account), threads: [thread(externalId, 1)] }, { now: () => at(1) });
    expect(r).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
    expect(await usageOf(id(account), 'SEND_REPLY')).toHaveLength(0);
  });

  it('a pilot account whose policy does not allow SEND_REPLY gets no automatic reply', async () => {
    const { device, account, externalId } = await liveUnattendedListing({ kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 5 }] });
    const r = await ingestInbox(t.cloud, device, { account_id: id(account), threads: [thread(externalId, 1)] }, { now: () => at(1) });
    expect(r).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
    expect(await jobsOf(id(account), 'SEND_REPLY')).toHaveLength(0);
  });
});

describe('an account stop and the unattended switch, with recovery', () => {
  it('a paused account (M10) gets no automatic reply and uses none of the limit; once READY again, the next report gets it', async () => {
    const { device, account, externalId } = await liveUnattendedListing({ repliesPerHour: 1 });
    const report = { account_id: id(account), threads: [thread(externalId, 1)] };
    // A security check or restriction paused the account; the box's next inbox report still arrives.
    await pauseAccount(t.cloud.db, id(account), 'security check (test)');
    const paused = await ingestInbox(t.cloud, device, report, { now: () => at(1) });
    expect(paused).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
    expect(await jobsOf(id(account), 'SEND_REPLY')).toHaveLength(0);
    expect(await usageOf(id(account), 'SEND_REPLY')).toHaveLength(0);
    const used = () =>
      t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND data->>'kind' = 'SEND_REPLY' AND data->>'account_id' = $1", [id(account)]);
    expect(await used()).toHaveLength(0);
    expect(await claimJob(t.cloud, device)).toBeNull();

    // Staff bring the account back. The next report queues the reply then, counted on that report's clock: nothing
    // was waiting from the pause to go out later.
    await setAccountReady(t.cloud, t.admin, id(account));
    const back = await ingestInbox(t.cloud, device, report, { now: () => at(2) });
    expect(back).toMatchObject({ new_messages: 0, new_leads: 0 });
    expect(back.reply_jobs).toHaveLength(1);
    const usage = await usageOf(id(account), 'SEND_REPLY');
    expect(usage).toHaveLength(1);
    expect(new Date(usage[0]!['used_at']).toISOString()).toBe(at(2).toISOString());
    expect(await used()).toHaveLength(1);
    expect((await claimJob(t.cloud, device))?.job_id).toBe(back.reply_jobs[0]);
  });

  it('a scheduled SYNC_INBOX waits at hand-out while the policy is SUPERVISED; a staff sync still runs', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    await scheduleInboxSyncs(t.cloud, INBOX);
    const [scheduled] = await jobsOf(id(account), 'SYNC_INBOX');
    expect(scheduled).toMatchObject({ state: 'QUEUED' });
    // The unattended policy let it through: it has a usage row, which no create or reply limit counts.
    expect(await usageOf(id(account), 'SYNC_INBOX')).toHaveLength(1);

    await setPilotUnattended(t.cloud, t.admin, id(account), { on: false, reason: 'back to supervised (test)' }, BASE);
    expect(await claimJob(t.cloud, device)).toBeNull();
    expect((await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [scheduled!['job_id']]))!['state']).toBe('QUEUED');

    // Staff may still ask for a read by hand: they get a job of their own, not the waiting one, and the box gets it.
    const staff = await requestInboxSync(t.cloud, tenantAdmin, id(account));
    expect(staff.created).toBe(true);
    expect(staff.job['job_id']).not.toBe(scheduled!['job_id']);
    expect((await claimJob(t.cloud, device))?.job_id).toBe(staff.job['job_id']);
  });

  it('a scheduled SYNC_INBOX waits while the cloud runs without the global setting, and goes out when it is back', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    await scheduleInboxSyncs(t.cloud, INBOX);
    const [scheduled] = await jobsOf(id(account), 'SYNC_INBOX');
    t.cloud.config.pilotUnattended = false;
    expect(await claimJob(t.cloud, device)).toBeNull();
    t.cloud.config.pilotUnattended = true;
    expect((await claimJob(t.cloud, device))?.job_id).toBe(scheduled!['job_id']);
  });
});

describe('one account never runs two jobs at once, and an unknown outcome is not sent again', () => {
  it('two due CREATE_LISTING jobs for one account are never CLAIMED or SENDING together', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    await assignedVehicle(account);
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(2);
    const [a, b] = await jobsOf(id(account), 'CREATE_LISTING');

    const first = await claimJob(t.cloud, device);
    expect(first?.job_id).toBe(a!['job_id']);
    expect(await claimJob(t.cloud, device)).toBeNull();
    expect(await busyJobs(id(account))).toBe(1);
    await beginSend(t.cloud, device, first!.job_id, first!.attempt_no);
    expect(await claimJob(t.cloud, device)).toBeNull();
    expect(await busyJobs(id(account))).toBe(1);
    await completeJob(t.cloud, device, first!.job_id, {
      attempt_no: first!.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: `fb_sim_${++counter}`, external_url: 'https://www.facebook.com/marketplace/item/sim' },
    });
    expect((await claimJob(t.cloud, device))?.job_id).toBe(b!['job_id']);
    expect(await busyJobs(id(account))).toBe(1);
  });

  it('an UNKNOWN create stays UNKNOWN and its vehicle waits, but the account goes on with its other vehicles (D88)', async () => {
    const d = await dealership();
    const { device, account } = await unattendedAccount(d);
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    const envelope = await claimJob(t.cloud, device);
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', reason: 'TIMEOUT' });

    const next = await assignedVehicle(account);
    // D88: an UNKNOWN never holds its account. The next vehicle is queued; the UNKNOWN create's own vehicle is not.
    const queued = (await planListings(t.cloud, d, at(1))).queued;
    expect(queued).toHaveLength(1);
    expect(await openPlanOf(next['vehicle_id'])).toMatchObject({ state: 'QUEUED', hold_reasons: [] });
    const jobs = await jobsOf(id(account), 'CREATE_LISTING');
    expect(jobs).toHaveLength(2);
    expect(jobs.find((j) => j['job_id'] === envelope!.job_id)).toMatchObject({ state: 'UNKNOWN', attempt_no: envelope!.attempt_no });
    // The same create is never handed out again; the other vehicle's create is.
    const handed = await claimJob(t.cloud, device);
    expect(handed?.job_id).not.toBe(envelope!.job_id);
    expect(handed?.kind).toBe('CREATE_LISTING');
  });

  it('an account whose only UNKNOWN jobs are SEND_REPLY jobs still gets its next CREATE_LISTING (D88, #369: the live Pilot Dealer case)', async () => {
    const { device, account, dealershipId, externalId } = await liveUnattendedListing({ repliesPerHour: 5 });
    // Two buyers write; both replies go out and the box cannot confirm either: UNKNOWN, as on the live account.
    const inbox = await ingestInbox(t.cloud, device, { account_id: id(account), threads: [thread(externalId, 1), thread(externalId, 2)] }, { now: () => at(0.5) });
    expect(inbox.reply_jobs).toHaveLength(2);
    const sent: string[] = [];
    for (let i = 0; i < 2; i++) {
      const envelope = await claimJob(t.cloud, device);
      expect(envelope?.kind).toBe('SEND_REPLY');
      await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
      await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
      sent.push(envelope!.job_id);
    }
    expect(sent.sort()).toEqual([...inbox.reply_jobs].sort());
    const unknown = await t.cloud.db.query("SELECT job_id, kind FROM jobs WHERE account_id = $1 AND state = 'UNKNOWN' ORDER BY job_id", [id(account)]);
    expect(unknown.map((j) => j['kind'])).toEqual(['SEND_REPLY', 'SEND_REPLY']);

    // Before D88 the planner held every car of this account (ACCOUNT_IN_DOUBT). Now the next car is queued for it.
    const next = await assignedVehicle(account);
    const run = await planListings(t.cloud, dealershipId, at(3));
    expect(run.queued).toHaveLength(1);
    const plan = await openPlanOf(next['vehicle_id']);
    expect(plan).toMatchObject({ state: 'QUEUED', account_id: id(account), hold_reasons: [] });
    const creates = await jobsOf(id(account), 'CREATE_LISTING');
    expect(creates).toHaveLength(2);
    const create = creates.find((j) => j['state'] === 'QUEUED');
    expect(create!['payload']['listing']).toMatchObject({ vehicle_id: next['vehicle_id'] });

    // The replies stay UNKNOWN, untouched; the box gets the create, never a reply again.
    const handed = await claimJob(t.cloud, device);
    expect(handed).toMatchObject({ job_id: create!['job_id'], kind: 'CREATE_LISTING' });
    expect((await jobsOf(id(account), 'SEND_REPLY')).map((j) => j['state'])).toEqual(['UNKNOWN', 'UNKNOWN']);
  });
});

describe('without the policy in effect, the planner and the scheduler queue nothing for Facebook', () => {
  type Case = { name: string; arrange: (fb: { account: Row; device: DevicePrincipal }, dealershipId: string) => Promise<void>; undo?: () => Promise<void> };
  const cases: Case[] = [
    {
      name: 'the global setting absent',
      arrange: async () => {
        t.cloud.config.pilotUnattended = false;
      },
    },
    {
      name: 'the policy SUPERVISED',
      arrange: async (fb) => {
        await setPilotUnattended(t.cloud, t.admin, id(fb.account), { on: false, reason: 'back to supervised (test)' }, BASE);
      },
    },
    {
      name: 'the account not listed',
      arrange: async () => {
        await setFacebookPostingList(t.cloud, [newId('acc')]); // another id on the list: this account's posting is off
      },
    },
    {
      name: 'an account stop',
      arrange: async (fb) => {
        await pauseAccount(t.cloud.db, id(fb.account), 'session problem (test)');
      },
    },
    {
      name: 'a dealership stop',
      arrange: async (_fb, dealershipId) => {
        await pauseDealership(t.cloud, tenantAdmin, dealershipId, 'emergency stop (test)');
      },
    },
    {
      name: 'a platform stop',
      arrange: async () => {
        await pausePlatform(t.cloud, t.admin, 'emergency stop (test)');
      },
      undo: async () => {
        await resumePlatform(t.cloud, t.admin, 'cleanup').catch(() => undefined);
      },
    },
  ];

  for (const c of cases) {
    it(`with ${c.name}`, async () => {
      // Replies allowed by the limits, so only the case itself can keep the automatic reply out.
      const { device, account, dealershipId, externalId } = await liveUnattendedListing({ repliesPerHour: 5 });
      await assignedVehicle(account);
      const creates = (await jobsOf(id(account), 'CREATE_LISTING')).length;
      await c.arrange({ account, device }, dealershipId);
      try {
        const run = await planListings(t.cloud, dealershipId, at(1));
        expect(run.queued).toEqual([]);
        expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(creates);
        await scheduleInboxSyncs(t.cloud, INBOX);
        expect(await jobsOf(id(account), 'SYNC_INBOX')).toHaveLength(0);
        // The box still reports its inbox; the message is stored, no automatic reply is queued and no limit is used.
        const r = await ingestInbox(t.cloud, device, { account_id: id(account), threads: [thread(externalId, 1)] }, { now: () => at(1) });
        expect(r).toMatchObject({ new_messages: 1, reply_jobs: [] });
        expect(await jobsOf(id(account), 'SEND_REPLY')).toHaveLength(0);
        expect(await usageOf(id(account), 'SEND_REPLY')).toHaveLength(0);
      } finally {
        if (c.name === 'a dealership stop') await resumeDealership(t.cloud, tenantAdmin, dealershipId, 'cleanup').catch(() => undefined);
        await c.undo?.();
      }
    });
  }

  it('staff requests on a SUPERVISED pilot account still need the approval of the exact payload', async () => {
    const d = await dealership();
    const { account } = await unattendedAccount(d);
    await setPilotUnattended(t.cloud, t.admin, id(account), { on: false, reason: 'back to supervised (test)' }, BASE);
    const vehicle = await assignedVehicle(account);
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] })).rejects.toMatchObject({
      status: 409,
      code: 'PILOT_APPROVAL_REQUIRED',
    });
  });
});

/*
 * pil-4f (owner 2026-11-20): with META_LISTER_PILOT_AUTO_ASSIGN=enabled (and META_LISTER_PILOT_UNATTENDED=enabled) the
 * planner assigns a vehicle nobody assigned to one eligible UNATTENDED pilot account itself, in the plan's transaction,
 * and queues its create through the same unattended path. SIMULATED: no Facebook. Results are testmarket only.
 */
describe('auto-assignment (pil-4f)', () => {
  /** One more UNATTENDED pilot account, listed next to the ones this test listed already. */
  async function anotherPilot(dealershipId: string, opts: PolicyOpts = {}) {
    const listed = await facebookPostingList(t.cloud);
    const fb = await unattendedAccount(dealershipId, opts);
    await setFacebookPostingList(t.cloud, [...listed, id(fb.account)]);
    return fb;
  }
  const assignmentsOf = (vehicleId: string) =>
    t.cloud.db.query('SELECT * FROM pilot_assignments WHERE vehicle_id = $1 ORDER BY assigned_at, assignment_id', [vehicleId]);
  const autoAudits = (vehicleId: string) =>
    t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'PILOT_ASSIGNED_AUTO' AND data->>'vehicle_id' = $1", [vehicleId]);

  it('assigns an unassigned vehicle to exactly one eligible UNATTENDED account, queues one create through the policy, and audits it', async () => {
    const d = await dealership();
    const first = await anotherPilot(d);
    const second = await anotherPilot(d);
    t.cloud.config.pilotAutoAssign = true;
    const vehicle = await addTestVehicle(t, d);

    const run = await planListings(t.cloud, d, BASE);
    expect(run.queued).toHaveLength(1);
    const assignments = await assignmentsOf(vehicle['vehicle_id']);
    expect(assignments).toHaveLength(1);
    // LEAST_LOADED with nothing listed yet: the oldest account.
    expect(assignments[0]).toMatchObject({ account_id: id(first.account), dealership_id: d, status: 'ACTIVE', allow_duplicate: false, assigned_by: 'listing-planner' });
    const creates = [...(await jobsOf(id(first.account), 'CREATE_LISTING')), ...(await jobsOf(id(second.account), 'CREATE_LISTING'))];
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ account_id: id(first.account), state: 'QUEUED', device_id: first.device.deviceId });
    expect(creates[0]!['payload']['listing']).toMatchObject({ vehicle_id: vehicle['vehicle_id'] });
    expect(await openPlanOf(vehicle['vehicle_id'])).toMatchObject({ state: 'QUEUED', account_id: id(first.account) });
    // Through the unattended path: counted and audited by the policy.
    expect(await usageOf(id(first.account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND target = $1", [creates[0]!['job_id']])).toHaveLength(1);
    const audits = await autoAudits(vehicle['vehicle_id']);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_type: 'system', actor_id: 'listing-planner', target: assignments[0]!['assignment_id'] });
    expect(audits[0]!['data']).toEqual({ account_id: id(first.account), vehicle_id: vehicle['vehicle_id'], strategy: 'LEAST_LOADED' });

    // The next vehicle goes to the account with fewer listings; a run with nothing new assigns and queues nothing.
    const next = await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d, at(0.1))).queued).toHaveLength(1);
    expect((await assignmentsOf(next['vehicle_id'])).map((a) => a['account_id'])).toEqual([id(second.account)]);
    expect((await planListings(t.cloud, d, at(0.2))).queued).toEqual([]);
    expect(await assignmentsOf(vehicle['vehicle_id'])).toHaveLength(1);
    expect(await assignmentsOf(next['vehicle_id'])).toHaveLength(1);
    expect(await jobsOf(id(first.account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await jobsOf(id(second.account), 'CREATE_LISTING')).toHaveLength(1);
  });

  it('switched off (the default) the planner assigns nothing and the unassigned vehicle waits, exactly as before', async () => {
    const d = await dealership();
    const { account } = await anotherPilot(d);
    expect(t.cloud.config.pilotAutoAssign).toBe(false);
    const vehicle = await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d, BASE)).queued).toEqual([]);
    expect(await assignmentsOf(vehicle['vehicle_id'])).toHaveLength(0);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(0);
    expect((await openPlanOf(vehicle['vehicle_id']))['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_PLATFORM_GATED']);
  });

  it('with META_LISTER_PILOT_UNATTENDED disabled nothing is auto-assigned, even with the auto setting on', async () => {
    const d = await dealership();
    const { account } = await anotherPilot(d);
    t.cloud.config.pilotAutoAssign = true;
    t.cloud.config.pilotUnattended = false;
    const vehicle = await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d, BASE)).queued).toEqual([]);
    expect(await assignmentsOf(vehicle['vehicle_id'])).toHaveLength(0);
    expect(await jobsOf(id(account), 'CREATE_LISTING')).toHaveLength(0);
    expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(0);
  });

  const never: { name: string; opts?: PolicyOpts; arrange?: (fb: { account: Row; device: DevicePrincipal }) => Promise<void> }[] = [
    {
      name: 'a SUPERVISED account',
      arrange: async (fb) => {
        await setPilotUnattended(t.cloud, t.admin, id(fb.account), { on: false, reason: 'back to supervised (test)' }, BASE);
      },
    },
    {
      name: 'an account not on the pilot list',
      arrange: async (fb) => {
        await setFacebookPostingFor(t.cloud, id(fb.account), false);
      },
    },
    { name: 'an account whose policy does not allow CREATE_LISTING', opts: { kinds: ['SEND_REPLY'] } },
    { name: 'an account at its daily ramp limit', opts: { ramp: [{ CREATE_LISTING: 0 }] } },
    { name: 'an account outside its active hours', opts: { activeHours: '13:00-14:00' } },
    // D88: 'an account with an unknown outcome (in doubt)' is no longer here; an UNKNOWN holds only its own item.
    {
      name: 'a paused account (M10)',
      arrange: async (fb) => {
        await pauseAccount(t.cloud.db, id(fb.account), 'session problem (test)');
      },
    },
  ];
  for (const c of never) {
    it(`never assigns to ${c.name}; the vehicle waits and nothing of it stays behind`, async () => {
      const d = await dealership();
      const fb = await anotherPilot(d, c.opts);
      await c.arrange?.(fb);
      t.cloud.config.pilotAutoAssign = true;
      const creates = (await jobsOf(id(fb.account), 'CREATE_LISTING')).length;
      const usage = (await usageOf(id(fb.account), 'CREATE_LISTING')).length;
      const vehicle = await addTestVehicle(t, d);
      expect((await planListings(t.cloud, d, at(1))).queued).toEqual([]);
      expect(await assignmentsOf(vehicle['vehicle_id'])).toHaveLength(0);
      expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(0);
      expect(await jobsOf(id(fb.account), 'CREATE_LISTING')).toHaveLength(creates);
      expect(await usageOf(id(fb.account), 'CREATE_LISTING')).toHaveLength(usage);
      expect(await t.cloud.db.query('SELECT * FROM listings WHERE vehicle_id = $1', [vehicle['vehicle_id']])).toHaveLength(0);
      expect(await openPlanOf(vehicle['vehicle_id'])).toMatchObject({ state: 'HELD', account_id: null, listing_id: null });
    });
  }

  it('an account its policy refuses (its daily limit) passes the vehicle to the next eligible account by the same strategy', async () => {
    const d = await dealership();
    const full = await anotherPilot(d, { ramp: [{ CREATE_LISTING: 0 }] });
    const open = await anotherPilot(d);
    t.cloud.config.pilotAutoAssign = true;
    const vehicle = await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    expect((await assignmentsOf(vehicle['vehicle_id'])).map((a) => a['account_id'])).toEqual([id(open.account)]);
    expect(await jobsOf(id(full.account), 'CREATE_LISTING')).toHaveLength(0);
    expect(await usageOf(id(full.account), 'CREATE_LISTING')).toHaveLength(0);
    expect(await jobsOf(id(open.account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(1);
  });

  it('a vehicle assigned by hand stays with that account, also while that account cannot take it', async () => {
    const d = await dealership();
    const other = await anotherPilot(d);
    const chosen = await anotherPilot(d, { ramp: [{ CREATE_LISTING: 1 }] });
    t.cloud.config.pilotAutoAssign = true;
    // `other` is older, so LEAST_LOADED would pick it; the hand assignment wins.
    const vehicle = await assignedVehicle(chosen.account);
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    expect(await jobsOf(id(chosen.account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await jobsOf(id(other.account), 'CREATE_LISTING')).toHaveLength(0);
    expect((await assignmentsOf(vehicle['vehicle_id'])).map((a) => [a['account_id'], a['assigned_by']])).toEqual([[id(chosen.account), tenantAdmin.userId]]);
    expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(0);

    // A second hand-assigned vehicle on the now full account waits for it and is not moved to `other`.
    const waiting = await assignedVehicle(chosen.account);
    expect((await planListings(t.cloud, d, at(0.1))).queued).toEqual([]);
    expect((await assignmentsOf(waiting['vehicle_id'])).map((a) => a['account_id'])).toEqual([id(chosen.account)]);
    expect(await jobsOf(id(other.account), 'CREATE_LISTING')).toHaveLength(0);
    expect(await autoAudits(waiting['vehicle_id'])).toHaveLength(0);
    expect((await openPlanOf(waiting['vehicle_id']))['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_PLATFORM_GATED', 'ACCOUNT_AT_DAILY_LIMIT']);
  });

  it('an assignment staff ended is history: auto may assign the vehicle again', async () => {
    const d = await dealership();
    const fb = await anotherPilot(d);
    const vehicle = await addTestVehicle(t, d);
    const hand = await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(fb.account), vehicleId: vehicle['vehicle_id'] });
    await endPilotAssignment(t.cloud, tenantAdmin, { assignmentId: hand.assignment.assignment_id });
    t.cloud.config.pilotAutoAssign = true;
    expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
    expect((await assignmentsOf(vehicle['vehicle_id'])).map((r) => [r['status'], r['assigned_by']])).toEqual([
      ['ENDED', tenantAdmin.userId],
      ['ACTIVE', 'listing-planner'],
    ]);
  });

  it('two planner ticks racing for one dealership make one assignment and one create', async () => {
    const d = await dealership();
    const first = await anotherPilot(d);
    const second = await anotherPilot(d);
    t.cloud.config.pilotAutoAssign = true;
    const vehicle = await addTestVehicle(t, d);
    const runs = await Promise.all([planListings(t.cloud, d, BASE), planListings(t.cloud, d, BASE)]);
    expect(runs.flatMap((r) => r.queued)).toHaveLength(1);
    const rows = await assignmentsOf(vehicle['vehicle_id']);
    expect(rows).toHaveLength(1);
    expect(rows[0]!['status']).toBe('ACTIVE');
    expect((await jobsOf(id(first.account), 'CREATE_LISTING')).length + (await jobsOf(id(second.account), 'CREATE_LISTING')).length).toBe(1);
    expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(1);
  });

  it('a tick that loses the race to an assignment made after it looked creates nothing; the next tick uses the winner', async () => {
    const d = await dealership();
    const first = await anotherPilot(d);
    const second = await anotherPilot(d);
    t.cloud.config.pilotAutoAssign = true;
    const vehicle = await addTestVehicle(t, d);
    // Another assignment of the vehicle (to `second`) lands after this tick read the facts and chose `first`, just
    // before its savepoint opens: the unique indexes on pilot_assignments turn each insert of this tick away.
    let raced = false;
    const racing = (tx: Db): Db => {
      const before = async (sql: string) => {
        if (raced || !sql.startsWith('SAVEPOINT')) return;
        raced = true;
        await tx.query(
          `INSERT INTO pilot_assignments (assignment_id, tenant_id, dealership_id, vehicle_id, account_id, status, allow_duplicate, assigned_by)
           VALUES ($1, $2, $3, $4, $5, 'ACTIVE', false, $6)`,
          [newId('pas'), t.tenantId, d, vehicle['vehicle_id'], id(second.account), tenantAdmin.userId],
        );
      };
      const wrapped: Db = {
        kind: tx.kind,
        query: async (sql, params) => (await before(sql), tx.query(sql, params)),
        one: async (sql, params) => (await before(sql), tx.one(sql, params)),
        exec: (sql) => tx.exec(sql),
        tx: (fn) => fn(wrapped),
        close: () => tx.close(),
      };
      return wrapped;
    };
    const dealershipRow = (await t.cloud.db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [d]))!;
    const system = await withSystemPilot(t.cloud, listingPlannerPrincipal(t.tenantId, d), () => BASE);
    const outcome = await t.cloud.db.tx((tx) => planVehicle(racing(tx), system, dealershipRow, vehicle['vehicle_id'], BASE));
    expect(raced).toBe(true);
    expect(outcome.queued).toEqual([]);
    expect((await assignmentsOf(vehicle['vehicle_id'])).map((a) => [a['account_id'], a['assigned_by']])).toEqual([[id(second.account), tenantAdmin.userId]]);
    expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(0);
    expect(await jobsOf(id(first.account), 'CREATE_LISTING')).toHaveLength(0);
    expect(await usageOf(id(first.account), 'CREATE_LISTING')).toHaveLength(0);
    // The next tick finds the winner's assignment and goes with it.
    expect((await planListings(t.cloud, d, at(0.1))).queued).toHaveLength(1);
    expect(await jobsOf(id(second.account), 'CREATE_LISTING')).toHaveLength(1);
    expect(await jobsOf(id(first.account), 'CREATE_LISTING')).toHaveLength(0);
    expect(await autoAudits(vehicle['vehicle_id'])).toHaveLength(0);
  });
});
