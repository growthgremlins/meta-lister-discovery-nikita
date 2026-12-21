import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { planAllDealerships, planListings, setListingPolicy, startListingPlanner } from '../src/cloud/services/listing-planner/index.js';
import { SLOW_PASS_MS } from '../src/cloud/services/listing-planner/loop.js';
import type { Logger, LogLevel } from '../src/shared/log.js';
import { setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * fix-cloud-freeze-planner-bloat. Live 2026-12-03 (cloudhost, cloud 92cc39d, PGlite): with 624 vehicles and a Facebook
 * account at its daily limit, every planner pass (each 60 s) tried every vehicle's create behind a savepoint: a listing,
 * an operation, a job and (auto-assign) a pilot assignment were inserted, the unattended policy refused, and all of it
 * was rolled back. PGlite has no autovacuum, so the dead rows piled up (jobs 892 MB for 59 rows) and each pass's
 * bitmap scans held the event loop for most of the hour.
 *
 * An idle pass (nothing to change) must write nothing: no insert, update or delete, committed or rolled back, so no
 * dead tuple either. Measured with the cumulative statistics (pg_stat_user_tables), flushed before each read.
 *
 * SIMULATED: the Facebook account is a row in the test database; nothing talks to Facebook. Clocks are injected.
 * Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@planner-idle.test', role: 'tenant_admin', password: 'owner-pass-SECRET-idle' }),
  );
});

afterAll(async () => {
  await t?.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
  t.cloud.config.pilotAutoAssign = false;
});

const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 1000 };
/** Day 1 of the ramp in America/Chicago: 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (minutesFromBase: number) => new Date(BASE.getTime() + minutesFromBase * 60_000);

/** A dealership with one READY Facebook account under an UNATTENDED policy of one create a day, auto-assign on (as live). */
async function pilotDealership(): Promise<{ dealershipId: string; accountId: string }> {
  const dealershipId = (await createDealership(t.cloud, t.tenantId, `Idle Planner Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, dealershipId, ROOMY);
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Idle Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `planner.idle.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  const accountId = account['account_id'] as string;
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [accountId]);
  t.cloud.config.pilotUnattended = true;
  t.cloud.config.pilotAutoAssign = true;
  await setPilotPolicy(t.cloud, tenantAdmin, accountId, { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }], active_hours: '00:00-24:00' });
  await setPilotUnattended(t.cloud, t.admin, accountId, { on: true, acceptanceRef: 'fix-cloud-freeze-planner-bloat (SIMULATED)' }, BASE);
  return { dealershipId, accountId };
}

/** Adds `n` complete in-stock vehicles to the dealership: one through the service, the rest copied from it in SQL. */
async function addVehicles(dealershipId: string, n: number): Promise<void> {
  const source = await addTestVehicle(t, dealershipId);
  if (n <= 1) return;
  const tag = newId('c').replace(/[^a-z0-9]/gi, '').slice(-8);
  const columns = async (table: string) =>
    (
      await t.cloud.db.query<{ column_name: string }>(
        'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position',
        [table],
      )
    ).map((c) => c.column_name);
  const vehicleCols = await columns('vehicles');
  const vehicleExpr = (c: string): string => {
    if (c === 'vehicle_id') return `'veh_${tag}_' || g`;
    if (c === 'vin') return `'2T1BURHE' || lpad(g::text, 9, '0')`;
    if (c === 'stock_number') return `'S${tag}' || g`;
    if (c === 'created_at') return `v.created_at + g * interval '1 millisecond'`;
    return `v.${c}`;
  };
  await t.cloud.db.query(
    `INSERT INTO vehicles (${vehicleCols.join(', ')}) SELECT ${vehicleCols.map(vehicleExpr).join(', ')} FROM vehicles v, generate_series(1, $1::int) g WHERE v.vehicle_id = $2`,
    [n - 1, source.vehicle_id],
  );
  const photoCols = await columns('vehicle_photos');
  const photoExpr = (c: string): string => (c === 'photo_id' ? `p.photo_id || '_${tag}_' || g` : c === 'vehicle_id' ? `'veh_${tag}_' || g` : `p.${c}`);
  await t.cloud.db.query(
    `INSERT INTO vehicle_photos (${photoCols.join(', ')}) SELECT ${photoCols.map(photoExpr).join(', ')} FROM vehicle_photos p, generate_series(1, $1::int) g WHERE p.vehicle_id = $2`,
    [n - 1, source.vehicle_id],
  );
}

/** Rows inserted, updated and deleted (committed or rolled back) and dead tuples, per table, after a stats flush. */
async function writeCounters(): Promise<Map<string, string>> {
  await t.cloud.db.query('SELECT pg_stat_force_next_flush()');
  await t.cloud.db.query('SELECT pg_stat_clear_snapshot()');
  const rows = await t.cloud.db.query<Row>('SELECT relname, n_tup_ins, n_tup_upd, n_tup_del, n_dead_tup FROM pg_stat_user_tables ORDER BY relname');
  return new Map(rows.map((r) => [r['relname'] as string, `ins=${r['n_tup_ins']} upd=${r['n_tup_upd']} del=${r['n_tup_del']} dead=${r['n_dead_tup']}`]));
}

const changed = (before: Map<string, string>, after: Map<string, string>) =>
  [...after].filter(([table, value]) => before.get(table) !== value).map(([table, value]) => `${table}: ${before.get(table)} -> ${value}`);

describe('an idle planner pass writes nothing (fix-cloud-freeze-planner-bloat)', () => {
  it('with a Facebook account at its daily limit, passes after the first insert, update, delete and roll back nothing', async () => {
    const { dealershipId, accountId } = await pilotDealership();
    await addVehicles(dealershipId, 12);

    const first = await planListings(t.cloud, dealershipId, at(0));
    expect(first.queued).toHaveLength(1); // the day's one create
    expect(first.held).toHaveLength(11);
    const held = await t.cloud.db.query("SELECT hold_reasons, detail FROM listing_plans WHERE dealership_id = $1 AND state = 'HELD'", [dealershipId]);
    expect(held).toHaveLength(11);
    for (const plan of held) {
      expect(plan['hold_reasons']).toEqual(['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT']);
      expect(plan['detail']).toEqual({ accounts: { [accountId]: ['ACCOUNT_AT_DAILY_LIMIT'] } });
    }

    const before = await writeCounters();
    for (const minute of [1, 2, 3]) {
      const run = await planListings(t.cloud, dealershipId, at(minute));
      expect(run.queued).toEqual([]);
      expect(run.held).toHaveLength(11);
    }
    const after = await writeCounters();
    expect(changed(before, after)).toEqual([]);
  });

  it('the next day, after idle passes, queues the next create and holds the rest as before', async () => {
    const { dealershipId, accountId } = await pilotDealership();
    await addVehicles(dealershipId, 4);
    expect((await planListings(t.cloud, dealershipId, at(0))).queued).toHaveLength(1);
    for (const minute of [1, 2]) expect((await planListings(t.cloud, dealershipId, at(minute))).queued).toEqual([]);
    // 2026-11-19 10:00 Chicago: day 2 of the ramp, one more create.
    const nextDay = await planListings(t.cloud, dealershipId, at(24 * 60));
    expect(nextDay.queued).toHaveLength(1);
    expect(nextDay.held).toHaveLength(2);
    const held = await t.cloud.db.query("SELECT hold_reasons, detail FROM listing_plans WHERE dealership_id = $1 AND state = 'HELD'", [dealershipId]);
    expect(held.map((p) => p['hold_reasons'])).toEqual([
      ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'],
      ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'],
    ]);
    for (const plan of held) expect(plan['detail']).toEqual({ accounts: { [accountId]: ['ACCOUNT_AT_DAILY_LIMIT'] } });
  });

  it('a whole periodic pass (listings and Phase 1) over an idle dealership writes nothing', async () => {
    const { dealershipId } = await pilotDealership();
    await addVehicles(dealershipId, 5);
    await planAllDealerships(t.cloud, at(0));
    await planAllDealerships(t.cloud, at(1));

    const before = await writeCounters();
    await planAllDealerships(t.cloud, at(2));
    await planAllDealerships(t.cloud, at(3));
    expect(changed(before, await writeCounters())).toEqual([]);
  });
});

/** The budget of one idle pass over about 1000 vehicles on PGlite (the live freeze: 624 vehicles, minutes per pass). */
const IDLE_PASS_BUDGET_MS = 3_000;

describe('the cost of an idle pass (fix-cloud-freeze-planner-bloat)', () => {
  it(`an idle pass over 1000 vehicles stays inside ${IDLE_PASS_BUDGET_MS} ms`, { timeout: 300_000 }, async () => {
    const { dealershipId } = await pilotDealership();
    await addVehicles(dealershipId, 1000);
    const first = await planListings(t.cloud, dealershipId, at(0));
    expect(first.queued).toHaveLength(1);
    expect(first.held).toHaveLength(999);

    const started = performance.now();
    const idle = await planListings(t.cloud, dealershipId, at(1));
    const elapsed = performance.now() - started;
    expect(idle.held).toHaveLength(999);
    expect(idle.queued).toEqual([]);
    expect(elapsed).toBeLessThan(IDLE_PASS_BUDGET_MS);
  });
});

/** A logger that keeps its records. */
function recordingLogger(): { logger: Logger; records: { level: LogLevel; msg: string; fields: Record<string, unknown> }[] } {
  const records: { level: LogLevel; msg: string; fields: Record<string, unknown> }[] = [];
  const logger: Logger = { log: (level, msg, fields = {}) => void records.push({ level, msg, fields }), child: () => logger };
  return { logger, records };
}

describe('a slow planner pass is logged (fix-cloud-freeze-planner-bloat)', () => {
  it(`logs at info, with its duration and vehicle count, a pass longer than ${SLOW_PASS_MS} ms, and nothing for a fast one`, async () => {
    const { dealershipId } = await pilotDealership();
    await addVehicles(dealershipId, 3);
    const { logger, records } = recordingLogger();
    let ms = 0;
    let step = 2_500;
    const loop = startListingPlanner({ cloud: t.cloud, intervalMs: 0, logger, clock: () => (ms += step) });
    try {
      const run = await loop.planDealership(dealershipId);
      expect(run?.vehicles).toBe(3);
      const all = await loop.runOnce();
      const vehicles = all!.runs.reduce((n, r) => n + r.vehicles, 0);
      expect(vehicles).toBeGreaterThanOrEqual(3);
      const slow = records.filter((r) => r.msg === 'listing planner pass slow');
      expect(slow).toEqual([
        { level: 'info', msg: 'listing planner pass slow', fields: { durationMs: 2_500, vehicles: 3, dealershipId } },
        { level: 'info', msg: 'listing planner pass slow', fields: { durationMs: 2_500, vehicles } },
      ]);

      step = 1_000;
      await loop.planDealership(dealershipId);
      await loop.runOnce();
      expect(records.filter((r) => r.msg === 'listing planner pass slow')).toHaveLength(2);
    } finally {
      await loop.close();
    }
  });
});
