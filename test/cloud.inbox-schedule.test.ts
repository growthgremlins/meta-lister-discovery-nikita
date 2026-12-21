import { afterEach, describe, expect, it } from 'vitest';
import type { Cloud, DevicePrincipal } from '../src/cloud/context.js';
import { startCloudServer } from '../src/cloud/server.js';
import { createAccount, listAccounts, pauseAccount } from '../src/cloud/services/accounts.js';
import { recordHeartbeat, revokeDevice } from '../src/cloud/services/devices.js';
import { scheduleInboxSyncs, startInboxScheduler, SCHEDULED_INBOX_KEY_PREFIX } from '../src/cloud/services/inbox-schedule.js';
import { claimJob, completeJob, inboxSchedulerPrincipal, requestInboxSync, systemRequestScheduledInboxSync } from '../src/cloud/services/jobs.js';
import { setAccountEnabled } from '../src/cloud/services/onboarding.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION } from '../src/shared/protocol.js';
import { addTestAccount, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';

// Scheduled inbox sync (ops-4). Testmarket only: every account here points at our own test app.

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;
// No jitter unless a test asks for it, so "one interval later" is exact.
const opts = { intervalMs: INTERVAL, jitterMs: 0 };

let t: TestCloud;
const opened: TestCloud[] = [];

async function fresh(): Promise<TestCloud> {
  t = await openTestCloud();
  opened.push(t);
  return t;
}

afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
});

/** The box says it is alive; per-account session reports are optional. */
async function beat(device: DevicePrincipal, accounts: { account_id: string; session_state?: 'LOGGED_IN' | 'LOGGED_OUT' | 'CHALLENGED' | 'WRONG_ACCOUNT' | null }[] = []) {
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts });
}

/** A READY testmarket account on an online box. */
async function readyAccount(dealershipId = t.dealershipId) {
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  await beat(device);
  return { device, account, accountId: String(account['account_id']) };
}

const inboxJobs = (accountId: string, cloud: Cloud = t.cloud) =>
  cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX' ORDER BY created_at, job_id", [accountId]);
const liveInboxJobs = async (accountId: string) =>
  (await inboxJobs(accountId)).filter((j) => ['QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN'].includes(String(j['state'])));

/** Moves every inbox request of the account back in time, as if `ms` had passed. */
const age = (accountId: string, ms: number) =>
  t.cloud.db.query("UPDATE business_operations SET created_at = created_at - make_interval(secs => $2) WHERE account_id = $1 AND kind = 'SYNC_INBOX'", [
    accountId,
    ms / 1000,
  ]);

/** The worker reads the inbox and reports success. */
async function finishInboxJob(device: DevicePrincipal) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.kind).toBe('SYNC_INBOX');
  await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: {} });
}

describe('with the setting absent', () => {
  it('a cloud server started without the inbox schedule creates no inbox job', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    const server = await startCloudServer({ cloud: t.cloud, port: 0, reaperIntervalMs: 0, logger: silentLogger });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(await inboxJobs(accountId)).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('the same server with the option schedules on its own (control for the test above)', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    const server = await startCloudServer({
      cloud: t.cloud,
      port: 0,
      reaperIntervalMs: 0,
      logger: silentLogger,
      inboxSchedule: { intervalMs: INTERVAL, tickMs: 50, jitterMs: 0 },
    });
    try {
      for (let i = 0; i < 60 && (await inboxJobs(accountId)).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await inboxJobs(accountId)).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

describe('one inbox job per interval', () => {
  it('schedules a READY account once, not again within the interval, and again one interval later', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    const first = await scheduleInboxSyncs(t.cloud, opts);
    expect(first.scheduled).toBe(1);
    const [job] = await inboxJobs(accountId);
    expect(job).toMatchObject({ state: 'QUEUED', tenant_id: t.tenantId, dealership_id: t.dealershipId, device_id: device.deviceId });
    expect(job!['payload']).toMatchObject({ account: { account_id: accountId, platform: 'testmarket' } });

    // A second tick while the job is live: nothing new.
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(0);
    // Done, but the interval has not passed: nothing new.
    await finishInboxJob(device);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(0);
    await age(accountId, INTERVAL - MINUTE);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(0);
    // One interval after the first request: exactly one more.
    await age(accountId, MINUTE);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(1);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(0);
    expect(await inboxJobs(accountId)).toHaveLength(2);
  });

  it('a staff "Check inbox now" counts as this interval\'s sync, and the waiting staff job is not doubled', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    await requestInboxSync(t.cloud, t.admin, accountId);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(0);
    expect(await inboxJobs(accountId)).toHaveLength(1);
  });

  it('two cloud instances on one database ticking at the same time create one live job per account', async () => {
    await fresh();
    const accounts = [await readyAccount(), await readyAccount(), await readyAccount()];
    const second: Cloud = { db: t.cloud.db, config: t.cloud.config };
    const [a, b] = await Promise.all([scheduleInboxSyncs(t.cloud, opts), scheduleInboxSyncs(second, opts)]);
    expect(a.scheduled + b.scheduled).toBe(3);
    for (const { accountId } of accounts) expect(await inboxJobs(accountId)).toHaveLength(1);
    // And again, both together, after the jobs finished and the interval passed: still one each.
    for (const { device, accountId } of accounts) {
      await finishInboxJob(device);
      await age(accountId, INTERVAL);
    }
    const [c, d] = await Promise.all([scheduleInboxSyncs(second, opts), scheduleInboxSyncs(t.cloud, opts)]);
    expect(c.scheduled + d.scheduled).toBe(3);
    for (const { accountId } of accounts) expect(await liveInboxJobs(accountId)).toHaveLength(1);
  });

  it('a cloud restart creates no burst and no duplicate', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    const before = startInboxScheduler({ cloud: t.cloud, ...opts, tickMs: 0, logger: silentLogger });
    expect((await before.runOnce())?.scheduled).toBe(1);
    await before.close();
    await finishInboxJob(device);

    // The restarted process remembers nothing in memory: it reads the last request from the database.
    const after = startInboxScheduler({ cloud: t.cloud, ...opts, tickMs: 0, logger: silentLogger });
    expect((await after.runOnce())?.scheduled).toBe(0);
    await after.close();
    expect(await after.runOnce()).toBeNull(); // closed: schedules nothing

    // A real server restart, with its timer running, does not schedule either.
    for (let i = 0; i < 2; i++) {
      const server = await startCloudServer({
        cloud: t.cloud,
        port: 0,
        reaperIntervalMs: 0,
        logger: silentLogger,
        inboxSchedule: { intervalMs: INTERVAL, tickMs: 20, jitterMs: 0 },
      });
      await new Promise((r) => setTimeout(r, 200));
      await server.close();
    }
    expect(await inboxJobs(accountId)).toHaveLength(1);
  });

  it('spreads accounts with jitter but never schedules before the interval', async () => {
    await fresh();
    const accounts = [await readyAccount(), await readyAccount(), await readyAccount(), await readyAccount()];
    const jittered = { intervalMs: INTERVAL, jitterMs: 5 * MINUTE };
    expect((await scheduleInboxSyncs(t.cloud, jittered)).scheduled).toBe(4);
    for (const { device, accountId } of accounts) {
      await finishInboxJob(device);
      await age(accountId, INTERVAL - 1000);
    }
    expect((await scheduleInboxSyncs(t.cloud, jittered)).scheduled).toBe(0);
    for (const { accountId } of accounts) await age(accountId, 5 * MINUTE + 1000);
    expect((await scheduleInboxSyncs(t.cloud, jittered)).scheduled).toBe(4);
  });
});

describe('accounts that are never scheduled', () => {
  async function expectNotScheduled(accountId: string) {
    const result = await scheduleInboxSyncs(t.cloud, opts);
    expect(result.scheduled).toBe(0);
    expect(await inboxJobs(accountId)).toHaveLength(0);
  }

  it('a paused account (session problem)', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    await pauseAccount(t.cloud.db, accountId, 'LOGGED_OUT');
    await expectNotScheduled(accountId);
  });

  it('a disabled account', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    await setAccountEnabled(t.cloud, t.admin, accountId, false);
    await expectNotScheduled(accountId);
  });

  it('a NEEDS_ATTENTION account (re-enabled, not signed in again)', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    await setAccountEnabled(t.cloud, t.admin, accountId, false);
    await setAccountEnabled(t.cloud, t.admin, accountId, true);
    expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [accountId]))!['status']).toBe('NEEDS_ATTENTION');
    await expectNotScheduled(accountId);
  });

  it('a CHALLENGED account (paused for a security check)', async () => {
    await fresh();
    const { accountId } = await readyAccount();
    await pauseAccount(t.cloud.db, accountId, 'CHALLENGED');
    await expectNotScheduled(accountId);
  });

  it('a READY account whose box reports a security check', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    await beat(device, [{ account_id: accountId, session_state: 'CHALLENGED' }]);
    await expectNotScheduled(accountId);
  });

  it('a READY account whose box reports it signed out', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    await beat(device, [{ account_id: accountId, session_state: 'LOGGED_OUT' }]);
    await expectNotScheduled(accountId);
    // Control: the same account signed in again is scheduled.
    await beat(device, [{ account_id: accountId, session_state: 'LOGGED_IN' }]);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(1);
  });

  it('an account on a revoked box', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    // Revoking flags the account; make it READY again by hand to prove the box check holds on its own.
    await t.cloud.db.query("UPDATE accounts SET status = 'READY', status_reason = NULL WHERE account_id = $1", [accountId]);
    await expectNotScheduled(accountId);
  });

  it('an account on an offline box (heartbeat older than the devices page threshold)', async () => {
    await fresh();
    const { accountId, device } = await readyAccount();
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '61 seconds' WHERE device_id = $1", [device.deviceId]);
    await expectNotScheduled(accountId);
    // Control: a box seen 50 seconds ago is online.
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '50 seconds' WHERE device_id = $1", [device.deviceId]);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(1);
  });

  it('an account on a box that never connected', async () => {
    await fresh();
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    await expectNotScheduled(String(account['account_id']));
  });

  it('a live Marketplace account (external gate O01/O02 closed)', async () => {
    await fresh();
    const { device } = await pairTestDevice(t);
    const account = await createAccount(t.cloud, t.admin, { deviceId: device.deviceId, displayName: 'Live', platform: 'facebook_marketplace' });
    await t.cloud.db.query("UPDATE accounts SET status = 'READY' WHERE account_id = $1", [account['account_id']]);
    await beat(device);
    await expectNotScheduled(String(account['account_id']));
  });

  it('a session problem reported by the scheduled job pauses the account and stops further scheduling', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(1);
    const envelope = await claimJob(t.cloud, device);
    const done = await completeJob(t.cloud, device, envelope!.job_id, {
      attempt_no: envelope!.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'ACCOUNT_NOT_READY',
      session_state: 'LOGGED_OUT',
    });
    expect(done.state).toBe('QUEUED'); // the existing path: the job waits for the owner, no retry used
    expect(await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [accountId])).toMatchObject({
      status: 'NEEDS_ATTENTION',
      status_reason: 'LOGGED_OUT',
    });
    await age(accountId, 3 * INTERVAL);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(0);
    expect(await inboxJobs(accountId)).toHaveLength(1);
    expect(await claimJob(t.cloud, device)).toBeNull(); // nothing is handed out while the account is paused
  });
});

describe('tenants, dealerships and fairness', () => {
  async function secondTenant() {
    const tenant = await createTenant(t.cloud, 'Test Tenant B');
    const dealership = await createDealership(t.cloud, tenant.tenant_id, 'Test Motors B');
    const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email: 'b@dreidas.test', role: 'tenant_admin', password: 'b-pass-123' });
    return { tenantId: String(tenant.tenant_id), dealershipId: String(dealership.dealership_id), staff: principalForUser(user) };
  }

  it('schedules two dealerships in two tenants independently, each job in its own tenant and dealership', async () => {
    await fresh();
    const b = await secondTenant();
    const inA = await readyAccount();
    const inB = await readyAccount(b.dealershipId);
    // Tenant A already has a live inbox job: that must not hold back tenant B.
    await requestInboxSync(t.cloud, t.admin, inA.accountId);
    const result = await scheduleInboxSyncs(t.cloud, opts);
    expect(result.scheduled).toBe(1);
    const [jobB] = await inboxJobs(inB.accountId);
    expect(jobB).toMatchObject({ tenant_id: b.tenantId, dealership_id: b.dealershipId, device_id: inB.device.deviceId });
    expect(await inboxJobs(inA.accountId)).toHaveLength(1);
    const opB = await t.cloud.db.one('SELECT * FROM business_operations WHERE operation_id = $1', [jobB!['operation_id']]);
    expect(opB).toMatchObject({ tenant_id: b.tenantId, dealership_id: b.dealershipId, account_id: inB.accountId });

    // Tenant B's box goes offline: tenant A is still scheduled once its interval passed.
    await t.cloud.db.query("UPDATE devices SET last_seen_at = now() - interval '10 minutes' WHERE device_id = $1", [inB.device.deviceId]);
    await finishInboxJob(inA.device);
    await age(inA.accountId, INTERVAL);
    await age(inB.accountId, INTERVAL);
    const again = await scheduleInboxSyncs(t.cloud, opts);
    expect(again.scheduled).toBe(1);
    expect(await liveInboxJobs(inA.accountId)).toHaveLength(1);
    expect(await inboxJobs(inB.accountId)).toHaveLength(1);
  });

  it('the scheduler principal of one dealership cannot reach an account of another tenant or dealership (404)', async () => {
    await fresh();
    const b = await secondTenant();
    const otherDealership = await createDealership(t.cloud, t.tenantId, 'Test Motors A2');
    const inA = await readyAccount();
    const call = (tenantId: string, dealershipId: string) =>
      t.cloud.db.tx((tx) =>
        systemRequestScheduledInboxSync(tx, inboxSchedulerPrincipal(tenantId, dealershipId), {
          accountId: inA.accountId,
          notRequestedSince: new Date(0).toISOString(),
          onlineWithinSeconds: 60,
        }),
      );
    await expect(call(b.tenantId, b.dealershipId)).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_ACCOUNT' });
    await expect(call(t.tenantId, String(otherDealership.dealership_id))).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_ACCOUNT' });
    expect(await inboxJobs(inA.accountId)).toHaveLength(0);
    const own = await call(t.tenantId, t.dealershipId);
    expect(own.created).toBe(true);
    expect(await inboxJobs(inA.accountId)).toHaveLength(1);
  });

  it('bounds a tick and shares it fairly between dealerships', async () => {
    await fresh();
    const b = await secondTenant();
    const busy = [await readyAccount(), await readyAccount(), await readyAccount(), await readyAccount()];
    const small = await readyAccount(b.dealershipId);
    const first = await scheduleInboxSyncs(t.cloud, { ...opts, maxPerTick: 2 });
    expect(first.scheduled).toBe(2);
    expect(first.limited).toBe(3);
    expect(await inboxJobs(small.accountId)).toHaveLength(1);
    expect((await Promise.all(busy.map((a) => inboxJobs(a.accountId)))).flat()).toHaveLength(1);
    // The next ticks pick up the rest, two at a time.
    expect((await scheduleInboxSyncs(t.cloud, { ...opts, maxPerTick: 2 })).scheduled).toBe(2);
    expect((await scheduleInboxSyncs(t.cloud, { ...opts, maxPerTick: 2 })).scheduled).toBe(1);
    expect((await Promise.all(busy.map((a) => inboxJobs(a.accountId)))).flat()).toHaveLength(4);
  });

  it('shows the last scheduled time on the account list, per tenant', async () => {
    await fresh();
    const b = await secondTenant();
    const inA = await readyAccount();
    const inB = await readyAccount(b.dealershipId);
    // A second account in tenant A that is never scheduled: it must not show its neighbour's time.
    const otherA = await readyAccount();
    await setAccountEnabled(t.cloud, t.admin, otherA.accountId, false);
    const scheduledAt = async (staff = t.admin) =>
      new Map((await listAccounts(t.cloud, staff)).map((a) => [String(a['account_id']), a['inbox_sync_scheduled_at'] ?? null]));
    expect((await scheduledAt()).get(inA.accountId)).toBeNull();
    // A staff press is not a scheduled sync.
    await requestInboxSync(t.cloud, t.admin, inB.accountId);
    expect((await scheduledAt()).get(inB.accountId)).toBeNull();
    await scheduleInboxSyncs(t.cloud, opts);
    const forAdmin = await scheduledAt();
    expect(forAdmin.get(inA.accountId)).toBeInstanceOf(Date);
    expect(forAdmin.get(inB.accountId)).toBeNull();
    expect(forAdmin.get(otherA.accountId)).toBeNull();
    const forB = await scheduledAt(b.staff);
    expect([...forB.keys()]).toEqual([inB.accountId]);
    expect(forB.get(inB.accountId)).toBeNull();
    const op = await t.cloud.db.one("SELECT operation_key FROM business_operations WHERE account_id = $1 AND kind = 'SYNC_INBOX'", [inA.accountId]);
    expect(String(op!['operation_key']).startsWith(`${SCHEDULED_INBOX_KEY_PREFIX}${inA.accountId}:`)).toBe(true);
  });
});

// fix-inbox-layout-unsupported: an inbox page the reader cannot read is not a network failure. One attempt per scheduled
// round, the structural record kept with the job (no text, no names). SIMULATED: the live layout is not yet known.
describe('an inbox page that looks different than expected', () => {
  const record = {
    v: 1,
    read_reason: 'layout_unsupported',
    path: '/marketplace/inbox/',
    landmarks: { main: 1, tablist: 1 },
    tabs: [
      { label: 'Selling', selected: false, in_main: true },
      { label: 'Buying', selected: true, in_main: true },
    ],
    selected_tab: 'Buying',
    dialogs: [],
    rows: 0,
    thread_links: 0,
    viewport: { width: 1280, height: 720 },
    clicks: { selling_tab: 1, dialog_close: 0 },
  };

  async function stopOnLayout(device: DevicePrincipal, reason: string, result: Record<string, unknown>) {
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.kind).toBe('SYNC_INBOX');
    return completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason, result });
  }

  it('a new worker\'s INBOX_LAYOUT_UNSUPPORTED fails the job after one attempt and keeps the sanitised record', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    await scheduleInboxSyncs(t.cloud, opts);
    const leaky = { ...record, dialogs: [{ label: 'Chat with Jane Doe', alert: false, close_button: true }], tabs: [{ label: 'Jane Doe', selected: true, in_main: true }] };
    await stopOnLayout(device, 'INBOX_LAYOUT_UNSUPPORTED', {
      error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:layout_unsupported',
      code: 'FACEBOOK_INBOX_LAYOUT_UNSUPPORTED',
      inbox_layout: leaky,
    });
    const [job] = await inboxJobs(accountId);
    expect(job).toMatchObject({ state: 'FAILED', failure_reason: 'INBOX_LAYOUT_UNSUPPORTED', not_sent_retries: 1 });
    expect(job!['result']).toMatchObject({
      code: 'FACEBOOK_INBOX_LAYOUT_UNSUPPORTED',
      inbox_layout: { read_reason: 'layout_unsupported', path: '/marketplace/inbox/', tabs: [{ label: 'other' }], selected_tab: 'other', dialogs: [{ label: 'chat with *' }] },
    });
    expect(JSON.stringify(job!['result'])).not.toMatch(/Jane|Doe|FACEBOOK_INBOX_UNAVAILABLE/);
    // Nothing left to claim in this round.
    expect(await claimJob(t.cloud, device)).toBeNull();
    // The next round still reads the inbox.
    await age(accountId, INTERVAL);
    expect((await scheduleInboxSyncs(t.cloud, opts)).scheduled).toBe(1);
  });

  it('an old worker\'s NETWORK_BEFORE_SEND with a layout error is read the same way, without a record', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    await scheduleInboxSyncs(t.cloud, opts);
    await stopOnLayout(device, 'NETWORK_BEFORE_SEND', { error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:dialog_open' });
    const [job] = await inboxJobs(accountId);
    expect(job).toMatchObject({ state: 'FAILED', failure_reason: 'INBOX_LAYOUT_UNSUPPORTED', not_sent_retries: 1 });
    expect(job!['result']).toEqual({ code: 'FACEBOOK_INBOX_DIALOG_OPEN' });
  });

  it('a read that ran out of time is still a retried network failure, and a stray record on another reason is dropped', async () => {
    await fresh();
    const { device, accountId } = await readyAccount();
    await scheduleInboxSyncs(t.cloud, opts);
    await stopOnLayout(device, 'NETWORK_BEFORE_SEND', { error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:read_time_exhausted', inbox_layout: record });
    expect((await inboxJobs(accountId))[0]).toMatchObject({ state: 'QUEUED', failure_reason: 'NETWORK_BEFORE_SEND', not_sent_retries: 1 });
    for (let i = 0; i < 3; i++) await stopOnLayout(device, 'NETWORK_BEFORE_SEND', { error: 'Error: FACEBOOK_INBOX_UNAVAILABLE:read_time_exhausted', inbox_layout: record });
    const [job] = await inboxJobs(accountId);
    expect(job).toMatchObject({ state: 'FAILED', failure_reason: 'NETWORK_BEFORE_SEND' });
    // Lower-case free text is not a machine code: nothing is stored, and the record is never kept outside a layout stop.
    expect(job!['result']).toBeNull();
  });
});
