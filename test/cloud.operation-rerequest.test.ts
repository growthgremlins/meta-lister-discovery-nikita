import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal } from '../src/cloud/context.js';
import { setAccountReady } from '../src/cloud/services/accounts.js';
import { revokeDevice } from '../src/cloud/services/devices.js';
import {
  beginSend,
  claimJob,
  completeJob,
  listingPlannerPrincipal,
  requestListingCreate,
  requestOperation,
  systemRequestListingCreate,
} from '../src/cloud/services/jobs.js';
import { moveAccount } from '../src/cloud/services/onboarding.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

/*
 * An operation that revokeDevice cancelled while its only ticket was still QUEUED (never handed to a worker that sent
 * anything) may be asked for again under the same operation_key. Every other state keeps returning what exists, and an
 * UNKNOWN or sent outcome is never retried by asking again.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t.close();
});

const jobsOf = (operationId: string) => t.cloud.db.query('SELECT job_id, state, device_id FROM jobs WHERE operation_id = $1 ORDER BY created_at, job_id', [operationId]);
const operationRow = (operationId: string) => t.cloud.db.one('SELECT * FROM business_operations WHERE operation_id = $1', [operationId]);
const auditFor = (target: string, action: string) => t.cloud.db.query('SELECT * FROM audit_events WHERE target = $1 AND action = $2', [target, action]);

async function setup() {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  const vehicle = await addTestVehicle(t);
  const request = () => requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  return { device, account, vehicle, request };
}

/** The box takes the job and reports that it sent nothing, for a reason that is never retried: the operation FAILS. */
async function failNotSent(device: DevicePrincipal, jobId: string, reason = 'PRECONDITION_FAILED') {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  await completeJob(t.cloud, device, jobId, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason });
}

/** Revokes the account's box and moves the account to a fresh box of the same dealership, made READY again. */
async function revokeAndMove(device: DevicePrincipal, accountId: string): Promise<DevicePrincipal> {
  await revokeDevice(t.cloud, t.admin, device.deviceId);
  const { device: replacement } = await pairTestDevice(t);
  await moveAccount(t.cloud, t.admin, accountId, replacement.deviceId);
  await setAccountReady(t.cloud, t.admin, accountId);
  return replacement;
}

describe('re-requesting an operation cancelled before it was sent', () => {
  it('a re-request after a revoke creates a new QUEUED job under the same operation, audited', async () => {
    const { device, account, request } = await setup();
    const first = await request();
    const replacement = await revokeAndMove(device, account.account_id);
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('CANCELLED');
    expect((await jobsOf(first.operation['operation_id'])).map((j) => j['state'])).toEqual(['CANCELLED']);

    const again = await request();
    expect(again.created).toBe(true);
    expect(again.operation['operation_id']).toBe(first.operation['operation_id']);
    expect(again.operation['operation_key']).toBe(first.operation['operation_key']);
    expect(again.operation['state']).toBe('PENDING');
    expect(again.job['job_id']).not.toBe(first.job['job_id']);
    expect(again.job).toMatchObject({ state: 'QUEUED', device_id: replacement.deviceId, operation_id: first.operation['operation_id'] });
    expect(again.listing['listing_id']).toBe(first.listing['listing_id']);
    expect(again.listing['status']).toBe('PENDING_CREATE');
    expect((await jobsOf(first.operation['operation_id'])).map((j) => j['state'])).toEqual(['CANCELLED', 'QUEUED']);

    const [entry, ...rest] = await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED');
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({ tenant_id: t.tenantId, actor_type: 'staff', actor_id: t.admin.userId });
    expect(entry!['data']).toMatchObject({ operation_key: first.operation['operation_key'], cancelled_job_id: first.job['job_id'], job_id: again.job['job_id'] });

    // The new ticket is a normal one: the replacement box can claim it.
    const envelope = await claimJob(t.cloud, replacement);
    expect(envelope?.job_id).toBe(again.job['job_id']);
    expect(envelope?.operation_id).toBe(first.operation['operation_id']);

    // Asking once more dedupes onto the new job: no third ticket, no second audit entry.
    const third = await request();
    expect(third.created).toBe(false);
    expect(third.job['job_id']).toBe(again.job['job_id']);
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(2);
    expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED')).toHaveLength(1);
  });

  it('the new ticket carries the payload of the re-request, so a renamed or moved account is addressed correctly', async () => {
    const { device, account, request } = await setup();
    const first = await request();
    await revokeAndMove(device, account.account_id);
    await t.cloud.db.query("UPDATE accounts SET external_handle = 'renamed-seller' WHERE account_id = $1", [account.account_id]);
    const again = await request();
    expect(again.created).toBe(true);
    expect(again.job['payload'].account.expected_handle).toBe('renamed-seller');
    expect(again.operation['payload_hash']).toBe(again.job['payload_hash']);
    expect(again.operation['payload_hash']).not.toBe(first.operation['payload_hash']);
  });

  it('a re-request with a different payload is still refused when the caller asks for payload checks', async () => {
    const { device, account, request } = await setup();
    const first = await request();
    const replacement = await revokeAndMove(device, account.account_id);
    const input = {
      tenantId: account.tenant_id,
      dealershipId: account.dealership_id,
      accountId: account.account_id,
      deviceId: replacement.deviceId,
      kind: 'CREATE_LISTING' as const,
      operationKey: first.operation['operation_key'],
      targetKey: first.operation['target_key'],
      payload: { something: 'else' },
    };
    await expect(t.cloud.db.tx((tx) => requestOperation(tx, input))).rejects.toMatchObject({ status: 409, code: 'OPERATION_KEY_PAYLOAD_MISMATCH' });
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(1);
  });
});

describe('dedupe is unchanged for every other state', () => {
  it('PENDING: the same QUEUED job comes back', async () => {
    const { request } = await setup();
    const first = await request();
    const again = await request();
    expect(again.created).toBe(false);
    expect(again.job['job_id']).toBe(first.job['job_id']);
    expect(again.operation['state']).toBe('PENDING');
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(1);
  });

  it('IN_DOUBT with an UNKNOWN job: the UNKNOWN job comes back, nothing is retried', async () => {
    const { device, request } = await setup();
    const first = await request();
    const envelope = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'PAGE_TIMEOUT' });
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('IN_DOUBT');

    const again = await request();
    expect(again.created).toBe(false);
    expect(again.operation['state']).toBe('IN_DOUBT');
    expect(again.job).toMatchObject({ job_id: first.job['job_id'], state: 'UNKNOWN' });
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(1);
    expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED')).toHaveLength(0);
  });

  it('an UNKNOWN job survives a revoke and is not retried by asking again', async () => {
    const { device, request } = await setup();
    const first = await request();
    const envelope = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'PAGE_TIMEOUT' });
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('IN_DOUBT');
    // The account cannot move off the revoked box while it has an UNKNOWN job, and requests on the revoked box are refused.
    await expect(request()).rejects.toMatchObject({ status: 409, code: 'DEVICE_REVOKED' });
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(1);
  });

  it('SUCCEEDED (DONE): the VERIFIED job comes back', async () => {
    const { device, request } = await setup();
    const first = await request();
    const envelope = (await claimJob(t.cloud, device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: 'tm-rerequest-1' } });
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('DONE');

    const again = await request();
    expect(again.created).toBe(false);
    expect(again.operation['state']).toBe('DONE');
    expect(again.job).toMatchObject({ job_id: first.job['job_id'], state: 'VERIFIED' });
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(1);
  });

  it('FAILED, asked for by the system (the planner): the stopped job comes back, nothing is reopened', async () => {
    // ops-1e: a staff re-request reopens a FAILED operation (below); an automatic caller never does.
    const { device, account, vehicle, request } = await setup();
    const first = await request();
    await failNotSent(device, first.job['job_id']);
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('FAILED');

    const planner = listingPlannerPrincipal(account.tenant_id, account.dealership_id);
    const again = await t.cloud.db.tx((tx) => systemRequestListingCreate(tx, planner, { accountId: account.account_id, vehicleId: vehicle.vehicle_id }));
    expect(again.created).toBe(false);
    expect(again.job).toMatchObject({ job_id: first.job['job_id'], state: 'FAILED' });
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(1);
    expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED')).toHaveLength(0);
  });

  it('a CANCELLED operation that has any sent or unresolved ticket is never reopened', async () => {
    // Not reachable through revokeDevice (it only cancels PENDING operations whose ticket is QUEUED), so the rows are
    // forced here: the guard must look at the tickets, not only at the operation's state.
    for (const state of ['UNKNOWN', 'VERIFIED', 'SENDING', 'CLAIMED']) {
      const { device, account, request } = await setup();
      const first = await request();
      await revokeAndMove(device, account.account_id);
      await t.cloud.db.query("UPDATE jobs SET state = $2, finished_at = NULL WHERE job_id = $1", [first.job['job_id'], state]);
      const again = await request();
      expect(again.created, state).toBe(false);
      expect(again.job['job_id'], state).toBe(first.job['job_id']);
      expect(again.operation['state'], state).toBe('CANCELLED');
      expect(await jobsOf(first.operation['operation_id']), state).toHaveLength(1);
      expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED'), state).toHaveLength(0);
    }
  });
});

/*
 * ops-1e: an operation whose every ticket FAILED (provably sent nothing, or reconciled as definitively absent) may be
 * asked for again by staff, like a CANCELLED one. Automatic callers (the planner, auto-reply) never reopen it.
 */
describe('re-requesting an operation whose every ticket FAILED', () => {
  it('a staff re-request reopens it with a fresh QUEUED job and the new payload, audited; a replay dedupes onto it', async () => {
    const { device, account, request } = await setup();
    const first = await request();
    await failNotSent(device, first.job['job_id']);
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('FAILED');
    // The cause is fixed in a way that changes the payload: the account's handle.
    await t.cloud.db.query("UPDATE accounts SET external_handle = 'fixed-seller' WHERE account_id = $1", [account.account_id]);

    const again = await request();
    expect(again.created).toBe(true);
    expect(again.operation).toMatchObject({ operation_id: first.operation['operation_id'], operation_key: first.operation['operation_key'], state: 'PENDING' });
    expect(again.job['job_id']).not.toBe(first.job['job_id']);
    expect(again.job).toMatchObject({ state: 'QUEUED', device_id: device.deviceId, operation_id: first.operation['operation_id'] });
    expect(again.job['payload'].account.expected_handle).toBe('fixed-seller');
    expect(again.operation['payload_hash']).toBe(again.job['payload_hash']);
    expect(again.operation['payload_hash']).not.toBe(first.operation['payload_hash']);
    expect((await operationRow(first.operation['operation_id']))!['payload']).toEqual(again.job['payload']);
    expect(again.listing['listing_id']).toBe(first.listing['listing_id']);
    expect((await jobsOf(first.operation['operation_id'])).map((j) => j['state'])).toEqual(['FAILED', 'QUEUED']);

    const [entry, ...rest] = await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED');
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({ tenant_id: t.tenantId, actor_type: 'staff', actor_id: t.admin.userId });
    expect(entry!['data']).toMatchObject({
      operation_key: first.operation['operation_key'],
      previous_state: 'FAILED',
      previous_job_id: first.job['job_id'],
      previous_reason: 'PRECONDITION_FAILED',
      job_id: again.job['job_id'],
    });

    // A normal ticket: the box can claim it.
    expect((await claimJob(t.cloud, device))?.job_id).toBe(again.job['job_id']);

    // Asking once more dedupes onto the new job.
    const third = await request();
    expect(third.created).toBe(false);
    expect(third.job['job_id']).toBe(again.job['job_id']);
    expect(await jobsOf(first.operation['operation_id'])).toHaveLength(2);
    expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED')).toHaveLength(1);
  });

  it('an operation whose latest ticket FAILED after an earlier CANCELLED one is reopened again', async () => {
    const { device, account, request } = await setup();
    const first = await request();
    const replacement = await revokeAndMove(device, account.account_id);
    const second = await request(); // reopens the CANCELLED operation
    await failNotSent(replacement, second.job['job_id']);
    expect((await operationRow(first.operation['operation_id']))!['state']).toBe('FAILED');

    const third = await request();
    expect(third.created).toBe(true);
    expect((await jobsOf(first.operation['operation_id'])).map((j) => j['state'])).toEqual(['CANCELLED', 'FAILED', 'QUEUED']);
    const entries = await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED');
    expect(entries.map((e) => e['data']['previous_state']).sort()).toEqual(['CANCELLED', 'FAILED']);
  });

  it('is never reopened while an earlier ticket is QUEUED, CLAIMED, SENDING, UNKNOWN or VERIFIED', async () => {
    // Not reachable through the job engine (an operation becomes FAILED only when its live ticket fails), so the rows
    // are forced here: the guard must look at every ticket, not only at the operation's state or its latest ticket.
    for (const state of ['QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN', 'VERIFIED']) {
      const { device, request } = await setup();
      const first = await request();
      await failNotSent(device, first.job['job_id']);
      const second = await request(); // reopened: two tickets, the latest fails too
      await failNotSent(device, second.job['job_id']);
      expect((await operationRow(first.operation['operation_id']))!['state'], state).toBe('FAILED');
      // The earlier ticket is forced into the off-limits state; the latest stays FAILED.
      await t.cloud.db.query('UPDATE jobs SET state = $2, finished_at = NULL WHERE job_id = $1', [first.job['job_id'], state]);

      const again = await request();
      expect(again.created, state).toBe(false);
      expect(again.job['job_id'], state).toBe(second.job['job_id']);
      expect(again.operation['state'], state).toBe('FAILED');
      expect(await jobsOf(first.operation['operation_id']), state).toHaveLength(2);
      expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED'), state).toHaveLength(1);
    }
  });

  it('is never reopened when its only ticket is QUEUED, CLAIMED, SENDING, UNKNOWN or VERIFIED', async () => {
    for (const state of ['QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN', 'VERIFIED']) {
      const { device, request } = await setup();
      const first = await request();
      await failNotSent(device, first.job['job_id']);
      await t.cloud.db.query('UPDATE jobs SET state = $2, finished_at = NULL WHERE job_id = $1', [first.job['job_id'], state]);
      const again = await request();
      expect(again.created, state).toBe(false);
      expect(again.job['job_id'], state).toBe(first.job['job_id']);
      expect(again.operation['state'], state).toBe('FAILED');
      expect(await jobsOf(first.operation['operation_id']), state).toHaveLength(1);
      expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED'), state).toHaveLength(0);
    }
  });

  it('two concurrent re-requests make one job', async () => {
    const { device, request } = await setup();
    const first = await request();
    await failNotSent(device, first.job['job_id']);

    const [a, b] = await Promise.all([request(), request()]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.job['job_id']).toBe(b.job['job_id']);
    expect(a.operation['state']).toBe('PENDING');
    expect(b.operation['state']).toBe('PENDING');
    expect((await jobsOf(first.operation['operation_id'])).map((j) => j['state'])).toEqual(['FAILED', 'QUEUED']);
    expect(await auditFor(first.operation['operation_id'], 'OPERATION_REREQUESTED')).toHaveLength(1);
  });
});
