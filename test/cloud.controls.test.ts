import { afterEach, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer } from '../src/cloud/server.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import {
  getControls,
  GHL_NOT_STOPPED,
  pauseDealership,
  pausePlatform,
  resumeDealership,
  resumePlatform,
} from '../src/cloud/services/controls.js';
import { scheduleInboxSyncs } from '../src/cloud/services/inbox-schedule.js';
import {
  beginSend,
  claimJob,
  completeJob,
  inboxSchedulerPrincipal,
  requestInboxSync,
  requestListingCreate,
  requestReconcile,
  systemRequestScheduledInboxSync,
} from '../src/cloud/services/jobs.js';
import { approvePlan, planAllDealerships, planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

// Pause and resume of unsafe work (ops-3). Testmarket only: every account here points at our own test app.

const MINUTE = 60_000;
const INBOX = { intervalMs: 15 * MINUTE, jitterMs: 0 };
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };

let t: TestCloud;
const opened: TestCloud[] = [];

afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
});

interface World {
  /** Tenant A's own dealership (t.dealershipId), a second dealership of tenant A, and tenant B's dealership. */
  a: string;
  a2: string;
  b: string;
  tenantB: string;
  adminA: StaffPrincipal;
  operatorA: StaffPrincipal;
  adminB: StaffPrincipal;
}

let userCounter = 0;

async function fresh(): Promise<World> {
  t = await openTestCloud();
  opened.push(t);
  const a2 = (await createDealership(t.cloud, t.tenantId, 'Test Motors A2')).dealership_id;
  const tenantB = (await createTenant(t.cloud, 'Test Tenant B')).tenant_id;
  const b = (await createDealership(t.cloud, tenantB, 'Test Motors B')).dealership_id;
  const user = async (tenantId: string, role: 'tenant_admin' | 'operator') =>
    principalForUser(await createStaffUser(t.cloud, { tenantId, email: `u${++userCounter}@dreidas.test`, role, password: 'controls-pass-1' }));
  return { a: t.dealershipId, a2, b, tenantB, adminA: await user(t.tenantId, 'tenant_admin'), operatorA: await user(t.tenantId, 'operator'), adminB: await user(tenantB, 'tenant_admin') };
}

/** A READY testmarket account on an online box of the dealership, with a vehicle of that dealership. */
async function seller(dealershipId: string) {
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] });
  return { device, account, accountId: String(account['account_id']) };
}

const createFor = async (accountId: string, dealershipId: string) =>
  requestListingCreate(t.cloud, t.admin, { accountId, vehicleId: (await addTestVehicle(t, dealershipId))['vehicle_id'] });

const jobsOf = (dealershipId: string, kind?: string) =>
  t.cloud.db.query<Row>('SELECT * FROM jobs WHERE dealership_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY created_at, job_id', [dealershipId, kind ?? null]);

const audits = (action: string) => t.cloud.db.query<Row>('SELECT * FROM audit_events WHERE action = $1 ORDER BY at, audit_id', [action]);

/** Moves every inbox request of the account back in time, as if `ms` had passed. */
const ageInbox = (accountId: string, ms: number) =>
  t.cloud.db.query("UPDATE business_operations SET created_at = created_at - make_interval(secs => $2) WHERE account_id = $1 AND kind = 'SYNC_INBOX'", [
    accountId,
    ms / 1000,
  ]);

describe('migration 0015_work_controls', () => {
  it('keeps one open pause per dealership and per platform, and ties a dealership row to its own tenant', async () => {
    const w = await fresh();
    const insert = (scope: string, tenantId: string | null, dealershipId: string | null, id: string) =>
      t.cloud.db.query("INSERT INTO work_controls (control_id, scope, tenant_id, dealership_id, reason, paused_by) VALUES ($1, $2, $3, $4, 'test', $5)", [
        id,
        scope,
        tenantId,
        dealershipId,
        t.admin.userId,
      ]);
    await insert('DEALERSHIP', t.tenantId, w.a, 'wc_1');
    await expect(insert('DEALERSHIP', t.tenantId, w.a, 'wc_2')).rejects.toThrow();
    await insert('PLATFORM', null, null, 'wc_3');
    await expect(insert('PLATFORM', null, null, 'wc_4')).rejects.toThrow();
    // A dealership of tenant B named under tenant A, a platform row with a tenant, a dealership row without one.
    await expect(insert('DEALERSHIP', t.tenantId, w.b, 'wc_5')).rejects.toThrow();
    await expect(insert('PLATFORM', t.tenantId, null, 'wc_6')).rejects.toThrow();
    await expect(insert('DEALERSHIP', null, w.a, 'wc_7')).rejects.toThrow();
    await expect(
      t.cloud.db.query("INSERT INTO work_controls (control_id, scope, tenant_id, dealership_id, reason, paused_by) VALUES ('wc_8', 'DEALERSHIP', $1, $2, '', $3)", [
        w.tenantB,
        w.b,
        t.admin.userId,
      ]),
    ).rejects.toThrow();
  });
});

describe('who may pause and resume', () => {
  it('a tenant admin pauses and resumes their own dealership, audited with the reason; pausing again changes nothing', async () => {
    const w = await fresh();
    const first = await pauseDealership(t.cloud, w.adminA, w.a, 'Seller reported a wrong price feed');
    expect(first).toMatchObject({ changed: true, control: { scope: 'DEALERSHIP', tenant_id: t.tenantId, dealership_id: w.a, reason: 'Seller reported a wrong price feed', paused_by: w.adminA.userId } });
    const again = await pauseDealership(t.cloud, w.adminA, w.a, 'Second press');
    expect(again).toMatchObject({ changed: false, control: { reason: 'Seller reported a wrong price feed' } });
    expect(await t.cloud.db.query('SELECT * FROM work_controls')).toHaveLength(1);
    const paused = await audits('WORK_PAUSED');
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ tenant_id: t.tenantId, actor_type: 'staff', actor_id: w.adminA.userId, target: w.a });
    expect(paused[0]!['data']).toEqual({ scope: 'DEALERSHIP', dealership_id: w.a, reason: 'Seller reported a wrong price feed', control_id: first.control!.control_id });

    expect(await getControls(t.cloud, w.adminA)).toMatchObject({ platform: null, dealerships: [{ dealership_id: w.a }], ghl_runner: GHL_NOT_STOPPED });

    const resumed = await resumeDealership(t.cloud, w.adminA, w.a, 'Feed fixed');
    expect(resumed).toMatchObject({ changed: true, control: { resume_reason: 'Feed fixed', resumed_by: w.adminA.userId } });
    expect(await resumeDealership(t.cloud, w.adminA, w.a, 'Again')).toMatchObject({ changed: false, control: null });
    const resumedAudit = await audits('WORK_RESUMED');
    expect(resumedAudit).toHaveLength(1);
    expect(resumedAudit[0]!['data']).toMatchObject({ scope: 'DEALERSHIP', dealership_id: w.a, reason: 'Feed fixed' });
    expect((await getControls(t.cloud, w.adminA)).dealerships).toEqual([]);
  });

  it("refuses another tenant's dealership (404), the platform to a tenant admin (403) and an operator (403); writes nothing", async () => {
    const w = await fresh();
    await expect(pauseDealership(t.cloud, w.adminB, w.a, 'not mine')).rejects.toMatchObject({ status: 404 });
    await expect(pauseDealership(t.cloud, w.adminA, 'dlr_nope', 'missing')).rejects.toMatchObject({ status: 404 });
    await expect(pausePlatform(t.cloud, w.adminA, 'everything')).rejects.toMatchObject({ status: 403, code: 'PLATFORM_ADMIN_ONLY' });
    await expect(pauseDealership(t.cloud, w.operatorA, w.a, 'operator')).rejects.toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    await expect(pauseDealership(t.cloud, w.adminA, w.a, '   ')).rejects.toMatchObject({ status: 400 });
    expect(await t.cloud.db.query('SELECT * FROM work_controls')).toHaveLength(0);
    expect(await audits('WORK_PAUSED')).toHaveLength(0);

    // Once paused, B's admin cannot see it, resume it or learn it exists.
    await pauseDealership(t.cloud, t.admin, w.a, 'platform admin pause');
    await expect(resumeDealership(t.cloud, w.adminB, w.a, 'not mine')).rejects.toMatchObject({ status: 404 });
    await expect(resumePlatform(t.cloud, w.adminA, 'nope')).rejects.toMatchObject({ status: 403 });
    expect((await getControls(t.cloud, w.adminB)).dealerships).toEqual([]);
    expect((await getControls(t.cloud, w.adminA)).dealerships).toHaveLength(1);
    expect((await getControls(t.cloud, t.admin)).dealerships).toHaveLength(1);
    expect(await t.cloud.db.one("SELECT count(*)::int AS n FROM work_controls WHERE resumed_at IS NULL")).toEqual({ n: 1 });
  });

  it('the platform admin pauses and resumes the platform, audited without a tenant; idempotent', async () => {
    await fresh();
    expect((await pausePlatform(t.cloud, t.admin, 'Testmarket incident')).changed).toBe(true);
    expect((await pausePlatform(t.cloud, t.admin, 'again')).changed).toBe(false);
    const paused = await audits('WORK_PAUSED');
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({ tenant_id: null, actor_id: t.admin.userId, target: 'platform' });
    expect(paused[0]!['data']).toMatchObject({ scope: 'PLATFORM', reason: 'Testmarket incident' });
    expect((await getControls(t.cloud, t.admin)).platform).toMatchObject({ scope: 'PLATFORM', reason: 'Testmarket incident' });
    expect((await resumePlatform(t.cloud, t.admin, 'Incident over')).changed).toBe(true);
    expect((await resumePlatform(t.cloud, t.admin, 'again')).changed).toBe(false);
    expect(await audits('WORK_RESUMED')).toHaveLength(1);
    expect((await getControls(t.cloud, t.admin)).platform).toBeNull();
  });
});

describe('claimJob while paused', () => {
  it('a dealership pause holds new side-effect jobs of that dealership only; reads and VERIFY_OPERATION still run', async () => {
    const w = await fresh();
    const sa = await seller(w.a);
    const sa2 = await seller(w.a2);
    const sb = await seller(w.b);
    const createA = await createFor(sa.accountId, w.a);
    const createA2 = await createFor(sa2.accountId, w.a2);
    const createB = await createFor(sb.accountId, w.b);
    await pauseDealership(t.cloud, t.admin, w.a, 'Hold A');

    expect(await claimJob(t.cloud, sa.device)).toBeNull();
    expect((await claimJob(t.cloud, sa2.device))?.job_id).toBe(createA2.job['job_id']);
    expect((await claimJob(t.cloud, sb.device))?.job_id).toBe(createB.job['job_id']);
    // The held job waits, untouched.
    expect(await t.cloud.db.one('SELECT state, attempt_no FROM jobs WHERE job_id = $1', [createA.job['job_id']])).toEqual({ state: 'QUEUED', attempt_no: 0 });

    // A read-only inbox sync a staff member asked for still runs in the paused dealership.
    const inbox = await requestInboxSync(t.cloud, t.admin, sa.accountId);
    const inboxEnv = await claimJob(t.cloud, sa.device);
    expect(inboxEnv?.job_id).toBe(inbox.job['job_id']);
    await completeJob(t.cloud, sa.device, inboxEnv!.job_id, { attempt_no: inboxEnv!.attempt_no, outcome: 'VERIFIED', result: {} });
    expect(await claimJob(t.cloud, sa.device)).toBeNull();

    // Resume: the held create is handed out as before.
    await resumeDealership(t.cloud, t.admin, w.a, 'Done');
    expect((await claimJob(t.cloud, sa.device))?.job_id).toBe(createA.job['job_id']);
  });

  it('a platform pause holds side-effect jobs everywhere, but VERIFY_OPERATION settles an UNKNOWN create', async () => {
    const w = await fresh();
    const sa = await seller(w.a);
    const sb = await seller(w.b);
    const unknown = await createFor(sa.accountId, w.a);
    const env = await claimJob(t.cloud, sa.device);
    await beginSend(t.cloud, sa.device, env!.job_id, env!.attempt_no);
    await completeJob(t.cloud, sa.device, env!.job_id, { attempt_no: env!.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
    await createFor(sa.accountId, w.a);
    await createFor(sb.accountId, w.b);

    await pausePlatform(t.cloud, t.admin, 'Stop everything');
    expect(await claimJob(t.cloud, sb.device)).toBeNull();

    const reconcile = await requestReconcile(t.cloud, t.admin, unknown.job['job_id']);
    const verify = await claimJob(t.cloud, sa.device);
    expect(verify).toMatchObject({ kind: 'VERIFY_OPERATION', job_id: reconcile.job['job_id'] });
    await completeJob(t.cloud, sa.device, verify!.job_id, {
      attempt_no: verify!.attempt_no,
      outcome: 'VERIFIED',
      result: { present: true, matches: true, target_result: { external_listing_id: 'tml_found', external_url: 'http://tm/listings/tml_found' } },
    });
    expect(await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [unknown.job['job_id']])).toEqual({ state: 'VERIFIED' });
    // The other create stays held.
    expect(await claimJob(t.cloud, sa.device)).toBeNull();

    await resumePlatform(t.cloud, t.admin, 'Clear');
    expect((await claimJob(t.cloud, sb.device))?.kind).toBe('CREATE_LISTING');
    expect((await claimJob(t.cloud, sa.device))?.kind).toBe('CREATE_LISTING');
  });

  it('a job already SENDING is not interrupted: it settles as usual and is never handed out again', async () => {
    const w = await fresh();
    const sa = await seller(w.a);
    const job = await createFor(sa.accountId, w.a);
    const env = await claimJob(t.cloud, sa.device);
    await beginSend(t.cloud, sa.device, env!.job_id, env!.attempt_no);
    await pauseDealership(t.cloud, t.admin, w.a, 'Mid-send');
    await pausePlatform(t.cloud, t.admin, 'Mid-send too');

    // The worker may keep the lease alive and finish; the cloud accepts the outcome.
    await beginSend(t.cloud, sa.device, env!.job_id, env!.attempt_no);
    await completeJob(t.cloud, sa.device, env!.job_id, {
      attempt_no: env!.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: 'tml_1', external_url: 'http://tm/listings/tml_1' },
    });
    expect(await t.cloud.db.one('SELECT state, attempt_no FROM jobs WHERE job_id = $1', [job.job['job_id']])).toEqual({ state: 'VERIFIED', attempt_no: 1 });
    expect(await claimJob(t.cloud, sa.device)).toBeNull();
  });
});

describe('the planner and the inbox scheduler while paused', () => {
  it('a paused dealership is not planned; the others are; a platform pause plans nothing anywhere', async () => {
    const w = await fresh();
    for (const d of [w.a, w.a2, w.b]) {
      await setListingPolicy(t.cloud, t.admin, d, ROOMY);
      await seller(d);
      await addTestVehicle(t, d);
    }
    await pauseDealership(t.cloud, t.admin, w.a, 'Hold A');
    const pass = await planAllDealerships(t.cloud);
    const byId = new Map(pass.runs.map((r) => [r.dealershipId, r]));
    expect(byId.get(w.a)).toMatchObject({ paused: 'DEALERSHIP', queued: [], held: [], proposed: [] });
    expect(byId.get(w.a2)!.queued).toHaveLength(1);
    expect(byId.get(w.b)!.queued).toHaveLength(1);
    expect(await t.cloud.db.query('SELECT * FROM listing_plans WHERE dealership_id = $1', [w.a])).toHaveLength(0);
    expect(await jobsOf(w.a)).toHaveLength(0);

    await addTestVehicle(t, w.b);
    await pausePlatform(t.cloud, t.admin, 'Stop');
    const stopped = await planAllDealerships(t.cloud);
    expect(stopped.runs.every((r) => r.paused === 'PLATFORM' || r.paused === 'DEALERSHIP')).toBe(true);
    expect(stopped.runs.flatMap((r) => r.queued)).toEqual([]);
    expect(await jobsOf(w.b, 'CREATE_LISTING')).toHaveLength(1);
  });

  it('approving a proposed plan is refused while its dealership is paused, and works after resume', async () => {
    const w = await fresh();
    await setListingPolicy(t.cloud, t.admin, w.a, { ...ROOMY, approvalMode: 'APPROVE' });
    await seller(w.a);
    await addTestVehicle(t, w.a);
    const run = await planListings(t.cloud, w.a);
    expect(run.proposed).toHaveLength(1);
    await pauseDealership(t.cloud, t.admin, w.a, 'Hold A');
    await expect(approvePlan(t.cloud, t.admin, run.proposed[0]!)).rejects.toMatchObject({ status: 409, reasons: ['WORK_PAUSED'] });
    expect(await jobsOf(w.a)).toHaveLength(0);
    await resumeDealership(t.cloud, t.admin, w.a, 'Go');
    expect((await approvePlan(t.cloud, t.admin, run.proposed[0]!)).queued).toEqual([run.proposed[0]]);
  });

  it('the inbox scheduler skips a paused dealership and, under the lock, a pause that came after its read', async () => {
    const w = await fresh();
    const sa = await seller(w.a);
    const sa2 = await seller(w.a2);
    const sb = await seller(w.b);
    await pauseDealership(t.cloud, t.admin, w.a, 'Hold A');
    const tick = await scheduleInboxSyncs(t.cloud, INBOX);
    expect(tick.scheduled).toBe(2);
    expect(await jobsOf(w.a, 'SYNC_INBOX')).toHaveLength(0);
    expect(await jobsOf(w.a2, 'SYNC_INBOX')).toHaveLength(1);
    expect(await jobsOf(w.b, 'SYNC_INBOX')).toHaveLength(1);

    // The scheduler read the account before the pause; the locked recheck refuses it.
    const skipped = await t.cloud.db.tx((tx) =>
      systemRequestScheduledInboxSync(tx, inboxSchedulerPrincipal(t.tenantId, w.a), {
        accountId: sa.accountId,
        notRequestedSince: new Date().toISOString(),
        onlineWithinSeconds: 600,
      }),
    );
    expect(skipped).toEqual({ skipped: 'PAUSED', created: false });

    await pausePlatform(t.cloud, t.admin, 'Stop');
    for (const s of [sa2, sb]) {
      const env = await claimJob(t.cloud, s.device); // reads still run during a platform pause
      await completeJob(t.cloud, s.device, env!.job_id, { attempt_no: env!.attempt_no, outcome: 'VERIFIED', result: {} });
      await ageInbox(s.accountId, INBOX.intervalMs);
    }
    expect((await scheduleInboxSyncs(t.cloud, INBOX)).scheduled).toBe(0);
  });
});

describe('resume', () => {
  it('restores the previous behaviour with no burst: the next ticks create what an unpaused dealership gets', async () => {
    const w = await fresh();
    // A is paused; A2 is the control that never was. Same policy, accounts and vehicles.
    const sellers = new Map<string, Awaited<ReturnType<typeof seller>>>();
    for (const d of [w.a, w.a2]) {
      await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 2, maxOpenListingsPerAccount: 50 });
      sellers.set(d, await seller(d));
      for (let i = 0; i < 5; i++) await addTestVehicle(t, d);
    }
    await pauseDealership(t.cloud, t.admin, w.a, 'Hold A');
    // Many planner and scheduler ticks pass while A is paused, inbox intervals included.
    for (let i = 0; i < 4; i++) {
      await planListings(t.cloud, w.a);
      await scheduleInboxSyncs(t.cloud, INBOX);
      await ageInbox(sellers.get(w.a)!.accountId, INBOX.intervalMs);
    }
    expect(await jobsOf(w.a)).toHaveLength(0);

    await resumeDealership(t.cloud, t.admin, w.a, 'Go');
    const control = await planListings(t.cloud, w.a2);
    const resumed = await planListings(t.cloud, w.a);
    expect(resumed.queued).toHaveLength(control.queued.length);
    expect(resumed.queued).toHaveLength(2); // the daily cap, not five vehicles' worth
    expect(await jobsOf(w.a, 'CREATE_LISTING')).toHaveLength(2);
    expect((await planListings(t.cloud, w.a)).queued).toHaveLength(0);

    // One inbox sync for A, not one per missed interval; then nothing until the next interval.
    await scheduleInboxSyncs(t.cloud, INBOX);
    expect(await jobsOf(w.a, 'SYNC_INBOX')).toHaveLength(1);
    await scheduleInboxSyncs(t.cloud, INBOX);
    expect(await jobsOf(w.a, 'SYNC_INBOX')).toHaveLength(1);

    // And the worker gets one job at a time per account, as before.
    const first = await claimJob(t.cloud, sellers.get(w.a)!.device);
    expect(first).not.toBeNull();
    expect(await claimJob(t.cloud, sellers.get(w.a)!.device)).toBeNull();
  });
});

describe('admin routes', () => {
  it('GET, pause and resume through /v1/admin/controls, with the tenant and role rules and the GHL note', async () => {
    const w = await fresh();
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      await createStaffUser(t.cloud, { tenantId: w.tenantB, email: 'route-b@dreidas.test', role: 'tenant_admin', password: 'route-b-pass-1' });
      const tokenB = (await staffLogin(t.cloud, 'route-b@dreidas.test', 'route-b-pass-1'))!.token;
      const tokenAdmin = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
      const api = async (token: string | null, method: string, url: string, body?: unknown) => {
        const res = await fetch(server.url + url, {
          method,
          headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, json: text ? JSON.parse(text) : null };
      };

      expect((await api(null, 'GET', '/v1/admin/controls')).status).toBe(401);
      expect((await api(tokenB, 'POST', '/v1/admin/controls/pause', { scope: 'DEALERSHIP', dealership_id: w.a, reason: 'x' })).status).toBe(404);
      expect((await api(tokenB, 'POST', '/v1/admin/controls/pause', { scope: 'PLATFORM', reason: 'x' })).status).toBe(403);
      expect((await api(tokenB, 'POST', '/v1/admin/controls/pause', { scope: 'DEALERSHIP', dealership_id: w.b })).status).toBe(400);

      const paused = await api(tokenB, 'POST', '/v1/admin/controls/pause', { scope: 'DEALERSHIP', dealership_id: w.b, reason: 'Own dealership' });
      expect(paused.status).toBe(200);
      expect(paused.json).toMatchObject({ changed: true, control: { dealership_id: w.b }, ghl_runner: GHL_NOT_STOPPED });
      const platform = await api(tokenAdmin, 'POST', '/v1/admin/controls/pause', { scope: 'PLATFORM', reason: 'All stop' });
      expect(platform.json).toMatchObject({ changed: true, control: { scope: 'PLATFORM' }, ghl_runner: GHL_NOT_STOPPED });

      const seenByB = await api(tokenB, 'GET', '/v1/admin/controls');
      expect(seenByB.status).toBe(200);
      expect(seenByB.json).toMatchObject({ platform: { scope: 'PLATFORM', reason: 'All stop' }, dealerships: [{ dealership_id: w.b }], ghl_runner: GHL_NOT_STOPPED });
      expect((await api(tokenAdmin, 'GET', '/v1/admin/controls')).json.dealerships).toHaveLength(1);

      expect((await api(tokenAdmin, 'POST', '/v1/admin/controls/resume', { scope: 'PLATFORM', reason: 'Clear' })).json).toMatchObject({ changed: true });
      expect((await api(tokenB, 'POST', '/v1/admin/controls/resume', { scope: 'DEALERSHIP', dealership_id: w.b, reason: 'Clear' })).json).toMatchObject({ changed: true });
      expect((await api(tokenB, 'GET', '/v1/admin/controls')).json).toMatchObject({ platform: null, dealerships: [] });
    } finally {
      await server.close();
    }
  });
});
