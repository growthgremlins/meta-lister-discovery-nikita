import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { setAccountCities } from '../src/cloud/services/account-locations.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { setStoreReady } from '../src/cloud/services/store-ready.js';
import { addFacebookGroup, listFacebookGroups } from '../src/cloud/services/facebook-groups.js';
import {
  beginSend,
  claimJob,
  completeJob,
  listingPlannerPrincipal,
  requestOperation,
  requestReconcile,
  systemRequestJoinGroup,
  systemRequestListingCreate,
  systemRequestSaveListing,
  type SystemPrincipal,
} from '../src/cloud/services/jobs.js';
import { planAllDealerships } from '../src/cloud/services/listing-planner/loop.js';
import { planPhase1, type Phase1Run } from '../src/cloud/services/listing-planner/phase1.js';
import { consumePilotApproval } from '../src/cloud/services/pilot-gate.js';
import {
  assignPilotVehicle,
  getPilotPolicy,
  PHASE1_GAP_MINUTES,
  POLICY_KINDS,
  rampLimit,
  setPilotPolicy,
  setPilotUnattended,
  startWarmUp,
  systemPilot,
  WARM_UP_DEFAULT_KINDS,
  WARM_UP_DEFAULT_RAMP,
  WARM_UP_SKIP_KINDS,
  WARM_UP_SKIP_RAMP,
  warmUpPhase,
  WARM_UP_DEFAULT_GAPS,
  WARM_UP_SKIP_GAPS,
} from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import {
  ENVELOPE_VERSION,
  JOB_KINDS,
  JOIN_GROUP_STATES,
  PHASE1_CAPABILITY,
  PHASE1_KINDS,
  PROTOCOL_VERSION,
  SIDE_EFFECT_KINDS,
} from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingFor, setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * D49 Phase 1 (task pil-phase1-saves-groups-cloud): SAVE_LISTING and JOIN_GROUP, their capability gate, admission and
 * the Phase 1 pass of the listing planner. SIMULATED: every Facebook account and group is a row in the test database,
 * every "worker" is a direct call to claimJob/completeJob; nothing talks to Facebook, the G10 or cloudhost. The limits
 * are tested under an injected clock. Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@phase1.test', role: 'tenant_admin', password: 'owner-pass-SECRET-1' }));
});

afterAll(async () => {
  await t.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
  t.cloud.config.pilotAutoAssign = false;
});

/**
 * The D49 default ramp as saved before D90 (Phase 1: 2 saves and 3 group joins a day). Since D90 the default joins no
 * group, so the tests of the join path save this ramp the way the Posting page would.
 */
const D49_RAMP: Record<string, number>[] = WARM_UP_DEFAULT_RAMP.map((d, i) => (i < 2 ? { ...d, JOIN_GROUP: 3 } : { ...d }) as Record<string, number>);

/** Day 1 of a ramp in America/Chicago (UTC-6 in November): 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (minutesFromBase: number) => new Date(BASE.getTime() + minutesFromBase * 60_000);
const DAY = 1440;
const id = (row: Row) => row['account_id'] as string;
const refused = (status: number, code: string) => expect.objectContaining({ status, code });
const ALL_KINDS = ['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP'];

const freshDealership = async () => String((await createDealership(t.cloud, t.tenantId, `Phase1 Dealer ${++counter}`))['dealership_id']);

const heartbeat = (device: DevicePrincipal, capabilities?: string[]) =>
  recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [], ...(capabilities ? { capabilities } : {}) });

interface Phase1Fixture {
  device: DevicePrincipal;
  account: Row;
  dealershipId: string;
}

/**
 * A READY Facebook account on its own online box, posting on, the global unattended setting on and its policy
 * UNATTENDED (activated at `activatedAt`) with the given limits. The box reports the Phase 1 capability unless told not to.
 */
async function phase1Account(
  opts: {
    dealershipId?: string;
    capable?: boolean;
    city?: boolean;
    ramp?: Record<string, number>[];
    kinds?: string[];
    limits?: Record<string, unknown>;
    activatedAt?: Date;
  } = {},
): Promise<Phase1Fixture> {
  const dealershipId = opts.dealershipId ?? (await freshDealership());
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Phase1 Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `phase1.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await heartbeat(device, opts.capable === false ? undefined : [PHASE1_CAPABILITY]);
  if (opts.city !== false) await setAccountCities(t.cloud, tenantAdmin, id(account), { cities: [{ label: 'Inactive Town', active: false }, { label: 'Austin, TX' }] });
  await setFacebookPostingFor(t.cloud, id(account), true);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(account), {
    allowed_kinds: opts.kinds ?? ALL_KINDS,
    daily_ramp: opts.ramp ?? D49_RAMP,
    active_hours: '00:00-24:00',
    ...(opts.limits ?? {}),
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'D49 Phase 1 test (SIMULATED)' }, opts.activatedAt ?? BASE);
  return { device, account, dealershipId };
}

const planner = async (account: Row, now: Date): Promise<SystemPrincipal> => ({
  ...listingPlannerPrincipal(account['tenant_id'], account['dealership_id']),
  pilot: await systemPilot(t.cloud, () => now),
});

const save = async (account: Row, n: number, now: Date) => {
  const system = await planner(account, now);
  return t.cloud.db.tx((tx) => systemRequestSaveListing(tx, system, { accountId: id(account), n }));
};

const join = async (account: Row, groupId: string, now: Date) => {
  const system = await planner(account, now);
  return t.cloud.db.tx((tx) => systemRequestJoinGroup(tx, system, { accountId: id(account), groupId }));
};

const addGroup = async (dealershipId: string, slug: string) =>
  (await addFacebookGroup(t.cloud, tenantAdmin, dealershipId, { url: `https://www.facebook.com/groups/${slug}` })).group_id;

const jobsOf = async (account: Row) => (await t.cloud.db.query('SELECT * FROM jobs WHERE account_id = $1 ORDER BY created_at, job_id', [id(account)])) as Row[];

/** Claims and settles VERIFIED every job the box gets now; JOIN_GROUP results come from `states` (JOINED by default). */
async function settle(device: DevicePrincipal, states: Record<string, string> = {}) {
  for (;;) {
    const envelope = await claimJob(t.cloud, device);
    if (!envelope) return;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    const payload = envelope.payload as { group_id?: string };
    const result = envelope.kind === 'SAVE_LISTING' ? { saved_listing_id: String(1_000_000 + ++counter) } : { join_state: states[payload.group_id!] ?? 'JOINED' };
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result });
  }
}

/** Runs the Phase 1 pass every 31 minutes from `startMinute`, `passes` times, settling the box after each pass. */
async function passes(f: Phase1Fixture, startMinute: number, count: number, states: Record<string, string> = {}): Promise<Phase1Run[]> {
  const runs: Phase1Run[] = [];
  for (let i = 0; i < count; i++) {
    runs.push(await planPhase1(t.cloud, f.dealershipId, at(startMinute + i * 31)));
    await settle(f.device, states);
  }
  return runs;
}

const queuedKinds = (runs: Phase1Run[], account: Row) =>
  runs.flatMap((r) => r.queued.filter((q) => q.account_id === id(account)).map((q) => q.kind));
const count = (kinds: string[], kind: string) => kinds.filter((k) => k === kind).length;

describe('the job kinds and the envelope', () => {
  it('adds SAVE_LISTING and JOIN_GROUP as side-effect kinds without a version bump', () => {
    expect(JOB_KINDS).toEqual(expect.arrayContaining(['SAVE_LISTING', 'JOIN_GROUP']));
    expect(PHASE1_KINDS).toEqual(['SAVE_LISTING', 'JOIN_GROUP']);
    expect(SIDE_EFFECT_KINDS.has('SAVE_LISTING')).toBe(true);
    expect(SIDE_EFFECT_KINDS.has('JOIN_GROUP')).toBe(true);
    expect(JOIN_GROUP_STATES).toEqual(['JOINED', 'REQUESTED', 'NEEDS_PERSON', 'NOT_AVAILABLE']);
    expect(ENVELOPE_VERSION).toBe(1);
    expect(PROTOCOL_VERSION).toBe(1);
    expect(POLICY_KINDS).toEqual(expect.arrayContaining(['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP']));
  });

  it('hands a capable box the SAVE_LISTING envelope: city, category vehicles, facebook_posting, a durable side-effect job', async () => {
    const f = await phase1Account();
    const { job, created } = await save(f.account, 1, BASE);
    expect(created).toBe(true);
    expect(job).toMatchObject({ kind: 'SAVE_LISTING', has_side_effect: true, state: 'QUEUED' });
    const envelope = await claimJob(t.cloud, f.device);
    expect(envelope).toMatchObject({
      envelope_version: 1,
      kind: 'SAVE_LISTING',
      job_id: job['job_id'],
      facebook_posting: true,
      payload: { account: { account_id: id(f.account), platform: 'facebook_marketplace' }, location: 'Austin, TX', category: 'vehicles' },
    });
    // A side-effect kind: nothing may happen before begin-send.
    await expect(completeJob(t.cloud, f.device, job['job_id'], { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: { saved_listing_id: '42' } })).rejects.toEqual(
      expect.objectContaining({ status: 409 }),
    );
  });

  it('JOIN_GROUP carries the group id and its canonical url', async () => {
    const f = await phase1Account();
    const groupId = await addGroup(f.dealershipId, 'austin.trucks/');
    const { job } = await join(f.account, groupId, BASE);
    expect(job).toMatchObject({ kind: 'JOIN_GROUP', has_side_effect: true });
    const envelope = await claimJob(t.cloud, f.device);
    expect(envelope).toMatchObject({ kind: 'JOIN_GROUP', facebook_posting: true, payload: { group_id: groupId, group_url: 'https://www.facebook.com/groups/austin.trucks' } });
  });

  it('only Facebook accounts get these kinds, never testmarket', async () => {
    const dealershipId = await freshDealership();
    const { device } = await pairTestDevice(t, dealershipId);
    await heartbeat(device, [PHASE1_CAPABILITY]);
    const tm = await addTestAccount(t, device);
    const groupId = await addGroup(dealershipId, 'tm.group');
    const system = { ...listingPlannerPrincipal(t.tenantId, dealershipId), pilot: await systemPilot(t.cloud, () => BASE) };
    await expect(t.cloud.db.tx((tx) => systemRequestSaveListing(tx, system, { accountId: id(tm), n: 1 }))).rejects.toEqual(refused(409, 'NOT_A_FACEBOOK_ACCOUNT'));
    await expect(t.cloud.db.tx((tx) => systemRequestJoinGroup(tx, system, { accountId: id(tm), groupId }))).rejects.toEqual(refused(409, 'NOT_A_FACEBOOK_ACCOUNT'));
    expect(await jobsOf(tm)).toEqual([]);
  });

  it('pilot-gate: the posting switch must be on, and staff have no path to these kinds', async () => {
    const f = await phase1Account();
    const attempt = (requestNow?: Date) =>
      t.cloud.db.tx(async (tx) => {
        const result = await requestOperation(tx, {
          tenantId: f.account['tenant_id'],
          dealershipId: f.dealershipId,
          accountId: id(f.account),
          deviceId: f.device.deviceId,
          kind: 'SAVE_LISTING',
          operationKey: `gate-test:${++counter}`,
          targetKey: `gate-test:${counter}`,
          payload: { n: counter },
        });
        await consumePilotApproval(tx, f.account, result, requestNow ? { requester: 'system', assignmentsRequired: true, now: () => requestNow } : undefined);
        return result;
      });
    await expect(attempt()).rejects.toEqual(refused(409, 'PILOT_APPROVAL_REQUIRED'));
    await setFacebookPostingFor(t.cloud, id(f.account), false);
    await expect(attempt(BASE)).rejects.toEqual(refused(409, 'PLATFORM_NOT_OPEN'));
    await setFacebookPostingFor(t.cloud, id(f.account), true);
    expect((await attempt(BASE)).created).toBe(true);
    expect(await t.cloud.db.query('SELECT kind FROM pilot_usage WHERE account_id = $1', [id(f.account)])).toEqual([{ kind: 'SAVE_LISTING' }]);
  });
});

describe('the capability gate', () => {
  it('queues and hands out Phase 1 work only to a box whose heartbeat reports phase1_v1', async () => {
    const f = await phase1Account({ capable: false });
    const groupId = await addGroup(f.dealershipId, 'cap.group');
    const run = await planPhase1(t.cloud, f.dealershipId, BASE);
    expect(run.queued).toEqual([]);
    expect(run.held).toContainEqual({ account_id: id(f.account), reason: 'BOX_NOT_CAPABLE' });
    await expect(save(f.account, 1, BASE)).rejects.toEqual(refused(409, 'BOX_NOT_CAPABLE'));
    await expect(join(f.account, groupId, BASE)).rejects.toEqual(refused(409, 'BOX_NOT_CAPABLE'));

    await heartbeat(f.device, ['live_view_v1', PHASE1_CAPABILITY]);
    const { job } = await save(f.account, 1, BASE);
    // The box is replaced by an old worker (the G10's ade1552 reports no capability): nothing is handed out.
    await heartbeat(f.device, ['live_view_v1']);
    expect(await claimJob(t.cloud, f.device)).toBeNull();
    await heartbeat(f.device);
    expect(await claimJob(t.cloud, f.device)).toBeNull();
    await heartbeat(f.device, [PHASE1_CAPABILITY]);
    expect((await claimJob(t.cloud, f.device))?.job_id).toBe(job['job_id']);
  });

  it('an old box still gets its other work', async () => {
    const f = await phase1Account({ capable: false, kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 1 }] });
    const vehicle = await addTestVehicle(t, f.dealershipId);
    await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(f.account), vehicleId: vehicle['vehicle_id'] });
    const system = await planner(f.account, BASE);
    const { job } = await t.cloud.db.tx((tx) => systemRequestListingCreate(tx, system, { accountId: id(f.account), vehicleId: vehicle['vehicle_id'] }));
    expect((await claimJob(t.cloud, f.device))?.job_id).toBe(job['job_id']);
  });
});

describe('the admission', () => {
  it('counts each kind against its own day limit', async () => {
    const f = await phase1Account({ ramp: [{ SAVE_LISTING: 2, JOIN_GROUP: 1 }] });
    const g1 = await addGroup(f.dealershipId, 'limit.one');
    const g2 = await addGroup(f.dealershipId, 'limit.two');
    expect((await save(f.account, 1, at(0))).created).toBe(true);
    expect((await save(f.account, 2, at(30))).created).toBe(true);
    await expect(save(f.account, 3, at(60))).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    expect((await join(f.account, g1, at(90))).created).toBe(true);
    await expect(join(f.account, g2, at(120))).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    // The next local day the limits start again (the last ramp entry holds).
    expect((await save(f.account, 1, at(DAY))).created).toBe(true);
    const used = await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND data->>'account_id' = $1 ORDER BY at, audit_id", [id(f.account)]);
    expect(used.map((r) => [r['data'].kind, r['data'].used_today, r['data'].daily_limit])).toEqual([
      ['SAVE_LISTING', 1, 2],
      ['SAVE_LISTING', 2, 2],
      ['JOIN_GROUP', 1, 1],
      ['SAVE_LISTING', 1, 2],
    ]);
  });

  it('keeps Phase 1 work inside the posting windows', async () => {
    const f = await phase1Account({ limits: { active_hours: undefined, active_windows: ['07:00-10:00', '12:00-13:00', '17:00-19:00'] } });
    await expect(save(f.account, 1, at(0))).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS')); // 10:00 local
    expect((await save(f.account, 1, at(-60))).created).toBe(true); // 09:00 local
    expect((await save(f.account, 2, at(120))).created).toBe(true); // 12:00 local
  });

  it(`keeps at least ${30} minutes between any two Phase 1 actions of the account, saves and joins together`, async () => {
    expect(PHASE1_GAP_MINUTES).toBe(30);
    const f = await phase1Account();
    const g1 = await addGroup(f.dealershipId, 'gap.one');
    expect((await save(f.account, 1, at(0))).created).toBe(true);
    await expect(join(f.account, g1, at(29))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    await expect(save(f.account, 2, at(29))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    expect((await join(f.account, g1, at(30))).created).toBe(true);
    await expect(save(f.account, 2, at(45))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    expect((await save(f.account, 2, at(60))).created).toBe(true);
  });

  it('the hourly cap counts new listings only, and a create does not wait for the Phase 1 gap', async () => {
    const f = await phase1Account({ ramp: [{ CREATE_LISTING: 5, SAVE_LISTING: 5, JOIN_GROUP: 5 }], limits: { creates_per_hour: 1, create_gap_minutes: [] } });
    const g1 = await addGroup(f.dealershipId, 'cap.one');
    const v1 = await addTestVehicle(t, f.dealershipId);
    const v2 = await addTestVehicle(t, f.dealershipId);
    for (const v of [v1, v2]) await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(f.account), vehicleId: v['vehicle_id'] });
    const create = async (vehicle: Row, now: Date) => {
      const system = await planner(f.account, now);
      return t.cloud.db.tx((tx) => systemRequestListingCreate(tx, system, { accountId: id(f.account), vehicleId: vehicle['vehicle_id'] }));
    };
    expect((await save(f.account, 1, at(0))).created).toBe(true);
    expect((await save(f.account, 2, at(30))).created).toBe(true);
    expect((await create(v1, at(31))).created).toBe(true);
    await expect(create(v2, at(45))).rejects.toEqual(refused(409, 'PILOT_HOURLY_LIMIT'));
    expect((await join(f.account, g1, at(60))).created).toBe(true);
    expect((await save(f.account, 3, at(90))).created).toBe(true);
    expect((await create(v2, at(92))).created).toBe(true);
  });

  it('refuses a kind the policy does not allow', async () => {
    const f = await phase1Account({ kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 1, SAVE_LISTING: 2 }] });
    await expect(save(f.account, 1, BASE)).rejects.toEqual(refused(409, 'PILOT_KIND_NOT_ALLOWED'));
  });
});

describe('the policy defaults', () => {
  it('D49, narrowed by D90: Phase 1 days have 2 saves, no joins and no creates; every later day has none of either', () => {
    // D90 leaves JOIN_GROUP an allowed kind (the owner left that open); its limit is 0 on every day.
    expect(WARM_UP_DEFAULT_KINDS).toEqual(['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP']);
    expect(WARM_UP_DEFAULT_RAMP).toHaveLength(27);
    expect(WARM_UP_DEFAULT_RAMP.slice(0, 2)).toEqual([
      { CREATE_LISTING: 0, SAVE_LISTING: 2, JOIN_GROUP: 0 },
      { CREATE_LISTING: 0, SAVE_LISTING: 2, JOIN_GROUP: 0 },
    ]);
    for (let day = 3; day <= 60; day++) {
      expect(rampLimit(WARM_UP_DEFAULT_RAMP, day, 'SAVE_LISTING'), `day ${day}`).toBe(0);
      expect(rampLimit(WARM_UP_DEFAULT_RAMP, day, 'JOIN_GROUP'), `day ${day}`).toBe(0);
    }
    expect([3, 8, 15, 27].map((d) => rampLimit(WARM_UP_DEFAULT_RAMP, d, 'CREATE_LISTING'))).toEqual([1, 2, 3, 15]);
  });

  it('the skip-Phase-1 variant has no saves or joins and allows new listings only', () => {
    expect(WARM_UP_SKIP_KINDS).toEqual(['CREATE_LISTING']);
    expect(WARM_UP_SKIP_RAMP).toEqual(WARM_UP_DEFAULT_RAMP.slice(2));
    for (const day of WARM_UP_SKIP_RAMP) {
      expect(day.SAVE_LISTING ?? 0).toBe(0);
      expect(day.JOIN_GROUP ?? 0).toBe(0);
    }
  });

  it('warmUpPhase still names the phase of a policy saved with the D48 new-listings-only ramp', () => {
    const legacy = WARM_UP_DEFAULT_RAMP.map((d) => ({ CREATE_LISTING: d.CREATE_LISTING ?? 0 }));
    const policy = { daily_ramp: legacy, create_gap_minutes: [...WARM_UP_DEFAULT_GAPS], activated_at: BASE.toISOString(), time_zone: 'America/Chicago' };
    expect(warmUpPhase(policy, at(0))).toMatchObject({ phase: 1, day_in_phase: 1 });
    expect(warmUpPhase({ ...policy, daily_ramp: legacy.slice(2), create_gap_minutes: [...WARM_UP_SKIP_GAPS] }, at(0))).toMatchObject({ phase: 2, day_in_phase: 1 });
    expect(warmUpPhase({ ...policy, daily_ramp: [...WARM_UP_DEFAULT_RAMP] }, at(2 * DAY))).toMatchObject({ phase: 2, day_in_phase: 1 });
    // A warm-up started before D90 keeps its phase names: the D49 ramp with 3 joins a day is still the default.
    expect(warmUpPhase({ ...policy, daily_ramp: D49_RAMP }, at(0))).toMatchObject({ phase: 1, day_in_phase: 1 });
    expect(warmUpPhase({ ...policy, daily_ramp: D49_RAMP }, at(2 * DAY))).toMatchObject({ phase: 2, day_in_phase: 1 });
  });

  it('adding a Phase 1 kind or raising its limit widens an UNATTENDED policy (back to supervised)', async () => {
    const f = await phase1Account({ kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 1 }] });
    const widened = await setPilotPolicy(t.cloud, tenantAdmin, id(f.account), { daily_ramp: [{ CREATE_LISTING: 1, SAVE_LISTING: 1 }] });
    expect(widened.mode).toBe('SUPERVISED');
    const g = await phase1Account({ ramp: [{ SAVE_LISTING: 1 }] });
    const narrowed = await setPilotPolicy(t.cloud, tenantAdmin, id(g.account), { daily_ramp: [{ SAVE_LISTING: 0 }] });
    expect(narrowed.mode).toBe('UNATTENDED');
    const joined = await setPilotPolicy(t.cloud, tenantAdmin, id(g.account), { daily_ramp: [{ SAVE_LISTING: 0, JOIN_GROUP: 1 }] });
    expect(joined.mode).toBe('SUPERVISED');
    expect((await getPilotPolicy(t.cloud, tenantAdmin, id(g.account))).daily_ramp).toEqual([{ SAVE_LISTING: 0, JOIN_GROUP: 1 }]);
  });
});

describe('the Phase 1 pass', () => {
  /** A ready Facebook account on a box that checked in, with a city, a group and a car in stock: Start warm-up may run. */
  async function readyForWarmUp(): Promise<Phase1Fixture> {
    const dealershipId = await freshDealership();
    const { device } = await pairTestDevice(t, dealershipId);
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'D90 Seller',
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: `d90.seller.${++counter}`,
    });
    const account = await setAccountReady(t.cloud, t.admin, created.account_id);
    await setAccountCities(t.cloud, tenantAdmin, id(account), { cities: [{ label: 'Austin, TX' }] });
    await setStoreReady(t.cloud, tenantAdmin, id(account), true); // #424, D96: the Store tick
    const sourceId = newId('src');
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id, refresh_interval_minutes, last_success_at)
       VALUES ($1, $2, $3, 'website_structured', 'Main website', $4, 'Recorded in the D90 test', $5, 360, now())`,
      [sourceId, t.tenantId, dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId],
    );
    await addTestVehicle(t, dealershipId);
    await addGroup(dealershipId, `d90.group.${counter}`);
    await heartbeat(device, [PHASE1_CAPABILITY]);
    t.cloud.config.pilotUnattended = true;
    t.cloud.config.pilotAutoAssign = true;
    return { device, account, dealershipId };
  }

  it('D90: after Start warm-up with nothing saved, Phase 1 saves listings and joins no group', async () => {
    const f = await readyForWarmUp();
    const view = await startWarmUp(t.cloud, t.admin, id(f.account), {}, BASE);
    expect(view.allowed_kinds).toContain('JOIN_GROUP');
    const day1 = queuedKinds(await passes(f, 0, 20), f.account);
    expect(count(day1, 'SAVE_LISTING')).toBe(2);
    expect(count(day1, 'JOIN_GROUP')).toBe(0);
    expect((await jobsOf(f.account)).filter((j) => j['kind'] === 'JOIN_GROUP')).toEqual([]);
  });

  it('D90: a ramp saved on the Posting page with joins on day 1 is kept by Start warm-up, and the box joins', async () => {
    const f = await readyForWarmUp();
    await setFacebookPostingFor(t.cloud, id(f.account), true);
    await setPilotPolicy(t.cloud, tenantAdmin, id(f.account), { daily_ramp: D49_RAMP });
    const view = await startWarmUp(t.cloud, t.admin, id(f.account), {}, BASE);
    expect(rampLimit(view.daily_ramp, 1, 'JOIN_GROUP')).toBe(3);
    const day1 = queuedKinds(await passes(f, 0, 20), f.account);
    expect(count(day1, 'SAVE_LISTING')).toBe(2);
    expect(count(day1, 'JOIN_GROUP')).toBe(1); // the dealership has one group
  });

  it('queues 2 saves and up to 3 joins a day during Phase 1, and nothing after it', async () => {
    const f = await phase1Account();
    const groups = [];
    for (const slug of ['pass.one', 'pass.two', 'pass.three', 'pass.four']) groups.push(await addGroup(f.dealershipId, slug));

    const day1 = queuedKinds(await passes(f, 0, 10), f.account);
    expect(count(day1, 'SAVE_LISTING')).toBe(2);
    expect(count(day1, 'JOIN_GROUP')).toBe(3);
    expect(day1.slice(0, 2)).toEqual(['SAVE_LISTING', 'SAVE_LISTING']);

    const day2Runs = await passes(f, DAY, 10);
    const day2 = queuedKinds(day2Runs, f.account);
    expect(count(day2, 'SAVE_LISTING')).toBe(2);
    expect(count(day2, 'JOIN_GROUP')).toBe(1); // only the fourth group was left
    expect(day2Runs.at(-1)!.held).toContainEqual({ account_id: id(f.account), kind: 'JOIN_GROUP', reason: 'NO_GROUPS_LEFT' });

    const day3Runs = await passes(f, 2 * DAY, 10);
    expect(queuedKinds(day3Runs, f.account)).toEqual([]);
    expect(day3Runs.flatMap((r) => r.held.filter((h) => h.account_id === id(f.account)))).toEqual([]);

    const ops = await t.cloud.db.query("SELECT kind, operation_key, target_key FROM business_operations WHERE account_id = $1 AND kind IN ('SAVE_LISTING', 'JOIN_GROUP') ORDER BY created_at", [id(f.account)]);
    expect(ops).toHaveLength(8);
    expect(ops.filter((o) => o['kind'] === 'SAVE_LISTING').map((o) => o['operation_key'])).toEqual([
      `save_listing:${id(f.account)}:2026-11-18:1`,
      `save_listing:${id(f.account)}:2026-11-18:2`,
      `save_listing:${id(f.account)}:2026-11-19:1`,
      `save_listing:${id(f.account)}:2026-11-19:2`,
    ]);
    expect(ops.filter((o) => o['kind'] === 'JOIN_GROUP').map((o) => o['operation_key'])).toEqual(groups.map((g) => `join_group:${id(f.account)}:${g}`));
    // Every job came through the unattended admission.
    const used = await t.cloud.db.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'PILOT_UNATTENDED_USED' AND data->>'account_id' = $1", [id(f.account)]);
    expect(used[0]!['n']).toBe(8);
    const states = (await listFacebookGroups(t.cloud, tenantAdmin, f.dealershipId)).map((g) => g.joins.map((j) => [j.account_id, j.state]));
    expect(states).toEqual(groups.map(() => [[id(f.account), 'JOINED']]));
  });

  it('runs from the planner loop, and only with the pilot unattended setting on', async () => {
    const f = await phase1Account();
    t.cloud.config.pilotUnattended = false;
    const off = await planAllDealerships(t.cloud, BASE);
    expect(off.phase1.flatMap((r) => r.queued)).toEqual([]);
    t.cloud.config.pilotUnattended = true;
    const on = await planAllDealerships(t.cloud, BASE);
    expect(on.failures).toEqual([]);
    expect(on.phase1.find((r) => r.dealershipId === f.dealershipId)?.queued.map((q) => q.kind)).toEqual(['SAVE_LISTING']);
  });

  it('with no groups nothing joins and the hold says so; with no city nothing is saved', async () => {
    const f = await phase1Account();
    const run = await planPhase1(t.cloud, f.dealershipId, BASE);
    expect(run.queued.map((q) => q.kind)).toEqual(['SAVE_LISTING']);
    expect(run.held).toContainEqual({ account_id: id(f.account), kind: 'JOIN_GROUP', reason: 'NO_GROUPS' });

    const g = await phase1Account({ city: false });
    await addGroup(g.dealershipId, 'nocity.group');
    const run2 = await planPhase1(t.cloud, g.dealershipId, BASE);
    expect(run2.queued.map((q) => q.kind)).toEqual(['JOIN_GROUP']);
    expect(run2.held).toContainEqual({ account_id: id(g.account), kind: 'SAVE_LISTING', reason: 'NO_CITY' });
  });

  it('holds an account that is not READY, has an identity hold, is supervised or whose box is offline', async () => {
    const dealershipId = await freshDealership();
    const ready = await phase1Account({ dealershipId });
    const identity = await phase1Account({ dealershipId });
    await t.cloud.db.query("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED' WHERE account_id = $1", [id(identity.account)]);
    const loggedOut = await phase1Account({ dealershipId });
    await t.cloud.db.query("UPDATE accounts SET status = 'NEEDS_ATTENTION', status_reason = NULL WHERE account_id = $1", [id(loggedOut.account)]);
    const offline = await phase1Account({ dealershipId });
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '10 minutes' WHERE device_id = $1", [offline.device.deviceId]);
    const supervised = await phase1Account({ dealershipId });
    await setPilotUnattended(t.cloud, t.admin, id(supervised.account), { on: false, reason: 'test' }, BASE);

    const run = await planPhase1(t.cloud, dealershipId, BASE);
    expect(run.queued.map((q) => q.account_id)).toEqual([id(ready.account)]);
    expect(run.held).toEqual(
      expect.arrayContaining([
        { account_id: id(identity.account), reason: 'IDENTITY_HOLD' },
        { account_id: id(loggedOut.account), reason: 'NOT_READY' },
        { account_id: id(offline.account), reason: 'BOX_OFFLINE' },
        { account_id: id(supervised.account), reason: 'NOT_UNATTENDED' },
      ]),
    );
  });
});

describe('join results', () => {
  it('records the join state per account and group, and keeps only the allowed result fields', async () => {
    const f = await phase1Account();
    const groupId = await addGroup(f.dealershipId, 'result.group');
    const { job } = await join(f.account, groupId, BASE);
    const envelope = (await claimJob(t.cloud, f.device))!;
    await beginSend(t.cloud, f.device, envelope.job_id, envelope.attempt_no);
    const complete = (result: Record<string, unknown>) => completeJob(t.cloud, f.device, job['job_id'], { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result });
    await expect(complete({})).rejects.toEqual(refused(400, 'BAD_JOIN_STATE'));
    await expect(complete({ join_state: 'MAYBE' })).rejects.toEqual(refused(400, 'BAD_JOIN_STATE'));
    await complete({ join_state: 'REQUESTED', group_name: 'Private Name', admin_name: 'Jane Seller' });
    const stored = (await t.cloud.db.one('SELECT result FROM jobs WHERE job_id = $1', [job['job_id']]))!;
    expect(stored['result']).toEqual({ join_state: 'REQUESTED' });
    const row = await t.cloud.db.one('SELECT * FROM account_group_joins WHERE account_id = $1 AND group_id = $2', [id(f.account), groupId]);
    expect(row).toMatchObject({ state: 'REQUESTED', last_job_id: job['job_id'], tenant_id: t.tenantId, dealership_id: f.dealershipId });
    const [group] = await listFacebookGroups(t.cloud, tenantAdmin, f.dealershipId);
    expect(group!.joins).toEqual([expect.objectContaining({ account_id: id(f.account), state: 'REQUESTED', last_job_id: job['job_id'] })]);
  });

  it("stores the saved listing's Facebook id and never the seller's name", async () => {
    const f = await phase1Account();
    const { job } = await save(f.account, 1, BASE);
    const envelope = (await claimJob(t.cloud, f.device))!;
    await beginSend(t.cloud, f.device, envelope.job_id, envelope.attempt_no);
    const complete = (result: Record<string, unknown>) => completeJob(t.cloud, f.device, job['job_id'], { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result });
    await expect(complete({ seller_name: 'Jane Seller' })).rejects.toEqual(refused(400, 'MISSING_SAVED_LISTING_ID'));
    await expect(complete({ saved_listing_id: 'https://www.facebook.com/marketplace/item/1' })).rejects.toEqual(refused(400, 'MISSING_SAVED_LISTING_ID'));
    await complete({ saved_listing_id: '1234567890123', seller_name: 'Jane Seller', title: '2019 Truck' });
    const stored = (await t.cloud.db.one('SELECT result FROM jobs WHERE job_id = $1', [job['job_id']]))!;
    expect(stored['result']).toEqual({ saved_listing_id: '1234567890123' });
    const everything = JSON.stringify(await t.cloud.db.query('SELECT * FROM audit_events WHERE target = $1 OR data::text LIKE $2', [job['job_id'], `%${job['job_id']}%`]));
    expect(everything).not.toContain('Jane Seller');
  });

  it('an UNKNOWN join is settled by reconciliation (never sent again), recording the state without extra fields', async () => {
    const f = await phase1Account();
    const groupId = await addGroup(f.dealershipId, 'unknown.group');
    const { job } = await join(f.account, groupId, BASE);
    const envelope = (await claimJob(t.cloud, f.device))!;
    await beginSend(t.cloud, f.device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, f.device, job['job_id'], { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN' });
    expect((await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [job['job_id']]))!['state']).toBe('UNKNOWN');
    // The pass never asks for the same group again while it is in doubt.
    expect((await planPhase1(t.cloud, f.dealershipId, at(31))).queued.filter((q) => q.kind === 'JOIN_GROUP')).toEqual([]);

    const verify = await requestReconcile(t.cloud, tenantAdmin, job['job_id']);
    // A reconciliation of Phase 1 work also goes only to a capable box.
    await heartbeat(f.device);
    expect(await claimJob(t.cloud, f.device)).toBeNull();
    await heartbeat(f.device, [PHASE1_CAPABILITY]);
    const v = (await claimJob(t.cloud, f.device))!;
    expect(v).toMatchObject({ kind: 'VERIFY_OPERATION', job_id: verify.job['job_id'] });
    await completeJob(t.cloud, f.device, v.job_id, {
      attempt_no: v.attempt_no,
      outcome: 'VERIFIED',
      result: { present: true, matches: true, target_result: { join_state: 'JOINED', admin_name: 'Jane Seller' } },
    });
    const target = (await t.cloud.db.one('SELECT state, result FROM jobs WHERE job_id = $1', [job['job_id']]))!;
    expect(target['state']).toBe('VERIFIED');
    expect(target['result']).toEqual({ join_state: 'JOINED', reconciled_by: v.job_id });
    expect(await t.cloud.db.one('SELECT state FROM account_group_joins WHERE account_id = $1 AND group_id = $2', [id(f.account), groupId])).toMatchObject({ state: 'JOINED' });
  });

  it('NEEDS_PERSON and NOT_AVAILABLE groups are never asked for again', async () => {
    const f = await phase1Account();
    const needsPerson = await addGroup(f.dealershipId, 'needs.person');
    const notAvailable = await addGroup(f.dealershipId, 'not.available');
    const joined = await addGroup(f.dealershipId, 'joined.group');
    const states = { [needsPerson]: 'NEEDS_PERSON', [notAvailable]: 'NOT_AVAILABLE' };
    const day1 = queuedKinds(await passes(f, 0, 8, states), f.account);
    expect(count(day1, 'JOIN_GROUP')).toBe(3);
    const day2Runs = await passes(f, DAY, 8, states);
    expect(count(queuedKinds(day2Runs, f.account), 'JOIN_GROUP')).toBe(0);
    expect(day2Runs.at(-1)!.held).toContainEqual({ account_id: id(f.account), kind: 'JOIN_GROUP', reason: 'NO_GROUPS_LEFT' });
    const rows = await t.cloud.db.query('SELECT group_id, state FROM account_group_joins WHERE account_id = $1 ORDER BY group_id', [id(f.account)]);
    expect(Object.fromEntries(rows.map((r) => [r['group_id'], r['state']]))).toEqual({ [needsPerson]: 'NEEDS_PERSON', [notAvailable]: 'NOT_AVAILABLE', [joined]: 'JOINED' });
    const joinJobs = (await jobsOf(f.account)).filter((j) => j['kind'] === 'JOIN_GROUP');
    expect(joinJobs).toHaveLength(3);
  });
});

describe('the posting switch', () => {
  it('off: no new Phase 1 jobs and nothing handed out; CLAIMED, SENDING and UNKNOWN jobs are left as they are', async () => {
    const dealershipId = await freshDealership();
    const a = await phase1Account({ dealershipId });
    const b = await phase1Account({ dealershipId });
    await addGroup(dealershipId, 'switch.group');

    // a: one save UNKNOWN (begin-send acknowledged, then quiet), one save SENDING. b: one save CLAIMED. a: one join QUEUED.
    await planPhase1(t.cloud, dealershipId, at(0));
    const a1 = (await claimJob(t.cloud, a.device))!;
    await beginSend(t.cloud, a.device, a1.job_id, a1.attempt_no);
    await completeJob(t.cloud, a.device, a1.job_id, { attempt_no: a1.attempt_no, outcome: 'UNKNOWN' });
    const b1 = (await claimJob(t.cloud, b.device))!;
    await planPhase1(t.cloud, dealershipId, at(31));
    const a2 = (await claimJob(t.cloud, a.device))!;
    await beginSend(t.cloud, a.device, a2.job_id, a2.attempt_no);
    await planPhase1(t.cloud, dealershipId, at(62));
    const before = await t.cloud.db.query("SELECT job_id, kind, state, attempt_no, updated_at FROM jobs WHERE dealership_id = $1 ORDER BY job_id", [dealershipId]);
    expect(before.map((j) => j['state']).sort()).toEqual(['CLAIMED', 'QUEUED', 'QUEUED', 'SENDING', 'UNKNOWN']);

    await setFacebookPostingFor(t.cloud, id(a.account), false);
    await setFacebookPostingFor(t.cloud, id(b.account), false);
    for (const minute of [93, 124, 155]) {
      const run = await planPhase1(t.cloud, dealershipId, at(minute));
      expect(run.queued).toEqual([]);
      expect(run.held).toEqual(
        expect.arrayContaining([
          { account_id: id(a.account), reason: 'POSTING_OFF' },
          { account_id: id(b.account), reason: 'POSTING_OFF' },
        ]),
      );
    }
    await expect(save(a.account, 3, at(200))).rejects.toEqual(refused(409, 'PLATFORM_NOT_OPEN'));
    expect(await claimJob(t.cloud, a.device)).toBeNull();
    expect(await claimJob(t.cloud, b.device)).toBeNull();
    const after = await t.cloud.db.query("SELECT job_id, kind, state, attempt_no, updated_at FROM jobs WHERE dealership_id = $1 ORDER BY job_id", [dealershipId]);
    expect(after).toEqual(before);
    expect(b1.kind).toBe('SAVE_LISTING');
  });
});
