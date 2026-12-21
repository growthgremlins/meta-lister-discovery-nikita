import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixtureSignIn } from './helpers/enroll.js';
import { solidPng } from './helpers/png.js';
import { Stack } from './helpers/stack.js';

/**
 * Review gaps that can run on this PC (rest-of-build roadmap, Task 14), end to end on testmarket with the real worker
 * process: a device token or a send lease running out in the middle of a job, two accounts at once on one box, and a
 * cloud rewound to an older backup while the box stays attached. One Stack per describe, one at a time.
 * Results say nothing about Facebook Marketplace.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const LISTINGS_POST = /^\/listings$/;
const ANY_DEVICE_CALL = /^\/v1\/device\//;
const PHOTO = solidPng(16, 12, [160, 90, 40]);
let vinSeq = 0;

async function newVehicle(s: Stack, label: string): Promise<{ vehicle_id: string; vin: string }> {
  const n = 720000 + ++vinSeq;
  return s.admin('POST', '/v1/admin/vehicles', {
    dealership_id: s.t.dealershipId,
    vin: `1M8GDM9AXKP${n}`,
    stock_number: `G${n}`,
    year: 2021,
    make: 'Toyota',
    model: 'Corolla',
    trim: 'LE',
    mileage: 40000 + vinSeq,
    price_cents: 1_799_500,
    description: `Review-gap vehicle (${label}).`,
    photos: [{ content_type: 'image/png', data_base64: PHOTO.toString('base64') }],
  });
}

const requestCreate = (s: Stack, accountId: string, vehicleId: string): Promise<Json> => s.admin('POST', '/v1/admin/listings', { account_id: accountId, vehicle_id: vehicleId });
const actions = (job: Json): string[] => job.history.map((h: Json) => h.action);
const listingsFor = (s: Stack, vin: string) => s.truth().listings.filter((l) => l.vin === vin);
const at = (job: Json, action: string): number => Date.parse(job.history.find((h: Json) => h.action === action).at);

describe('part 1: the device token expires during a job', () => {
  let s: Stack;

  beforeAll(async () => {
    s = await Stack.start('gap-token', { deviceTokenTtlSeconds: 2 });
    await s.startWorker();
  }, 120_000);

  afterAll(async () => {
    if (!s) return;
    s.evidence.writeSummary(['Flow: device tokens live 2 s; a create whose reply is held keeps the job open about 20 s; the worker signs in again after a 401; the job ends VERIFIED at attempt 1.']);
    await s.close();
  });

  it('signs in again after a 401 and still ends VERIFIED at attempt 1 with one listing', async () => {
    const v = await newVehicle(s, 'token');
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'hold_after_upstream', times: 1 }); // applied, reply held: the job stays open
    const req = await requestCreate(s, s.accountId, v.vehicle_id);
    const done = await s.waitForJob(req.job.job_id, ['VERIFIED'], 90_000);
    expect(done).toMatchObject({ state: 'VERIFIED', attempt_no: 1 });
    expect(actions(done)).toEqual(['JOB_CLAIMED', 'JOB_BEGIN_SEND', 'JOB_COMPLETED']);
    const signIns = await s.t.cloud.db.one<{ n: number }>(
      'SELECT count(*)::int AS n FROM device_tokens WHERE device_id = $1 AND created_at > $2 AND created_at < $3',
      [s.deviceId, new Date(at(done, 'JOB_CLAIMED')).toISOString(), new Date(at(done, 'JOB_COMPLETED')).toISOString()],
    );
    expect(signIns!.n).toBeGreaterThanOrEqual(1);
    expect(listingsFor(s, v.vin)).toHaveLength(1);
    s.evidence.gate('E-token-expiry', 'Device token expired during a job: the worker signed in again; VERIFIED at attempt 1, one listing', true, {
      job_id: done.job_id,
      sign_ins_during_job: signIns!.n,
    });
  }, 120_000);
});

describe('part 3: two accounts on one worker at the same time', () => {
  let s: Stack;
  const SECOND = { username: 'riley.second', password: 'e2e-riley-second-pw-1' }; // TEST FIXTURE: a second testmarket test user
  let secondAccount: string;

  beforeAll(async () => {
    s = await Stack.start('gap-two-accounts');
    s.tm.store.createUser({ username: SECOND.username, password: SECOND.password });
    const created = await s.admin('POST', '/v1/admin/accounts', {
      device_id: s.deviceId,
      display_name: 'Riley Second',
      platform: 'testmarket',
      platform_base_url: s.tmProxy.url,
      external_handle: SECOND.username,
    });
    secondAccount = created.account_id;
    // TEST FIXTURE: sign the second test user into its own profile while the worker is stopped.
    const profile = path.join(s.dataDir, 'profiles', secondAccount);
    mkdirSync(profile, { recursive: true });
    const context = await chromium.launchPersistentContext(profile, { headless: true });
    try {
      await fixtureSignIn(context.pages()[0] ?? (await context.newPage()), s.tmProxy.url, SECOND.username, SECOND.password);
    } finally {
      await context.close();
    }
    await s.admin('POST', `/v1/admin/accounts/${secondAccount}/ready`);
    await s.startWorker();
  }, 120_000);

  afterAll(async () => {
    if (!s) return;
    s.evidence.writeSummary(['Flow: two testmarket test users, two accounts on one box, one create each queued together; both run at once, each in its own profile.']);
    await s.close();
  });

  it('runs two CREATE_LISTING jobs at once, each in its own profile, both VERIFIED with one listing each', async () => {
    const v1 = await newVehicle(s, 'two-a');
    const v2 = await newVehicle(s, 'two-b');
    const [r1, r2] = await Promise.all([requestCreate(s, s.accountId, v1.vehicle_id), requestCreate(s, secondAccount, v2.vehicle_id)]);
    const [j1, j2] = await Promise.all([s.waitForJob(r1.job.job_id, ['VERIFIED']), s.waitForJob(r2.job.job_id, ['VERIFIED'])]);
    expect([j1.attempt_no, j2.attempt_no]).toEqual([1, 1]);
    // They overlapped: the job claimed second was claimed before the other one completed.
    const [earlier, later] = at(j1, 'JOB_CLAIMED') <= at(j2, 'JOB_CLAIMED') ? [j1, j2] : [j2, j1];
    expect(at(later, 'JOB_CLAIMED')).toBeLessThan(at(earlier, 'JOB_COMPLETED'));
    const truth = s.truth();
    const owner = (vin: string) => truth.users.find((u) => u.userId === listingsFor(s, vin)[0]?.ownerUserId)?.username;
    expect(listingsFor(s, v1.vin)).toHaveLength(1);
    expect(listingsFor(s, v2.vin)).toHaveLength(1);
    expect([owner(v1.vin), owner(v2.vin)]).toEqual(['sam.seller', SECOND.username]);
    expect(existsSync(path.join(s.dataDir, 'profiles', s.accountId))).toBe(true);
    expect(existsSync(path.join(s.dataDir, 'profiles', secondAccount))).toBe(true);
    s.evidence.gate('F-two-accounts', 'Two accounts on one box at the same time: both VERIFIED at attempt 1, one listing each, own profiles', true, {
      overlap_ms: at(earlier, 'JOB_COMPLETED') - at(later, 'JOB_CLAIMED'),
    });
  }, 120_000);
});

describe('part 2: the send lease expires while the box is cut off after MAYBE_SENT', () => {
  let s: Stack;

  beforeAll(async () => {
    s = await Stack.start('gap-lease', { sendLeaseSeconds: 6 });
    await s.startWorker();
  }, 120_000);

  afterAll(async () => {
    if (!s) return;
    s.evidence.writeSummary(['Flow: send lease 6 s; the create reaches testmarket but its reply is held; then every device call is cut; the job goes UNKNOWN; the worker finishes and keeps its report; the link comes back and the late report settles it.']);
    await s.close();
  });

  it('goes UNKNOWN with LEASE_EXPIRED_DURING_SEND, then the late report settles it VERIFIED: nothing sent again, one listing', async () => {
    const v = await newVehicle(s, 'lease');
    s.tmProxy.add({ method: 'POST', path: LISTINGS_POST, mode: 'hold_after_upstream', times: 1 }); // applied, reply held
    const req = await requestCreate(s, s.accountId, v.vehicle_id);
    const jobId = req.job.job_id;
    // Cut the box off only once the create has reached testmarket: the worker downloads the photos from the cloud while
    // it fills in the form, after MAYBE_SENT, so an earlier cut stops the action itself (corrected on the day).
    await s.waitFor('the create applied on testmarket', async () => listingsFor(s, v.vin).length === 1);
    s.cloudProxy.add({ path: ANY_DEVICE_CALL, mode: 'drop_before_upstream', times: 1_000_000 }); // the box is cut off
    expect((await s.admin('GET', `/v1/admin/jobs/${jobId}`)).state).toBe('SENDING'); // so the lease runs out while it is cut off
    const unknown = await s.waitForJobWhere(jobId, 'UNKNOWN after the send lease ran out', (j) => j.state === 'UNKNOWN' && j.failure_reason === 'LEASE_EXPIRED_DURING_SEND', 30_000);
    expect(unknown.attempt_no).toBe(1);
    // Still cut off, the worker finishes its attempt (the held reply, the 20 s submit timeout, then a separate read) and
    // tries to report. The cut drops that report; the runner keeps it to send again once the link is back.
    await s.waitFor('the cut-off box tried to report', async () => s.cloudProxy.hits().some((h) => h.method === 'POST' && h.path === `/v1/device/jobs/${jobId}/complete`), 60_000);
    s.cloudProxy.clear(); // the link is back; the runner sends the report it kept
    // waitForJob stops at UNKNOWN (a final state for it), so wait on the state itself.
    const done = await s.waitForJobWhere(jobId, 'VERIFIED by the late report', (j) => j.state === 'VERIFIED', 60_000);
    // completeVerified accepts a late VERIFIED for an UNKNOWN job: the late report itself settles it.
    expect(done).toMatchObject({ state: 'VERIFIED', attempt_no: 1 });
    expect(actions(done).filter((a) => a === 'JOB_BEGIN_SEND')).toHaveLength(1);
    expect(listingsFor(s, v.vin)).toHaveLength(1);
    // With the job settled there is nothing left for a reconciliation to decide.
    await expect(s.admin('POST', `/v1/admin/jobs/${jobId}/reconcile`)).rejects.toThrow(/-> 409 .*JOB_NOT_UNKNOWN/);
    s.evidence.gate('E-lease-expiry-cut-off', 'Send lease ran out while the box was cut off after MAYBE_SENT: UNKNOWN, no resend, the late report settled it, one listing', true, {
      job_id: jobId,
    });
  }, 120_000);
});

/**
 * Puts the job, its listing and its operation back to what an older backup would hold. The audit trail is left in
 * place on purpose (a real restore would lose it): it is how the test proves that no new send began.
 */
async function rewind(s: Stack, jobId: string, listingId: string, to: { state: 'QUEUED' | 'CLAIMED'; attemptNo: number; leaseExpired: boolean }): Promise<void> {
  await s.t.cloud.db.tx(async (tx) => {
    await tx.query(
      `UPDATE jobs SET state = $2, attempt_no = $3, lease_expires_at = $4, not_sent_retries = 0, result = NULL, failure_reason = NULL,
         last_completed_attempt = NULL, last_completed_outcome = NULL, finished_at = NULL, updated_at = now()
       WHERE job_id = $1`,
      [jobId, to.state, to.attemptNo, to.leaseExpired ? new Date(Date.now() - 60_000).toISOString() : null],
    );
    await tx.query(
      "UPDATE listings SET status = 'PENDING_CREATE', external_listing_id = NULL, external_url = NULL, verified_vehicle_version = NULL, last_verified_at = NULL WHERE listing_id = $1",
      [listingId],
    );
    await tx.query("UPDATE business_operations SET state = 'PENDING' WHERE operation_id = (SELECT operation_id FROM jobs WHERE job_id = $1)", [jobId]);
  });
}

describe('part 5: a cloud rewound to an older backup, with the same box attached', () => {
  let s: Stack;

  beforeAll(async () => {
    s = await Stack.start('gap-rewind', { claimLeaseSeconds: 8 });
    await s.startWorker();
    // Warm the account's browser first, so the create below starts well inside the 8 s claim lease.
    const sync = await s.admin('POST', `/v1/admin/accounts/${s.accountId}/sync-inbox`);
    await s.waitForJob(sync.job.job_id, ['VERIFIED'], 60_000);
  }, 120_000);

  afterAll(async () => {
    if (!s) return;
    s.evidence.writeSummary(['Flow: a create ends VERIFIED; its rows are put back (a) to QUEUED with no attempt handed out, then (b) to CLAIMED with an expired lease; the box never sends again; one listing.']);
    await s.close();
  });

  it('sends nothing new for (a) an attempt the journal already holds as final, or (b) a claim whose lease ran out', async () => {
    const v = await newVehicle(s, 'rewind');
    const req = await requestCreate(s, s.accountId, v.vehicle_id);
    const jobId = req.job.job_id;
    const first = await s.waitForJob(jobId, ['VERIFIED']);
    expect(first.attempt_no).toBe(1);
    const listingId = first.payload.listing.listing_id as string;
    const externalId = first.result.external_listing_id as string;

    // (a) The backup was taken before the job was handed out. The next claim is attempt 1 again, which the box's
    // journal holds as final: it reports that record without acting; the cloud refuses it (no begin-send on this
    // claim); after the claim lease the job is handed out as attempt 2, whose precheck finds the listing.
    await rewind(s, jobId, listingId, { state: 'QUEUED', attemptNo: 0, leaseExpired: false });
    const a = await s.waitForJob(jobId, ['VERIFIED'], 60_000);
    expect(a.attempt_no).toBe(2);
    expect(a.result).toMatchObject({ already_done: true, external_listing_id: externalId });

    // (b) The backup was taken while attempt 1 was claimed, its lease long gone. The reaper requeues it; attempt 2,
    // which the journal holds as final (already_done), is reported and accepted.
    await rewind(s, jobId, listingId, { state: 'CLAIMED', attemptNo: 1, leaseExpired: true });
    const b = await s.waitForJob(jobId, ['VERIFIED'], 60_000);
    expect(b.attempt_no).toBe(2);
    expect(b.result).toMatchObject({ already_done: true, external_listing_id: externalId });

    expect(actions(b).filter((x) => x === 'JOB_BEGIN_SEND')).toHaveLength(1); // only the original attempt 1 ever began a send
    expect(listingsFor(s, v.vin)).toHaveLength(1);
    s.evidence.gate('E-rewound-cloud', 'Cloud rewound to an older backup with the box attached: nothing sent again, one listing', true, { job_id: jobId });
  }, 120_000);
});
