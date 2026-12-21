import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { APPROVAL_MODE_WORDS, HOLD_REASON_WORDS, PLAN_REFUSAL_WORDS } from '../src/cloud/dashboard/listing-words.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { beginSend, claimJob, completeJob } from '../src/cloud/services/jobs.js';
import {
  approveAllPlans,
  approvePlan,
  DEFAULT_LISTING_POLICY,
  getListingPolicy,
  planDealershipNow,
  planListings,
  REJECTED_BY_STAFF,
  rejectPlan,
  setListingPolicy,
} from '../src/cloud/services/listing-planner/index.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { CookieClient } from './helpers/http-client.js';

/*
 * Listing plan approval per dealership (program task lst-2-plan-approval): in APPROVE mode a new create waits as
 * PROPOSED until staff approve it through the planner's own path; updates and retirements of listings that are out
 * stay automatic. Testmarket only: every account points at the local test app address the helpers use, the only server
 * is the cloud on 127.0.0.1 port 0, and nothing here talks to any network.
 */

let t: TestCloud;
let server: CloudServer;

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const HOUR = 3_600_000;
const ROOMY = { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 };
const PASSWORD = 'fixture-staff-password-1';
let staffCounter = 0;

async function dealership(tenantId = t.tenantId): Promise<string> {
  return (await createDealership(t.cloud, tenantId, `Approval Motors ${newId('x')}`))['dealership_id'];
}

async function seller(dealershipId: string): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  return { device, account: await addTestAccount(t, device) };
}

/** A dealership in APPROVE mode with one READY account and roomy caps. */
async function approvingDealership(tenantId = t.tenantId, patch: Record<string, unknown> = {}) {
  const d = await dealership(tenantId);
  const s = await seller(d);
  await setListingPolicy(t.cloud, t.admin, d, { ...ROOMY, approvalMode: 'APPROVE', ...patch });
  return { d, ...s };
}

const plansOf = (vehicleId: string) => t.cloud.db.query('SELECT * FROM listing_plans WHERE vehicle_id = $1 ORDER BY created_at, plan_id', [vehicleId]);
const planRow = async (planId: string) => (await t.cloud.db.one('SELECT * FROM listing_plans WHERE plan_id = $1', [planId]))!;

/** Everything an approval may write; a refused one must leave all of it as it was. */
async function work(dealershipId: string) {
  const all = (sql: string) => t.cloud.db.query(sql, [dealershipId]);
  return {
    plans: await all('SELECT * FROM listing_plans WHERE dealership_id = $1 ORDER BY plan_id'),
    listings: await all('SELECT * FROM listings WHERE dealership_id = $1 ORDER BY listing_id'),
    operations: await all('SELECT * FROM business_operations WHERE dealership_id = $1 ORDER BY operation_id'),
    jobs: await all('SELECT * FROM jobs WHERE dealership_id = $1 ORDER BY job_id'),
  };
}

async function verifyNextJob(device: DevicePrincipal) {
  const envelope = (await claimJob(t.cloud, device))!;
  expect(envelope).not.toBeNull();
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: newId('ext') } });
  return envelope;
}

const staffAudits = (action: string, target: string) =>
  t.cloud.db.query("SELECT actor_type, actor_id, data FROM audit_events WHERE action = $1 AND target = $2 AND actor_type = 'staff'", [action, target]);

async function staffOf(tenantId: string | null, role: 'platform_admin' | 'tenant_admin' | 'operator' = 'tenant_admin') {
  const who = { email: `approval-staff${++staffCounter}@dashboard.test`, password: PASSWORD };
  const user = await createStaffUser(t.cloud, { tenantId, email: who.email, role, password: who.password });
  return { ...who, principal: principalForUser(user) as StaffPrincipal };
}

describe('migration 0014_listing_approval', () => {
  it('adds an approval mode that is AUTO by default and refuses anything else', async () => {
    const d = await dealership();
    await t.cloud.db.query('INSERT INTO listing_policies (dealership_id, tenant_id) VALUES ($1, $2)', [d, t.tenantId]);
    expect((await t.cloud.db.one('SELECT approval_mode FROM listing_policies WHERE dealership_id = $1', [d]))!['approval_mode']).toBe('AUTO');
    await expect(t.cloud.db.query("UPDATE listing_policies SET approval_mode = 'MAYBE' WHERE dealership_id = $1", [d])).rejects.toThrow(/listing_policies_approval_mode/);
    expect(DEFAULT_LISTING_POLICY.approval_mode).toBe('AUTO');
    expect((await getListingPolicy(t.cloud, t.admin, await dealership()))['approval_mode']).toBe('AUTO');
  });
});

describe('approval mode on the listing policy', () => {
  it('is AUTO unless staff choose APPROVE, is kept when a change leaves it out, and refuses other values', async () => {
    const d = await dealership();
    await setListingPolicy(t.cloud, t.admin, d, { approvalMode: 'APPROVE' });
    expect(await setListingPolicy(t.cloud, t.admin, d, { dailyCreateCapPerAccount: 3 })).toMatchObject({ approval_mode: 'APPROVE', daily_create_cap_per_account: 3 });
    await expect(setListingPolicy(t.cloud, t.admin, d, { approvalMode: 'SOMETIMES' })).rejects.toMatchObject({ status: 400 });
    expect(await setListingPolicy(t.cloud, t.admin, d, { approvalMode: 'AUTO' })).toMatchObject({ approval_mode: 'AUTO' });
  });

  it('AUTO queues a new create straight away, as before', async () => {
    const d = await dealership();
    await seller(d);
    await setListingPolicy(t.cloud, t.admin, d, ROOMY);
    const vehicle = await addTestVehicle(t, d);
    const run = await planListings(t.cloud, d, new Date());
    expect(run.queued).toHaveLength(1);
    expect(run.proposed).toEqual([]);
    expect((await plansOf(vehicle['vehicle_id']))[0]).toMatchObject({ state: 'QUEUED' });
  });
});

describe('APPROVE mode in the planner', () => {
  it('proposes a create that could go, queues nothing, and writes nothing more when run again', async () => {
    const { d } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const now = new Date();
    const run = await planListings(t.cloud, d, now);
    expect(run.queued).toEqual([]);
    expect(run.proposed).toHaveLength(1);
    const [plan] = await plansOf(vehicle['vehicle_id']);
    expect(plan).toMatchObject({ plan_id: run.proposed[0], state: 'PROPOSED', intent: 'CREATE', account_id: null, operation_id: null, hold_reasons: [] });
    const before = await work(d);
    expect(before.listings).toEqual([]);
    expect(before.jobs).toEqual([]);
    const again = await planListings(t.cloud, d, new Date(now.getTime() + 1000));
    expect(again.proposed).toEqual(run.proposed);
    expect(await work(d)).toEqual(before);
  });

  it('still holds a vehicle that is not ready or has no account, with the usual reasons', async () => {
    const d = await dealership();
    await setListingPolicy(t.cloud, t.admin, d, { ...ROOMY, approvalMode: 'APPROVE' });
    const vehicle = await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    expect((await plansOf(vehicle['vehicle_id']))[0]).toMatchObject({ state: 'HELD', hold_reasons: ['NO_ELIGIBLE_ACCOUNT'] });
    await seller(d);
    await planListings(t.cloud, d, new Date());
    expect((await plansOf(vehicle['vehicle_id']))[0]).toMatchObject({ state: 'PROPOSED', hold_reasons: [] });
  });

  it('keeps updates and retirements of a live listing automatic', async () => {
    const { d, device } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const [proposed] = (await planListings(t.cloud, d, new Date())).proposed;
    await approvePlan(t.cloud, t.admin, proposed!);
    await verifyNextJob(device);
    const listing = (await t.cloud.db.one('SELECT * FROM listings WHERE vehicle_id = $1', [vehicle['vehicle_id']]))!;
    expect(listing['status']).toBe('LIVE');

    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { priceCents: 1_899_500 });
    const update = await planListings(t.cloud, d, new Date());
    expect(update.proposed).toEqual([]);
    expect(update.queued).toHaveLength(1);
    expect(await planRow(update.queued[0]!)).toMatchObject({ intent: 'UPDATE', state: 'QUEUED', listing_id: listing['listing_id'] });
    await verifyNextJob(device);

    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { status: 'SOLD' });
    const retire = await planListings(t.cloud, d, new Date());
    expect(retire.proposed).toEqual([]);
    expect(retire.queued).toHaveLength(1);
    expect(await planRow(retire.queued[0]!)).toMatchObject({ intent: 'RETIRE', state: 'QUEUED', listing_id: listing['listing_id'] });
  });

  it('queues a proposed plan once the dealership goes back to AUTO', async () => {
    const { d } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const [proposed] = (await planListings(t.cloud, d, new Date())).proposed;
    await setListingPolicy(t.cloud, t.admin, d, { approvalMode: 'AUTO' });
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([proposed]);
    expect((await plansOf(vehicle['vehicle_id']))[0]).toMatchObject({ state: 'QUEUED' });
  });
});

describe('approve', () => {
  it('queues the plan through the planner and audits the staff member', async () => {
    const { d, account } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const [planId] = (await planListings(t.cloud, d, new Date())).proposed;
    const result = await approvePlan(t.cloud, t.admin, planId!);
    expect(result.queued).toEqual([planId]);
    const plan = await planRow(planId!);
    expect(plan).toMatchObject({ state: 'QUEUED', account_id: account['account_id'] });
    const job = (await t.cloud.db.one('SELECT * FROM jobs WHERE operation_id = $1', [plan['operation_id']]))!;
    expect(job).toMatchObject({ kind: 'CREATE_LISTING', state: 'QUEUED' });
    expect(await staffAudits('PLAN_APPROVED', planId!)).toMatchObject([{ actor_id: t.admin.userId }]);
    // The planner's own PLAN_QUEUED audit is there as well.
    expect(await t.cloud.db.one("SELECT 1 AS one FROM audit_events WHERE action = 'PLAN_QUEUED' AND target = $1", [planId])).toBeTruthy();
    // A second approval finds nothing to approve and adds no job.
    await expect(approvePlan(t.cloud, t.admin, planId!)).rejects.toMatchObject({ status: 409, code: 'PLAN_NOT_APPROVED', reasons: ['NOT_PROPOSED'] });
    expect(await t.cloud.db.query('SELECT job_id FROM jobs WHERE dealership_id = $1', [d])).toHaveLength(1);
    void vehicle;
  });

  it('refuses a plan whose vehicle went SOLD while it waited, and queues nothing', async () => {
    const { d } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const [planId] = (await planListings(t.cloud, d, new Date())).proposed;
    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { status: 'SOLD' });
    const before = await work(d);
    await expect(approvePlan(t.cloud, t.admin, planId!)).rejects.toMatchObject({ status: 409, code: 'PLAN_NOT_APPROVED', reasons: ['VEHICLE_NOT_IN_STOCK'] });
    expect(await work(d)).toEqual(before);
    expect(PLAN_REFUSAL_WORDS['VEHICLE_NOT_IN_STOCK']).toMatch(/no longer in stock/);
    expect(await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'PLAN_APPROVAL_REFUSED' AND target = $1", [planId])).toMatchObject([
      { data: { reasons: ['VEHICLE_NOT_IN_STOCK'] } },
    ]);
    // The next planner run closes it as it would any plan of a sold car.
    await planListings(t.cloud, d, new Date());
    expect(await planRow(planId!)).toMatchObject({ state: 'CANCELLED' });
  });

  it('refuses a plan whose vehicle lost what it needs, with the hold reason', async () => {
    const { d } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const [planId] = (await planListings(t.cloud, d, new Date())).proposed;
    await t.cloud.db.query('UPDATE vehicle_photos SET retired_at = now() WHERE vehicle_id = $1', [vehicle['vehicle_id']]);
    const before = await work(d);
    await expect(approvePlan(t.cloud, t.admin, planId!)).rejects.toMatchObject({ status: 409, reasons: ['NO_ACTIVE_PHOTO'] });
    expect(await work(d)).toEqual(before);
  });

  it('keeps the daily cap: approve-all queues what the caps allow and leaves the rest waiting for approval', async () => {
    const { d } = await approvingDealership(t.tenantId, { dailyCreateCapPerAccount: 1 });
    await addTestVehicle(t, d);
    await addTestVehicle(t, d);
    const run = await planListings(t.cloud, d, new Date());
    expect(run.proposed).toHaveLength(2);
    const result = await approveAllPlans(t.cloud, t.admin, d);
    expect(result.approved.map((a) => a.planId)).toEqual([run.proposed[0]]);
    expect(result.refused).toEqual([{ planId: run.proposed[1], reasons: ['NO_ELIGIBLE_ACCOUNT', 'ACCOUNT_AT_DAILY_LIMIT'] }]);
    expect(await planRow(run.proposed[1]!)).toMatchObject({ state: 'PROPOSED' });
    expect(await t.cloud.db.query('SELECT job_id FROM jobs WHERE dealership_id = $1', [d])).toHaveLength(1);
    expect(await staffAudits('PLANS_APPROVED_ALL', d)).toMatchObject([{ actor_id: t.admin.userId, data: { approved: 1, refused: 1 } }]);
  });

  it('approve-all touches one dealership only', async () => {
    const one = await approvingDealership();
    const two = await approvingDealership();
    await addTestVehicle(t, one.d);
    const v2 = await addTestVehicle(t, two.d);
    await planListings(t.cloud, one.d, new Date());
    const [p2] = (await planListings(t.cloud, two.d, new Date())).proposed;
    const result = await approveAllPlans(t.cloud, t.admin, one.d);
    expect(result.approved).toHaveLength(1);
    expect(await planRow(p2!)).toMatchObject({ state: 'PROPOSED' });
    expect(await t.cloud.db.query('SELECT job_id FROM jobs WHERE dealership_id = $1', [two.d])).toEqual([]);
    void v2;
  });
});

describe('reject', () => {
  it('holds the plan as REJECTED_BY_STAFF until the vehicle changes, then proposes it again', async () => {
    const { d } = await approvingDealership();
    const vehicle = await addTestVehicle(t, d);
    const [planId] = (await planListings(t.cloud, d, new Date())).proposed;
    await rejectPlan(t.cloud, t.admin, planId!);
    expect(await planRow(planId!)).toMatchObject({ state: 'HELD', hold_reasons: [REJECTED_BY_STAFF] });
    expect(HOLD_REASON_WORDS[REJECTED_BY_STAFF]).toBeTruthy();
    expect(await staffAudits('PLAN_REJECTED', planId!)).toMatchObject([{ actor_id: t.admin.userId }]);

    const before = await work(d);
    const run = await planListings(t.cloud, d, new Date(Date.now() + HOUR));
    expect(run.proposed).toEqual([]);
    expect(run.held).toEqual([planId]);
    expect(await work(d)).toEqual(before);
    // Not approvable while rejected, and AUTO does not override a rejection either.
    await expect(approvePlan(t.cloud, t.admin, planId!)).rejects.toMatchObject({ status: 409 });
    await setListingPolicy(t.cloud, t.admin, d, { approvalMode: 'AUTO' });
    expect((await planListings(t.cloud, d, new Date())).queued).toEqual([]);
    await setListingPolicy(t.cloud, t.admin, d, { approvalMode: 'APPROVE' });

    await updateVehicle(t.cloud, t.admin, vehicle['vehicle_id'], { priceCents: 1_799_500 });
    const changed = await planListings(t.cloud, d, new Date());
    expect(changed.proposed).toEqual([planId]);
    expect(await planRow(planId!)).toMatchObject({ state: 'PROPOSED', hold_reasons: [] });
  });

  it('refuses a plan that is not waiting for approval', async () => {
    const d = await dealership();
    await seller(d);
    await setListingPolicy(t.cloud, t.admin, d, ROOMY);
    await addTestVehicle(t, d);
    const [queued] = (await planListings(t.cloud, d, new Date())).queued;
    const before = await planRow(queued!);
    await expect(rejectPlan(t.cloud, t.admin, queued!)).rejects.toMatchObject({ status: 409, code: 'PLAN_NOT_PROPOSED' });
    expect(await planRow(queued!)).toEqual(before);
  });
});

describe('plan now', () => {
  it('runs the planner once for the dealership and audits who asked', async () => {
    const { d } = await approvingDealership();
    await addTestVehicle(t, d);
    const run = await planDealershipNow(t.cloud, t.admin, d);
    expect(run.proposed).toHaveLength(1);
    expect(await staffAudits('LISTING_PLAN_RUN', d)).toMatchObject([{ actor_id: t.admin.userId, data: { proposed: 1, queued: 0 } }]);
  });
});

describe('tenant isolation', () => {
  it("another tenant's plans and dealerships answer 404 and stay as they were", async () => {
    const { d } = await approvingDealership();
    await addTestVehicle(t, d);
    await addTestVehicle(t, d);
    const [p1, p2] = (await planListings(t.cloud, d, new Date())).proposed;
    const tenant2 = await createTenant(t.cloud, `Approval Tenant ${newId('x')}`);
    const outsider = (await staffOf(tenant2['tenant_id'])).principal;
    const before = await work(d);
    await expect(approvePlan(t.cloud, outsider, p1!)).rejects.toMatchObject({ status: 404 });
    await expect(rejectPlan(t.cloud, outsider, p2!)).rejects.toMatchObject({ status: 404 });
    await expect(approveAllPlans(t.cloud, outsider, d)).rejects.toMatchObject({ status: 404 });
    await expect(planDealershipNow(t.cloud, outsider, d)).rejects.toMatchObject({ status: 404 });
    await expect(approvePlan(t.cloud, t.admin, 'lpl_missing')).rejects.toMatchObject({ status: 404 });
    expect(await work(d)).toEqual(before);
  });
});

describe('plans page actions', () => {
  function csrfFrom(html: string): string {
    const match = /name="csrf" value="([^"]+)"/.exec(html);
    if (!match) throw new Error('no csrf field on the page');
    return match[1]!;
  }

  async function signIn(who: { email: string; password: string }) {
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
    expect(res.status).toBe(303);
    return { client, csrf: csrfToken(t.cloud, client.cookies.get('ml_staff')!) };
  }

  let tenantB: string;
  let own: Awaited<ReturnType<typeof approvingDealership>>;
  let operator: Awaited<ReturnType<typeof signIn>>;
  let admin: Awaited<ReturnType<typeof signIn>>;
  let foreign: Awaited<ReturnType<typeof signIn>>;

  beforeAll(async () => {
    tenantB = (await createTenant(t.cloud, `Page Tenant ${newId('x')}`))['tenant_id'];
    own = await approvingDealership();
    operator = await signIn(await staffOf(t.tenantId, 'operator'));
    admin = await signIn(await staffOf(t.tenantId, 'tenant_admin'));
    foreign = await signIn(await staffOf(tenantB, 'tenant_admin'));
  });

  /** Adds n vehicles and plans them: the plans that wait for approval in the dealership, oldest first. */
  async function proposedPlans(n: number, d = own.d): Promise<string[]> {
    for (let i = 0; i < n; i++) await addTestVehicle(t, d);
    await planListings(t.cloud, d, new Date());
    return (await t.cloud.db.query("SELECT plan_id FROM listing_plans WHERE dealership_id = $1 AND state = 'PROPOSED' ORDER BY created_at, plan_id", [d])).map(
      (r) => r['plan_id'] as string,
    );
  }

  it('shows approve and reject buttons on planned rows and the dealership actions, each with a CSRF field', async () => {
    const [planId] = await proposedPlans(1);
    const res = await operator.client.request(`/admin/plans?dealership=${own.d}`);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain(`action="/admin/plans/${planId}/approve"`);
    expect(body).toContain(`action="/admin/plans/${planId}/reject"`);
    expect(body).toContain(`action="/admin/plans/dealership/${own.d}/approve-all"`);
    expect(body).toContain(`action="/admin/plans/dealership/${own.d}/plan-now"`);
    const forms = body.match(/<form method="post"[\s\S]*?<\/form>/g) ?? [];
    expect(forms.length).toBeGreaterThanOrEqual(4);
    for (const f of forms) expect(f).toContain('name="csrf"');
  });

  it('refuses every action without CSRF or with a wrong one, and changes nothing', async () => {
    const [planId] = await proposedPlans(1);
    const before = await work(own.d);
    const paths = [`/admin/plans/${planId}/approve`, `/admin/plans/${planId}/reject`, `/admin/plans/dealership/${own.d}/approve-all`, `/admin/plans/dealership/${own.d}/plan-now`];
    for (const path of paths) {
      expect((await operator.client.postForm(path, {})).status, path).toBe(403);
      expect((await operator.client.postForm(path, { csrf: 'wrong' })).status, path).toBe(403);
      expect((await operator.client.postForm(path, { csrf: foreign.csrf })).status, path).toBe(403);
    }
    expect(await work(own.d)).toEqual(before);
  });

  it("answers 404 to another tenant's plan and dealership, and changes nothing", async () => {
    const [planId] = await proposedPlans(1);
    const before = await work(own.d);
    for (const path of [`/admin/plans/${planId}/approve`, `/admin/plans/${planId}/reject`, `/admin/plans/dealership/${own.d}/approve-all`, `/admin/plans/dealership/${own.d}/plan-now`]) {
      expect((await foreign.client.postForm(path, { csrf: foreign.csrf })).status, path).toBe(404);
    }
    expect(await work(own.d)).toEqual(before);
  });

  it('an operator approves, rejects, approves all and plans now', async () => {
    const mine = await approvingDealership();
    const [a, b] = await proposedPlans(2, mine.d);
    const approved = await operator.client.postForm(`/admin/plans/${a}/approve`, { csrf: operator.csrf });
    expect(approved.status).toBe(303);
    expect(approved.headers.get('location')).toBe(`/admin/plans?dealership=${mine.d}`);
    expect(await planRow(a!)).toMatchObject({ state: 'QUEUED' });
    const rejected = await operator.client.postForm(`/admin/plans/${b}/reject`, { csrf: operator.csrf });
    expect(rejected.status).toBe(303);
    expect(await planRow(b!)).toMatchObject({ state: 'HELD', hold_reasons: [REJECTED_BY_STAFF] });

    const [c] = await proposedPlans(1, mine.d);
    const all = await operator.client.postForm(`/admin/plans/dealership/${mine.d}/approve-all`, { csrf: operator.csrf });
    expect(all.status).toBe(200);
    expect(await all.text()).toContain('1 plan sent to the box');
    expect(await planRow(c!)).toMatchObject({ state: 'QUEUED' });

    await addTestVehicle(t, mine.d);
    const now = await operator.client.postForm(`/admin/plans/dealership/${mine.d}/plan-now`, { csrf: operator.csrf });
    expect(now.status).toBe(200);
    expect(await now.text()).toContain('1 plan waits for approval');
    expect(await staffAudits('LISTING_PLAN_RUN', mine.d)).toHaveLength(1);
  });

  it('a refused approval says why in plain words and queues nothing', async () => {
    const [planId] = await proposedPlans(1);
    const plan = await planRow(planId!);
    await updateVehicle(t.cloud, t.admin, plan['vehicle_id'], { status: 'SOLD' });
    const before = await work(own.d);
    const res = await operator.client.postForm(`/admin/plans/${planId}/approve`, { csrf: operator.csrf });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(PLAN_REFUSAL_WORDS['VEHICLE_NOT_IN_STOCK']!);
    expect(await work(own.d)).toEqual(before);
  });

  it('the policy page sets the approval mode for an admin and keeps it when the field is left out', async () => {
    const d = await dealership();
    const form = {
      csrf: admin.csrf,
      assignment_strategy: 'LEAST_LOADED',
      pinned_account_id: '',
      listings_per_vehicle: '1',
      max_open_listings_per_account: '10',
      daily_create_cap_per_account: '2',
      ramp_initial_daily_cap: '1',
      ramp_step: '1',
      ramp_step_days: '7',
    };
    const page = await (await admin.client.request(`/admin/policies/${d}`)).text();
    expect(page).toContain('name="approval_mode"');
    expect(page).toContain(APPROVAL_MODE_WORDS['APPROVE']!);
    expect((await admin.client.postForm(`/admin/policies/${d}`, { ...form, approval_mode: 'APPROVE' })).status).toBe(303);
    expect((await getListingPolicy(t.cloud, t.admin, d))['approval_mode']).toBe('APPROVE');
    expect((await admin.client.postForm(`/admin/policies/${d}`, form)).status).toBe(303);
    expect((await getListingPolicy(t.cloud, t.admin, d))['approval_mode']).toBe('APPROVE');
    expect((await admin.client.postForm(`/admin/policies/${d}`, { ...form, approval_mode: 'NEVER' })).status).toBe(400);
    expect((await operator.client.postForm(`/admin/policies/${d}`, { ...form, csrf: operator.csrf, approval_mode: 'AUTO' })).status).toBe(403);
    expect((await getListingPolicy(t.cloud, t.admin, d))['approval_mode']).toBe('APPROVE');
    const facts = await (await operator.client.request(`/admin/policies/${d}`)).text();
    expect(facts).toContain(APPROVAL_MODE_WORDS['APPROVE']!);
  });
});
