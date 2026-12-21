import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer } from '../src/cloud/server.js';
import { setAccountCities } from '../src/cloud/services/account-locations.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { listingPlannerPrincipal, systemRequestListingCreate, type SystemPrincipal } from '../src/cloud/services/jobs.js';
import {
  assignPilotVehicle,
  createGapMinutes,
  getPilotPolicy,
  limitsWidened,
  rampLimit,
  setPilotPolicy,
  setPilotUnattended,
  startWarmUp,
  systemPilot,
  warmUpPhase,
  WARM_UP_DEFAULT_CREATES_PER_HOUR,
  WARM_UP_DEFAULT_GAPS,
  WARM_UP_DEFAULT_KINDS,
  WARM_UP_DEFAULT_RAMP,
  WARM_UP_DEFAULT_WINDOWS,
  WARM_UP_SKIP_GAPS,
  WARM_UP_SKIP_RAMP,
} from '../src/cloud/services/pilot-policy.js';
import { setStoreReady } from '../src/cloud/services/store-ready.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * Owner decision D48 (task pil-warmup-sheet-policy): the warm-up follows the owner's Best Practices sheet. Several
 * posting windows, an hourly cap on new listings, a minimum gap per ramp day, the D48 default ramp (with or without
 * Phase 1) and the warmUpPhase helper. SIMULATED: every Facebook account is a row in the test database; nothing talks
 * to Facebook, the G10 or cloudhost. Clocks are injected. Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@d48.test', role: 'tenant_admin', password: 'owner-pass-SECRET-48' }),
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

const TZ = 'America/Chicago';
/** Ramp day 1 is 2026-11-18 in America/Chicago (UTC-6 for the whole of the test's 4 weeks). */
const BASE = new Date('2026-11-18T16:00:00Z'); // 10:00 local, day 1
/** Ramp day `day` (1-based) at local time `hhmm` in America/Chicago. */
const local = (day: number, hhmm: string) => new Date(Date.UTC(2026, 10, 17 + day, Number(hhmm.slice(0, 2)) + 6, Number(hhmm.slice(3, 5))));

const id = (row: Row) => row['account_id'] as string;
const refused = (status: number, code: string) => expect.objectContaining({ status, code });

async function addFacebookAccount(dealershipId = t.dealershipId): Promise<Row> {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'D48 Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `d48.seller.${++counter}`,
  });
  return setAccountReady(t.cloud, t.admin, created.account_id);
}

/** The global setting on, the account switched on and its policy UNATTENDED from BASE with these limits. */
/** Every account a test put on the posting list (the helper sets the whole list, so earlier accounts stay on). */
const postingOn: string[] = [];

async function unattendedAccount(limits: Record<string, unknown>, dealershipId = t.dealershipId): Promise<Row> {
  const account = await addFacebookAccount(dealershipId);
  postingOn.push(id(account));
  await setFacebookPostingList(t.cloud, postingOn);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 50 }], active_hours: '00:00-24:00', ...limits });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'D48 policy test (SIMULATED)' }, BASE);
  return account;
}

const planner = async (account: Row, now: Date): Promise<SystemPrincipal> => ({
  ...listingPlannerPrincipal(account['tenant_id'], account['dealership_id']),
  pilot: await systemPilot(t.cloud, () => now),
});

/** One unattended create of a newly assigned vehicle at `now`. */
async function createAt(account: Row, now: Date) {
  const vehicle = await addTestVehicle(t, account['dealership_id']);
  await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  const principal = await planner(account, now);
  return t.cloud.db.tx((tx) => systemRequestListingCreate(tx, principal, { accountId: id(account), vehicleId: vehicle['vehicle_id'] }));
}

const creates = async (account: Row) =>
  (await t.cloud.db.one<{ n: number }>("SELECT count(*)::int AS n FROM pilot_usage WHERE account_id = $1 AND kind = 'CREATE_LISTING'", [id(account)]))!.n;

const auditsOf = async (action: string, target: string) =>
  (await t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND target = $2 ORDER BY at, audit_id', [action, target])) as Row[];

describe('D48 defaults', () => {
  it('the full ramp: Phase 1 posts nothing for 2 days, then 1, 2, and 3 up to 15 that holds', () => {
    expect(WARM_UP_DEFAULT_RAMP).toHaveLength(27);
    const day = (d: number) => rampLimit(WARM_UP_DEFAULT_RAMP, d, 'CREATE_LISTING');
    expect([1, 2, 3, 7, 8, 14, 15, 16, 27, 28, 60].map(day)).toEqual([0, 0, 1, 1, 2, 2, 3, 4, 15, 15, 15]);
    expect(Array.from({ length: 13 }, (_, i) => day(15 + i))).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    const gap = (d: number) => createGapMinutes(WARM_UP_DEFAULT_GAPS, d);
    expect(WARM_UP_DEFAULT_GAPS).toHaveLength(27);
    expect([1, 2, 3, 7, 8, 14, 15, 27, 28].map(gap)).toEqual([0, 0, 1440, 1440, 120, 120, 0, 0, 0]);
    expect(WARM_UP_DEFAULT_CREATES_PER_HOUR).toBe(5);
    expect(WARM_UP_DEFAULT_WINDOWS).toEqual(['07:00-10:00', '12:00-13:00', '17:00-19:00']);
  });

  it('D49, narrowed by D90: Phase 1 saves 2 listings a day and joins no group; no other day saves or joins', () => {
    const limits = (kind: 'SAVE_LISTING' | 'JOIN_GROUP') => Array.from({ length: 28 }, (_, i) => rampLimit(WARM_UP_DEFAULT_RAMP, i + 1, kind));
    expect(limits('SAVE_LISTING')).toEqual([2, 2, ...Array.from({ length: 26 }, () => 0)]);
    expect(limits('JOIN_GROUP')).toEqual(Array.from({ length: 28 }, () => 0));
    // D90 keeps JOIN_GROUP an allowed kind: turning joins back on is raising the day's limit on the Posting page.
    expect(WARM_UP_DEFAULT_KINDS).toEqual(['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP']);
    expect(Array.from({ length: 26 }, (_, i) => rampLimit(WARM_UP_SKIP_RAMP, i + 1, 'SAVE_LISTING') + rampLimit(WARM_UP_SKIP_RAMP, i + 1, 'JOIN_GROUP'))).toEqual(Array.from({ length: 26 }, () => 0));
  });

  it('the skip variant is the same without the two Phase 1 days', () => {
    expect(WARM_UP_SKIP_RAMP).toEqual(WARM_UP_DEFAULT_RAMP.slice(2));
    expect(WARM_UP_SKIP_GAPS).toEqual(WARM_UP_DEFAULT_GAPS.slice(2));
    expect([1, 5, 6, 12, 13, 25, 26].map((d) => rampLimit(WARM_UP_SKIP_RAMP, d, 'CREATE_LISTING'))).toEqual([1, 1, 2, 2, 3, 15, 15]);
    expect([1, 5, 6, 12, 13].map((d) => createGapMinutes(WARM_UP_SKIP_GAPS, d))).toEqual([1440, 1440, 120, 120, 0]);
  });

  it('no gaps stored means no gap on any day', () => {
    expect(createGapMinutes([], 1)).toBe(0);
    expect(createGapMinutes([30, 60], 9)).toBe(60);
  });
});

describe('warmUpPhase', () => {
  const policy = (ramp: unknown[], gaps: number[], activatedAt: Date | null = BASE) => ({
    daily_ramp: ramp as never,
    create_gap_minutes: gaps,
    activated_at: activatedAt ? activatedAt.toISOString() : null,
    time_zone: TZ,
  });

  it('names the phase of a ramp read back from the database whatever the order of its kinds, and of the ramp saved before D49', () => {
    // JSONB stores object keys shortest first, so a ramp day comes back as { JOIN_GROUP, SAVE_LISTING, CREATE_LISTING }.
    const reordered = WARM_UP_DEFAULT_RAMP.map((d) => ({ JOIN_GROUP: d.JOIN_GROUP, SAVE_LISTING: d.SAVE_LISTING, CREATE_LISTING: d.CREATE_LISTING }));
    expect(warmUpPhase(policy(reordered, [...WARM_UP_DEFAULT_GAPS]), local(1, '08:00'))).toMatchObject({ phase: 1, day_in_phase: 1 });
    const legacy = WARM_UP_DEFAULT_RAMP.map((d) => ({ CREATE_LISTING: d.CREATE_LISTING }));
    expect(warmUpPhase(policy(legacy, [...WARM_UP_DEFAULT_GAPS]), local(3, '08:00'))).toMatchObject({ phase: 2, day_in_phase: 1 });
    expect(warmUpPhase(policy(legacy.slice(2), [...WARM_UP_SKIP_GAPS]), local(1, '08:00'))).toMatchObject({ phase: 2, day_in_phase: 1 });
  });

  it('D90: names the phase of the ramp saved with the D49 joins (3 a day) as well as of the new default', () => {
    const d49 = WARM_UP_DEFAULT_RAMP.map((d, i) => (i < 2 ? { ...d, JOIN_GROUP: 3 } : d));
    expect(d49[0]).toEqual({ CREATE_LISTING: 0, SAVE_LISTING: 2, JOIN_GROUP: 3 });
    expect(WARM_UP_DEFAULT_RAMP[0]).toEqual({ CREATE_LISTING: 0, SAVE_LISTING: 2, JOIN_GROUP: 0 });
    for (const ramp of [d49, [...WARM_UP_DEFAULT_RAMP]]) {
      const p = policy(ramp, [...WARM_UP_DEFAULT_GAPS]);
      expect(warmUpPhase(p, local(1, '08:00'))).toEqual({ phase: 1, day_in_phase: 1, phase_days: 2, ramp_day: 1, ramp_days: 27 });
      expect(warmUpPhase(p, local(3, '08:00'))).toMatchObject({ phase: 2, day_in_phase: 1 });
    }
  });

  it('names the phase of the full default', () => {
    const p = policy([...WARM_UP_DEFAULT_RAMP], [...WARM_UP_DEFAULT_GAPS]);
    expect(warmUpPhase(p, local(1, '08:00'))).toEqual({ phase: 1, day_in_phase: 1, phase_days: 2, ramp_day: 1, ramp_days: 27 });
    expect(warmUpPhase(p, local(2, '23:59'))).toEqual({ phase: 1, day_in_phase: 2, phase_days: 2, ramp_day: 2, ramp_days: 27 });
    expect(warmUpPhase(p, local(3, '00:00'))).toEqual({ phase: 2, day_in_phase: 1, phase_days: 5, ramp_day: 3, ramp_days: 27 });
    expect(warmUpPhase(p, local(7, '12:00'))).toEqual({ phase: 2, day_in_phase: 5, phase_days: 5, ramp_day: 7, ramp_days: 27 });
    expect(warmUpPhase(p, local(8, '12:00'))).toEqual({ phase: 3, day_in_phase: 1, phase_days: 7, ramp_day: 8, ramp_days: 27 });
    expect(warmUpPhase(p, local(14, '12:00'))).toEqual({ phase: 3, day_in_phase: 7, phase_days: 7, ramp_day: 14, ramp_days: 27 });
    expect(warmUpPhase(p, local(15, '12:00'))).toEqual({ phase: 4, day_in_phase: 1, phase_days: null, ramp_day: 15, ramp_days: 27 });
    expect(warmUpPhase(p, local(28, '12:00'))).toEqual({ phase: 4, day_in_phase: 14, phase_days: null, ramp_day: 28, ramp_days: 27 });
  });

  it('names the phase of the skip variant, which starts in Phase 2', () => {
    const p = policy([...WARM_UP_SKIP_RAMP], [...WARM_UP_SKIP_GAPS]);
    expect(warmUpPhase(p, local(1, '08:00'))).toEqual({ phase: 2, day_in_phase: 1, phase_days: 5, ramp_day: 1, ramp_days: 25 });
    expect(warmUpPhase(p, local(6, '08:00'))).toEqual({ phase: 3, day_in_phase: 1, phase_days: 7, ramp_day: 6, ramp_days: 25 });
    expect(warmUpPhase(p, local(13, '08:00'))).toEqual({ phase: 4, day_in_phase: 1, phase_days: null, ramp_day: 13, ramp_days: 25 });
  });

  it('calls anything else custom', () => {
    expect(warmUpPhase(policy([{ CREATE_LISTING: 2 }], []), local(4, '08:00'))).toEqual({ phase: null, ramp_day: 4, ramp_days: 1 });
    // The default ramp without its gaps is custom too, and a policy never turned on is on day 1.
    expect(warmUpPhase(policy([...WARM_UP_DEFAULT_RAMP], []), local(4, '08:00'))).toEqual({ phase: null, ramp_day: 4, ramp_days: 27 });
    expect(warmUpPhase(policy([], [], null), local(4, '08:00'))).toEqual({ phase: null, ramp_day: 1, ramp_days: 0 });
  });
});

describe('several posting windows', () => {
  it('admits a create inside each window and refuses one between them and at each end, in the dealership time zone', async () => {
    const account = await unattendedAccount({ active_hours: undefined, active_windows: ['07:00-10:00', '12:00-13:00', '17:00-19:00'] });
    const view = await getPilotPolicy(t.cloud, tenantAdmin, id(account));
    expect(view.active_windows).toEqual(['07:00-10:00', '12:00-13:00', '17:00-19:00']);
    expect(view.active_hours).toBe('07:00-10:00,12:00-13:00,17:00-19:00');
    for (const [hhmm, ok] of [
      ['06:59', false],
      ['07:00', true],
      ['09:59', true],
      ['10:00', false],
      ['11:30', false],
      ['12:00', true],
      ['12:59', true],
      ['13:00', false],
      ['16:59', false],
      ['17:00', true],
      ['18:59', true],
      ['19:00', false],
      ['23:30', false],
    ] as const) {
      const attempt = createAt(account, local(2, hhmm));
      if (ok) expect((await attempt).created, hhmm).toBe(true);
      else await expect(attempt, hhmm).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS'));
    }
    expect(await creates(account)).toBe(6);
  });

  it('counts the windows in the dealership\'s own time zone', async () => {
    const d = (await createDealership(t.cloud, t.tenantId, `D48 East ${newId('x')}`, 'America/New_York'))['dealership_id'] as string;
    const east = await unattendedAccount({ active_hours: '07:00-10:00,17:00-19:00' }, d);
    const central = await unattendedAccount({ active_hours: '07:00-10:00,17:00-19:00' });
    const at = new Date('2026-11-20T12:30:00Z'); // 07:30 in New York, 06:30 in Chicago
    expect((await createAt(east, at)).created).toBe(true);
    await expect(createAt(central, at)).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS'));
  });

  it('validates the windows: from before to, no overlap, at most 4; one window is the single window again', async () => {
    const account = await unattendedAccount({});
    for (const bad of [['10:00-09:00'], ['07:00-10:00', '09:00-11:00'], ['01:00-02:00', '03:00-04:00', '05:00-06:00', '07:00-08:00', '09:00-10:00']]) {
      await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_windows: bad }), JSON.stringify(bad)).rejects.toEqual(
        expect.objectContaining({ status: 400 }),
      );
    }
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_windows: [] })).rejects.toEqual(expect.objectContaining({ status: 400 }));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_windows: ['7-10'] })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_windows: ['07:00-10:00'], active_hours: '07:00-10:00' })).rejects.toEqual(
      refused(400, 'BAD_ACTIVE_HOURS'),
    );
    // Windows given out of order are kept sorted; touching windows do not overlap.
    const sorted = await setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_windows: ['12:00-13:00', '07:00-12:00'] });
    expect(sorted.active_windows).toEqual(['07:00-12:00', '12:00-13:00']);
    // One window goes back to the single window columns.
    const one = await setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_windows: ['08:00-11:00'] });
    expect(one.active_windows).toEqual(['08:00-11:00']);
    expect(one.active_hours).toBe('08:00-11:00');
    const row = await t.cloud.db.one('SELECT active_windows, active_from_minute, active_to_minute FROM pilot_policies WHERE account_id = $1', [id(account)]);
    expect(row).toEqual({ active_windows: [], active_from_minute: 480, active_to_minute: 660 });
  });
});

describe('the hourly cap and the gap between new listings', () => {
  it('admits at most creates_per_hour creates in any 60 minutes', async () => {
    const account = await unattendedAccount({ creates_per_hour: 2 });
    expect((await createAt(account, local(2, '08:00'))).created).toBe(true);
    expect((await createAt(account, local(2, '08:30'))).created).toBe(true);
    await expect(createAt(account, local(2, '08:59'))).rejects.toEqual(refused(409, 'PILOT_HOURLY_LIMIT'));
    expect((await createAt(account, local(2, '09:01'))).created).toBe(true); // the 08:00 one is more than 60 minutes back
    await expect(createAt(account, local(2, '09:20'))).rejects.toEqual(refused(409, 'PILOT_HOURLY_LIMIT'));
    expect(await creates(account)).toBe(3);
    // Removed: no hourly cap, as before D48.
    const view = await setPilotPolicy(t.cloud, tenantAdmin, id(account), { creates_per_hour: null });
    expect(view.creates_per_hour).toBeNull();
  });

  it('keeps the gap of the ramp day: 1440 minutes in Phase 2, 120 in Phase 3, none in Phase 4', async () => {
    const account = await unattendedAccount({
      daily_ramp: [{ CREATE_LISTING: 1 }, { CREATE_LISTING: 1 }, { CREATE_LISTING: 2 }, { CREATE_LISTING: 9 }],
      create_gap_minutes: [1440, 1440, 120, 0],
    });
    expect((await createAt(account, local(1, '07:05'))).created).toBe(true);
    // Day 2 (gap 1440): the 24 hours since 07:05 yesterday are not over at 07:00.
    await expect(createAt(account, local(2, '07:00'))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    expect((await createAt(account, local(2, '07:05'))).created).toBe(true);
    // Day 3 (gap 120, limit 2): 09:59 is too soon after 08:00, 10:00 is fine.
    expect((await createAt(account, local(3, '08:00'))).created).toBe(true);
    await expect(createAt(account, local(3, '09:59'))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    expect((await createAt(account, local(3, '10:00'))).created).toBe(true);
    // Day 4 and later: no gap, the last entry (0) holds.
    expect((await createAt(account, local(4, '12:00'))).created).toBe(true);
    expect((await createAt(account, local(4, '12:00'))).created).toBe(true);
    expect((await createAt(account, local(9, '12:00'))).created).toBe(true);
    expect((await createAt(account, local(9, '12:01'))).created).toBe(true);
    expect(await creates(account)).toBe(8);
  });

  it('a gap looks back further than two days', async () => {
    const account = await unattendedAccount({ create_gap_minutes: [4320] }); // 72 hours
    expect((await createAt(account, local(1, '10:00'))).created).toBe(true);
    await expect(createAt(account, local(4, '09:59'))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    expect((await createAt(account, local(4, '10:00'))).created).toBe(true);
  });

  it('refuses in a fixed order: hours, then the daily limit, then the hourly cap, then the gap', async () => {
    const account = await unattendedAccount({ active_hours: '07:00-10:00', daily_ramp: [{ CREATE_LISTING: 2 }], creates_per_hour: 1, create_gap_minutes: [30] });
    expect((await createAt(account, local(1, '07:00'))).created).toBe(true);
    await expect(createAt(account, local(1, '10:10'))).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS'));
    await expect(createAt(account, local(1, '07:10'))).rejects.toEqual(refused(409, 'PILOT_HOURLY_LIMIT')); // gap also not over
    await setPilotPolicy(t.cloud, tenantAdmin, id(account), { creates_per_hour: 3 }); // wider: back to SUPERVISED, so turn it on again
    await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'D48 order test again (SIMULATED)' }, BASE);
    await expect(createAt(account, local(1, '07:10'))).rejects.toEqual(refused(409, 'PILOT_MIN_GAP'));
    expect((await createAt(account, local(1, '07:30'))).created).toBe(true);
    await expect(createAt(account, local(1, '09:00'))).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
  });

  it('Phase 1 of the D48 default admits nothing; Phase 2 admits one a day', async () => {
    const account = await unattendedAccount({
      daily_ramp: [...WARM_UP_DEFAULT_RAMP],
      create_gap_minutes: [...WARM_UP_DEFAULT_GAPS],
      creates_per_hour: 5,
      active_hours: undefined,
      active_windows: [...WARM_UP_DEFAULT_WINDOWS],
    });
    await expect(createAt(account, local(1, '08:00'))).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    await expect(createAt(account, local(2, '12:30'))).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    expect((await createAt(account, local(3, '07:00'))).created).toBe(true);
    await expect(createAt(account, local(3, '17:00'))).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    expect(await creates(account)).toBe(1);
  });

  it('validates the hourly cap and the gaps like the ramp', async () => {
    const account = await unattendedAccount({});
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { creates_per_hour: -1 })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { create_gap_minutes: [-5] })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { create_gap_minutes: Array.from({ length: 61 }, () => 10) })).rejects.toEqual(
      refused(400, 'INVALID_INPUT'),
    );
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { create_gap_minutes: [1.5] })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
  });
});

describe('widening and narrowing of the new limits', () => {
  const row = (over: Record<string, unknown>) => ({
    allowed_kinds: ['CREATE_LISTING'],
    daily_ramp: [{ CREATE_LISTING: 2 }],
    replies_per_hour: 0,
    active_from_minute: 540,
    active_to_minute: 1080,
    active_windows: [],
    creates_per_hour: null,
    create_gap_minutes: [],
    ...over,
  });
  const W = (from: number, to: number) => ({ from, to });

  it('counts a newly allowed minute, a higher or removed hourly cap and a shorter or removed gap as widening', () => {
    const windows = row({ active_windows: [W(420, 600), W(720, 780)] });
    expect(limitsWidened(windows, row({ active_windows: [W(420, 600), W(720, 781)] }))).toBe(true);
    expect(limitsWidened(windows, row({ active_windows: [W(420, 600), W(720, 780), W(1020, 1140)] }))).toBe(true);
    expect(limitsWidened(windows, row({ active_windows: [] }))).toBe(true); // back to 09:00-18:00: 10:00-12:00 is new
    expect(limitsWidened(row({}), row({ active_windows: [W(420, 600), W(720, 780)] }))).toBe(true); // 07:00-09:00 is new

    const capped = row({ creates_per_hour: 3 });
    expect(limitsWidened(capped, row({ creates_per_hour: 4 }))).toBe(true);
    expect(limitsWidened(capped, row({ creates_per_hour: null }))).toBe(true);

    const gaps = row({ create_gap_minutes: [1440, 120] });
    expect(limitsWidened(gaps, row({ create_gap_minutes: [1440, 60] }))).toBe(true);
    expect(limitsWidened(gaps, row({ create_gap_minutes: [1000] }))).toBe(true);
    expect(limitsWidened(gaps, row({ create_gap_minutes: [1440, 120, 0] }))).toBe(true); // day 3 had 120 (the last entry held)
    expect(limitsWidened(gaps, row({ create_gap_minutes: [] }))).toBe(true);
  });

  it('counts fewer minutes, a lower or new hourly cap and a longer or new gap as narrowing', () => {
    expect(limitsWidened(row({}), row({ active_windows: [W(540, 600), W(720, 780)] }))).toBe(false);
    expect(limitsWidened(row({ active_windows: [W(420, 600), W(720, 780)] }), row({ active_windows: [W(480, 600)] }))).toBe(false);
    expect(limitsWidened(row({}), row({ creates_per_hour: 5 }))).toBe(false);
    expect(limitsWidened(row({ creates_per_hour: 5 }), row({ creates_per_hour: 2 }))).toBe(false);
    expect(limitsWidened(row({}), row({ create_gap_minutes: [1440, 120] }))).toBe(false);
    expect(limitsWidened(row({ create_gap_minutes: [60] }), row({ create_gap_minutes: [60, 120] }))).toBe(false);
  });

  it('a widening of an UNATTENDED policy returns it to SUPERVISED (LIMITS_WIDENED); a narrowing keeps it', async () => {
    for (const change of [{ active_windows: ['06:00-10:00', '12:00-13:00'] }, { creates_per_hour: 6 }, { creates_per_hour: null }, { create_gap_minutes: [30] }, { create_gap_minutes: [] }]) {
      const account = await unattendedAccount({ active_hours: undefined, active_windows: ['07:00-10:00', '12:00-13:00'], creates_per_hour: 5, create_gap_minutes: [60] });
      const view = await setPilotPolicy(t.cloud, tenantAdmin, id(account), change);
      expect(view.mode, JSON.stringify(change)).toBe('SUPERVISED');
      expect((await auditsOf('PILOT_UNATTENDED_OFF', id(account)))[0]).toMatchObject({ data: { reason: 'LIMITS_WIDENED' } });
    }
    const account = await unattendedAccount({ active_hours: undefined, active_windows: ['07:00-10:00', '12:00-13:00'], creates_per_hour: 5, create_gap_minutes: [60] });
    for (const change of [{ active_windows: ['07:00-09:00', '12:00-13:00'] }, { active_hours: '12:00-13:00' }, { creates_per_hour: 4 }, { create_gap_minutes: [90, 120] }]) {
      expect((await setPilotPolicy(t.cloud, tenantAdmin, id(account), change)).mode, JSON.stringify(change)).toBe('UNATTENDED');
    }
    const view = await getPilotPolicy(t.cloud, tenantAdmin, id(account));
    expect(view).toMatchObject({ active_windows: ['12:00-13:00'], creates_per_hour: 4, create_gap_minutes: [90, 120] });
    expect((await auditsOf('PILOT_POLICY_SET', id(account))).at(-1)).toMatchObject({
      data: { after: { creates_per_hour: 4, create_gap_minutes: [90, 120], active_hours: '12:00-13:00' }, widened: false },
    });
  });
});

describe('old policies without the new fields', () => {
  it('read as one window, no hourly cap and no gap, exactly as before', async () => {
    const account = await unattendedAccount({ active_hours: '09:00-18:00', daily_ramp: [{ CREATE_LISTING: 10 }] });
    const view = await getPilotPolicy(t.cloud, tenantAdmin, id(account));
    expect(view).toMatchObject({ active_hours: '09:00-18:00', active_windows: ['09:00-18:00'], creates_per_hour: null, create_gap_minutes: [] });
    for (let i = 0; i < 6; i++) expect((await createAt(account, local(1, '09:00'))).created).toBe(true); // no hourly cap, no gap
    await expect(createAt(account, local(1, '18:00'))).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS'));
  });
});

describe('Start warm-up with the D48 defaults', () => {
  let box: string;

  async function readyAccount(name: string): Promise<string> {
    const created = await createAccount(t.cloud, t.admin, {
      deviceId: box,
      displayName: name,
      platform: 'facebook_marketplace',
      platformBaseUrl: 'https://www.facebook.com',
      externalHandle: `d48.warmup.${++counter}`,
    });
    const accountId = created['account_id'] as string;
    await t.cloud.db.query("UPDATE accounts SET status = 'READY', status_reason = NULL WHERE account_id = $1", [accountId]);
    await setAccountCities(t.cloud, t.admin, accountId, { cities: [{ label: 'Austin' }] });
    await setStoreReady(t.cloud, t.admin, accountId, true); // #424, D96: the Store tick
    return accountId;
  }

  beforeAll(async () => {
    box = (await pairTestDevice(t)).device.deviceId;
    const sourceId = newId('src');
    await t.cloud.db.query(
      `INSERT INTO inventory_sources (source_id, tenant_id, dealership_id, kind, name, base_url, authorization_note, authorized_by_user_id, refresh_interval_minutes, last_success_at)
       VALUES ($1, $2, $3, 'website_structured', 'Main website', $4, 'Recorded in the D48 test', $5, 360, now())`,
      [sourceId, t.tenantId, t.dealershipId, `https://${sourceId.toLowerCase()}.dealer.test/`, t.admin.userId],
    );
    await addTestVehicle(t);
  });

  const online = () => t.cloud.db.query('UPDATE devices SET last_seen_at = now() WHERE device_id = $1', [box]);
  const startOn = () => {
    t.cloud.config.pilotUnattended = true;
    t.cloud.config.pilotAutoAssign = true;
  };

  it('fills the full D48 defaults on a policy with nothing saved, audited with skip_phase_1 false', async () => {
    const accountId = await readyAccount('D48 Full');
    await online();
    startOn();
    const view = await startWarmUp(t.cloud, t.admin, accountId, {}, BASE);
    expect(view).toMatchObject({
      mode: 'UNATTENDED',
      allowed_kinds: ['CREATE_LISTING', 'SAVE_LISTING', 'JOIN_GROUP'],
      daily_ramp: WARM_UP_DEFAULT_RAMP,
      create_gap_minutes: WARM_UP_DEFAULT_GAPS,
      creates_per_hour: 5,
      active_windows: WARM_UP_DEFAULT_WINDOWS,
      replies_per_hour: 0,
    });
    expect(warmUpPhase(view, local(1, '12:00'))).toMatchObject({ phase: 1, day_in_phase: 1 });
    // D90: Phase 1 saves 2 listings a day and joins no group; JOIN_GROUP stays allowed with a limit of 0 on every day.
    const limits = (kind: 'CREATE_LISTING' | 'SAVE_LISTING' | 'JOIN_GROUP') => Array.from({ length: 27 }, (_, i) => rampLimit(view.daily_ramp, i + 1, kind));
    expect(limits('JOIN_GROUP')).toEqual(Array.from({ length: 27 }, () => 0));
    expect(limits('SAVE_LISTING')).toEqual([2, 2, ...Array.from({ length: 25 }, () => 0)]);
    expect(limits('CREATE_LISTING')).toEqual([0, 0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(view.allowed_kinds).toContain('JOIN_GROUP');
    expect((await auditsOf('WARM_UP_STARTED', accountId))[0]).toMatchObject({ data: { skip_phase_1: false, defaults_applied: true } });
  });

  it('skips Phase 1 when asked', async () => {
    const accountId = await readyAccount('D48 Skip');
    await online();
    startOn();
    const view = await startWarmUp(t.cloud, t.admin, accountId, { skipPhase1: true }, BASE);
    expect(view).toMatchObject({ allowed_kinds: ['CREATE_LISTING'], daily_ramp: WARM_UP_SKIP_RAMP, create_gap_minutes: WARM_UP_SKIP_GAPS, creates_per_hour: 5, active_windows: WARM_UP_DEFAULT_WINDOWS });
    expect(warmUpPhase(view, local(1, '12:00'))).toMatchObject({ phase: 2, day_in_phase: 1 });
    expect((await auditsOf('WARM_UP_STARTED', accountId))[0]).toMatchObject({ data: { skip_phase_1: true } });
  });

  it('keeps every limit the Posting page saved', async () => {
    const accountId = await readyAccount('D48 Saved');
    await setFacebookPostingList(t.cloud, [accountId]);
    await setPilotPolicy(t.cloud, t.admin, accountId, {
      allowed_kinds: ['CREATE_LISTING'],
      daily_ramp: [{ CREATE_LISTING: 1 }],
      active_hours: '10:00-16:00',
      creates_per_hour: 2,
    });
    await online();
    startOn();
    const view = await startWarmUp(t.cloud, t.admin, accountId, { skipPhase1: true }, BASE);
    expect(view).toMatchObject({ daily_ramp: [{ CREATE_LISTING: 1 }], create_gap_minutes: [], active_windows: ['10:00-16:00'], creates_per_hour: 2 });
    expect((await auditsOf('WARM_UP_STARTED', accountId))[0]).toMatchObject({ data: { defaults_applied: false, skip_phase_1: true } });
  });

  it('the admin JSON API starts a warm-up and takes skip_phase_1', async () => {
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      const login = await fetch(`${server.url}/v1/admin/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ops@dreidas.test', password: 'admin-pass-1' }),
      });
      expect(login.status).toBe(200);
      const token = String(((await login.json()) as { token: string }).token);
      const start = (accountId: string, body: unknown) =>
        fetch(`${server.url}/v1/admin/pilot/policies/${encodeURIComponent(accountId)}/start-warm-up`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const accountId = await readyAccount('D48 API');
      await online();
      startOn();
      expect((await start(accountId, { skip_phase_1: 'yes' })).status).toBe(400);
      expect((await start(accountId, { skip: true })).status).toBe(400);
      const res = await start(accountId, { skip_phase_1: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ mode: 'UNATTENDED', daily_ramp: WARM_UP_SKIP_RAMP, create_gap_minutes: WARM_UP_SKIP_GAPS });
      expect((await auditsOf('WARM_UP_STARTED', accountId))[0]).toMatchObject({ data: { skip_phase_1: true } });
      // An empty body uses the full ramp.
      const other = await readyAccount('D48 API Full');
      await online();
      const full = await start(other, {});
      expect(full.status).toBe(200);
      expect(await full.json()).toMatchObject({ daily_ramp: WARM_UP_DEFAULT_RAMP });
    } finally {
      await server.close();
    }
  });

  it('keeps saved windows and a saved gap list, and fills only the hourly cap', async () => {
    const accountId = await readyAccount('D48 Windows');
    await setFacebookPostingList(t.cloud, [accountId]);
    await setPilotPolicy(t.cloud, t.admin, accountId, { active_windows: ['08:00-09:00', '18:00-20:00'], daily_ramp: [{ CREATE_LISTING: 3 }], create_gap_minutes: [45] });
    await online();
    startOn();
    const view = await startWarmUp(t.cloud, t.admin, accountId, {}, BASE);
    expect(view).toMatchObject({ daily_ramp: [{ CREATE_LISTING: 3 }], create_gap_minutes: [45], active_windows: ['08:00-09:00', '18:00-20:00'], creates_per_hour: 5 });
  });
});
