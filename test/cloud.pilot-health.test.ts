import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { healthReport, type HealthSignal } from '../src/cloud/services/health.js';
import { requestInboxSync } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingFor, setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * pil-4e: read-only health signals for the Facebook pilot accounts (the D40 monitoring gaps pil-4a listed).
 * SIMULATED: every Facebook account is a row in the test database (PGlite); no test talks to Facebook, the G10 or
 * cloudhost. The pilot clock is injected. A signal only reports: nothing here pauses, retries or changes an account.
 * Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@pilot4e.test', role: 'tenant_admin', password: 'owner-pass-SECRET-4e' }),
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

/** Day 1 of the ramp in America/Chicago (UTC-6 in November): 2026-11-18 10:00 local. */
const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hoursFromBase: number) => new Date(BASE.getTime() + hoursFromBase * 3_600_000);
const ACCEPTANCE = 'pil-4e health run 2026-11-19 (SIMULATED)';
const PILOT_CODES = [
  'PILOT_JOBS_FAILED',
  'PILOT_UNATTENDED_IN_EFFECT',
  'PILOT_DAILY_LIMIT_REACHED',
  'PILOT_HOURLY_LIMIT_REACHED',
  'PILOT_JOBS_HELD',
  'PILOT_ACCOUNT_NOT_LISTED',
  'PILOT_VEHICLE_NOT_ASSIGNED',
  'PILOT_WAITING_FOR_WINDOW',
];

const sql = (text: string, params: unknown[] = []) => t.cloud.db.query(text, params);
const id = (row: Row) => row['account_id'] as string;

async function dealership(): Promise<string> {
  const d = (await createDealership(t.cloud, t.tenantId, `Pilot Health Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  return d;
}

const beat = (device: DevicePrincipal, accountId: string) =>
  recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });

/** A READY Facebook account on its own online box (not yet listed). */
async function facebookAccount(dealershipId: string): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t, dealershipId);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Pilot Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `pilot4e.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await beat(device, id(account));
  return { device, account };
}

/** Listed, the global setting on, and the policy UNATTENDED with an acceptance_ref (ramp day 1 = BASE). */
async function unattended(
  dealershipId: string,
  opts: { kinds?: string[]; ramp?: Record<string, number>[]; repliesPerHour?: number; activeHours?: string; createGapMinutes?: number[] } = {},
) {
  const fb = await facebookAccount(dealershipId);
  await setFacebookPostingList(t.cloud, [id(fb.account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, tenantAdmin, id(fb.account), {
    allowed_kinds: opts.kinds ?? ['CREATE_LISTING', 'SEND_REPLY'],
    daily_ramp: opts.ramp ?? [{ CREATE_LISTING: 2, SEND_REPLY: 10 }],
    active_hours: opts.activeHours ?? '00:00-24:00',
    replies_per_hour: opts.repliesPerHour ?? 3,
    ...(opts.createGapMinutes ? { create_gap_minutes: opts.createGapMinutes } : {}),
  });
  await setPilotUnattended(t.cloud, t.admin, id(fb.account), { on: true, acceptanceRef: ACCEPTANCE }, BASE);
  return fb;
}

/** A staff SYNC_INBOX job (allowed on a listed pilot account without an approval), QUEUED. */
async function queuedJob(accountId: string): Promise<string> {
  return (await requestInboxSync(t.cloud, t.admin, accountId)).job['job_id'] as string;
}

/** A finished copy of `baseJobId` with its own id, kind, target, state and failure reason (non-live states only). */
async function finishedJob(baseJobId: string, kind: string, state: 'FAILED' | 'VERIFIED', opts: { target?: string; reason?: string | null; ago?: string } = {}) {
  const jobId = newId('job');
  const operationId = newId('op');
  // Its own business operation: a VERIFIED job holds its operation (jobs_one_live_per_operation).
  await sql(
    `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
     SELECT $2, tenant_id, dealership_id, account_id, $3, $4, target_key, '{}'::jsonb, payload_hash, $5
     FROM business_operations WHERE operation_id = (SELECT operation_id FROM jobs WHERE job_id = $1)`,
    [baseJobId, operationId, kind, `pil4e:${operationId}`, state === 'VERIFIED' ? 'DONE' : 'FAILED'],
  );
  await sql(
    `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload,
                       payload_hash, state, failure_reason, created_at, updated_at, finished_at)
     SELECT $2, tenant_id, dealership_id, device_id, account_id, $8, $3, $4, true, '{}'::jsonb, payload_hash, $5, $6,
            now() - $7::interval, now() - $7::interval, now() - $7::interval
     FROM jobs WHERE job_id = $1`,
    [baseJobId, jobId, kind, opts.target ?? `target:${newId('t')}`, state, opts.reason === undefined ? 'FORM_CHANGED' : opts.reason, opts.ago ?? '5 minutes', operationId],
  );
  return jobId;
}

async function usage(account: Row, kind: string, usedAt: Date, jobId?: string) {
  const job = jobId ?? (await finishedJob(await baseJob(account), kind, 'VERIFIED'));
  await sql('INSERT INTO pilot_usage (usage_id, tenant_id, dealership_id, account_id, kind, job_id, used_at) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)', [
    newId('pus'),
    account['tenant_id'],
    account['dealership_id'],
    id(account),
    kind,
    job,
    usedAt.toISOString(),
  ]);
}

/** One CANCELLED job per account to copy finished jobs from (no live job left behind). */
const bases = new Map<string, string>();
async function baseJob(account: Row): Promise<string> {
  let jobId = bases.get(id(account));
  if (!jobId) {
    // A staff inbox sync is refused for an unlisted Facebook account: list it for this one request only.
    const listed = await facebookPostingList(t.cloud);
    await setFacebookPostingList(t.cloud, [...listed, id(account)]);
    try {
      jobId = await queuedJob(id(account));
    } finally {
      await setFacebookPostingList(t.cloud, listed);
    }
    await sql("UPDATE jobs SET state = 'CANCELLED', finished_at = now(), updated_at = now() WHERE job_id = $1", [jobId]);
    bases.set(id(account), jobId);
  }
  return jobId;
}

async function signals(dealershipId: string, now: Date = BASE): Promise<HealthSignal[]> {
  const entry = (await healthReport(t.cloud, t.admin, { now })).dealerships.find((d) => d.dealership_id === dealershipId);
  if (!entry) throw new Error('dealership missing from the report');
  return entry.signals;
}
const coded = async (dealershipId: string, code: string, now: Date = BASE) => (await signals(dealershipId, now)).filter((s) => s.code === code);

describe('pilot settings absent', () => {
  it('a Facebook account gets no session-age and no pilot signal, and the report looks as before', async () => {
    const d = await dealership();
    const fb = await facebookAccount(d);
    await sql("UPDATE accounts SET created_at = now() - interval '2 days' WHERE account_id = $1", [id(fb.account)]);
    const base = await baseJob(fb.account);
    await finishedJob(base, 'SEND_REPLY', 'FAILED');
    const all = await signals(d);
    expect(all.filter((s) => s.code === 'SESSION_CHECK_OVERDUE')).toEqual([]);
    expect(all.filter((s) => PILOT_CODES.includes(s.code))).toEqual([]);
    expect(all.map((s) => s.code)).toEqual([]);
  });
});

describe('SESSION_CHECK_OVERDUE for a pilot account', () => {
  it('appears for a listed Facebook account with an old or no session check, and clears after a verified check', async () => {
    const d = await dealership();
    const fb = await facebookAccount(d);
    await sql("UPDATE accounts SET created_at = now() - interval '13 hours' WHERE account_id = $1", [id(fb.account)]);
    await setFacebookPostingList(t.cloud, [id(fb.account)]);
    const [never] = await coded(d, 'SESSION_CHECK_OVERDUE');
    expect(never).toMatchObject({ severity: 'warning', account_id: id(fb.account), link: '/admin/accounts' });
    expect(never!.reason).toMatch(/never had a verified inbox sync or session check/);

    const base = await baseJob(fb.account);
    const old = await finishedJob(base, 'CHECK_SESSION', 'VERIFIED', { ago: '13 hours' });
    const [stale] = await coded(d, 'SESSION_CHECK_OVERDUE');
    expect(stale).toMatchObject({ account_id: id(fb.account), job_id: old });
    expect(stale!.reason).toMatch(/no verified inbox sync or session check for 13 h/);

    await finishedJob(base, 'CHECK_SESSION', 'VERIFIED', { ago: '1 minute' });
    expect(await coded(d, 'SESSION_CHECK_OVERDUE')).toEqual([]);
  });

  it('D47: an account whose Facebook posting is switched on in the database counts as the pilot list', async () => {
    const d = await dealership();
    const fb = await facebookAccount(d);
    await sql("UPDATE accounts SET created_at = now() - interval '13 hours' WHERE account_id = $1", [id(fb.account)]);
    expect(await coded(d, 'SESSION_CHECK_OVERDUE')).toEqual([]);
    await setFacebookPostingFor(t.cloud, id(fb.account), true);
    expect(await coded(d, 'SESSION_CHECK_OVERDUE')).toHaveLength(1);
  });
});

describe('PILOT_JOBS_FAILED: per-account listing and reply failures', () => {
  it('counts listing jobs and replies per pilot account, and never copies free text into the reason', async () => {
    const d = await dealership();
    const one = await facebookAccount(d);
    const two = await facebookAccount(d);
    await setFacebookPostingList(t.cloud, [id(one.account), id(two.account)]);
    const b1 = await baseJob(one.account);
    const b2 = await baseJob(two.account);
    await finishedJob(b1, 'CREATE_LISTING', 'FAILED', { ago: '30 minutes' });
    await finishedJob(b1, 'RETIRE_LISTING', 'FAILED', { ago: '20 minutes' });
    await finishedJob(b1, 'SEND_REPLY', 'FAILED', { ago: '10 minutes', reason: 'Hi Sam, the car is yours for $9,000 token=abc123' });
    await finishedJob(b2, 'SEND_REPLY', 'FAILED', { ago: '15 minutes', reason: 'SEND_BUTTON_MISSING' });
    // Outside the window, and a failure a later verified job of the same target settled: not counted.
    await finishedJob(b2, 'SEND_REPLY', 'FAILED', { ago: '30 hours' });
    await finishedJob(b2, 'UPDATE_LISTING', 'FAILED', { ago: '40 minutes', target: 'listing:settled' });
    await finishedJob(b2, 'UPDATE_LISTING', 'VERIFIED', { ago: '1 minute', target: 'listing:settled' });

    const failed = await coded(d, 'PILOT_JOBS_FAILED');
    expect(failed).toHaveLength(2);
    const first = failed.find((s) => s.account_id === id(one.account))!;
    const second = failed.find((s) => s.account_id === id(two.account))!;
    expect(first).toMatchObject({ severity: 'warning', link: expect.stringMatching(/^\/admin\/jobs\//) });
    expect(first.reason).toMatch(/2 listing jobs and 1 reply failed in the last 24 h/);
    expect(first.reason).toMatch(/Latest: SEND_REPLY/);
    expect(first.reason).not.toMatch(/Sam|\$9,000|token|abc123/);
    expect(second.reason).toMatch(/0 listing jobs and 1 reply failed/);
    expect(second.reason).toContain('SEND_BUTTON_MISSING');
    // The dealership-wide signal is unchanged: listing kinds only, not per account.
    const [dealer] = await coded(d, 'LISTING_JOB_FAILED');
    expect(dealer!.reason).toMatch(/^2 listing jobs failed/);
  });
});

describe('policy state signals', () => {
  it('PILOT_UNATTENDED_IN_EFFECT while the setting, the list and the row all say so; gone when one is missing', async () => {
    const d = await dealership();
    const fb = await unattended(d);
    const [s] = await coded(d, 'PILOT_UNATTENDED_IN_EFFECT', at(25));
    expect(s).toMatchObject({ severity: 'warning', account_id: id(fb.account), since: BASE.toISOString(), link: '/admin/accounts' });
    expect(s!.reason).toMatch(/runs unattended \(ramp day 2\) for CREATE_LISTING, SEND_REPLY/);
    expect(s!.reason).not.toContain(ACCEPTANCE);
    t.cloud.config.pilotUnattended = false;
    expect(await coded(d, 'PILOT_UNATTENDED_IN_EFFECT')).toEqual([]);
    t.cloud.config.pilotUnattended = true;
    await setPilotUnattended(t.cloud, tenantAdmin, id(fb.account), { on: false, reason: 'pil-4e test' });
    expect(await coded(d, 'PILOT_UNATTENDED_IN_EFFECT')).toEqual([]);
  });

  it('PILOT_DAILY_LIMIT_REACHED counts the local day of the injected clock', async () => {
    const d = await dealership();
    const fb = await unattended(d, { ramp: [{ CREATE_LISTING: 2, SEND_REPLY: 10 }] });
    await usage(fb.account, 'CREATE_LISTING', at(-0.5));
    expect(await coded(d, 'PILOT_DAILY_LIMIT_REACHED')).toEqual([]);
    await usage(fb.account, 'CREATE_LISTING', at(-0.2));
    const [s] = await coded(d, 'PILOT_DAILY_LIMIT_REACHED');
    expect(s).toMatchObject({ severity: 'warning', account_id: id(fb.account) });
    expect(s!.reason).toMatch(/used today's CREATE_LISTING limit \(2 of 2, ramp day 1\)/);
    // The next local day the limit is free again.
    expect(await coded(d, 'PILOT_DAILY_LIMIT_REACHED', at(24))).toEqual([]);
  });

  it('PILOT_HOURLY_LIMIT_REACHED over the rolling hour of the injected clock', async () => {
    const d = await dealership();
    const fb = await unattended(d, { repliesPerHour: 2 });
    await usage(fb.account, 'SEND_REPLY', at(-0.75));
    await usage(fb.account, 'SEND_REPLY', at(-0.25));
    const [s] = await coded(d, 'PILOT_HOURLY_LIMIT_REACHED');
    expect(s).toMatchObject({ severity: 'warning', account_id: id(fb.account) });
    expect(s!.reason).toMatch(/2 of 2 replies in the last hour/);
    expect(await coded(d, 'PILOT_HOURLY_LIMIT_REACHED', at(0.5))).toEqual([]);
    expect(await coded(d, 'PILOT_DAILY_LIMIT_REACHED')).toEqual([]);
  });

  it('PILOT_JOBS_HELD: queued unattended jobs wait while the policy is off', async () => {
    const d = await dealership();
    const fb = await unattended(d);
    const jobId = await queuedJob(id(fb.account));
    await usage(fb.account, 'SYNC_INBOX', BASE, jobId);
    expect(await coded(d, 'PILOT_JOBS_HELD')).toEqual([]);
    t.cloud.config.pilotUnattended = false;
    const [s] = await coded(d, 'PILOT_JOBS_HELD');
    expect(s).toMatchObject({ severity: 'warning', account_id: id(fb.account), job_id: jobId, link: `/admin/jobs/${jobId}` });
    expect(s!.reason).toMatch(/1 unattended job for Pilot Seller waits/);
    t.cloud.config.pilotUnattended = true;
    await setPilotUnattended(t.cloud, tenantAdmin, id(fb.account), { on: false, reason: 'pil-4e test' });
    expect(await coded(d, 'PILOT_JOBS_HELD')).toHaveLength(1);
  });

  /** #458: a QUEUED SEND_REPLY the unattended policy let through (its own operation and pilot_usage row). */
  async function queuedAutomaticReply(account: Row): Promise<string> {
    const base = await baseJob(account);
    const jobId = newId('job');
    const operationId = newId('op');
    await sql(
      `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
       SELECT $2, tenant_id, dealership_id, account_id, 'SEND_REPLY', $3, target_key, '{}'::jsonb, payload_hash, 'PENDING'
       FROM business_operations WHERE operation_id = (SELECT operation_id FROM jobs WHERE job_id = $1)`,
      [base, operationId, `pil4e:${operationId}`],
    );
    await sql(
      `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state)
       SELECT $2, tenant_id, dealership_id, device_id, account_id, $3, 'SEND_REPLY', $4, true, '{}'::jsonb, payload_hash, 'QUEUED' FROM jobs WHERE job_id = $1`,
      [base, jobId, operationId, `thread:${newId('t')}`],
    );
    await usage(account, 'SEND_REPLY', BASE, jobId);
    return jobId;
  }
  const replyMode = (account: Row, mode: string) => sql('UPDATE accounts SET reply_mode = $2 WHERE account_id = $1', [id(account), mode]);

  it('PILOT_JOBS_HELD: an automatic reply held because the account is not in AUTO gives that reason, not the unattended one (#458)', async () => {
    const d = await dealership();
    const fb = await unattended(d);
    const reply = await queuedAutomaticReply(fb.account);
    await replyMode(fb.account, 'AUTO');
    expect(await coded(d, 'PILOT_JOBS_HELD')).toEqual([]);

    await replyMode(fb.account, 'REVIEW');
    const [review, ...noMore] = await coded(d, 'PILOT_JOBS_HELD');
    expect(noMore).toEqual([]);
    expect(review).toMatchObject({ severity: 'warning', account_id: id(fb.account), job_id: reply, link: `/admin/jobs/${reply}` });
    expect(review!.reason).toBe(
      "1 automatic reply for Pilot Seller is waiting, because Pilot Seller's replies now need a person's approval. It is not sent unless these replies are set back to automatic; staff can stop it with \"Don't send\".",
    );

    await replyMode(fb.account, 'OFF');
    const [off] = await coded(d, 'PILOT_JOBS_HELD');
    expect(off!.reason).toBe(
      '1 automatic reply for Pilot Seller is waiting, because replies are off for Pilot Seller. It is not sent unless these replies are set back to automatic; staff can stop it with "Don\'t send".',
    );

    // Other held jobs keep the unattended reason, in their own line; a reply outside AUTO is told by its mode.
    const sync = await queuedJob(id(fb.account));
    await usage(fb.account, 'SYNC_INBOX', BASE, sync);
    const second = await queuedAutomaticReply(fb.account);
    t.cloud.config.pilotUnattended = false;
    const both = await coded(d, 'PILOT_JOBS_HELD');
    expect(both).toHaveLength(2);
    const byJob = Object.fromEntries(both.map((s) => [s.job_id, s.reason]));
    expect(byJob[reply]).toMatch(/^2 automatic replies for Pilot Seller are waiting, because replies are off for Pilot Seller\. They are not sent unless/);
    expect(byJob[sync]).toBe('1 unattended job for Pilot Seller waits, because the cloud runs without the unattended setting. It stays queued until both are on again or staff cancel it.');
    expect(second).not.toBe(reply);
  });

  it('PILOT_ACCOUNT_NOT_LISTED: queued jobs of a Facebook account taken off the list', async () => {
    const d = await dealership();
    const listed = await facebookAccount(d);
    const removed = await facebookAccount(d);
    await setFacebookPostingList(t.cloud, [id(removed.account)]);
    const jobId = await queuedJob(id(removed.account));
    expect(await coded(d, 'PILOT_ACCOUNT_NOT_LISTED')).toEqual([]);
    await setFacebookPostingList(t.cloud, [id(listed.account)]);
    const [s] = await coded(d, 'PILOT_ACCOUNT_NOT_LISTED');
    expect(s).toMatchObject({ severity: 'warning', account_id: id(removed.account), job_id: jobId });
    expect(s!.reason).toMatch(/1 queued job for Pilot Seller, a Facebook account not in the pilot list/);
    // With no pilot list at all, nothing is reported (the report stays as before pil-4e).
    await setFacebookPostingList(t.cloud, []);
    expect(await coded(d, 'PILOT_ACCOUNT_NOT_LISTED')).toEqual([]);
  });

  it('PILOT_VEHICLE_NOT_ASSIGNED: vehicles the planner keeps holding because they are not assigned to the account', async () => {
    const d = await dealership();
    const fb = await unattended(d, { kinds: ['CREATE_LISTING'] });
    const loose = await addTestVehicle(t, d);
    const run = await planListings(t.cloud, d, BASE);
    expect(run.queued).toEqual([]);
    const [s] = await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED');
    expect(s).toMatchObject({ severity: 'warning', account_id: id(fb.account) });
    expect(s!.reason).toMatch(/1 vehicle waiting to be listed is not assigned to Pilot Seller/);
    await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(fb.account), vehicleId: loose['vehicle_id'] });
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED')).toEqual([]);
  });

  it('no pilot signal names a secret, a token or message text', async () => {
    const d = await dealership();
    const fb = await unattended(d, { repliesPerHour: 1 });
    await usage(fb.account, 'SEND_REPLY', at(-0.1));
    await finishedJob(await baseJob(fb.account), 'SEND_REPLY', 'FAILED', { reason: 'Bearer eyJhbGciOi.secret reply body here' });
    const text = JSON.stringify(await signals(d));
    expect(text).not.toMatch(/SECRET|Bearer|eyJ|reply body|acceptance|pil-4e health run/i);
  });
});

/*
 * #503: every night after the last posting window the report said "196 vehicles waiting to be listed are not assigned"
 * for each Pilot Dealer account, while the cars only waited for the next window. Outside the windows the planner holds a
 * car it would assign by itself (automatic assignment on) with the account refused as ACCOUNT_PLATFORM_GATED, the same
 * code as a car that needs staff. The report now asks the account's policy what it refuses now: a car the planner would
 * assign by itself is not "not assigned" while the account cannot post, and outside the windows the report says when
 * new listings can start, in the dealership's time zone. A car that needs staff keeps the warning. SIMULATED (PGlite,
 * injected clock); testmarket only.
 */
describe('#503: cars that only wait for a posting window are not "not assigned"', () => {
  /** The D48 warm-up windows, in the dealership's time zone. */
  const WINDOWS = '07:00-10:00,12:00-13:00,17:00-19:00';
  /** A moment in the dealership's time zone (America/Chicago, UTC-6 in November); the ramp's day 1 is Nov 18 (BASE). */
  const chicago = (time: string, day = 18) => new Date(`2026-11-${day}T${time}:00-06:00`);
  /** The per-account problems of the dealership's held create plans. */
  const heldFor = async (d: string) =>
    (await sql("SELECT detail FROM listing_plans WHERE dealership_id = $1 AND intent = 'CREATE' AND state = 'HELD' ORDER BY created_at, plan_id", [d])).map(
      (p) => p['detail']['accounts'],
    );

  it('outside the posting windows: no "not assigned" warning; the cars wait, and the reason says when new listings can start', async () => {
    t.cloud.config.pilotAutoAssign = true;
    const d = await dealership();
    const fb = await unattended(d, { kinds: ['CREATE_LISTING'], activeHours: WINDOWS });
    await addTestVehicle(t, d);
    await addTestVehicle(t, d);
    const evening = chicago('19:30');
    expect((await planListings(t.cloud, d, evening)).queued).toEqual([]);
    // What misled the report: the planner holds both cars unassigned, with the account refused as ACCOUNT_PLATFORM_GATED.
    const gated = { [id(fb.account)]: ['ACCOUNT_PLATFORM_GATED'] };
    expect(await heldFor(d)).toEqual([gated, gated]);

    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', evening)).toEqual([]);
    const [wait, ...more] = await coded(d, 'PILOT_WAITING_FOR_WINDOW', evening);
    expect(more).toEqual([]);
    expect(wait).toMatchObject({ severity: 'warning', account_id: id(fb.account), device_id: fb.device.deviceId, link: '/admin/accounts' });
    expect(wait!.reason).toBe(
      '2 vehicles waiting to be listed by Pilot Seller wait for the next posting window. New listings can start tomorrow at 07:00 (America/Chicago time). Nothing needs doing.',
    );

    // Between two windows the next one opens the same day, and before the first window of the day as well.
    const lateMorning = chicago('10:30');
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', lateMorning)).toEqual([]);
    const [noon] = await coded(d, 'PILOT_WAITING_FOR_WINDOW', lateMorning);
    expect(noon!.reason).toBe(
      '2 vehicles waiting to be listed by Pilot Seller wait for the next posting window. New listings can start today at 12:00 (America/Chicago time). Nothing needs doing.',
    );
    const [dawn] = await coded(d, 'PILOT_WAITING_FOR_WINDOW', chicago('06:30', 19));
    expect(dawn!.reason).toContain('New listings can start today at 07:00 (America/Chicago time).');

    // In the window nothing waits for a window, and the planner assigns and queues both cars itself.
    const morning = chicago('07:30', 19);
    expect(await coded(d, 'PILOT_WAITING_FOR_WINDOW', morning)).toEqual([]);
    expect((await planListings(t.cloud, d, morning)).queued).toHaveLength(2);
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', morning)).toEqual([]);
  });

  it('inside a posting window, a car that really is not assigned keeps the warning, in plain words, and after the window too', async () => {
    const d = await dealership();
    const fb = await unattended(d, { kinds: ['CREATE_LISTING'], activeHours: WINDOWS });
    const car = await addTestVehicle(t, d);
    const morning = chicago('07:30');
    expect((await planListings(t.cloud, d, morning)).queued).toEqual([]);
    expect(await heldFor(d)).toEqual([{ [id(fb.account)]: ['ACCOUNT_PLATFORM_GATED'] }]);

    const [s, ...more] = await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', morning);
    expect(more).toEqual([]);
    expect(s).toMatchObject({ severity: 'warning', account_id: id(fb.account), link: '/admin/accounts' });
    expect(s!.reason).toBe('1 vehicle waiting to be listed is not assigned to Pilot Seller. Pilot Seller lists it only once staff assign it.');
    expect(await coded(d, 'PILOT_WAITING_FOR_WINDOW', morning)).toEqual([]);

    // Without automatic assignment the car needs staff at any hour: the warning stays after the last window.
    const evening = chicago('19:30');
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', evening)).toHaveLength(1);
    expect(await coded(d, 'PILOT_WAITING_FOR_WINDOW', evening)).toEqual([]);

    await assignPilotVehicle(t.cloud, tenantAdmin, { accountId: id(fb.account), vehicleId: car['vehicle_id'] });
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', morning)).toEqual([]);
  });

  it('at the daily limit of new listings: no "not assigned" warning, and after the window the wait is for the next day with room', async () => {
    t.cloud.config.pilotAutoAssign = true;
    const d = await dealership();
    const fb = await unattended(d, { kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 1 }], activeHours: WINDOWS });
    await addTestVehicle(t, d);
    // Held before the first window (ACCOUNT_PLATFORM_GATED, unassigned); then the day's one new listing goes out.
    expect((await planListings(t.cloud, d, chicago('06:30'))).queued).toEqual([]);
    await usage(fb.account, 'CREATE_LISTING', chicago('07:05'));

    const morning = chicago('07:30');
    expect(await coded(d, 'PILOT_DAILY_LIMIT_REACHED', morning)).toHaveLength(1);
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', morning)).toEqual([]);
    expect(await coded(d, 'PILOT_WAITING_FOR_WINDOW', morning)).toEqual([]);
    // The planner's next pass holds the car at the daily limit: still no warning.
    expect((await planListings(t.cloud, d, morning)).queued).toEqual([]);
    expect(await heldFor(d)).toEqual([{ [id(fb.account)]: ['ACCOUNT_AT_DAILY_LIMIT'] }]);
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', morning)).toEqual([]);

    // After the morning window, with today's limit used, new listings start in tomorrow's first window, not at 12:00.
    const lateMorning = chicago('10:30');
    await planListings(t.cloud, d, lateMorning);
    expect(await heldFor(d)).toEqual([{ [id(fb.account)]: ['ACCOUNT_PLATFORM_GATED'] }]);
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', lateMorning)).toEqual([]);
    const [wait] = await coded(d, 'PILOT_WAITING_FOR_WINDOW', lateMorning);
    expect(wait!.reason).toBe(
      '1 vehicle waiting to be listed by Pilot Seller waits for the next posting window. New listings can start tomorrow at 07:00 (America/Chicago time). Nothing needs doing.',
    );
  });

  it('inside a window while the gap between two new listings runs: no "not assigned" warning', async () => {
    t.cloud.config.pilotAutoAssign = true;
    const d = await dealership();
    const fb = await unattended(d, { kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 5 }], activeHours: WINDOWS, createGapMinutes: [120] });
    await addTestVehicle(t, d);
    expect((await planListings(t.cloud, d, chicago('06:30'))).queued).toEqual([]);
    await usage(fb.account, 'CREATE_LISTING', chicago('07:05'));
    const morning = chicago('07:30');
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', morning)).toEqual([]);
    expect(await coded(d, 'PILOT_WAITING_FOR_WINDOW', morning)).toEqual([]);
  });

  it('warm-up days with no new listings are skipped: the wait names the first day that has one', async () => {
    t.cloud.config.pilotAutoAssign = true;
    const d = await dealership();
    // Days 1 and 2 post nothing (as warm-up Phase 1), day 3 one new listing.
    await unattended(d, { kinds: ['CREATE_LISTING'], ramp: [{ CREATE_LISTING: 0 }, { CREATE_LISTING: 0 }, { CREATE_LISTING: 1 }], activeHours: WINDOWS });
    await addTestVehicle(t, d);
    const evening = chicago('19:30');
    await planListings(t.cloud, d, evening);
    expect(await coded(d, 'PILOT_VEHICLE_NOT_ASSIGNED', evening)).toEqual([]);
    const [wait] = await coded(d, 'PILOT_WAITING_FOR_WINDOW', evening);
    expect(wait!.reason).toBe(
      '1 vehicle waiting to be listed by Pilot Seller waits for the next posting window. New listings can start on Fri, Nov 20 at 07:00 (America/Chicago time). Nothing needs doing.',
    );
  });
});
