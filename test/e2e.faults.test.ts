import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { solidPng } from './helpers/png.js';
import { scanForSecrets } from './helpers/secret-scan.js';
import { SELLER, sleep, Stack } from './helpers/stack.js';

/**
 * Day-3 trust checks, end to end on testmarket (the owned test app): the real worker process and its persistent
 * Chromium profile, with faults injected by the proxies in front of the cloud and testmarket, testmarket's control API
 * and process kills. Product code is not changed for these tests. Results say nothing about Facebook Marketplace.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const LEASES = { claimLeaseSeconds: 10, sendLeaseSeconds: 20 };
const LISTINGS_POST = /^\/listings$/;
const LISTING_PAGE = /^\/listings\/tml_[a-z0-9]+$/;
const BEGIN_SEND = /^\/v1\/device\/jobs\/[^/]+\/begin-send$/;
const DEVICE_REPORTS = /^\/v1\/device\/jobs\/[^/]+\/(events|complete)$/;
const ANY_DEVICE_CALL = /^\/v1\/device\//;
const ACTION_ERROR = /^Error: (navigation failed|unexpected page after submit|no confirmation page)/;
const SUMMARY = [
  'Scenarios: S1 lost create reply, S2 verification blackout, S3 create request lost, S4 worker and browser killed mid-send, S5 lost begin-send reply, S6 duplicate request, S7 signed out, S8 security check, S9 box cut off while holding a claim, S10 session survives a hard kill, S1b browser resend check, S12 secret scan.',
  'Leases: claim 10 s, send 20 s. Cloud reaper every 250 ms. Worker poll 150 ms, heartbeat 1 s, lease margin 500 ms.',
  'Faults come only from the proxies, the testmarket control API and process kills. The worker and its browser are unmodified.',
];
const PHOTO = solidPng(16, 12, [40, 90, 160]);

let s: Stack;
let finished = false;
let vinSeq = 0;

async function newVehicle(label: string): Promise<{ vehicle_id: string; vin: string; stock_number: string }> {
  const n = 610000 + ++vinSeq;
  const vehicle = await s.admin('POST', '/v1/admin/vehicles', {
    dealership_id: s.t.dealershipId,
    vin: `1M8GDM9AXKP${n}`,
    stock_number: `F${n}`,
    year: 2021,
    make: 'Toyota',
    model: 'Corolla',
    trim: 'LE',
    mileage: 30000 + vinSeq,
    price_cents: 1_899_500,
    description: `Fault-suite vehicle (${label}).`,
    photos: [{ content_type: 'image/png', data_base64: PHOTO.toString('base64') }],
  });
  s.evidence.record('vehicle.created', { label, vehicle_id: vehicle.vehicle_id, vin: vehicle.vin });
  return vehicle;
}

const requestCreate = (vehicleId: string): Promise<Json> => s.admin('POST', '/v1/admin/listings', { account_id: s.accountId, vehicle_id: vehicleId });
const job = (jobId: string): Promise<Json> => s.admin('GET', `/v1/admin/jobs/${jobId}`);
const listingsFor = (vin: string) => s.truth().listings.filter((l) => l.vin === vin);
const actions = (j: Json): string[] => j.history.map((h: Json) => h.action);
const eventTypes = (j: Json): [number, string][] => j.events.map((e: Json) => [e.attempt_no, e.event_type]);
const listingRow = async (listingId: string): Promise<Json> => (await s.admin('GET', '/v1/admin/listings')).find((l: Json) => l.listing_id === listingId);
const account = async (): Promise<Json> => (await s.admin('GET', '/v1/admin/accounts')).find((a: Json) => a.account_id === s.accountId);

async function heartbeatSession(): Promise<string | null | undefined> {
  const device = (await s.admin('GET', '/v1/admin/devices')).find((d: Json) => d.device_id === s.deviceId);
  return device?.last_heartbeat?.accounts?.find((a: Json) => a.account_id === s.accountId)?.session_state;
}

/** Asks the worker to LOOK whether an UNKNOWN job's effect exists, and waits for that read-only job. */
async function reconcile(targetJobId: string, wanted: string[]): Promise<Json> {
  const r = await s.admin('POST', `/v1/admin/jobs/${targetJobId}/reconcile`);
  expect(r.job.kind).toBe('VERIFY_OPERATION');
  return s.waitForJob(r.job.job_id, wanted);
}

const enrollments = (): number =>
  readFileSync(path.join(s.evidence.dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter((line) => line.includes('"step":"account.enrolled_by_test_fixture"')).length;

beforeAll(async () => {
  s = await Stack.start('faults', LEASES);
  await s.startWorker();
  // Warm-up publish: the account's browser is running before the first fault (a cold start inside a 10 s claim lease
  // could otherwise add an attempt, see P5).
  const warm = await requestCreate((await newVehicle('warm-up')).vehicle_id);
  expect((await s.waitForJob(warm.job.job_id, ['VERIFIED'])).attempt_no).toBe(1);
});

let tmHitsSeen = 0;
let cloudHitsSeen = 0;

afterEach(async () => {
  // Keep this test's proxy hits (method, path, mode; no secrets) in events.jsonl for debugging, then reset.
  s.evidence.record('proxy.hits', { testmarket: s.tmProxy.hits().slice(tmHitsSeen), cloud: s.cloudProxy.hits().slice(cloudHitsSeen) });
  tmHitsSeen = s.tmProxy.hits().length;
  cloudHitsSeen = s.cloudProxy.hits().length;
  s.tmProxy.clear();
  s.cloudProxy.clear();
  await s.controlTm(`/__control/users/${SELLER.username}/challenge`, { on: false });
  if (!finished) await s.startWorker();
});

afterAll(async () => {
  if (!s) return;
  s.evidence.writeSummary(SUMMARY);
  await s.close();
});

describe('S1 lost acknowledgement after the create was applied', () => {
  it('confirms by a separate read and ends VERIFIED with exactly one listing and no retry', async () => {
    const v = await newVehicle('s1');
    // The create reaches testmarket, then the reply is cut. Any resend Chromium makes on its own is thrown away
    // before testmarket sees it (P1); S1b measures that browser behaviour separately.
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_after_upstream', times: 1 });
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_before_upstream', times: 50 });
    const hitsBefore = s.tmProxy.hits().length;

    const req = await requestCreate(v.vehicle_id);
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED']);

    const listings = listingsFor(v.vin);
    expect(listings).toHaveLength(1);
    expect(done).toMatchObject({ attempt_no: 1, not_sent_retries: 0, failure_reason: null });
    expect(done.result.external_listing_id).toBe(listings[0]!.listingId);
    expect(done.result.action_error).toMatch(ACTION_ERROR);
    expect(eventTypes(done)).toEqual([[1, 'PREFLIGHT_OK'], [1, 'MAYBE_SENT'], [1, 'ACTION_NOT_CONFIRMED']]);
    expect(actions(done)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(await listingRow(req.listing.listing_id)).toMatchObject({ status: 'LIVE', external_listing_id: listings[0]!.listingId });
    const hits = s.tmProxy.hits().slice(hitsBefore);
    expect(hits[0]).toMatchObject({ method: 'POST', path: '/listings', mode: 'drop_after_upstream' });
    const resendsDiscarded = hits.filter((h) => h.mode === 'drop_before_upstream').length;

    s.evidence.gate('E-lost-ack', 'Create applied but its reply lost: confirmed by a separate read, one listing, no retry', true, {
      job_id: done.job_id,
      external_listing_id: listings[0]!.listingId,
      action_error: done.result.action_error,
      browser_resends_discarded: resendsDiscarded,
    });
  }, 120_000);
});

describe('S2 verification blackout after a possible send', () => {
  it('ends UNKNOWN, sends nothing more, and reconciliation by looking makes it VERIFIED', async () => {
    const v = await newVehicle('s2');
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_after_upstream', times: 1 });
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_before_upstream', times: 50 });
    // The read-back of the new listing page fails as well (P3: GET /listings/mine is also read before the send).
    s.tmProxy.add({ method: 'GET', path: LISTING_PAGE, mode: 'drop_before_upstream', times: 50 });
    const hitsBefore = s.tmProxy.hits().length;

    const req = await requestCreate(v.vehicle_id);
    const unknown = await s.waitForJob(req.job.job_id, ['UNKNOWN']);
    expect(unknown).toMatchObject({ attempt_no: 1, not_sent_retries: 0, failure_reason: 'VERIFICATION_FAILED_AFTER_SEND' });
    expect(unknown.result.action_error).toMatch(ACTION_ERROR);
    expect(unknown.result.verify_error).toMatch(/^Error: page\.goto: net::ERR_/);
    expect(await listingRow(req.listing.listing_id)).toMatchObject({ status: 'UNKNOWN' });
    expect(listingsFor(v.vin)).toHaveLength(1);
    // Positive control: both faults really fired (a rule that matched nothing would make this test prove nothing).
    const faults = s.tmProxy.hits().slice(hitsBefore);
    expect(faults[0]).toMatchObject({ method: 'POST', path: '/listings', mode: 'drop_after_upstream' });
    expect(faults.some((h) => h.method === 'GET' && LISTING_PAGE.test(h.path))).toBe(true);

    await sleep(3000); // the worker keeps polling; an UNKNOWN job is never handed out again
    const still = await job(req.job.job_id);
    expect(still).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
    expect(actions(still)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(listingsFor(v.vin)).toHaveLength(1);

    s.tmProxy.clear();
    const verify = await reconcile(req.job.job_id, ['VERIFIED']);
    const live = listingsFor(v.vin);
    expect(live).toHaveLength(1);
    expect(verify.result).toMatchObject({ target_job_id: req.job.job_id, present: true, matches: true, diffs: [] });
    const resolved = await job(req.job.job_id);
    expect(resolved).toMatchObject({ state: 'VERIFIED', attempt_no: 1, failure_reason: null });
    expect(resolved.result).toMatchObject({ reconciled_by: verify.job_id, external_listing_id: live[0]!.listingId });
    expect(actions(resolved)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED', 'RECONCILED_PRESENT']);
    expect(await listingRow(req.listing.listing_id)).toMatchObject({ status: 'LIVE', external_listing_id: live[0]!.listingId });

    s.evidence.gate('E-verify-blackout', 'Possible send, no confirmation, no read-back: UNKNOWN, no resend, reconciliation by looking makes it VERIFIED', true, {
      job_id: req.job.job_id,
      verify_job_id: verify.job_id,
      external_listing_id: live[0]!.listingId,
    });
  }, 120_000);
});

describe('S3 create request lost before it reached testmarket', () => {
  it('is UNKNOWN first, reconciliation proves absence, and a fresh job for the same operation publishes once', async () => {
    const v = await newVehicle('s3');
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_before_upstream', times: 50 });
    const hitsBefore = s.tmProxy.hits().length;

    const req = await requestCreate(v.vehicle_id);
    const unknown = await s.waitForJob(req.job.job_id, ['UNKNOWN']);
    // Not finding the listing right after a possible send is not proof that nothing was sent.
    expect(unknown).toMatchObject({ attempt_no: 1, not_sent_retries: 0, failure_reason: 'NO_CONFIRMATION_AFTER_SEND' });
    expect(unknown.result).toMatchObject({ found: false });
    expect(unknown.result.action_error).toMatch(ACTION_ERROR);
    expect(listingsFor(v.vin)).toHaveLength(0);
    // Positive control: the create really was cut before testmarket.
    expect(s.tmProxy.hits().slice(hitsBefore)[0]).toMatchObject({ method: 'POST', path: '/listings', mode: 'drop_before_upstream' });

    s.tmProxy.clear();
    const verify = await reconcile(req.job.job_id, ['VERIFIED']);
    expect(verify.result).toMatchObject({ target_job_id: req.job.job_id, present: false, absence_definitive: true });
    expect(await job(req.job.job_id)).toMatchObject({ state: 'FAILED', attempt_no: 1, failure_reason: 'NOT_PRESENT_AFTER_RECONCILE' });

    const jobsOfOperation = async (): Promise<Json[]> =>
      (await s.admin('GET', `/v1/admin/jobs?account_id=${s.accountId}`)).filter((j: Json) => j.operation_id === req.operation.operation_id);
    const fresh = await s.waitFor('a fresh job for the same operation', async () => (await jobsOfOperation()).find((j) => j.job_id !== req.job.job_id));
    const done = await s.waitForJob(fresh.job_id, ['VERIFIED']);
    const listings = listingsFor(v.vin);
    expect(listings).toHaveLength(1);
    expect(done).toMatchObject({ kind: 'CREATE_LISTING', operation_id: req.operation.operation_id, attempt_no: 1, not_sent_retries: 0 });
    expect(done.result.external_listing_id).toBe(listings[0]!.listingId);
    expect((await jobsOfOperation()).map((j) => [j.job_id, j.state])).toEqual([
      [req.job.job_id, 'FAILED'],
      [fresh.job_id, 'VERIFIED'],
    ]);
    expect(await listingRow(req.listing.listing_id)).toMatchObject({ status: 'LIVE', external_listing_id: listings[0]!.listingId });

    s.evidence.gate('E-lost-request', 'Create request lost: UNKNOWN, reconciliation proves absence, one fresh job publishes exactly once', true, {
      first_job_id: req.job.job_id,
      verify_job_id: verify.job_id,
      fresh_job_id: fresh.job_id,
      external_listing_id: listings[0]!.listingId,
    });
  }, 120_000);
});

describe('S4 worker and browser killed in the middle of a send', () => {
  it('recovers the attempt as UNKNOWN from the journal, never replays it, and reconciles to VERIFIED', async () => {
    const v = await newVehicle('s4');
    // testmarket applies the create but its reply never comes back, so the worker is stuck mid-send.
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'hold_after_upstream', times: 1 });
    const req = await requestCreate(v.vehicle_id);
    await s.waitFor('the create applied on testmarket while the job is SENDING', async () =>
      (await job(req.job.job_id)).state === 'SENDING' && listingsFor(v.vin).length === 1,
    );

    await s.killWorker(); // a hard process kill of the worker and its browser; not a power-cut test (P9)
    if (process.platform === 'linux') expect(s.browserPidsForProfile()).toEqual([]); // no Chromium outlived the kill (P9)
    await s.startWorker();
    const unknown = await s.waitForJobWhere(
      req.job.job_id,
      'UNKNOWN reported by the restarted worker',
      (j) => j.state === 'UNKNOWN' && j.failure_reason === 'WORKER_RESTART_AFTER_POSSIBLE_SEND',
    );
    expect(unknown).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });
    expect(unknown.history.at(-1)).toMatchObject({
      action: 'JOB_COMPLETED',
      data: { attempt_no: 1, outcome: 'UNKNOWN', reason: 'WORKER_RESTART_AFTER_POSSIBLE_SEND', state: 'UNKNOWN' },
    });
    const recovered = `"job_id":"${req.job.job_id}","attempt_no":1,"outcome":"UNKNOWN","reason":"WORKER_RESTART_AFTER_POSSIBLE_SEND"`;
    const recoveryLine = await s.waitFor('the journal recovery line in the new worker log', async () =>
      readFileSync(s.workerLogPath()!, 'utf8')
        .split('\n')
        .find((line) => line.includes('"msg":"recovered unfinished attempt after restart"') && line.includes(recovered)),
    );
    // Keep the proof in events.jsonl as well (P11). The logger already redacted the line; it holds ids only.
    s.evidence.record('worker.log.recovered_attempt', JSON.parse(recoveryLine));

    await sleep(3000); // no blind retry after the restart
    const still = await job(req.job.job_id);
    expect(still).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
    expect(actions(still)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(listingsFor(v.vin)).toHaveLength(1);

    s.tmProxy.clear();
    const verify = await reconcile(req.job.job_id, ['VERIFIED']);
    expect(verify.result).toMatchObject({ target_job_id: req.job.job_id, present: true, matches: true });
    expect(await job(req.job.job_id)).toMatchObject({ state: 'VERIFIED', attempt_no: 1, result: { reconciled_by: verify.job_id } });
    expect(listingsFor(v.vin)).toHaveLength(1);

    s.evidence.gate('E-crash-mid-send', 'Worker and browser killed mid-send: journal says UNKNOWN, no replay, reconciliation makes it VERIFIED, one listing', true, {
      job_id: req.job.job_id,
      verify_job_id: verify.job_id,
      worker_log: s.workerLogPath(),
    });
  }, 120_000);
});

describe('S5 lost acknowledgement of begin-send', () => {
  it('sends nothing on attempt 1, goes back to the queue, and publishes once on attempt 2', async () => {
    const v = await newVehicle('s5');
    const base = s.cloudProxy.hits().length;
    // The cloud records SENDING, but the worker never hears back, so it must not act.
    s.cloudProxy.add({ method: 'POST', path: BEGIN_SEND, mode: 'drop_after_upstream', times: 1 });

    const req = await requestCreate(v.vehicle_id);
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED']);

    expect(listingsFor(v.vin)).toHaveLength(1);
    expect(done).toMatchObject({ attempt_no: 2, not_sent_retries: 1, failure_reason: null });
    expect(eventTypes(done)).toEqual([[1, 'PREFLIGHT_OK'], [2, 'PREFLIGHT_OK'], [2, 'MAYBE_SENT'], [2, 'ACTION_CONFIRMED']]);
    expect(actions(done)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED', 'JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(done.history[2].data).toMatchObject({ attempt_no: 1, outcome: 'FAILED_NOT_SENT', reason: 'BEGIN_SEND_UNACKED', state: 'QUEUED' });
    expect(done.history[5].data).toMatchObject({ attempt_no: 2, outcome: 'VERIFIED', state: 'VERIFIED' });
    expect(s.cloudProxy.hits().slice(base)).toEqual([
      { method: 'POST', path: `/v1/device/jobs/${req.job.job_id}/begin-send`, mode: 'drop_after_upstream' },
    ]);

    s.evidence.gate('E-lost-begin-send-ack', 'begin-send reply lost: nothing sent on attempt 1, requeued, published once on attempt 2', true, {
      job_id: req.job.job_id,
      attempts: done.attempt_no,
    });
  }, 120_000);
});

describe('S6 the same listing requested twice at once, and again once it is live', () => {
  it('maps every request to one operation and one job, and publishes once', async () => {
    const v = await newVehicle('s6');
    const ask = (): Promise<Json> => s.admin('POST', '/v1/admin/listings', { account_id: s.accountId, vehicle_id: v.vehicle_id });

    const [a, b] = await Promise.all([ask(), ask()]); // a double click
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(b.operation.operation_id).toBe(a.operation.operation_id);
    expect(b.job.job_id).toBe(a.job.job_id);
    expect(b.listing.listing_id).toBe(a.listing.listing_id);

    const done = await s.waitForJob(a.job.job_id, ['VERIFIED']);
    expect(done).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });
    const again = await ask();
    expect(again).toMatchObject({
      created: false,
      operation: { operation_id: a.operation.operation_id },
      job: { job_id: a.job.job_id, state: 'VERIFIED' },
    });
    await sleep(1000);
    expect(listingsFor(v.vin)).toHaveLength(1);
    const jobsOfOperation = (await s.admin('GET', `/v1/admin/jobs?account_id=${s.accountId}`)).filter(
      (j: Json) => j.operation_id === a.operation.operation_id,
    );
    expect(jobsOfOperation.map((j: Json) => [j.job_id, j.state])).toEqual([[a.job.job_id, 'VERIFIED']]);

    s.evidence.gate('E-duplicate-request', 'Same listing asked for three times (two at once): one operation, one job, one listing', true, {
      operation_id: a.operation.operation_id,
      job_id: a.job.job_id,
    });
  }, 120_000);
});

describe('S7 salesperson signed out on the platform', () => {
  it('pauses the account without sending or typing anything, and resumes after a legitimate re-sign-in', async () => {
    const v = await newVehicle('s7');
    s.tmProxy.add({ method: 'POST', path: /.*/, mode: 'drop_before_upstream', times: 1_000_000 }); // tripwire
    // Positive control: a POST of our own through the proxy is cut (a tripwire that matched nothing would prove nothing).
    expect(await fetch(`${s.tmProxy.url}/tripwire-check`, { method: 'POST' }).then(() => 'answered', () => 'cut')).toBe('cut');
    const base = s.tmProxy.hits().length;
    await s.controlTm(`/__control/users/${SELLER.username}/revoke-sessions`, {});

    const req = await requestCreate(v.vehicle_id);
    const paused = await s.waitForJobWhere(req.job.job_id, 'job waiting for the account owner', (j) => j.state === 'QUEUED' && j.failure_reason === 'ACCOUNT_NOT_READY');
    expect(paused).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });
    expect(paused.events).toEqual([]); // the session check failed before PREFLIGHT_OK
    expect(actions(paused)).toEqual(['JOB_CLAIMED', 'JOB_COMPLETED']);
    expect(paused.history[1].data).toMatchObject({ attempt_no: 1, outcome: 'FAILED_NOT_SENT', reason: 'ACCOUNT_NOT_READY', state: 'QUEUED' });
    expect(await account()).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });
    await s.waitFor('the box reporting the account as LOGGED_OUT', async () => (await heartbeatSession()) === 'LOGGED_OUT');
    await sleep(2000); // a paused account gets no work
    expect(await job(req.job.job_id)).toMatchObject({ state: 'QUEUED', attempt_no: 1 });
    expect(listingsFor(v.vin)).toHaveLength(0);
    expect(s.tmProxy.hits().slice(base)).toEqual([]);

    // The salesperson signs in again (TEST FIXTURE standing in for the remote sign-in screen); staff marks it ready.
    s.tmProxy.clear();
    await s.stopWorker();
    await s.enrollWithFixture();
    await s.admin('POST', `/v1/admin/accounts/${s.accountId}/ready`);
    await s.startWorker();
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED']);
    expect(done).toMatchObject({ attempt_no: 2, not_sent_retries: 0, failure_reason: null });
    expect(listingsFor(v.vin)).toHaveLength(1);
    expect(await account()).toMatchObject({ status: 'READY', status_reason: null });

    s.evidence.gate('E-logged-out-pause', 'Signed-out account: paused (NEEDS_ATTENTION), nothing sent or typed, published once after re-sign-in', true, {
      job_id: req.job.job_id,
      attempts: done.attempt_no,
    });
  }, 120_000);
});

describe('S8 platform security check', () => {
  it('pauses the account as CHALLENGED, never tries to get past the check, and resumes once the owner clears it', async () => {
    const v = await newVehicle('s8');
    s.tmProxy.add({ method: 'POST', path: /.*/, mode: 'drop_before_upstream', times: 1_000_000 }); // tripwire
    expect(await fetch(`${s.tmProxy.url}/tripwire-check`, { method: 'POST' }).then(() => 'answered', () => 'cut')).toBe('cut'); // positive control
    const base = s.tmProxy.hits().length;
    await s.controlTm(`/__control/users/${SELLER.username}/challenge`, { on: true });

    const req = await requestCreate(v.vehicle_id);
    const paused = await s.waitForJobWhere(req.job.job_id, 'job waiting for the account owner', (j) => j.state === 'QUEUED' && j.failure_reason === 'ACCOUNT_NOT_READY');
    expect(paused).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });
    expect(paused.events).toEqual([]);
    expect(actions(paused)).toEqual(['JOB_CLAIMED', 'JOB_COMPLETED']);
    expect(await account()).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'CHALLENGED' });
    await s.waitFor('the box reporting the account as CHALLENGED', async () => (await heartbeatSession()) === 'CHALLENGED');
    expect(s.truth().users.find((u) => u.username === SELLER.username)?.challenged).toBe(true);
    expect(listingsFor(v.vin)).toHaveLength(0);
    expect(s.tmProxy.hits().slice(base)).toEqual([]);

    // The account owner clears the check themselves (simulated through testmarket's control API); staff marks it ready.
    s.tmProxy.clear();
    await s.controlTm(`/__control/users/${SELLER.username}/challenge`, { on: false });
    await s.admin('POST', `/v1/admin/accounts/${s.accountId}/ready`);
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED']);
    expect(done).toMatchObject({ attempt_no: 2, not_sent_retries: 0, failure_reason: null });
    expect(listingsFor(v.vin)).toHaveLength(1);

    s.evidence.gate('E-challenge-pause', 'Security check: paused as CHALLENGED, no attempt to get past it, published once after the owner cleared it', true, {
      job_id: req.job.job_id,
      attempts: done.attempt_no,
    });
  }, 120_000);
});

describe('S9 box cut off from the cloud while it holds a claim', () => {
  it('sends nothing, the expired claim goes back to the queue, and the job publishes once when the link returns', async () => {
    const v = await newVehicle('s9');
    const base = s.cloudProxy.hits().length;
    s.cloudProxy.add({ method: 'POST', path: BEGIN_SEND, mode: 'drop_before_upstream', times: 1 });
    s.cloudProxy.add({ method: 'POST', path: DEVICE_REPORTS, mode: 'drop_before_upstream', times: 1_000_000 });

    const req = await requestCreate(v.vehicle_id);
    await s.waitFor('begin-send lost on its way to the cloud', async () => s.cloudProxy.hits().slice(base).some((h) => BEGIN_SEND.test(h.path)));
    s.cloudProxy.add({ path: ANY_DEVICE_CALL, mode: 'drop_before_upstream', times: 1_000_000 }); // the link is now fully down
    expect(await job(req.job.job_id)).toMatchObject({ state: 'CLAIMED', attempt_no: 1 });

    const requeued = await s.waitForJobWhere(
      req.job.job_id,
      'claim expired and requeued by the reaper',
      (j) => j.state === 'QUEUED' && j.failure_reason === 'LEASE_EXPIRED_BEFORE_SEND',
      30_000,
    );
    expect(requeued).toMatchObject({ attempt_no: 1, not_sent_retries: 1 });
    expect(requeued.events).toEqual([]); // PREFLIGHT_OK never reached the cloud either
    expect(actions(requeued)).toEqual(['JOB_CLAIMED']);
    await sleep(2000); // still cut off: nothing can be claimed or sent
    expect(await job(req.job.job_id)).toMatchObject({ state: 'QUEUED', attempt_no: 1 });
    expect(listingsFor(v.vin)).toHaveLength(0);

    s.cloudProxy.clear(); // the link comes back
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED']);
    expect(done).toMatchObject({ attempt_no: 2, not_sent_retries: 1, failure_reason: null });
    expect(listingsFor(v.vin)).toHaveLength(1);
    expect(actions(done)).toEqual(['JOB_CLAIMED', 'JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(eventTypes(done)).toEqual([[2, 'PREFLIGHT_OK'], [2, 'MAYBE_SENT'], [2, 'ACTION_CONFIRMED']]);
    // The late "not sent" report for attempt 1 was refused (409) because the cloud had already moved on.
    const rejected = readFileSync(s.workerLogPath()!, 'utf8')
      .split('\n')
      .find((line) => line.includes('"msg":"cloud rejected a completion report"') && line.includes(`"job_id":"${req.job.job_id}","attempt_no":1,`));
    expect(rejected).toBeDefined();
    expect(rejected).toContain(`"job_id":"${req.job.job_id}","attempt_no":1,"code":"[redacted]"`); // P8
    s.evidence.record('worker.log.rejected_report', JSON.parse(rejected!)); // the proof, kept in events.jsonl too (P11)

    s.evidence.gate('E-offline-claim', 'Box cut off while holding a claim: nothing sent, the claim expired and was requeued, published once after reconnecting', true, {
      job_id: req.job.job_id,
      attempts: done.attempt_no,
    });
  }, 120_000);
});

describe('S10 the session survives a hard kill of the worker and its browser', () => {
  it('runs the next job on the saved profile without signing in again', async () => {
    expect(s.worker).not.toBeNull(); // S9 just ran a job, so the account's browser has the profile open
    const enrolledBefore = enrollments();
    await s.killWorker(); // hard process kill of the worker and its browser (P9)
    if (process.platform === 'linux') expect(s.browserPidsForProfile()).toEqual([]); // the browser could not save on the way out
    await s.startWorker();

    const v = await newVehicle('s10');
    const req = await requestCreate(v.vehicle_id);
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED']);
    expect(done).toMatchObject({ attempt_no: 1, not_sent_retries: 0, failure_reason: null });
    expect(eventTypes(done)[0]).toEqual([1, 'PREFLIGHT_OK']); // the session check passed on the saved cookies
    expect(await account()).toMatchObject({ status: 'READY' });
    expect(listingsFor(v.vin)).toHaveLength(1);
    expect(enrollments()).toBe(enrolledBefore); // nobody signed in again

    s.evidence.gate('E-session-survives-kill', 'Worker and browser killed hard and restarted: the saved profile still signed in, next job verified on attempt 1', true, {
      job_id: req.job.job_id,
      worker_log: s.workerLogPath(),
    });
  }, 120_000);
});

describe('S1b what the browser itself does when a create reply is cut', () => {
  it('our code sends once, never reports success over a duplicate, never adds another and never guesses', async () => {
    const v = await newVehicle('s1b');
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'drop_after_upstream', times: 1 }); // no resend guard (P1)
    const hitsBefore = s.tmProxy.hits().length;
    const req = await requestCreate(v.vehicle_id);
    const first = await s.waitForJob(req.job.job_id, ['VERIFIED', 'UNKNOWN']);
    const created = listingsFor(v.vin).length;

    // What our code controls, whatever the browser did: the cut happened once, one attempt, one begin-send, one send step.
    expect(s.tmProxy.hits().slice(hitsBefore)).toEqual([{ method: 'POST', path: '/listings', mode: 'drop_after_upstream' }]);
    expect(first).toMatchObject({ attempt_no: 1, not_sent_retries: 0 });
    expect(actions(first)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    expect(eventTypes(first).filter(([, type]) => type === 'MAYBE_SENT')).toEqual([[1, 'MAYBE_SENT']]);

    if (created === 1) {
      // The browser did not send the form again: the same outcome as S1.
      expect(first).toMatchObject({ state: 'VERIFIED' });
      expect(first.result.action_error).toMatch(ACTION_ERROR);
    } else {
      // A duplicate exists (P1). Our system must not call it a success, add a third, or guess which listing is ours.
      expect(created).toBe(2);
      expect(first).toMatchObject({ state: 'UNKNOWN', failure_reason: 'VERIFICATION_FAILED_AFTER_SEND' });
      expect(first.result.verify_error).toMatch(/^Error: 2 active listings for /);
      await sleep(3000);
      expect(await job(req.job.job_id)).toMatchObject({ state: 'UNKNOWN', attempt_no: 1 });
      const verify = await reconcile(req.job.job_id, ['FAILED']); // looking cannot decide between two listings
      expect(verify.failure_reason).toBe('PRECONDITION_FAILED');
      expect(await job(req.job.job_id)).toMatchObject({ state: 'UNKNOWN' }); // left for a person, never guessed
      expect(listingsFor(v.vin)).toHaveLength(2);
    }

    // The gate is about the outside world: it passes only if the cut made no duplicate.
    s.evidence.gate('E-browser-resend', 'Create reply cut with no resend guard: exactly one listing (FAIL = the cut made a duplicate)', created === 1, {
      listings_created: created,
      job_state: first.state,
      failure_reason: first.failure_reason,
    });
  }, 120_000);
});

describe('S12 secrets stay out of logs and evidence', () => {
  it('finds no private key, session cookie, bearer token or password in anything this run wrote', async () => {
    finished = true; // afterEach must not start the worker again
    await s.stopWorker(); // the last worker log is complete
    s.evidence.writeSummary(SUMMARY);
    const knownSecrets = s.knownSecrets();
    const knownSecretHashes = await s.knownSecretHashes();
    expect(scanForSecrets(s.evidence.dir, { knownSecrets, knownSecretHashes })).toEqual([]);
    s.evidence.gate('E-no-secrets', 'No private key, tm_sid value, bearer token or password in any log or evidence file of this run', true, {
      scanned: s.evidence.dir,
      known_secret_values_checked: knownSecrets.length,
      token_hashes_checked: knownSecretHashes.length,
    });
  }, 120_000);
});
