import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { claimJob, completeJob } from '../src/cloud/services/jobs.js';
import { planDealershipNow, planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended, unattendedRefusal, type PolicyLimits } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * #452 audit finding E1 (fixed under #454): the unattended admission counted pilot_usage only up to the caller's clock
 * (`used_at <= now`), and used_at is the admitting caller's clock. A planner pass fixes `now` when it starts and takes
 * minutes; a staff "Plan now" or an approval in the middle admits a create stamped later. The pass then missed it in the
 * day's number, the hourly cap and both gaps, so a ramp day of one could post two. A row from the caller's future is
 * real usage: every limit counts it.
 *
 * SIMULATED: accounts and jobs are rows in the test database; nothing talks to Facebook. Clocks are injected.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@usage-clock.test', role: 'tenant_admin', password: 'owner-pass-clock' }));
});

afterAll(async () => {
  await t?.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});

/** Day 1 of the ramp in America/Chicago: 2026-11-18 10:00 local. The pass's clock; the later caller's is a minute on. */
const T = new Date('2026-11-18T16:00:00Z');
const LATER = new Date(T.getTime() + 60_000);
const id = (row: Row) => row['account_id'] as string;

async function setup(limits: PolicyLimits): Promise<{ d: string; device: DevicePrincipal; account: Row }> {
  const d = (await createDealership(t.cloud, t.tenantId, `Usage Clock Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Clock Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `usage.clock.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_hours: '00:00-24:00', ...limits });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: '#454 E1 (SIMULATED)' }, T);
  return { d, device, account };
}

async function assignedVehicle(account: Row): Promise<string> {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  return vehicle['vehicle_id'] as string;
}

const createJobsOf = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'CREATE_LISTING' ORDER BY created_at, job_id", [accountId]);
const heldReasonsOf = async (vehicleId: string) =>
  (await t.cloud.db.one("SELECT hold_reasons FROM listing_plans WHERE vehicle_id = $1 AND intent = 'CREATE' AND state = 'HELD'", [vehicleId]))?.['hold_reasons'];

describe('E1: usage stamped after the caller\'s clock counts', () => {
  it('a staff Plan now in the middle of a pass: the pass, on its earlier clock, does not post a second car on a ramp day of one', async () => {
    const { d, account } = await setup({ allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }] });
    const first = await assignedVehicle(account);
    // Staff press Plan now a minute into the loop's pass: the first car is admitted, stamped LATER.
    expect((await planDealershipNow(t.cloud, tenantAdmin, d, LATER)).queued).toHaveLength(1);
    expect((await createJobsOf(id(account)))[0]!['payload'].listing.vehicle_id).toBe(first);
    // The pass goes on to the next car with the clock it started with.
    const second = await assignedVehicle(account);
    expect((await planListings(t.cloud, d, T)).queued).toEqual([]);
    expect(await heldReasonsOf(second)).toContain('ACCOUNT_AT_DAILY_LIMIT');
    expect(await createJobsOf(id(account))).toHaveLength(1);
  });

  it('the hourly cap', async () => {
    const { d, account } = await setup({ allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 5 }], creates_per_hour: 1, create_gap_minutes: [] });
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, LATER)).queued).toHaveLength(1);
    expect(await unattendedRefusal(t.cloud.db, account, 'CREATE_LISTING', T)).toBe('PILOT_HOURLY_LIMIT');
  });

  it('the minimum gap between new listings', async () => {
    const { d, account } = await setup({ allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 5 }], creates_per_hour: null, create_gap_minutes: [30] });
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, LATER)).queued).toHaveLength(1);
    expect(await unattendedRefusal(t.cloud.db, account, 'CREATE_LISTING', T)).toBe('PILOT_MIN_GAP');
  });

  it('the ten minutes after a create the box stopped before sending', async () => {
    const { d, device, account } = await setup({ allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 5 }], creates_per_hour: null, create_gap_minutes: [] });
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, LATER)).queued).toHaveLength(1);
    const envelope = (await claimJob(t.cloud, device))!;
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { code: 'STORE_PHOTO_PICKER_ON' } });
    expect(await unattendedRefusal(t.cloud.db, account, 'CREATE_LISTING', T)).toBe('PILOT_MIN_GAP');
  });

  it('the shared gap between Phase 1 saves and joins', async () => {
    const { d, account } = await setup({ allowed_kinds: ['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP'], daily_ramp: [{ CREATE_LISTING: 5, SAVE_LISTING: 5, JOIN_GROUP: 5 }], creates_per_hour: null, create_gap_minutes: [] });
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, T)).queued).toHaveLength(1);
    // pilot_usage rows need a real job: the create's row stands in for a save admitted by a later caller.
    await t.cloud.db.query("UPDATE pilot_usage SET kind = 'SAVE_LISTING', used_at = $2::timestamptz WHERE account_id = $1", [id(account), LATER.toISOString()]);
    expect(await unattendedRefusal(t.cloud.db, account, 'JOIN_GROUP', T)).toBe('PILOT_MIN_GAP');
  });

  it('usage on the caller\'s next local day is not today\'s', async () => {
    // 23:59 in Chicago for the caller; a create stamped two minutes on is tomorrow's and leaves today's one free.
    const { d, account } = await setup({ allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }], creates_per_hour: null, create_gap_minutes: [] });
    await assignedVehicle(account);
    expect((await planListings(t.cloud, d, T)).queued).toHaveLength(1);
    const lateEvening = new Date('2026-11-19T05:59:00Z');
    await t.cloud.db.query('UPDATE pilot_usage SET used_at = $2::timestamptz WHERE account_id = $1', [id(account), new Date(lateEvening.getTime() + 2 * 60_000).toISOString()]);
    expect(await unattendedRefusal(t.cloud.db, account, 'CREATE_LISTING', lateEvening)).toBeNull();
  });
});
