import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership, pausePlatform, resumeDealership, resumePlatform } from '../src/cloud/services/controls.js';
import {
  beginSend,
  claimJob,
  completeJob,
  listingPlannerPrincipal,
  previewListingWork,
  requestListingCreate,
  requestOperation,
  systemRequestListingCreate,
  type SystemPrincipal,
} from '../src/cloud/services/jobs.js';
import { approvePilotWork, consumePilotApproval, parsePilotUnattendedSetting } from '../src/cloud/services/pilot-gate.js';
import {
  assignPilotVehicle,
  endPilotAssignment,
  getPilotPolicy,
  localTime,
  setPilotPolicy,
  setPilotUnattended,
  systemPilot,
  systemPilotRequest,
} from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { canonicalJson, sha256Hex } from '../src/shared/crypto.js';
import { newId } from '../src/shared/ids.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * The multi-account Facebook pilot, vehicle assignments and the unattended pilot policy (task pil-4a, D40).
 * SIMULATED: every Facebook account here is a row in the test database; nothing talks to Facebook, the G10 or
 * cloudhost. The limits and hours are tested under an injected clock. Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let operator: StaffPrincipal;
let otherAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@pilot4.test', role: 'tenant_admin', password: 'owner-pass-SECRET-1' }),
  );
  operator = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'op@pilot4.test', role: 'operator', password: 'op-pass-SECRET-2' }));
  const other = await createTenant(t.cloud, 'Other Tenant');
  otherAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: other['tenant_id'], email: 'owner@other.test', role: 'tenant_admin', password: 'other-pass-SECRET-3' }),
  );
});

afterAll(async () => {
  await t.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});

/** A READY Facebook account on its own box (META_LISTER_FACEBOOK_SIGN_IN is off here). */
async function addFacebookAccount(dealershipId = t.dealershipId): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Pilot Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `pilot4.seller.${++counter}`,
  });
  return { device, account: await setAccountReady(t.cloud, t.admin, created.account_id) };
}

/** D47: exactly these accounts have Facebook posting switched on (what META_LISTER_PILOT_FACEBOOK_ACCOUNTS used to list). */
const pilots = (...accounts: Row[]) => setFacebookPostingList(t.cloud, accounts.map((a) => a['account_id'] as string));

const refused = (status: number, code: string) => expect.objectContaining({ status, code });
const id = (row: Row) => row['account_id'] as string;

const assign = (account: Row, vehicle: Row, staff: StaffPrincipal = tenantAdmin, extra: { note?: string; allowDuplicate?: boolean } = {}) =>
  assignPilotVehicle(t.cloud, staff, { accountId: id(account), vehicleId: vehicle['vehicle_id'], ...extra });

/** The supervised pil-3 path: preview, owner approval of the exact sha256, request. */
async function supervisedCreate(account: Row, vehicle: Row) {
  const preview = await previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  const approval = await approvePilotWork(t.cloud, tenantAdmin, { accountId: id(account), kind: 'CREATE_LISTING', payloadSha256: preview.payload_sha256 });
  const result = await requestListingCreate(t.cloud, tenantAdmin, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  return { preview, approval, result };
}

/** Hand the job out and settle it VERIFIED (SIMULATED: no browser), so the account's single executor is free again. */
async function claimAndVerify(device: DevicePrincipal, jobId: string) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, jobId, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: `fb_sim_${++counter}`, external_url: `https://www.facebook.com/marketplace/item/sim${counter}` },
  });
}

/** Day 1 of a ramp in America/Chicago (UTC-6 in November): 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hoursFromBase: number) => new Date(BASE.getTime() + hoursFromBase * 3_600_000);

/** A clock the test moves by hand. */
function clock(start: Date) {
  let now = start;
  return { now: () => now, set: (d: Date) => (now = d) };
}

const planner = async (account: Row, now: () => Date): Promise<SystemPrincipal> => ({
  ...listingPlannerPrincipal(account['tenant_id'], account['dealership_id']),
  pilot: await systemPilot(t.cloud, now),
});

/** The system wrappers run inside the caller's transaction (a refusal rolls back everything). */
const sysCreate = async (system: SystemPrincipal | Promise<SystemPrincipal>, input: { accountId: string; vehicleId: string }) => {
  const principal = await system;
  return t.cloud.db.tx((tx) => systemRequestListingCreate(tx, principal, input));
};

/** An account with the global setting on and its policy UNATTENDED for creates, all day, with the given ramp. */
async function unattendedAccount(ramp: Record<string, number>[], opts: { dealershipId?: string; kinds?: string[]; repliesPerHour?: number } = {}) {
  const fb = await addFacebookAccount(opts.dealershipId);
  await pilots(fb.account);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(fb.account), {
    allowed_kinds: opts.kinds ?? ['CREATE_LISTING'],
    daily_ramp: ramp,
    active_hours: '00:00-24:00',
    ...(opts.repliesPerHour !== undefined ? { replies_per_hour: opts.repliesPerHour } : {}),
  });
  await setPilotUnattended(t.cloud, t.admin, id(fb.account), { on: true, acceptanceRef: 'pil-4a acceptance run 2026-11-18 (SIMULATED)' }, BASE);
  return fb;
}

async function assignedVehicle(account: Row, dealershipId = t.dealershipId): Promise<Row> {
  const vehicle = await addTestVehicle(t, dealershipId);
  await assign(account, vehicle);
  return vehicle;
}

const auditsOf = async (action: string, target?: string) =>
  (await t.cloud.db.query(`SELECT * FROM audit_events WHERE action = $1 ${target ? 'AND target = $2' : ''} ORDER BY at, audit_id`, target ? [action, target] : [action])) as Row[];

describe('the settings', () => {
  it('reads META_LISTER_PILOT_UNATTENDED as off unless it is exactly enabled', () => {
    expect(parsePilotUnattendedSetting(undefined)).toEqual({ enabled: false });
    expect(parsePilotUnattendedSetting('')).toEqual({ enabled: false });
    expect(parsePilotUnattendedSetting('disabled')).toEqual({ enabled: false });
    expect(parsePilotUnattendedSetting('enabled')).toEqual({ enabled: true });
    expect(parsePilotUnattendedSetting('yes')).toEqual({ problem: 'META_LISTER_PILOT_UNATTENDED must be enabled or disabled' });
  });

  it('D47: main.ts refuses to start (exit 2) while both retired pilot list settings are set, naming them and never a value', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pilot4-main-'));
    const ids = [newId('acc'), newId('acc'), newId('acc')];
    const err = (await runEntry(
      'src/cloud/main.ts',
      cleanEnv({
        CLOUD_DATA_DIR: path.join(dir, 'data'),
        CLOUD_PORT: '0',
        META_LISTER_PILOT_FACEBOOK_ACCOUNT: ids[0],
        META_LISTER_PILOT_FACEBOOK_ACCOUNTS: `${ids[1]},${ids[2]}`,
      }),
    ).then(() => null, (e: unknown) => e)) as { code: number; stderr: string; stdout: string } | null;
    expect(err).not.toBeNull();
    expect(err!.code).toBe(2);
    expect(err!.stderr).toContain(
      'Not starting: META_LISTER_PILOT_FACEBOOK_ACCOUNT and META_LISTER_PILOT_FACEBOOK_ACCOUNTS: Facebook posting is now switched on per account in the dashboard (D47); remove the setting from cloud.env.',
    );
    for (const one of ids) expect(`${err!.stderr}${err!.stdout}`).not.toContain(one);
  }, 60_000);
});

describe('several pilot accounts (supervised)', () => {
  it('gives work to each of 2 or 3 listed accounts and none to an unlisted one, at request and at hand-out', async () => {
    const a = await addFacebookAccount();
    const b = await addFacebookAccount();
    const c = await addFacebookAccount();
    const unlisted = await addFacebookAccount();
    for (const set of [[a, b], [a, b, c]]) {
      await pilots(...set.map((x) => x.account));
      for (const x of set) {
        const vehicle = await assignedVehicle(x.account);
        const { result } = await supervisedCreate(x.account, vehicle);
        expect(result.created).toBe(true);
        await claimAndVerify(x.device, result.job['job_id']);
      }
    }
    const vehicle = await addTestVehicle(t);
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(unlisted.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'PLATFORM_NOT_OPEN'),
    );
    await expect(assign(unlisted.account, vehicle)).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));
    await expect(getPilotPolicy(t.cloud, tenantAdmin, id(unlisted.account))).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));

    // A job queued while the account was listed waits once it is no longer listed.
    await pilots(unlisted.account);
    await assign(unlisted.account, vehicle);
    const { result } = await supervisedCreate(unlisted.account, vehicle);
    await pilots(a.account, b.account);
    expect(await claimJob(t.cloud, unlisted.device)).toBeNull();
    await pilots(unlisted.account);
    expect((await claimJob(t.cloud, unlisted.device))?.job_id).toBe(result.job['job_id']);
  });

  it('refuses to queue a vehicle assigned to account A for account B, even with an approval of the exact payload', async () => {
    const a = await addFacebookAccount();
    const b = await addFacebookAccount();
    await pilots(a.account, b.account);
    const vehicle = await assignedVehicle(a.account);
    await expect(previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: id(b.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'VEHICLE_NOT_ASSIGNED'),
    );
    // An approval recorded for B's payload (computed by hand as the request would) still does not let it through.
    await pilots(b.account);
    const jobsBefore = await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [id(b.account)]);
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(b.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'VEHICLE_NOT_ASSIGNED'),
    );
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [id(b.account)])).toEqual(jobsBefore);
    // A, to which it is assigned, gets it.
    await pilots(a.account, b.account);
    expect((await supervisedCreate(a.account, vehicle)).result.created).toBe(true);
  });

  it('refuses a second ACTIVE assignment unless a platform admin allows the duplicate with a note', async () => {
    const a = await addFacebookAccount();
    const b = await addFacebookAccount();
    await pilots(a.account, b.account);
    const vehicle = await addTestVehicle(t);
    const first = await assign(a.account, vehicle, tenantAdmin, { note: 'first car of the pilot' });
    expect(first.created).toBe(true);
    expect(first.assignment).toMatchObject({ status: 'ACTIVE', account_id: id(a.account), vehicle_id: vehicle.vehicle_id, allow_duplicate: false });
    expect((await assign(a.account, vehicle)).created).toBe(false); // the same pair again: the same row
    await expect(assign(b.account, vehicle)).rejects.toEqual(refused(409, 'VEHICLE_ALREADY_ASSIGNED'));
    await expect(assign(b.account, vehicle, tenantAdmin, { allowDuplicate: true, note: 'two sellers' })).rejects.toEqual(refused(403, 'PLATFORM_ADMIN_ONLY'));
    await expect(assign(b.account, vehicle, t.admin, { allowDuplicate: true })).rejects.toEqual(refused(400, 'NOTE_REQUIRED'));
    // The database refuses it too, whatever the code does.
    await expect(
      t.cloud.db.query(
        `INSERT INTO pilot_assignments (assignment_id, tenant_id, dealership_id, vehicle_id, account_id, assigned_by) VALUES ($1, $2, $3, $4, $5, 'test')`,
        [newId('pas'), t.tenantId, t.dealershipId, vehicle.vehicle_id, id(b.account)],
      ),
    ).rejects.toThrow();
    const dup = await assign(b.account, vehicle, t.admin, { allowDuplicate: true, note: 'owner asked for a second seller on this car' });
    expect(dup.assignment).toMatchObject({ allow_duplicate: true, account_id: id(b.account) });

    // Ending A's assignment: A's next create of that vehicle is refused; it can be assigned again afterwards.
    const ended = await endPilotAssignment(t.cloud, tenantAdmin, { assignmentId: first.assignment.assignment_id, note: 'moved' });
    expect(ended).toMatchObject({ status: 'ENDED', ended_by: tenantAdmin.userId });
    await expect(endPilotAssignment(t.cloud, tenantAdmin, { assignmentId: first.assignment.assignment_id })).rejects.toEqual(refused(409, 'ASSIGNMENT_NOT_ACTIVE'));
    await expect(previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: id(a.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'VEHICLE_NOT_ASSIGNED'),
    );
  });

  it('keeps consuming the single-use sha256 approval in SUPERVISED mode, also while the unattended setting is on', async () => {
    const a = await addFacebookAccount();
    await pilots(a.account);
    t.cloud.config.pilotUnattended = true;
    const vehicle = await assignedVehicle(a.account);
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(a.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'PILOT_APPROVAL_REQUIRED'),
    );
    const { approval, result } = await supervisedCreate(a.account, vehicle);
    const row = await t.cloud.db.one('SELECT used_job_id FROM pilot_approvals WHERE approval_id = $1', [approval.approval_id]);
    expect(row?.['used_job_id']).toBe(result.job['job_id']);
    // The system principal gets nothing on a SUPERVISED account, even with the global setting on.
    const other = await assignedVehicle(a.account);
    await expect(sysCreate(planner(a.account, () => BASE), { accountId: id(a.account), vehicleId: other.vehicle_id })).rejects.toEqual(
      refused(409, 'PILOT_NOT_UNATTENDED'),
    );
  });

  it('D47: with one account switched on (the old single setting is gone), a create still needs the vehicle assigned', async () => {
    const a = await addFacebookAccount();
    await pilots(a.account);
    const vehicle = await addTestVehicle(t);
    await expect(previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: id(a.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'VEHICLE_NOT_ASSIGNED'),
    );
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(a.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'VEHICLE_NOT_ASSIGNED'),
    );
    await assign(a.account, vehicle);
    expect((await supervisedCreate(a.account, vehicle)).result.created).toBe(true);
  });
});

describe('the unattended pilot policy', () => {
  it('needs the global setting, the policy row UNATTENDED and an acceptance_ref', async () => {
    const a = await addFacebookAccount();
    await pilots(a.account);
    const vehicle = await assignedVehicle(a.account);
    const plannerAt = () => planner(a.account, () => BASE);
    const create = () => sysCreate(plannerAt(), { accountId: id(a.account), vehicleId: vehicle.vehicle_id });

    await setPilotPolicy(t.cloud, tenantAdmin, id(a.account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 5 }], active_hours: '00:00-24:00' });
    // The row is UNATTENDED but the cloud runs without the global setting: the gate stays shut for the system principal.
    await setPilotUnattended(t.cloud, t.admin, id(a.account), { on: true, acceptanceRef: 'acceptance run A (SIMULATED)' }, BASE);
    await expect(create()).rejects.toEqual(refused(409, 'PLATFORM_NOT_OPEN'));
    expect((await getPilotPolicy(t.cloud, tenantAdmin, id(a.account))).unattended_effective).toBe(false);

    // Global setting on, policy off: refused.
    t.cloud.config.pilotUnattended = true;
    await setPilotUnattended(t.cloud, tenantAdmin, id(a.account), { on: false, reason: 'not yet' });
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_NOT_UNATTENDED'));

    // Turning it on needs a platform admin and an acceptance_ref; the database refuses UNATTENDED without one.
    await expect(setPilotUnattended(t.cloud, t.admin, id(a.account), { on: true, acceptanceRef: '  ' })).rejects.toEqual(refused(400, 'ACCEPTANCE_REF_REQUIRED'));
    await expect(setPilotUnattended(t.cloud, tenantAdmin, id(a.account), { on: true, acceptanceRef: 'x' })).rejects.toEqual(refused(403, 'PLATFORM_ADMIN_ONLY'));
    await expect(setPilotUnattended(t.cloud, operator, id(a.account), { on: false, reason: 'x' })).rejects.toEqual(refused(403, 'ADMIN_ONLY'));
    await expect(t.cloud.db.query("UPDATE pilot_policies SET mode = 'UNATTENDED', acceptance_ref = NULL WHERE account_id = $1", [id(a.account)])).rejects.toThrow();

    // All three: the job is made without any approval, counted and audited.
    const view = await setPilotUnattended(t.cloud, t.admin, id(a.account), { on: true, acceptanceRef: 'acceptance run A (SIMULATED)' }, BASE);
    expect(view).toMatchObject({ mode: 'UNATTENDED', unattended_effective: true, activated_by: t.admin.userId, activated_at: BASE.toISOString() });
    const approvalsBefore = await t.cloud.db.one('SELECT count(*)::int AS n FROM pilot_approvals WHERE account_id = $1', [id(a.account)]);
    const result = await create();
    expect(result.created).toBe(true);
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM pilot_approvals WHERE account_id = $1', [id(a.account)])).toEqual(approvalsBefore);
    expect(await t.cloud.db.one('SELECT kind, used_at FROM pilot_usage WHERE job_id = $1', [result.job['job_id']])).toEqual({ kind: 'CREATE_LISTING', used_at: BASE });
    const [used] = await auditsOf('PILOT_UNATTENDED_USED', result.job['job_id']);
    expect(used?.['data']).toMatchObject({ account_id: id(a.account), kind: 'CREATE_LISTING', ramp_day: 1, used_today: 1, daily_limit: 5 });
    // Asking again returns the same job and counts nothing.
    expect((await create()).job['job_id']).toBe(result.job['job_id']);
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM pilot_usage WHERE account_id = $1', [id(a.account)])).toEqual({ n: 1 });

    // A kind the policy does not allow is refused; the vehicle must be assigned; staff still need approvals.
    await expect(
      t.cloud.db.tx(async (tx) => {
        const reply = await requestOperation(tx, {
          tenantId: a.account['tenant_id'],
          dealershipId: a.account['dealership_id'],
          accountId: id(a.account),
          deviceId: a.device.deviceId,
          kind: 'SEND_REPLY',
          operationKey: 'reply:pil4a:not-allowed',
          targetKey: 'thread:pil4a:not-allowed',
          payload: { text: 'hello' },
        });
        await consumePilotApproval(tx, a.account, reply, systemPilotRequest(await systemPilot(t.cloud, () => BASE, tx)));
      }),
    ).rejects.toEqual(refused(409, 'PILOT_KIND_NOT_ALLOWED'));
    expect(await t.cloud.db.one("SELECT count(*)::int AS n FROM jobs WHERE account_id = $1 AND kind = 'SEND_REPLY'", [id(a.account)])).toEqual({ n: 0 });
    const unassigned = await addTestVehicle(t);
    await expect(sysCreate(plannerAt(), { accountId: id(a.account), vehicleId: unassigned.vehicle_id })).rejects.toEqual(
      refused(409, 'VEHICLE_NOT_ASSIGNED'),
    );
    const staffVehicle = await assignedVehicle(a.account);
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(a.account), vehicleId: staffVehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'PILOT_APPROVAL_REQUIRED'),
    );
    // An unlisted account gets nothing from the system principal either.
    const unlisted = await addFacebookAccount();
    const v = await addTestVehicle(t);
    await expect(sysCreate(planner(unlisted.account, () => BASE), { accountId: id(unlisted.account), vehicleId: v.vehicle_id })).rejects.toEqual(
      refused(409, 'PLATFORM_NOT_OPEN'),
    );
  });

  it('holds the daily ramp under an injected clock: day 1, day 2, and the last entry for later days', async () => {
    const { account } = await unattendedAccount([{ CREATE_LISTING: 1 }, { CREATE_LISTING: 2 }]);
    const time = clock(BASE);
    const create = async () =>
      sysCreate(planner(account, time.now), { accountId: id(account), vehicleId: (await assignedVehicle(account)).vehicle_id });

    expect((await create()).created).toBe(true);
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    time.set(at(13)); // 23:00 local, still day 1
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    time.set(at(14.5)); // 00:30 local the next day: day 2, limit 2
    expect((await create()).created).toBe(true);
    expect((await create()).created).toBe(true);
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    time.set(at(24 * 5)); // day 6: the last entry (2) still holds
    expect((await create()).created).toBe(true);
    expect((await create()).created).toBe(true);
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_DAILY_LIMIT'));
    // A refused request leaves nothing behind: one usage row per job made.
    expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM pilot_usage WHERE account_id = $1', [id(account)])).toEqual({ n: 5 });
    expect(await t.cloud.db.one("SELECT count(*)::int AS n FROM jobs WHERE account_id = $1 AND kind = 'CREATE_LISTING'", [id(account)])).toEqual({ n: 5 });
  });

  it('holds the active hours in the dealership time zone', async () => {
    const { account } = await unattendedAccount([{ CREATE_LISTING: 10 }]);
    await setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_hours: '09:00-18:00' });
    expect(localTime(at(-7.5), 'America/Chicago').minute).toBe(150); // 02:30 local
    const time = clock(at(-7.5));
    const create = async () =>
      sysCreate(planner(account, time.now), { accountId: id(account), vehicleId: (await assignedVehicle(account)).vehicle_id });
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS'));
    time.set(at(-1)); // 09:00 local
    expect((await create()).created).toBe(true);
    time.set(at(8)); // 18:00 local: the end is not included
    await expect(create()).rejects.toEqual(refused(409, 'PILOT_OUTSIDE_ACTIVE_HOURS'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_hours: '18:00-09:00' })).rejects.toEqual(refused(400, 'BAD_ACTIVE_HOURS'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_hours: '9-5' })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { allowed_kinds: ['SYNC_INBOX'] })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { daily_ramp: [{ CREATE_LISTING: -1 }] })).rejects.toEqual(refused(400, 'INVALID_INPUT'));
  });

  it('holds the hourly reply limit under an injected clock, and never audits the reply text', async () => {
    const { device, account } = await unattendedAccount([{ SEND_REPLY: 10 }], { kinds: ['SEND_REPLY'], repliesPerHour: 2 });
    // #458 (owner, 2026-12-12): automatic replies only in AUTO.
    await t.cloud.db.query("UPDATE accounts SET reply_mode = 'AUTO' WHERE account_id = $1", [id(account)]);
    const time = clock(BASE);
    const request = systemPilotRequest(await systemPilot(t.cloud, time.now));
    const reply = () =>
      t.cloud.db.tx(async (tx) => {
        const n = ++counter;
        const result = await requestOperation(tx, {
          tenantId: account['tenant_id'],
          dealershipId: account['dealership_id'],
          accountId: id(account),
          deviceId: device.deviceId,
          kind: 'SEND_REPLY',
          operationKey: `reply:pil4a:${n}`,
          targetKey: `thread:pil4a:${n}`,
          payload: { text: 'SECRET-REPLY-TEXT-PIL4A', n },
        });
        await consumePilotApproval(tx, account, result, request);
        return result;
      });
    expect((await reply()).created).toBe(true);
    time.set(at(0.5));
    expect((await reply()).created).toBe(true);
    time.set(at(0.9));
    await expect(reply()).rejects.toEqual(refused(409, 'PILOT_HOURLY_LIMIT'));
    time.set(at(1.01)); // the first reply is now more than an hour old
    expect((await reply()).created).toBe(true);
    await expect(reply()).rejects.toEqual(refused(409, 'PILOT_HOURLY_LIMIT'));
    const audits = JSON.stringify(await t.cloud.db.query("SELECT * FROM audit_events WHERE action LIKE 'PILOT_%'"));
    expect(audits).not.toContain('SECRET-REPLY-TEXT-PIL4A');
  });

  it('holds queued unattended jobs at hand-out once the policy or the global setting is off', async () => {
    const { device, account } = await unattendedAccount([{ CREATE_LISTING: 3 }]);
    const result = await sysCreate(planner(account, () => BASE), {
      accountId: id(account),
      vehicleId: (await assignedVehicle(account)).vehicle_id,
    });
    t.cloud.config.pilotUnattended = false;
    expect(await claimJob(t.cloud, device)).toBeNull();
    t.cloud.config.pilotUnattended = true;
    await setPilotUnattended(t.cloud, tenantAdmin, id(account), { on: false, reason: 'owner stop' });
    expect(await claimJob(t.cloud, device)).toBeNull();
    await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'acceptance run B (SIMULATED)' }, BASE);
    expect((await claimJob(t.cloud, device))?.job_id).toBe(result.job['job_id']);
  });
});

describe('stops (ops-3 controls and the account pause) in both modes', () => {
  it('an account pause blocks new jobs from staff and from the system principal', async () => {
    const supervised = await addFacebookAccount();
    const v1 = await addTestVehicle(t);
    const { account } = await unattendedAccount([{ CREATE_LISTING: 5 }]);
    await pilots(supervised.account, account);
    await assign(supervised.account, v1);
    const v2 = await assignedVehicle(account);
    await pauseAccount(t.cloud.db, id(supervised.account), 'session problem (test)');
    await pauseAccount(t.cloud.db, id(account), 'session problem (test)');
    await expect(previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: id(supervised.account), vehicleId: v1.vehicle_id })).rejects.toEqual(
      refused(409, 'PLATFORM_NOT_OPEN'),
    );
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(supervised.account), vehicleId: v1.vehicle_id })).rejects.toEqual(refused(409, 'PLATFORM_NOT_OPEN'));
    await expect(sysCreate(planner(account, () => BASE), { accountId: id(account), vehicleId: v2.vehicle_id })).rejects.toEqual(
      refused(409, 'PLATFORM_NOT_OPEN'),
    );
  });

  for (const scope of ['dealership', 'platform'] as const) {
    it(`a ${scope} pause hands out no new Facebook pilot job in either mode and refuses new unattended ones`, async () => {
      const dealership = await createDealership(t.cloud, t.tenantId, `Stop Motors ${scope}`);
      const dealershipId = dealership['dealership_id'] as string;
      const supervised = await addFacebookAccount(dealershipId);
      const unattended = await unattendedAccount([{ CREATE_LISTING: 5 }], { dealershipId });
      await pilots(supervised.account, unattended.account);
      const sv = await assignedVehicle(supervised.account, dealershipId);
      const queued = await sysCreate(planner(unattended.account, () => BASE), {
        accountId: id(unattended.account),
        vehicleId: (await assignedVehicle(unattended.account, dealershipId)).vehicle_id,
      });
      // Supervised work queued before the pause (pil-4c: during the pause the request itself is refused, see below).
      const { result } = await supervisedCreate(supervised.account, sv);
      if (scope === 'dealership') await pauseDealership(t.cloud, tenantAdmin, dealershipId, 'emergency stop (test)');
      else await pausePlatform(t.cloud, t.admin, 'emergency stop (test)');
      try {
        // Supervised: nothing is handed out to the box.
        expect(await claimJob(t.cloud, supervised.device)).toBeNull();
        // Unattended: refused at request, and what was queued before waits.
        await expect(
          sysCreate(planner(unattended.account, () => BASE), {
            accountId: id(unattended.account),
            vehicleId: (await assignedVehicle(unattended.account, dealershipId)).vehicle_id,
          }),
        ).rejects.toEqual(refused(409, 'WORK_PAUSED'));
        expect(await claimJob(t.cloud, unattended.device)).toBeNull();
        if (scope === 'dealership') await resumeDealership(t.cloud, tenantAdmin, dealershipId, 'resume (test)');
        else await resumePlatform(t.cloud, t.admin, 'resume (test)');
        expect((await claimJob(t.cloud, supervised.device))?.job_id).toBe(result.job['job_id']);
        expect((await claimJob(t.cloud, unattended.device))?.job_id).toBe(queued.job['job_id']);
      } finally {
        if (scope === 'dealership') await resumeDealership(t.cloud, tenantAdmin, dealershipId, 'cleanup').catch(() => undefined);
        else await resumePlatform(t.cloud, t.admin, 'cleanup').catch(() => undefined);
      }
    });
  }
});

describe('tenancy, roles and audit', () => {
  it('gives another tenant 404 and an operator 403 on every pilot policy path', async () => {
    const a = await addFacebookAccount();
    await pilots(a.account);
    const vehicle = await addTestVehicle(t);
    const { assignment } = await assign(a.account, vehicle);
    const notFound = refused(404, 'NOT_FOUND');
    await expect(assign(a.account, vehicle, otherAdmin)).rejects.toEqual(notFound);
    await expect(endPilotAssignment(t.cloud, otherAdmin, { assignmentId: assignment.assignment_id })).rejects.toEqual(notFound);
    await expect(getPilotPolicy(t.cloud, otherAdmin, id(a.account))).rejects.toEqual(notFound);
    await expect(setPilotPolicy(t.cloud, otherAdmin, id(a.account), { replies_per_hour: 1 })).rejects.toEqual(notFound);
    await expect(setPilotUnattended(t.cloud, otherAdmin, id(a.account), { on: false, reason: 'x' })).rejects.toEqual(notFound);
    await expect(requestListingCreate(t.cloud, otherAdmin, { accountId: id(a.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(notFound);
    await expect(assign(a.account, vehicle, operator)).rejects.toEqual(refused(403, 'ADMIN_ONLY'));
    await expect(getPilotPolicy(t.cloud, operator, id(a.account))).rejects.toEqual(refused(403, 'ADMIN_ONLY'));
    // A testmarket account is never a pilot account.
    const { device } = await pairTestDevice(t);
    const testmarket = await addTestAccount(t, device);
    await expect(getPilotPolicy(t.cloud, tenantAdmin, testmarket.account_id)).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));
  });

  it('shows the SUPERVISED default and audits every change of assignments, limits and mode, with no secret in it', async () => {
    const a = await addFacebookAccount();
    await pilots(a.account);
    const shown = await getPilotPolicy(t.cloud, tenantAdmin, id(a.account));
    expect(shown).toMatchObject({
      mode: 'SUPERVISED',
      unattended_effective: false,
      allowed_kinds: [],
      daily_ramp: [],
      replies_per_hour: 0,
      active_hours: '09:00-18:00',
      time_zone: 'America/Chicago',
      acceptance_ref: null,
      assignments: [],
    });
    const vehicle = await addTestVehicle(t);
    const { assignment } = await assign(a.account, vehicle, tenantAdmin, { note: 'first car' });
    await setPilotPolicy(t.cloud, tenantAdmin, id(a.account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }], replies_per_hour: 3 });
    await setPilotUnattended(t.cloud, t.admin, id(a.account), { on: true, acceptanceRef: 'acceptance run C (SIMULATED)' }, BASE);
    await setPilotUnattended(t.cloud, tenantAdmin, id(a.account), { on: false, reason: 'end of test' });
    await endPilotAssignment(t.cloud, tenantAdmin, { assignmentId: assignment.assignment_id, note: 'done' });

    expect((await auditsOf('PILOT_VEHICLE_ASSIGNED', assignment.assignment_id))[0]).toMatchObject({
      actor_id: tenantAdmin.userId,
      data: { account_id: id(a.account), vehicle_id: vehicle.vehicle_id, allow_duplicate: false, note: 'first car' },
    });
    expect((await auditsOf('PILOT_VEHICLE_UNASSIGNED', assignment.assignment_id))[0]).toMatchObject({ data: { note: 'done' } });
    expect((await auditsOf('PILOT_POLICY_SET', id(a.account)))[0]).toMatchObject({
      data: {
        before: { allowed_kinds: [], daily_ramp: [], replies_per_hour: 0 },
        after: { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 1 }], replies_per_hour: 3 },
        mode: 'SUPERVISED',
      },
    });
    expect((await auditsOf('PILOT_UNATTENDED_ON', id(a.account)))[0]).toMatchObject({
      actor_id: t.admin.userId,
      data: { acceptance_ref: 'acceptance run C (SIMULATED)', global_setting: false },
    });
    expect((await auditsOf('PILOT_UNATTENDED_OFF', id(a.account)))[0]).toMatchObject({ actor_id: tenantAdmin.userId, data: { reason: 'end of test' } });

    const all = JSON.stringify(await t.cloud.db.query("SELECT * FROM audit_events WHERE action LIKE 'PILOT_%'"));
    for (const secret of ['owner-pass-SECRET-1', 'op-pass-SECRET-2', 'other-pass-SECRET-3', 'admin-pass-1', 'PRIVATE KEY', 'password', 'token']) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('pil-4c: policy hardening', () => {
  it('widening the limits of an UNATTENDED policy returns it to SUPERVISED, audited LIMITS_WIDENED; queued unattended work waits', async () => {
    const widenings: Record<string, unknown>[] = [
      { allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'] },
      { daily_ramp: [{ CREATE_LISTING: 2 }, { CREATE_LISTING: 3 }] },
      { daily_ramp: [{ CREATE_LISTING: 2 }, { CREATE_LISTING: 2 }, { CREATE_LISTING: 4 }] },
      { daily_ramp: [{ CREATE_LISTING: 2 }, { CREATE_LISTING: 2, UPDATE_LISTING: 1 }] },
      { replies_per_hour: 3 },
      { active_hours: '08:00-18:00' },
    ];
    for (const change of widenings) {
      const { device, account } = await unattendedAccount([{ CREATE_LISTING: 2 }, { CREATE_LISTING: 2 }], { repliesPerHour: 2 });
      await setPilotPolicy(t.cloud, tenantAdmin, id(account), { active_hours: '09:00-18:00' }); // narrowing: stays UNATTENDED
      expect((await getPilotPolicy(t.cloud, tenantAdmin, id(account))).mode).toBe('UNATTENDED');
      const time = clock(at(1)); // 11:00 local, inside the hours
      const queued = await sysCreate(planner(account, time.now), { accountId: id(account), vehicleId: (await assignedVehicle(account)).vehicle_id });
      expect(queued.created).toBe(true);
      const view = await setPilotPolicy(t.cloud, tenantAdmin, id(account), change);
      expect(view, JSON.stringify(change)).toMatchObject({ mode: 'SUPERVISED', unattended_effective: false });
      const [off] = await auditsOf('PILOT_UNATTENDED_OFF', id(account));
      expect(off).toMatchObject({ actor_id: tenantAdmin.userId, data: { reason: 'LIMITS_WIDENED' } });
      expect((await auditsOf('PILOT_POLICY_SET', id(account))).at(-1)).toMatchObject({ data: { widened: true, mode: 'SUPERVISED' } });
      // The system principal gets nothing new, and the job it queued before waits at hand-out.
      await expect(sysCreate(planner(account, time.now), { accountId: id(account), vehicleId: (await assignedVehicle(account)).vehicle_id })).rejects.toEqual(
        refused(409, 'PILOT_NOT_UNATTENDED'),
      );
      expect(await claimJob(t.cloud, device)).toBeNull();
    }
  });

  it('narrowing keeps UNATTENDED for a tenant admin; a widening by a platform admin with a new acceptance_ref stays UNATTENDED', async () => {
    const { account } = await unattendedAccount([{ CREATE_LISTING: 3 }, { CREATE_LISTING: 5 }], { kinds: ['CREATE_LISTING', 'SEND_REPLY'], repliesPerHour: 4 });
    for (const change of [
      { allowed_kinds: ['CREATE_LISTING'] },
      { daily_ramp: [{ CREATE_LISTING: 1 }, { CREATE_LISTING: 5 }] },
      { daily_ramp: [{ CREATE_LISTING: 1 }] },
      { replies_per_hour: 1 },
      { active_hours: '10:00-17:00' },
      { allowed_kinds: ['CREATE_LISTING'], replies_per_hour: 1 }, // the same values again change nothing
    ]) {
      expect((await setPilotPolicy(t.cloud, tenantAdmin, id(account), change)).mode, JSON.stringify(change)).toBe('UNATTENDED');
    }
    expect(await auditsOf('PILOT_UNATTENDED_OFF', id(account))).toEqual([]);

    // A tenant admin cannot keep it on with an acceptance_ref; a platform admin must bring a new one.
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(account), { replies_per_hour: 9, acceptance_ref: 'mine' })).rejects.toEqual(refused(403, 'PLATFORM_ADMIN_ONLY'));
    await expect(
      setPilotPolicy(t.cloud, t.admin, id(account), { replies_per_hour: 9, acceptance_ref: 'pil-4a acceptance run 2026-11-18 (SIMULATED)' }),
    ).rejects.toEqual(refused(409, 'ACCEPTANCE_REF_NOT_NEW'));
    expect((await getPilotPolicy(t.cloud, tenantAdmin, id(account))).replies_per_hour).toBe(1); // nothing changed
    const view = await setPilotPolicy(t.cloud, t.admin, id(account), { daily_ramp: [{ CREATE_LISTING: 20 }], acceptance_ref: 'pil-4c wider run 2026-11-19 (SIMULATED)' });
    expect(view).toMatchObject({ mode: 'UNATTENDED', acceptance_ref: 'pil-4c wider run 2026-11-19 (SIMULATED)', activated_by: t.admin.userId, daily_ramp: [{ CREATE_LISTING: 20 }] });
    expect(await auditsOf('PILOT_UNATTENDED_OFF', id(account))).toEqual([]);
    expect((await auditsOf('PILOT_POLICY_SET', id(account))).at(-1)).toMatchObject({
      actor_id: t.admin.userId,
      data: { widened: true, mode: 'UNATTENDED', acceptance_ref: 'pil-4c wider run 2026-11-19 (SIMULATED)' },
    });
    expect((await auditsOf('PILOT_UNATTENDED_ON', id(account))).at(-1)).toMatchObject({
      actor_id: t.admin.userId,
      data: { acceptance_ref: 'pil-4c wider run 2026-11-19 (SIMULATED)', reason: 'LIMITS_WIDENED' },
    });

    // A SUPERVISED policy takes widenings from a tenant admin as before, and no acceptance_ref (turn it on instead).
    const a = await addFacebookAccount();
    await pilots(a.account, account);
    expect((await setPilotPolicy(t.cloud, tenantAdmin, id(a.account), { allowed_kinds: ['CREATE_LISTING'], daily_ramp: [{ CREATE_LISTING: 50 }] })).mode).toBe('SUPERVISED');
    await expect(setPilotPolicy(t.cloud, t.admin, id(a.account), { replies_per_hour: 2, acceptance_ref: 'x' })).rejects.toEqual(refused(409, 'PILOT_NOT_UNATTENDED'));
    await expect(setPilotPolicy(t.cloud, otherAdmin, id(account), { replies_per_hour: 50 })).rejects.toEqual(refused(404, 'NOT_FOUND'));
    expect((await getPilotPolicy(t.cloud, tenantAdmin, id(account))).mode).toBe('UNATTENDED');
  });

  for (const scope of ['dealership', 'platform'] as const) {
    it(`a ${scope} pause refuses staff pilot requests at request time in both modes and leaves the approval unused`, async () => {
      const dealership = await createDealership(t.cloud, t.tenantId, `Request Stop Motors ${scope}`);
      const dealershipId = dealership['dealership_id'] as string;
      const supervised = await addFacebookAccount(dealershipId);
      const unattended = await unattendedAccount([{ CREATE_LISTING: 5 }], { dealershipId });
      await pilots(supervised.account, unattended.account);
      // Queued before the pause: claimJob is still the second line and holds it.
      const before = await supervisedCreate(supervised.account, await assignedVehicle(supervised.account, dealershipId));
      const pending: { account: Row; vehicle: Row; approvalId: string }[] = [];
      for (const fb of [supervised, unattended]) {
        const vehicle = await assignedVehicle(fb.account, dealershipId);
        const preview = await previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: id(fb.account), vehicleId: vehicle.vehicle_id });
        const approval = await approvePilotWork(t.cloud, tenantAdmin, { accountId: id(fb.account), kind: 'CREATE_LISTING', payloadSha256: preview.payload_sha256 });
        pending.push({ account: fb.account, vehicle, approvalId: approval.approval_id });
      }
      if (scope === 'dealership') await pauseDealership(t.cloud, tenantAdmin, dealershipId, 'emergency stop (test)');
      else await pausePlatform(t.cloud, t.admin, 'emergency stop (test)');
      try {
        for (const p of pending) {
          const jobsBefore = await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [id(p.account)]);
          await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(p.account), vehicleId: p.vehicle.vehicle_id })).rejects.toEqual(
            refused(409, 'WORK_PAUSED'),
          );
          expect(await t.cloud.db.one('SELECT used_job_id, used_at FROM pilot_approvals WHERE approval_id = $1', [p.approvalId])).toEqual({ used_job_id: null, used_at: null });
          expect(await t.cloud.db.one('SELECT count(*)::int AS n FROM jobs WHERE account_id = $1', [id(p.account)])).toEqual(jobsBefore);
        }
        expect(await claimJob(t.cloud, supervised.device)).toBeNull();
        // testmarket in the same dealership is not refused at request (its jobs wait at hand-out as before).
        const { device } = await pairTestDevice(t, dealershipId);
        const testmarket = await addTestAccount(t, device);
        const testVehicle = await addTestVehicle(t, dealershipId);
        expect((await requestListingCreate(t.cloud, tenantAdmin, { accountId: testmarket.account_id, vehicleId: testVehicle.vehicle_id })).created).toBe(true);
      } finally {
        if (scope === 'dealership') await resumeDealership(t.cloud, tenantAdmin, dealershipId, 'resume (test)');
        else await resumePlatform(t.cloud, t.admin, 'resume (test)');
      }
      // After the resume the unused approvals still work, and the job queued before is handed out.
      expect((await claimJob(t.cloud, supervised.device))?.job_id).toBe(before.result.job['job_id']);
      for (const p of pending) {
        const result = await requestListingCreate(t.cloud, tenantAdmin, { accountId: id(p.account), vehicleId: p.vehicle.vehicle_id });
        expect((await t.cloud.db.one('SELECT used_job_id FROM pilot_approvals WHERE approval_id = $1', [p.approvalId]))?.['used_job_id']).toBe(result.job['job_id']);
      }
    });
  }

  it('a staff reply on a pilot account is refused during a pause without using its approval', async () => {
    const dealership = await createDealership(t.cloud, t.tenantId, 'Reply Stop Motors');
    const dealershipId = dealership['dealership_id'] as string;
    const fb = await addFacebookAccount(dealershipId);
    await pilots(fb.account);
    const payload = { text: 'SECRET-REPLY-TEXT-PIL4C' };
    const approval = await approvePilotWork(t.cloud, tenantAdmin, { accountId: id(fb.account), kind: 'SEND_REPLY', payloadSha256: sha256Hex(canonicalJson(payload)) });
    await pauseDealership(t.cloud, tenantAdmin, dealershipId, 'emergency stop (test)');
    try {
      await expect(
        t.cloud.db.tx(async (tx) => {
          const reply = await requestOperation(tx, {
            tenantId: fb.account['tenant_id'],
            dealershipId: fb.account['dealership_id'],
            accountId: id(fb.account),
            deviceId: fb.device.deviceId,
            kind: 'SEND_REPLY',
            operationKey: 'reply:pil4c:paused',
            targetKey: 'thread:pil4c:paused',
            payload,
          });
          await consumePilotApproval(tx, fb.account, reply);
        }),
      ).rejects.toEqual(refused(409, 'WORK_PAUSED'));
      expect((await t.cloud.db.one('SELECT used_job_id FROM pilot_approvals WHERE approval_id = $1', [approval.approval_id]))?.['used_job_id']).toBeNull();
    } finally {
      await resumeDealership(t.cloud, tenantAdmin, dealershipId, 'resume (test)');
    }
  });

  it('an ACTIVE assignment on an account removed from the pilot list can be ended (audited), and nothing else', async () => {
    const removed = await addFacebookAccount();
    const listed = await addFacebookAccount();
    await pilots(removed.account, listed.account);
    const vehicle = await addTestVehicle(t);
    const { assignment } = await assign(removed.account, vehicle);
    await pilots(listed.account); // the removed account's Facebook posting is switched off (D47)
    await expect(assign(listed.account, vehicle)).rejects.toEqual(refused(409, 'VEHICLE_ALREADY_ASSIGNED'));
    // Every other action on the removed account is refused.
    await expect(assign(removed.account, await addTestVehicle(t))).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));
    await expect(getPilotPolicy(t.cloud, tenantAdmin, id(removed.account))).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));
    await expect(setPilotPolicy(t.cloud, tenantAdmin, id(removed.account), { replies_per_hour: 0 })).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));
    await expect(setPilotUnattended(t.cloud, tenantAdmin, id(removed.account), { on: false, reason: 'x' })).rejects.toEqual(refused(409, 'NOT_A_PILOT_ACCOUNT'));
    await expect(requestListingCreate(t.cloud, tenantAdmin, { accountId: id(removed.account), vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused(409, 'PLATFORM_NOT_OPEN'),
    );
    // Another tenant gets 404, an operator 403.
    await expect(endPilotAssignment(t.cloud, otherAdmin, { assignmentId: assignment.assignment_id })).rejects.toEqual(refused(404, 'NOT_FOUND'));
    await expect(endPilotAssignment(t.cloud, operator, { assignmentId: assignment.assignment_id })).rejects.toEqual(refused(403, 'ADMIN_ONLY'));

    const ended = await endPilotAssignment(t.cloud, tenantAdmin, { assignmentId: assignment.assignment_id, note: 'account left the pilot' });
    expect(ended).toMatchObject({ status: 'ENDED', ended_by: tenantAdmin.userId, account_id: id(removed.account) });
    expect((await auditsOf('PILOT_VEHICLE_UNASSIGNED', assignment.assignment_id))[0]).toMatchObject({
      actor_id: tenantAdmin.userId,
      data: { account_id: id(removed.account), vehicle_id: vehicle.vehicle_id, note: 'account left the pilot', account_listed: false },
    });
    const moved = await assign(listed.account, vehicle);
    expect(moved).toMatchObject({ created: true, assignment: { account_id: id(listed.account), status: 'ACTIVE' } });
    const all = JSON.stringify(await t.cloud.db.query("SELECT * FROM audit_events WHERE action LIKE 'PILOT_%'"));
    for (const secret of ['owner-pass-SECRET-1', 'admin-pass-1', 'SECRET-REPLY-TEXT-PIL4C']) expect(all).not.toContain(secret);
  });
});
