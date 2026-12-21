import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { setAccountReady } from '../src/cloud/services/accounts.js';
import {
  beginSend,
  claimJob,
  completeJob,
  reapExpiredLeases,
  requestListingCreate,
  requestListingRetire,
  requestListingUpdate,
  requestOperation,
  requestReconcile,
} from '../src/cloud/services/jobs.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { leaseSigningText } from '../src/cloud/services/leases.js';
import { verifyB64 } from '../src/shared/crypto.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud({ maxNotSentRetries: 2 });
});

afterAll(async () => {
  await t.close();
});

async function setup() {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  const vehicle = await addTestVehicle(t);
  const request = () => requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  return { device, account, vehicle, request };
}

const expireLease = (jobId: string) =>
  t.cloud.db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1", [jobId]);
const jobRow = (jobId: string) => t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]);
const listingRow = (listingId: string) => t.cloud.db.one('SELECT * FROM listings WHERE listing_id = $1', [listingId]);

async function claimAndSend(device: DevicePrincipal) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope).not.toBeNull();
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  return envelope!;
}

describe('business operations', () => {
  it('returns the same operation and job when the same listing is requested twice', async () => {
    const { request } = await setup();
    const first = await request();
    const second = await request();
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.operation.operation_id).toBe(first.operation.operation_id);
    expect(second.job.job_id).toBe(first.job.job_id);
    expect(first.job.state).toBe('QUEUED');
    expect(first.listing.status).toBe('PENDING_CREATE');
  });

  it('rejects the same operation key with a different payload', async () => {
    const { account } = await setup();
    const input = {
      tenantId: t.tenantId,
      dealershipId: t.dealershipId,
      accountId: account.account_id,
      deviceId: account.device_id,
      kind: 'SYNC_INBOX' as const,
      operationKey: `test:${account.account_id}`,
      targetKey: `account:${account.account_id}`,
      payload: { n: 1 },
    };
    await t.cloud.db.tx((tx) => requestOperation(tx, input));
    await expect(t.cloud.db.tx((tx) => requestOperation(tx, { ...input, payload: { n: 2 } }))).rejects.toMatchObject({
      code: 'OPERATION_KEY_PAYLOAD_MISMATCH',
    });
  });
});

describe('claiming', () => {
  it('gives a device only its own jobs, one at a time per account, with a lease signed by the cloud', async () => {
    const { device, account, request } = await setup();
    const second = await addTestVehicle(t);
    await request();
    await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: second.vehicle_id });
    const other = await setup();

    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.account_id).toBe(account.account_id);
    expect(envelope?.attempt_no).toBe(1);
    expect(verifyB64(t.cloud.config.signingKey.publicKeyPem, leaseSigningText(envelope!.lease), envelope!.lease.signature)).toBe(true);
    expect(await claimJob(t.cloud, device)).toBeNull(); // the account already has an active job
    expect(await claimJob(t.cloud, other.device)).toBeNull(); // other device has nothing queued
  });

  it('only claims jobs for accounts the worker says it can serve right now', async () => {
    const { device, request } = await setup();
    await request();
    expect(await claimJob(t.cloud, device, { availableAccountIds: [] })).toBeNull();
  });
});

describe('fencing and leases', () => {
  it('refuses begin-send from an attempt that lost its lease', async () => {
    const { device, request } = await setup();
    const { job } = await request();
    await claimJob(t.cloud, device);
    await expireLease(job.job_id);
    await reapExpiredLeases(t.cloud);
    expect((await jobRow(job.job_id))?.state).toBe('QUEUED');

    const retry = await claimJob(t.cloud, device);
    expect(retry?.attempt_no).toBe(2);
    await expect(beginSend(t.cloud, device, job.job_id, 1)).rejects.toMatchObject({ status: 409, code: 'STALE_ATTEMPT' });
    await expect(beginSend(t.cloud, device, job.job_id, 2)).resolves.toMatchObject({ lease: { attempt_no: 2 } });
  });

  it('turns an expired SENDING lease into UNKNOWN and never hands the job out again', async () => {
    const { device, request } = await setup();
    const { job, operation } = await request();
    await claimAndSend(device);
    await expireLease(job.job_id);
    await reapExpiredLeases(t.cloud);
    expect((await jobRow(job.job_id))?.state).toBe('UNKNOWN');
    expect((await t.cloud.db.one('SELECT state FROM business_operations WHERE operation_id = $1', [operation.operation_id]))?.state).toBe('IN_DOUBT');
    expect(await claimJob(t.cloud, device)).toBeNull();
  });
});

describe('completion', () => {
  it('re-queues a job reported as not sent, up to the retry limit', async () => {
    const { device, request } = await setup();
    const { job } = await request();
    for (const expected of ['QUEUED', 'QUEUED', 'FAILED']) {
      const envelope = await claimJob(t.cloud, device);
      await completeJob(t.cloud, device, job.job_id, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'BEGIN_SEND_UNACKED' });
      expect((await jobRow(job.job_id))?.state).toBe(expected);
    }
  });

  it('pauses an account whose session is not ready, without using up a retry', async () => {
    const { device, account, request } = await setup();
    const { job } = await request();
    const envelope = await claimJob(t.cloud, device);
    await completeJob(t.cloud, device, job.job_id, {
      attempt_no: envelope!.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'ACCOUNT_NOT_READY',
      session_state: 'LOGGED_OUT',
    });
    expect(await jobRow(job.job_id)).toMatchObject({ state: 'QUEUED', not_sent_retries: 0 });
    expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [account.account_id]))?.status).toBe('NEEDS_ATTENTION');
    expect(await claimJob(t.cloud, device)).toBeNull();

    await setAccountReady(t.cloud, t.admin, account.account_id);
    expect((await claimJob(t.cloud, device))?.job_id).toBe(job.job_id);
  });

  it('makes a verified create LIVE with its external identity, and accepts the same report twice', async () => {
    const { device, request } = await setup();
    const { job, listing } = await request();
    const envelope = await claimAndSend(device);
    const report = {
      attempt_no: envelope.attempt_no,
      outcome: 'VERIFIED' as const,
      result: { external_listing_id: 'tml_abc', external_url: 'http://tm/listings/tml_abc' },
    };
    await completeJob(t.cloud, device, job.job_id, report);
    await completeJob(t.cloud, device, job.job_id, report);
    expect((await jobRow(job.job_id))?.state).toBe('VERIFIED');
    expect(await listingRow(listing.listing_id)).toMatchObject({ status: 'LIVE', external_listing_id: 'tml_abc', verified_vehicle_version: 1 });
  });

  it('refuses a completion from a device that does not own the job', async () => {
    const { device, request } = await setup();
    const { job } = await request();
    const envelope = await claimJob(t.cloud, device);
    const stranger = await setup();
    await expect(
      completeJob(t.cloud, stranger.device, job.job_id, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN' }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('unknown outcomes and reconciliation', () => {
  it('resolves an UNKNOWN create as VERIFIED when reconciliation finds the listing', async () => {
    const { device, request } = await setup();
    const { job, listing } = await request();
    const envelope = await claimAndSend(device);
    await completeJob(t.cloud, device, job.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
    expect((await listingRow(listing.listing_id))?.status).toBe('UNKNOWN');

    const reconcile = await requestReconcile(t.cloud, t.admin, job.job_id);
    const verify = await claimJob(t.cloud, device);
    expect(verify?.kind).toBe('VERIFY_OPERATION');
    expect(verify?.job_id).toBe(reconcile.job.job_id);
    await completeJob(t.cloud, device, verify!.job_id, {
      attempt_no: verify!.attempt_no,
      outcome: 'VERIFIED',
      result: { present: true, matches: true, target_result: { external_listing_id: 'tml_found', external_url: 'http://tm/listings/tml_found' } },
    });
    expect((await jobRow(job.job_id))?.state).toBe('VERIFIED');
    expect(await listingRow(listing.listing_id)).toMatchObject({ status: 'LIVE', external_listing_id: 'tml_found' });
  });

  it('queues a fresh job for the same operation when reconciliation proves nothing was created', async () => {
    const { device, request } = await setup();
    const { job, operation } = await request();
    const envelope = await claimAndSend(device);
    await completeJob(t.cloud, device, job.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN' });
    await requestReconcile(t.cloud, t.admin, job.job_id);
    const verify = await claimJob(t.cloud, device);
    await completeJob(t.cloud, device, verify!.job_id, {
      attempt_no: verify!.attempt_no,
      outcome: 'VERIFIED',
      result: { present: false, absence_definitive: true },
    });
    expect(await jobRow(job.job_id)).toMatchObject({ state: 'FAILED', failure_reason: 'NOT_PRESENT_AFTER_RECONCILE' });

    const retry = await claimJob(t.cloud, device);
    expect(retry?.kind).toBe('CREATE_LISTING');
    expect(retry?.operation_id).toBe(operation.operation_id);
    expect(retry?.job_id).not.toBe(job.job_id);
  });

  it('holds other work on the same listing while an earlier change to it is UNKNOWN', async () => {
    const { device, vehicle, request } = await setup();
    const { job: create, listing } = await request();
    const createEnv = await claimAndSend(device);
    await completeJob(t.cloud, device, create.job_id, {
      attempt_no: createEnv.attempt_no,
      outcome: 'VERIFIED',
      result: { external_listing_id: 'tml_hold', external_url: 'http://tm/listings/tml_hold' },
    });
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { priceCents: 2_299_500 });
    const { job: update } = await requestListingUpdate(t.cloud, t.admin, listing.listing_id);
    const updateEnv = await claimAndSend(device);
    expect(updateEnv.job_id).toBe(update.job_id);
    await completeJob(t.cloud, device, update.job_id, { attempt_no: updateEnv.attempt_no, outcome: 'UNKNOWN' });

    const { job: retire } = await requestListingRetire(t.cloud, t.admin, listing.listing_id);
    expect(await claimJob(t.cloud, device)).toBeNull(); // retire must wait: the update may or may not have landed

    await requestReconcile(t.cloud, t.admin, update.job_id);
    const verify = await claimJob(t.cloud, device);
    await completeJob(t.cloud, device, verify!.job_id, { attempt_no: verify!.attempt_no, outcome: 'VERIFIED', result: { present: true, matches: true } });
    expect((await claimJob(t.cloud, device))?.job_id).toBe(retire.job_id);
  });

  it('leaves the job UNKNOWN when reconciliation is inconclusive', async () => {
    const { device, request } = await setup();
    const { job } = await request();
    const envelope = await claimAndSend(device);
    await completeJob(t.cloud, device, job.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN' });
    await requestReconcile(t.cloud, t.admin, job.job_id);
    const verify = await claimJob(t.cloud, device);
    await completeJob(t.cloud, device, verify!.job_id, { attempt_no: verify!.attempt_no, outcome: 'VERIFIED', result: { present: false } });
    expect((await jobRow(job.job_id))?.state).toBe('UNKNOWN');
  });
});
