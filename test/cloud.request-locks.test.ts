import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Cloud, DevicePrincipal } from '../src/cloud/context.js';
import type { Db, Row } from '../src/cloud/db/db.js';
import { createAccount } from '../src/cloud/services/accounts.js';
import { revokeDevice } from '../src/cloud/services/devices.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import {
  beginSend,
  claimJob,
  completeJob,
  requestInboxSync,
  requestListingCreate,
  requestListingRetire,
  requestListingUpdate,
  requestReconcile,
} from '../src/cloud/services/jobs.js';
import { moveAccount } from '../src/cloud/services/onboarding.js';
import type { InboxReport } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, testDatabaseUrl, type TestCloud } from './helpers/cloud.js';

/*
 * Job request paths, the completeJob requeue paths and createAccount lock the account (FOR KEY SHARE) and then its
 * device (FOR KEY SHARE), in the order documented in onboarding.ts, and refuse a REVOKED device (409 DEVICE_REVOKED).
 * The first block runs everywhere; the race block needs real Postgres (TEST_DATABASE_URL), because PGlite has a
 * single connection and two transactions can never overlap there.
 */

let t: TestCloud;

beforeAll(async () => {
  t = await openTestCloud();
});

afterAll(async () => {
  await t?.close();
});

/** A view of `db` that appends every statement it runs (inside transactions too) to `log`, whitespace collapsed. */
function recordingDb(db: Db, log: string[]): Db {
  const note = (sql: string) => log.push(sql.replace(/\s+/g, ' ').trim());
  return {
    kind: db.kind,
    query: <T = Row>(sql: string, params?: unknown[]) => (note(sql), db.query<T>(sql, params)),
    one: <T = Row>(sql: string, params?: unknown[]) => (note(sql), db.one<T>(sql, params)),
    exec: (sql: string) => (note(sql), db.exec(sql)),
    tx: <T>(fn: (inner: Db) => Promise<T>) => db.tx((inner) => fn(recordingDb(inner, log))),
    close: () => db.close(),
  };
}

const ACCOUNT_LOCK = /FROM accounts WHERE account_id = \$1( AND device_id = \$2)? FOR KEY SHARE$/;
const DEVICE_LOCK = /FROM devices WHERE device_id = \$1 FOR KEY SHARE$/;
const JOB_INSERT = /^INSERT INTO jobs\b/;

/** Asserts: the account lock, then the device lock, then the job insert (when one is expected). */
function expectLockOrder(log: string[], insertsJob = true): void {
  const account = log.findIndex((sql) => ACCOUNT_LOCK.test(sql));
  const device = log.findIndex((sql) => DEVICE_LOCK.test(sql));
  expect(account, log.join('\n')).toBeGreaterThanOrEqual(0);
  expect(device, log.join('\n')).toBeGreaterThan(account);
  if (insertsJob) expect(log.findIndex((sql) => JOB_INSERT.test(sql)), log.join('\n')).toBeGreaterThan(device);
}

const recording = (log: string[]): Cloud => ({ ...t.cloud, db: recordingDb(t.cloud.db, log) });

async function claimed(device: DevicePrincipal) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope).not.toBeNull();
  return envelope!;
}

/** An account with one LIVE listing (external id `externalId`) on a fresh device. */
async function liveListing(externalId: string) {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  const vehicle = await addTestVehicle(t);
  const { job, listing } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  const envelope = await claimed(device);
  await beginSend(t.cloud, device, job['job_id'], envelope.attempt_no);
  await completeJob(t.cloud, device, job['job_id'], { attempt_no: envelope.attempt_no, outcome: 'VERIFIED', result: { external_listing_id: externalId } });
  return { device, account, vehicle, listing };
}

/** An account whose CREATE_LISTING job ended UNKNOWN on a fresh device. */
async function unknownJob() {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  const { job } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id });
  const envelope = await claimed(device);
  await beginSend(t.cloud, device, job['job_id'], envelope.attempt_no);
  await completeJob(t.cloud, device, job['job_id'], { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'TIMEOUT' });
  return { device, account, job };
}

const inquiry = (accountId: string, externalListingId: string, id: string): InboxReport => ({
  account_id: accountId,
  threads: [
    {
      external_thread_id: `tmt_${id}`,
      external_listing_id: externalListingId,
      buyer_handle: 'Jordan Buyer',
      messages: [{ external_message_id: `tmm_${id}`, direction: 'IN', body: 'Still available?', sent_at: '2026-11-06T10:00:00.000Z' }],
    },
  ],
});

const queuedOn = (deviceId: string) => t.cloud.db.query("SELECT job_id, kind FROM jobs WHERE device_id = $1 AND state = 'QUEUED'", [deviceId]);
const jobState = async (jobId: string) => (await t.cloud.db.one('SELECT state, device_id FROM jobs WHERE job_id = $1', [jobId]))!;
const bumpVersion = (vehicleId: string) => t.cloud.db.query('UPDATE vehicles SET version = version + 1 WHERE vehicle_id = $1', [vehicleId]);

describe('request paths lock the account, then its device', () => {
  it('requestListingCreate and requestInboxSync', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    const log: string[] = [];
    await requestListingCreate(recording(log), t.admin, { accountId: account.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id });
    expectLockOrder(log);
    log.length = 0;
    await requestInboxSync(recording(log), t.admin, account.account_id);
    expectLockOrder(log);
  });

  it('requestListingUpdate and requestListingRetire', async () => {
    const { listing, vehicle } = await liveListing('tml_locks_update');
    await bumpVersion(vehicle.vehicle_id);
    const log: string[] = [];
    await requestListingUpdate(recording(log), t.admin, listing['listing_id']);
    expectLockOrder(log);
    log.length = 0;
    await requestListingRetire(recording(log), t.admin, listing['listing_id']);
    expectLockOrder(log);
  });

  it('requestReconcile and ingestInbox', async () => {
    const { job } = await unknownJob();
    const log: string[] = [];
    await requestReconcile(recording(log), t.admin, job['job_id']);
    expectLockOrder(log);
    const live = await liveListing('tml_locks_inbox');
    log.length = 0;
    const result = await ingestInbox(recording(log), live.device, inquiry(live.account.account_id, 'tml_locks_inbox', 'locks'));
    expect(result.reply_jobs).toHaveLength(1);
    expectLockOrder(log);
  });

  it('createAccount locks the device before inserting the account', async () => {
    const { device } = await pairTestDevice(t);
    const log: string[] = [];
    await createAccount(recording(log), t.admin, { deviceId: device.deviceId, displayName: 'Lock Order', platform: 'testmarket', externalHandle: 'lock.order' });
    const lock = log.findIndex((sql) => DEVICE_LOCK.test(sql));
    expect(lock, log.join('\n')).toBeGreaterThanOrEqual(0);
    expect(log.findIndex((sql) => /^INSERT INTO accounts\b/.test(sql))).toBeGreaterThan(lock);
  });
});

describe('after a committed move', () => {
  it('a request lands on the new device, and nothing is queued on the old one', async () => {
    const { device: oldBox } = await pairTestDevice(t);
    const { device: newBox } = await pairTestDevice(t);
    const account = await addTestAccount(t, oldBox);
    await moveAccount(t.cloud, t.admin, account.account_id, newBox.deviceId);
    const { job: sync } = await requestInboxSync(t.cloud, t.admin, account.account_id);
    const { job: create } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id });
    expect(sync['device_id']).toBe(newBox.deviceId);
    expect(create['device_id']).toBe(newBox.deviceId);
    expect(await queuedOn(oldBox.deviceId)).toEqual([]);
  });
});

describe('a REVOKED device is refused (409 DEVICE_REVOKED) and gets no QUEUED job', () => {
  const refused = { status: 409, code: 'DEVICE_REVOKED' };

  it('by every staff request path', async () => {
    const { device, account, listing, vehicle } = await liveListing('tml_revoked_requests');
    const { device: unknownBox, job: unknown } = await unknownJob();
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    await revokeDevice(t.cloud, t.admin, unknownBox.deviceId);
    await bumpVersion(vehicle.vehicle_id);
    await expect(requestInboxSync(t.cloud, t.admin, account.account_id)).rejects.toMatchObject(refused);
    await expect(requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: (await addTestVehicle(t)).vehicle_id })).rejects.toMatchObject(refused);
    await expect(requestListingUpdate(t.cloud, t.admin, listing['listing_id'])).rejects.toMatchObject(refused);
    await expect(requestListingRetire(t.cloud, t.admin, listing['listing_id'])).rejects.toMatchObject(refused);
    await expect(requestReconcile(t.cloud, t.admin, unknown['job_id'])).rejects.toMatchObject(refused);
    expect(await queuedOn(device.deviceId)).toEqual([]);
    expect(await queuedOn(unknownBox.deviceId)).toEqual([]);
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [listing['listing_id']]))!['status']).toBe('LIVE');
  });

  it('by inbox ingestion from a device revoked after it authenticated', async () => {
    const { device, account } = await liveListing('tml_revoked_inbox');
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    await expect(ingestInbox(t.cloud, device, inquiry(account.account_id, 'tml_revoked_inbox', 'revoked'))).rejects.toMatchObject(refused);
    expect(await queuedOn(device.deviceId)).toEqual([]);
    expect(await t.cloud.db.query('SELECT 1 FROM messages WHERE account_id = $1', [account.account_id])).toEqual([]);
  });

  for (const reason of ['BROWSER_CRASHED', 'ACCOUNT_NOT_READY']) {
    it(`by the completeJob requeue (FAILED_NOT_SENT ${reason}); the job stays CLAIMED`, async () => {
      const { device } = await pairTestDevice(t);
      const account = await addTestAccount(t, device);
      await requestInboxSync(t.cloud, t.admin, account.account_id);
      const envelope = await claimed(device);
      await revokeDevice(t.cloud, t.admin, device.deviceId);
      await expect(completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'FAILED_NOT_SENT', reason })).rejects.toMatchObject(refused);
      expect((await jobState(envelope.job_id))['state']).toBe('CLAIMED');
    });
  }

  it('by the reconcile requeue (absent); a final FAILED_NOT_SENT still fails the job', async () => {
    const { device, job } = await unknownJob();
    await requestReconcile(t.cloud, t.admin, job['job_id']);
    const verify = await claimed(device);
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    const absent = { attempt_no: verify.attempt_no, outcome: 'VERIFIED' as const, result: { present: false, absence_definitive: true } };
    await expect(completeJob(t.cloud, device, verify.job_id, absent)).rejects.toMatchObject(refused);
    expect((await jobState(job['job_id']))['state']).toBe('UNKNOWN');
    expect(await queuedOn(device.deviceId)).toEqual([]);
    const final = await completeJob(t.cloud, device, verify.job_id, { attempt_no: verify.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    expect(final.state).toBe('FAILED');
  });

  it('by createAccount', async () => {
    const { device } = await pairTestDevice(t);
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    await expect(
      createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'Too Late', platform: 'testmarket', externalHandle: 'too.late' }),
    ).rejects.toMatchObject(refused);
    expect(await t.cloud.db.query('SELECT 1 FROM accounts WHERE device_id = $1', [device.deviceId])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Real races (Postgres only).

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function within<T>(ms: number, promise: Promise<T>): Promise<T | 'TIMED_OUT'> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'TIMED_OUT'>((resolve) => (timer = setTimeout(() => resolve('TIMED_OUT'), ms)));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** A view of `inner` whose first transaction stops right after the first statement matching `pattern`, until release(). */
function pauseAfter(inner: Db, pattern: RegExp) {
  let used = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let markPaused!: () => void;
  const paused = new Promise<void>((resolve) => (markPaused = resolve));
  const db: Db = {
    kind: inner.kind,
    query: <T = Row>(sql: string, params?: unknown[]) => inner.query<T>(sql, params),
    one: <T = Row>(sql: string, params?: unknown[]) => inner.one<T>(sql, params),
    exec: (sql: string) => inner.exec(sql),
    close: () => inner.close(),
    tx: <T>(fn: (db: Db) => Promise<T>) =>
      inner.tx(async (tx) => {
        if (used) return fn(tx);
        used = true;
        let done = false;
        const gate = async <R>(sql: string, result: R): Promise<R> => {
          if (!done && pattern.test(sql.replace(/\s+/g, ' ').trim())) {
            done = true;
            markPaused();
            await released;
          }
          return result;
        };
        const gated: Db = {
          kind: tx.kind,
          query: async <R = Row>(sql: string, params?: unknown[]) => gate(sql, await tx.query<R>(sql, params)),
          one: async <R = Row>(sql: string, params?: unknown[]) => gate(sql, await tx.one<R>(sql, params)),
          exec: async (sql: string) => gate(sql, await tx.exec(sql)),
          tx: <R>(nested: (db: Db) => Promise<R>) => nested(gated),
          close: () => tx.close(),
        };
        return fn(gated);
      }),
  };
  return { cloud: { ...t.cloud, db } as Cloud, paused, release };
}

/** True as soon as another client connection to this database waits on a lock. */
async function anotherConnectionWaitsOnALock(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await t.cloud.db.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND backend_type = 'client backend' AND wait_event_type = 'Lock'`,
    );
    if ((row?.n ?? 0) > 0) return true;
    await sleep(20);
  }
  return false;
}

/** Runs `holder` paused after `pattern`, starts `waiter`, checks it waits, then lets both finish. */
async function race<A, B>(pattern: RegExp, holder: (cloud: Cloud) => Promise<A>, waiter: () => Promise<B>) {
  const gate = pauseAfter(t.cloud.db, pattern);
  const first = holder(gate.cloud).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  expect(await within(10_000, gate.paused)).not.toBe('TIMED_OUT');
  const second = waiter().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  let waited = false;
  try {
    waited = await anotherConnectionWaitsOnALock();
  } finally {
    gate.release();
  }
  return { waited, first: await first, second: await second };
}

const MOVE_ACCOUNT_LOCK = /FROM accounts WHERE account_id = \$1 FOR UPDATE$/;
const REVOKE_DEVICE_LOCK = /FROM devices WHERE device_id = \$1 FOR UPDATE$/;

describe.runIf(testDatabaseUrl() !== undefined)('request paths under real concurrency (Postgres)', () => {
  it('runs on a real Postgres connection pool', () => {
    expect(t.cloud.db.kind).toBe('pg');
  });

  it('a request racing a move waits for it and queues on the new device', async () => {
    const { device: oldBox } = await pairTestDevice(t);
    const { device: newBox } = await pairTestDevice(t);
    const account = await addTestAccount(t, oldBox);
    const r = await race(
      MOVE_ACCOUNT_LOCK,
      (cloud) => moveAccount(cloud, t.admin, account.account_id, newBox.deviceId),
      () => requestInboxSync(t.cloud, t.admin, account.account_id),
    );
    expect(r.waited).toBe(true);
    expect(r.first.ok).toBe(true);
    expect(r.second.ok && r.second.value.job['device_id']).toBe(newBox.deviceId);
    expect(await queuedOn(oldBox.deviceId)).toEqual([]);
  });

  it('a request racing a revoke that holds the device is refused', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    const r = await race(
      REVOKE_DEVICE_LOCK,
      (cloud) => revokeDevice(cloud, t.admin, device.deviceId),
      () => requestInboxSync(t.cloud, t.admin, account.account_id),
    );
    expect(r.waited).toBe(true);
    expect(r.first.ok).toBe(true);
    expect(r.second.ok ? r.second.value : r.second.error).toMatchObject({ status: 409, code: 'DEVICE_REVOKED' });
    expect(await queuedOn(device.deviceId)).toEqual([]);
  });

  it('a revoke racing a request that holds the device waits, then cancels the new job', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    const r = await race(
      DEVICE_LOCK,
      (cloud) => requestInboxSync(cloud, t.admin, account.account_id),
      () => revokeDevice(t.cloud, t.admin, device.deviceId),
    );
    expect(r.waited).toBe(true);
    expect(r.first.ok && r.second.ok).toBe(true);
    const jobId = r.first.ok ? r.first.value.job['job_id'] : '';
    expect((await jobState(jobId))['state']).toBe('CANCELLED');
  });

  it('a completeJob requeue racing a revoke is refused; the job stays CLAIMED', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await requestInboxSync(t.cloud, t.admin, account.account_id);
    const envelope = await claimed(device);
    const r = await race(
      REVOKE_DEVICE_LOCK,
      (cloud) => revokeDevice(cloud, t.admin, device.deviceId),
      () => completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'BROWSER_CRASHED' }),
    );
    expect(r.waited).toBe(true);
    expect(r.second.ok ? r.second.value : r.second.error).toMatchObject({ status: 409, code: 'DEVICE_REVOKED' });
    expect((await jobState(envelope.job_id))['state']).toBe('CLAIMED');
  });

  it('createAccount racing a revoke is refused', async () => {
    const { device } = await pairTestDevice(t);
    const r = await race(
      REVOKE_DEVICE_LOCK,
      (cloud) => revokeDevice(cloud, t.admin, device.deviceId),
      () => createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'Racer', platform: 'testmarket', externalHandle: 'racer' }),
    );
    expect(r.waited).toBe(true);
    expect(r.second.ok ? r.second.value : r.second.error).toMatchObject({ status: 409, code: 'DEVICE_REVOKED' });
    expect(await t.cloud.db.query('SELECT 1 FROM accounts WHERE device_id = $1', [device.deviceId])).toEqual([]);
  });
});
