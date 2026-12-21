import type { ClientOptions } from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { esc } from '../src/cloud/dashboard/layout.js';
import { staffSessionFromRequest } from '../src/cloud/dashboard/session.js';
import { ACCOUNT_STATUS_WORDS, lookupWord, SIGNED_IN_SCREEN, STATUS_REASON_WORDS } from '../src/cloud/dashboard/words.js';
import { isUniqueViolation } from '../src/cloud/db/db.js';
import { MIGRATIONS, runMigrations } from '../src/cloud/db/migrate.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat, revokeDevice } from '../src/cloud/services/devices.js';
import {
  activateEnrollment,
  cancelEnrollment,
  ENROLLMENT_LIMITS,
  enrollmentOverview,
  expireEnrollments,
  failEnrollment,
  failInterruptedEnrollments,
  issueViewerTicket,
  recordEnrollmentCheck,
  redeemViewerTicket,
  startEnrollment,
} from '../src/cloud/services/enrollment.js';
import { claimJob, requestListingCreate, requestOperation } from '../src/cloud/services/jobs.js';
import { createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { sha256Hex, verifyB64 } from '../src/shared/crypto.js';
import { profileGrantText } from '../src/shared/signing.js';
import { silentLogger } from '../src/shared/log.js';
import {
  CloudToDeviceSchema,
  DeviceEnrollmentMessageSchema,
  ENROLLMENT_FINISH_RATE,
  ENROLLMENT_INPUT_RATE,
  ENROLLMENT_PING_MS,
  ENROLLMENT_SIGN_IN_PATHS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  ViewerMessageSchema,
} from '../src/shared/protocol.js';
import { TokenBucket } from '../src/shared/rate-limit.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import {
  dashboardSession,
  deviceToken,
  handshakeStatus,
  openDevice,
  openViewer,
  requestWithCookie,
  wsUrl,
  type DashboardSession,
} from './helpers/enrollment.js';

const accountRow = async (t: TestCloud, id: string) => (await t.cloud.db.one('SELECT * FROM accounts WHERE account_id = $1', [id]))!;
const sessionRow = async (t: TestCloud, id: string) =>
  (await t.cloud.db.one('SELECT * FROM enrollment_sessions WHERE enrollment_id = $1', [id]))!;

let outsiders = 0;
/** A staff member of a brand-new other tenant. */
async function otherTenantStaff(t: TestCloud): Promise<{ principal: StaffPrincipal; email: string; password: string }> {
  const n = ++outsiders;
  const tenant = await createTenant(t.cloud, `Other Tenant ${n}`);
  const email = `outsider${n}@other.test`;
  const password = 'outsider-pass-1';
  const user = await createStaffUser(t.cloud, { tenantId: tenant.tenant_id, email, role: 'tenant_admin', password });
  return { principal: principalForUser(user), email, password };
}

/** An account on its own new dealership computer that a job's session check paused (M10): it needs a sign-in. */
async function signedOutAccount(t: TestCloud) {
  const { device, keys } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
  return { device, keys, account, accountId: account.account_id as string };
}

describe('enrollment protocol', () => {
  it('accepts the small set of viewer input and fills in defaults', () => {
    expect(ViewerMessageSchema.parse({ type: 'mouse', action: 'down', x: 0.5, y: 0.25, button: 'left' })).toEqual({
      type: 'mouse',
      action: 'down',
      x: 0.5,
      y: 0.25,
      button: 'left',
      click_count: 1,
    });
    expect(ViewerMessageSchema.parse({ type: 'key', key: 'Tab' })).toEqual({ type: 'key', key: 'Tab', modifiers: 0 });
    expect(ViewerMessageSchema.parse({ type: 'text', text: 'sam.seller' })).toEqual({ type: 'text', text: 'sam.seller' });
    expect(ViewerMessageSchema.parse({ type: 'finish' })).toEqual({ type: 'finish' });
    expect(ViewerMessageSchema.parse({ type: 'cancel' })).toEqual({ type: 'cancel' });
  });

  it('rejects anything outside that set', () => {
    const bad: unknown[] = [
      { type: 'mouse', action: 'down', x: 1.5, y: 0.5 }, // off the picture
      { type: 'mouse', action: 'drag', x: 0.5, y: 0.5 }, // unknown action
      { type: 'key', key: 'F12' }, // not an allowed key
      { type: 'text', text: '' },
      { type: 'text', text: 'x'.repeat(257) },
      { type: 'text', text: 'line\nbreak' }, // control characters travel as keys, not text
      { type: 'text', text: 'ok', extra: 1 }, // unknown field
      { type: 'eval', code: '1' },
      { type: 'end', state: 'COMPLETED', reason: null }, // only the cloud may end a session
      'finish',
      null,
    ];
    for (const message of bad) expect(ViewerMessageSchema.safeParse(message).success, JSON.stringify(message)).toBe(false);
  });

  it('lets the cloud send the worker input, viewer presence and the end, and nothing else', () => {
    expect(CloudToDeviceSchema.parse({ type: 'viewer', connected: true })).toEqual({ type: 'viewer', connected: true });
    expect(CloudToDeviceSchema.parse({ type: 'end', state: 'CANCELLED', reason: null }).type).toBe('end');
    expect(CloudToDeviceSchema.safeParse({ type: 'cancel' }).success).toBe(false);
  });

  it('accepts only the worker control messages the cloud understands', () => {
    expect(DeviceEnrollmentMessageSchema.parse({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' }).type).toBe('check');
    expect(DeviceEnrollmentMessageSchema.parse({ type: 'check', trigger: 'timeout', session_state: null }).type).toBe('check');
    expect(DeviceEnrollmentMessageSchema.safeParse({ type: 'check', trigger: 'finish', session_state: 'MAYBE' }).success).toBe(false);
    expect(DeviceEnrollmentMessageSchema.safeParse({ type: 'failed', reason: 'free text with spaces' }).success).toBe(false);
  });
});

describe('input rate limit', () => {
  it('allows a burst, then refills at the steady rate', () => {
    let now = 0;
    const bucket = new TokenBucket(2, 3, () => now);
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true, false]);
    now = 500; // half a second at 2 per second = one more
    expect([bucket.take(), bucket.take()]).toEqual([true, false]);
    now = 60_000; // never more than the burst
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true, false]);
  });

  it('uses the shared limits, and only testmarket has a sign-in path', () => {
    expect(ENROLLMENT_INPUT_RATE).toEqual({ perSecond: 40, burst: 80 });
    expect(ENROLLMENT_FINISH_RATE).toEqual({ perSecond: 0.5, burst: 1 });
    expect(ENROLLMENT_PING_MS).toBe(15_000);
    expect(ENROLLMENT_SIGN_IN_PATHS).toEqual({ testmarket: '/login' });
  });
});

describe('enrollment schema migration 0002', () => {
  let t: TestCloud;

  beforeAll(async () => {
    t = await openTestCloud();
    await t.cloud.db.query(
      `INSERT INTO devices (device_id, tenant_id, dealership_id, name, public_key_pem) VALUES ('dev_mig', $1, $2, 'box', 'pem')`,
      [t.tenantId, t.dealershipId],
    );
    for (const accountId of ['acc_mig', 'acc_mig2']) {
      await t.cloud.db.query(
        `INSERT INTO accounts (account_id, tenant_id, dealership_id, device_id, display_name, platform) VALUES ($1, $2, $3, 'dev_mig', 'Sam', 'testmarket')`,
        [accountId, t.tenantId, t.dealershipId],
      );
    }
  });

  afterAll(async () => {
    await t.close();
  });

  const insertSession = (id: string, state: string, accountId = 'acc_mig') =>
    t.cloud.db.query(
      `INSERT INTO enrollment_sessions (enrollment_id, tenant_id, dealership_id, account_id, device_id, requested_by, state, prior_status, expires_at)
       VALUES ($1, $2, $3, $4, 'dev_mig', $5, $6, 'PENDING_ENROLLMENT', now() + interval '2 minutes')`,
      [id, t.tenantId, t.dealershipId, accountId, t.admin.userId, state],
    );

  it('is registered right after 0001 and applies only once', async () => {
    expect(MIGRATIONS.map((m) => m.id).slice(0, 2)).toEqual(['0001_init', '0002_enrollment']);
    expect(await runMigrations(t.cloud.db)).toEqual([]);
  });

  it('lets an account be ENROLLING and still refuses unknown statuses', async () => {
    await t.cloud.db.query("UPDATE accounts SET status = 'ENROLLING' WHERE account_id = 'acc_mig'");
    await expect(t.cloud.db.query("UPDATE accounts SET status = 'SIGNING_IN' WHERE account_id = 'acc_mig'")).rejects.toThrow(/accounts_status_check/);
    const checks = await t.cloud.db.query(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'accounts'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%PENDING_ENROLLMENT%'",
    );
    expect(checks.map((c) => c['conname'])).toEqual(['accounts_status_check']);
  });

  it('allows one open sign-in per account and one per dealership computer', async () => {
    await insertSession('enr_mig1', 'REQUESTED');
    const caught: unknown[] = [];
    for (const attempt of [() => insertSession('enr_mig2', 'ACTIVE'), () => insertSession('enr_mig5', 'REQUESTED', 'acc_mig2')]) {
      try {
        await attempt();
      } catch (err) {
        caught.push(err);
      }
    }
    expect(caught.map((err) => isUniqueViolation(err))).toEqual([true, true]); // same account; same computer
    await t.cloud.db.query("UPDATE enrollment_sessions SET state = 'COMPLETED', ended_at = now() WHERE enrollment_id = 'enr_mig1'");
    await insertSession('enr_mig3', 'REQUESTED', 'acc_mig2');
  });

  it('refuses unknown session states', async () => {
    await expect(insertSession('enr_mig4', 'WAITING')).rejects.toThrow(/check constraint/);
  });
});

describe('enrollment service staff side', () => {
  let t: TestCloud;

  beforeAll(async () => {
    t = await openTestCloud();
  });

  afterAll(async () => {
    await t.close();
  });

  it('puts a signed-out account in ENROLLING, remembers its earlier status, and returns the same session when asked again', async () => {
    const { accountId } = await signedOutAccount(t);
    const first = await startEnrollment(t.cloud, t.admin, accountId);
    expect(first.created).toBe(true);
    expect(first.enrollment).toMatchObject({
      state: 'REQUESTED',
      account_id: accountId,
      prior_status: 'NEEDS_ATTENTION',
      prior_status_reason: 'LOGGED_OUT',
      requested_by: t.admin.userId,
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
    });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'ENROLLING', status_reason: null });
    const again = await startEnrollment(t.cloud, t.admin, accountId);
    expect(again.created).toBe(false);
    expect(again.enrollment.enrollment_id).toBe(first.enrollment.enrollment_id);
  });

  it('refuses an account that is already signed in and working', async () => {
    const { device } = await pairTestDevice(t);
    const working = await addTestAccount(t, device); // READY
    await expect(startEnrollment(t.cloud, t.admin, working.account_id)).rejects.toMatchObject({ status: 409, code: 'ACCOUNT_ALREADY_SIGNED_IN' });
    expect((await accountRow(t, working.account_id)).status).toBe('READY');
  });

  it('hands the account no jobs while it is signing in, and the manual ready route cannot cut in', async () => {
    const { device, accountId } = await signedOutAccount(t);
    const vehicle = await addTestVehicle(t);
    await requestListingCreate(t.cloud, t.admin, { accountId, vehicleId: vehicle.vehicle_id });
    await startEnrollment(t.cloud, t.admin, accountId);
    await expect(setAccountReady(t.cloud, t.admin, accountId)).rejects.toMatchObject({ status: 409, code: 'ENROLLMENT_OPEN' });
    expect((await accountRow(t, accountId)).status).toBe('ENROLLING');
    expect(await claimJob(t.cloud, device)).toBeNull();
  });

  it('refuses to start while a job is still held for the account', async () => {
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    const vehicle = await addTestVehicle(t);
    await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
    expect(await claimJob(t.cloud, device)).not.toBeNull();
    // Simulated: the account is paused while its job is still held. claimJob does not lock the account row, so on real
    // PostgreSQL the two can overlap; the rule must hold either way.
    await pauseAccount(t.cloud.db, account.account_id, 'LOGGED_OUT');
    await expect(startEnrollment(t.cloud, t.admin, account.account_id)).rejects.toMatchObject({ status: 409, code: 'ACCOUNT_BUSY' });
    expect(await accountRow(t, account.account_id)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });
  });

  it('refuses disabled accounts, sites without a sign-in path, accounts without an expected username, and revoked devices', async () => {
    const disabled = await signedOutAccount(t);
    await t.cloud.db.query("UPDATE accounts SET status = 'DISABLED' WHERE account_id = $1", [disabled.accountId]);
    await expect(startEnrollment(t.cloud, t.admin, disabled.accountId)).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });

    const { device } = await pairTestDevice(t);
    const live = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Live Site',
      platform: 'facebook_marketplace',
      externalHandle: 'someone',
    });
    await expect(startEnrollment(t.cloud, t.admin, live.account_id)).rejects.toMatchObject({ status: 409, code: 'EXTERNAL_GATE_NOT_PASSED' });
    expect(await t.cloud.db.query('SELECT 1 FROM enrollment_sessions WHERE account_id = $1', [live.account_id])).toEqual([]);

    const nameless = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'No Handle',
      platform: 'testmarket',
      platformBaseUrl: 'http://127.0.0.1:1',
    });
    await expect(startEnrollment(t.cloud, t.admin, nameless.account_id)).rejects.toMatchObject({ code: 'ACCOUNT_HANDLE_MISSING' });

    const revoked = await signedOutAccount(t);
    await revokeDevice(t.cloud, t.admin, revoked.device.deviceId);
    await expect(startEnrollment(t.cloud, t.admin, revoked.accountId)).rejects.toMatchObject({ code: 'DEVICE_NOT_ACTIVE' });
  });

  it('opens at most one sign-in per dealership computer, and a stale one there does not block the next', async () => {
    const { device } = await pairTestDevice(t);
    const first = await addTestAccount(t, device);
    const second = await addTestAccount(t, device);
    for (const a of [first, second]) await pauseAccount(t.cloud.db, a.account_id, 'LOGGED_OUT');
    await startEnrollment(t.cloud, t.admin, first.account_id);
    await expect(startEnrollment(t.cloud, t.admin, second.account_id)).rejects.toMatchObject({ status: 409, code: 'DEVICE_BUSY_SIGNING_IN' });
    expect((await accountRow(t, second.account_id)).status).toBe('NEEDS_ATTENTION');
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE account_id = $1", [first.account_id]);
    expect((await startEnrollment(t.cloud, t.admin, second.account_id)).created).toBe(true);
    expect(await accountRow(t, first.account_id)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });
  });

  it('keeps other tenants out of accounts and sessions', async () => {
    const { accountId } = await signedOutAccount(t);
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    const { principal: outsider } = await otherTenantStaff(t);
    await expect(startEnrollment(t.cloud, outsider, accountId)).rejects.toMatchObject({ status: 404 });
    await expect(enrollmentOverview(t.cloud, outsider, accountId)).rejects.toMatchObject({ status: 404 });
    await expect(issueViewerTicket(t.cloud, outsider, enrollment.enrollment_id)).rejects.toMatchObject({ status: 404 });
    await expect(cancelEnrollment(t.cloud, outsider, enrollment.enrollment_id)).rejects.toMatchObject({ status: 404 });
    expect((await sessionRow(t, enrollment.enrollment_id)).state).toBe('REQUESTED');
  });

  it('issues single-use viewer tickets that only work for the staff member they were issued to, and records who opened the screen', async () => {
    const { accountId } = await signedOutAccount(t);
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    const id = enrollment.enrollment_id as string;
    const colleague = principalForUser(
      await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'colleague@a.test', role: 'operator', password: 'colleague-pass-1' }),
    );

    const { ticket, expires_at } = await issueViewerTicket(t.cloud, t.admin, id);
    expect(new Date(expires_at).getTime()).toBeGreaterThan(Date.now());
    expect((await sessionRow(t, id)).viewer_ticket_hash).toBe(sha256Hex(ticket)); // only the hash is kept
    await expect(redeemViewerTicket(t.cloud, colleague, id, ticket)).rejects.toMatchObject({ status: 401, code: 'INVALID_TICKET' });
    expect((await redeemViewerTicket(t.cloud, t.admin, id, ticket)).enrollment_id).toBe(id);
    await expect(redeemViewerTicket(t.cloud, t.admin, id, ticket)).rejects.toMatchObject({ code: 'INVALID_TICKET' });

    // Who watched is on the record (staff member and role, nothing they saw or typed), and the page can show it.
    expect(
      await t.cloud.db.query("SELECT actor_type, actor_id, data FROM audit_events WHERE action = 'ENROLLMENT_VIEWER_CONNECTED' AND target = $1", [id]),
    ).toEqual([{ actor_type: 'staff', actor_id: t.admin.userId, data: { account_id: accountId, role: 'platform_admin' } }]);
    const overview = await enrollmentOverview(t.cloud, t.admin, accountId);
    expect(overview.open?.['requested_by_email']).toBe('ops@dreidas.test');
    expect(overview.watchers.map((w) => w['email'])).toEqual(['ops@dreidas.test']);

    const late = await issueViewerTicket(t.cloud, t.admin, id);
    await t.cloud.db.query("UPDATE enrollment_sessions SET viewer_ticket_expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [id]);
    await expect(redeemViewerTicket(t.cloud, t.admin, id, late.ticket)).rejects.toMatchObject({ code: 'INVALID_TICKET' });

    const other = await signedOutAccount(t);
    const otherSession = await startEnrollment(t.cloud, t.admin, other.accountId);
    const wrongPlace = await issueViewerTicket(t.cloud, t.admin, id);
    await expect(redeemViewerTicket(t.cloud, t.admin, otherSession.enrollment.enrollment_id, wrongPlace.ticket)).rejects.toMatchObject({
      code: 'INVALID_TICKET',
    });
  });

  it('cancelling before the dealership computer connected gives the account back its earlier status', async () => {
    const { device } = await pairTestDevice(t);
    const fresh = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'New Seller',
      platform: 'testmarket',
      platformBaseUrl: 'http://127.0.0.1:1',
      externalHandle: 'new.seller',
    });
    const { enrollment } = await startEnrollment(t.cloud, t.admin, fresh.account_id);
    expect(enrollment).toMatchObject({ prior_status: 'PENDING_ENROLLMENT', prior_status_reason: null });
    const ended = await cancelEnrollment(t.cloud, t.admin, enrollment.enrollment_id);
    expect(ended).toEqual({ enrollment_id: enrollment.enrollment_id, account_id: fresh.account_id, state: 'CANCELLED', reason: null });
    expect(await accountRow(t, fresh.account_id)).toMatchObject({ status: 'PENDING_ENROLLMENT', status_reason: null });
    expect(await cancelEnrollment(t.cloud, t.admin, enrollment.enrollment_id)).toMatchObject({ state: 'CANCELLED' }); // asking again changes nothing
    await expect(issueViewerTicket(t.cloud, t.admin, enrollment.enrollment_id)).rejects.toMatchObject({ code: 'ENROLLMENT_OVER' });
  });

  it('expires a request the dealership computer never picked up, and a new start replaces a stale one', async () => {
    const { accountId } = await signedOutAccount(t);
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [enrollment.enrollment_id]);
    expect(await expireEnrollments(t.cloud)).toContainEqual({
      enrollment_id: enrollment.enrollment_id,
      account_id: accountId,
      state: 'EXPIRED',
      reason: 'DEVICE_DID_NOT_CONNECT',
    });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });

    const second = await startEnrollment(t.cloud, t.admin, accountId);
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [second.enrollment.enrollment_id]);
    const third = await startEnrollment(t.cloud, t.admin, accountId);
    expect(third.created).toBe(true);
    expect((await sessionRow(t, second.enrollment.enrollment_id)).state).toBe('EXPIRED');
    expect(third.enrollment).toMatchObject({ prior_status: 'NEEDS_ATTENTION', prior_status_reason: 'LOGGED_OUT' });
  });

  it('ends, in the next sweep, a request still open on a computer revoked without closing it (rows from before revokes did)', async () => {
    const { device, accountId } = await signedOutAccount(t);
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    // revokeDevice now ends the sign-ins itself (test/cloud.revoke-enrollment.test.ts); the sweep stays as a backstop.
    await t.cloud.db.query("UPDATE devices SET status = 'REVOKED', revoked_at = now() WHERE device_id = $1", [device.deviceId]);
    expect(await expireEnrollments(t.cloud)).toContainEqual({
      enrollment_id: enrollment.enrollment_id,
      account_id: accountId,
      state: 'FAILED',
      reason: 'DEVICE_REVOKED',
    });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('shows the dashboard the open session and the last one that ended', async () => {
    const { accountId } = await signedOutAccount(t);
    const first = await startEnrollment(t.cloud, t.admin, accountId);
    await cancelEnrollment(t.cloud, t.admin, first.enrollment.enrollment_id);
    const second = await startEnrollment(t.cloud, t.admin, accountId);
    const overview = await enrollmentOverview(t.cloud, t.admin, accountId);
    expect(overview.account.account_id).toBe(accountId);
    expect(overview.open?.enrollment_id).toBe(second.enrollment.enrollment_id);
    expect(overview.last).toMatchObject({ enrollment_id: first.enrollment.enrollment_id, state: 'CANCELLED' });
    expect(overview.watchers).toEqual([]); // nobody has opened the live screen of the open session
  });
});

describe('enrollment service device side', () => {
  let t: TestCloud;

  beforeAll(async () => {
    t = await openTestCloud();
  });

  afterAll(async () => {
    await t.close();
  });

  async function requested() {
    const { device, account, accountId } = await signedOutAccount(t);
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    return { device, account, accountId, id: enrollment.enrollment_id as string };
  }

  const beat = (device: DevicePrincipal) => recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [] });

  it('hands a requested sign-in to its own device in the heartbeat, and to no other device', async () => {
    const { device, account, id } = await requested();
    const { device: stranger } = await pairTestDevice(t);
    const [handed, ...more] = (await beat(device)).enrollments;
    expect(more).toEqual([]);
    expect(handed).toEqual({
      enrollment_id: id,
      account: { account_id: account.account_id, platform: 'testmarket', platform_base_url: 'http://127.0.0.1:1', expected_handle: account.external_handle },
      idle_seconds: ENROLLMENT_LIMITS.idleSeconds,
      max_seconds: ENROLLMENT_LIMITS.maxSeconds,
      profile_grant: expect.any(String),
    });
    // The profile grant: the cloud's lease key signed "this device may hold this account's profile", nothing broader.
    const key = t.cloud.config.signingKey.publicKeyPem;
    const fields = { tenant_id: device.tenantId, dealership_id: device.dealershipId, device_id: device.deviceId, account_id: account.account_id };
    expect(verifyB64(key, profileGrantText(fields), handed!.profile_grant!)).toBe(true);
    expect(verifyB64(key, profileGrantText({ ...fields, device_id: stranger.deviceId }), handed!.profile_grant!)).toBe(false);
    expect(verifyB64(key, profileGrantText({ ...fields, account_id: 'acc_other' }), handed!.profile_grant!)).toBe(false);
    expect(verifyB64(key, profileGrantText({ ...fields, dealership_id: 'dlr_other' }), handed!.profile_grant!)).toBe(false);
    expect((await beat(stranger)).enrollments).toEqual([]);
    expect((await beat(device)).accounts.map((a) => a['status'])).toEqual(['ENROLLING']);
  });

  it('signs no profile grant for an account that is not assigned to the device of the sign-in', async () => {
    const { device, accountId, id } = await requested();
    const { device: other } = await pairTestDevice(t);
    // Out of band (nothing in the product does this): the account moved to another box after the sign-in was requested.
    await t.cloud.db.query('UPDATE accounts SET device_id = $1 WHERE account_id = $2', [other.deviceId, accountId]);
    const handed = (await beat(device)).enrollments.find((e) => e.enrollment_id === id);
    expect(handed).toBeDefined();
    expect(handed!.profile_grant).toBeUndefined();
  });

  it('goes live once when its own device connects, and not while a job holds the account', async () => {
    const { device, id } = await requested();
    const { device: stranger } = await pairTestDevice(t);
    await expect(activateEnrollment(t.cloud, stranger, id)).rejects.toMatchObject({ status: 404 });
    const live = await activateEnrollment(t.cloud, device, id);
    expect(live['state']).toBe('ACTIVE');
    expect(live['started_at']).not.toBeNull();
    expect((await beat(device)).enrollments).toEqual([]); // no longer waiting for pickup
    await expect(activateEnrollment(t.cloud, device, id)).rejects.toMatchObject({ code: 'ENROLLMENT_NOT_REQUESTED' });

    // A job claimed in the moment between "start" and "connect" (possible on real PostgreSQL) blocks going live.
    const busy = await requested();
    const { job } = await t.cloud.db.tx((tx) =>
      requestOperation(tx, {
        tenantId: t.tenantId,
        dealershipId: t.dealershipId,
        accountId: busy.accountId,
        deviceId: busy.device.deviceId,
        kind: 'SYNC_INBOX',
        operationKey: `race:${busy.accountId}`,
        targetKey: `inbox:${busy.accountId}`,
        payload: { n: 1 },
      }),
    );
    await t.cloud.db.query("UPDATE jobs SET state = 'CLAIMED', attempt_no = 1, lease_expires_at = now() + interval '1 minute' WHERE job_id = $1", [job.job_id]);
    await expect(activateEnrollment(t.cloud, busy.device, busy.id)).rejects.toMatchObject({ code: 'ACCOUNT_BUSY' });
    expect((await sessionRow(t, busy.id)).state).toBe('REQUESTED');
  });

  it('stays open when "I\'m signed in" finds nobody signed in yet, then completes on LOGGED_IN and jobs flow again', async () => {
    const { device, accountId, id } = await requested();
    const vehicle = await addTestVehicle(t);
    await requestListingCreate(t.cloud, t.admin, { accountId, vehicleId: vehicle.vehicle_id });
    await activateEnrollment(t.cloud, device, id);
    expect(await claimJob(t.cloud, device)).toBeNull();

    expect(await recordEnrollmentCheck(t.cloud, device, id, { trigger: 'finish', sessionState: 'LOGGED_OUT' })).toMatchObject({
      state: 'ACTIVE',
      ended: false,
      reason: 'LOGGED_OUT',
    });
    expect(await recordEnrollmentCheck(t.cloud, device, id, { trigger: 'finish', sessionState: 'WRONG_ACCOUNT' })).toMatchObject({
      state: 'ACTIVE',
      ended: false,
      reason: 'WRONG_ACCOUNT',
    });
    expect((await accountRow(t, accountId)).status).toBe('ENROLLING');

    const done = await recordEnrollmentCheck(t.cloud, device, id, { trigger: 'finish', sessionState: 'LOGGED_IN' });
    expect(done).toEqual({ enrollment_id: id, account_id: accountId, state: 'COMPLETED', reason: null, ended: true });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'READY', status_reason: null });
    expect(await sessionRow(t, id)).toMatchObject({ state: 'COMPLETED', end_reason: null });
    expect((await sessionRow(t, id))['ended_at']).not.toBeNull();
    expect(await claimJob(t.cloud, device)).not.toBeNull();
    // A late duplicate report changes nothing.
    expect(await recordEnrollmentCheck(t.cloud, device, id, { trigger: 'timeout', sessionState: 'LOGGED_OUT' })).toMatchObject({
      state: 'COMPLETED',
      ended: true,
    });
  });

  it('ends a timed-out session as EXPIRED and leaves the account needing the salesperson, with the check\'s answer', async () => {
    const { device, accountId, id } = await requested();
    await activateEnrollment(t.cloud, device, id);
    expect(await recordEnrollmentCheck(t.cloud, device, id, { trigger: 'timeout', sessionState: 'CHALLENGED' })).toMatchObject({
      state: 'EXPIRED',
      reason: 'CHALLENGED',
      ended: true,
    });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'CHALLENGED' });
    expect(await sessionRow(t, id)).toMatchObject({ state: 'EXPIRED', end_reason: 'CHALLENGED' });
  });

  it('treats a check that could not run as not signed in', async () => {
    const { device, id } = await requested();
    await activateEnrollment(t.cloud, device, id);
    expect(await recordEnrollmentCheck(t.cloud, device, id, { trigger: 'finish', sessionState: null })).toMatchObject({
      state: 'ACTIVE',
      reason: 'CHECK_FAILED',
      ended: false,
    });
  });

  it('records a worker failure, and a cancel during a live session, as a sign-in that did not finish', async () => {
    const a = await requested();
    await activateEnrollment(t.cloud, a.device, a.id);
    expect(await failEnrollment(t.cloud, a.device, a.id, 'DEVICE_DISCONNECTED')).toMatchObject({ state: 'FAILED', reason: 'DEVICE_DISCONNECTED' });
    expect(await accountRow(t, a.accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
    expect(await sessionRow(t, a.id)).toMatchObject({ state: 'FAILED', end_reason: 'DEVICE_DISCONNECTED' });
    expect(await failEnrollment(t.cloud, a.device, a.id, 'BROWSER_ERROR')).toMatchObject({ state: 'FAILED', reason: 'DEVICE_DISCONNECTED' }); // the first ending wins

    const b = await requested();
    await activateEnrollment(t.cloud, b.device, b.id);
    expect(await cancelEnrollment(t.cloud, t.admin, b.id)).toMatchObject({ state: 'CANCELLED' });
    expect(await accountRow(t, b.accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
  });

  it('expires a live session after the maximum length, as a backstop for a worker that vanished', async () => {
    const { device, accountId, id } = await requested();
    const live = await activateEnrollment(t.cloud, device, id);
    const lengthSeconds = (new Date(live['expires_at']).getTime() - new Date(live['started_at']).getTime()) / 1000;
    expect(lengthSeconds).toBe(ENROLLMENT_LIMITS.maxSeconds + ENROLLMENT_LIMITS.graceSeconds);
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [id]);
    expect(await expireEnrollments(t.cloud)).toContainEqual({ enrollment_id: id, account_id: accountId, state: 'EXPIRED', reason: 'MAX_DURATION' });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
  });

  it('gives a revoked dealership computer nothing: the revoke ends its live session', async () => {
    const { device, accountId, id } = await requested();
    await activateEnrollment(t.cloud, device, id);
    await revokeDevice(t.cloud, t.admin, device.deviceId);
    // A lost or stolen box cannot make the account READY, even over a stream it opened before it was revoked.
    await expect(recordEnrollmentCheck(t.cloud, device, id, { trigger: 'finish', sessionState: 'LOGGED_IN' })).rejects.toMatchObject({ status: 404 });
    expect(await sessionRow(t, id)).toMatchObject({ state: 'FAILED', end_reason: 'DEVICE_REVOKED' });
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('ends sessions that were live when the cloud stopped, and leaves waiting requests alone', async () => {
    const live = await requested();
    await activateEnrollment(t.cloud, live.device, live.id);
    const waiting = await requested();
    expect(await failInterruptedEnrollments(t.cloud)).toContainEqual({
      enrollment_id: live.id,
      account_id: live.accountId,
      state: 'FAILED',
      reason: 'CLOUD_RESTARTED',
    });
    expect((await sessionRow(t, waiting.id)).state).toBe('REQUESTED');
    expect(await accountRow(t, live.accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
  });

  it('refuses checks for a session that is not live yet', async () => {
    const { device, id } = await requested();
    await expect(recordEnrollmentCheck(t.cloud, device, id, { trigger: 'finish', sessionState: 'LOGGED_IN' })).rejects.toMatchObject({
      code: 'ENROLLMENT_NOT_ACTIVE',
    });
  });
});

describe('enrollment relay', () => {
  let t: TestCloud;
  let server: CloudServer;
  let staff: DashboardSession;

  beforeAll(async () => {
    t = await openTestCloud();
    // A sweep every 200 ms and a ping every 300 ms, so revocation, sign-out and silent peers show up within a second.
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 200, enrollmentPingMs: 300, logger: silentLogger });
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });

  afterAll(async () => {
    await server.close();
    await t.close();
  });

  async function requested() {
    const { device, keys, accountId } = await signedOutAccount(t);
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    return {
      accountId,
      principal: device,
      id: enrollment.enrollment_id as string,
      token: await deviceToken(t.cloud, device.deviceId, keys.privateKeyPem),
    };
  }

  // Tickets are bound to the staff user (t.admin); any dashboard session of that user may use them.
  const ticketFor = async (id: string) => (await issueViewerTicket(t.cloud, t.admin, id)).ticket;

  /** A stand-in worker that is connected and ready, and a viewer watching it. */
  async function live(viewerSession: DashboardSession = staff, deviceOptions: ClientOptions = {}) {
    const r = await requested();
    const device = await openDevice(server.url, r.id, r.token, deviceOptions);
    device.send({ type: 'ready' });
    await device.waitFor((m) => m.type === 'viewer');
    const viewer = await openViewer(server.url, r.id, viewerSession, await ticketFor(r.id));
    await device.waitFor((m) => m.type === 'viewer' && m.connected === true);
    return { ...r, device, viewer };
  }

  it('reads the dashboard cookie the way plan C issues it (the contract this plan relies on)', async () => {
    const found = await staffSessionFromRequest(t.cloud, requestWithCookie(staff.cookie));
    expect(found?.staff.userId).toBe(t.admin.userId);
    expect(found?.sessionToken).toBe(staff.sessionToken);
  });

  it('refuses workers without a token or protocol header, and viewers without a session, from another site, or with a used ticket', async () => {
    const { id, token } = await requested();
    const devicePath = wsUrl(server.url, `/v1/device/enrollments/${id}/stream`);
    expect(await handshakeStatus(devicePath, { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } })).toBe(401);
    expect(await handshakeStatus(devicePath, { headers: { authorization: `Bearer ${token}` } })).toBe(426);

    const viewerPath = wsUrl(server.url, `/admin/enrollments/${id}/view?ticket=${encodeURIComponent(await ticketFor(id))}`);
    expect(await handshakeStatus(viewerPath)).toBe(401); // no session cookie
    expect(await handshakeStatus(viewerPath, { headers: { cookie: staff.cookie }, origin: 'http://evil.example' })).toBe(403);
    expect(await handshakeStatus(viewerPath, { headers: { cookie: staff.cookie } })).toBe(101); // uses the ticket up
    expect(await handshakeStatus(viewerPath, { headers: { cookie: staff.cookie } })).toBe(401); // single use
    expect(await handshakeStatus(wsUrl(server.url, '/somewhere/else'))).toBe(404);
  });

  it('passes pictures to the viewer and checked input to the worker, then completes on LOGGED_IN without storing either', async () => {
    const { accountId, device, viewer } = await live();
    expect(viewer.messages).toContainEqual({ type: 'status', code: 'BROWSER_READY' });

    const first = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const second = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
    device.sendFrame(first);
    device.sendFrame(Buffer.from('not a picture'));
    device.sendFrame(second);
    await viewer.waitForFrames(2);
    expect(viewer.frames).toEqual([first, second]);

    viewer.send({ type: 'mouse', action: 'down', x: 2, y: 0.5, button: 'left' }); // off the picture: dropped
    viewer.send({ type: 'text', text: 'typed-secret-7', extra: true }); // unknown field: dropped
    viewer.send({ type: 'text', text: 'typed-secret-7' });
    expect(await device.waitFor((m) => m.type === 'text')).toEqual({ type: 'text', text: 'typed-secret-7' });
    expect(device.messages.filter((m) => m.type === 'mouse')).toEqual([]);

    device.send({ type: 'page', loads: 2, blocked: 1 });
    expect(await viewer.waitFor((m) => m.type === 'page')).toEqual({ type: 'page', loads: 2, blocked: 1 });

    viewer.send({ type: 'finish' });
    await device.waitFor((m) => m.type === 'finish');
    device.send({ type: 'check', trigger: 'finish', session_state: 'LOGGED_OUT' });
    expect(await viewer.waitFor((m) => m.type === 'status' && m.code === 'NOT_SIGNED_IN_YET')).toMatchObject({ session_state: 'LOGGED_OUT' });
    device.send({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' });
    expect(await viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    expect(await device.waitFor((m) => m.type === 'end')).toEqual({ type: 'end', state: 'COMPLETED', reason: null });
    expect(await viewer.closed).toBe(1000);
    expect(await device.closed).toBe(1000);
    expect((await accountRow(t, accountId)).status).toBe('READY');

    const tables = await t.cloud.db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    for (const { table_name } of tables) {
      expect(JSON.stringify(await t.cloud.db.query(`SELECT * FROM ${table_name}`)), table_name).not.toContain('typed-secret-7');
    }
  });

  it('relays a hidden screen (#493): no picture passes while hidden, a new viewer is told, and only a LOGGED_IN check completes', async () => {
    const { accountId, id, device, viewer } = await live();
    const shot = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 7, 8, 9]);
    device.send({ type: 'screen', shown: false });
    expect(await viewer.waitFor((m) => m.type === 'screen')).toEqual({ type: 'screen', shown: false });
    device.sendFrame(shot); // a worker that sends one anyway: the cloud drops it too
    device.send({ type: 'page', loads: 3, blocked: 0 }); // arrives after the picture
    await viewer.waitFor((m) => m.type === 'page');
    expect(viewer.frames).toEqual([]);
    expect((await accountRow(t, accountId)).status).toBe('ENROLLING'); // a hidden screen completes nothing

    // A viewer who arrives now (a reload, or the link page) is told at once.
    const again = await openViewer(server.url, id, staff, await ticketFor(id));
    expect(await again.waitFor((m) => m.type === 'screen')).toEqual({ type: 'screen', shown: false });
    // "I'm signed in" on the hidden screen goes to the worker; a check that finds no sign-in keeps the session open.
    again.send({ type: 'finish' });
    await device.waitFor((m) => m.type === 'finish');
    device.send({ type: 'check', trigger: 'finish', session_state: 'WRONG_ACCOUNT' });
    expect(await again.waitFor((m) => m.type === 'status' && m.code === 'NOT_SIGNED_IN_YET')).toMatchObject({ session_state: 'WRONG_ACCOUNT' });
    expect((await accountRow(t, accountId)).status).toBe('ENROLLING');
    // The worker shows the screen again: pictures pass again.
    device.send({ type: 'screen', shown: true });
    expect(await again.waitFor((m) => m.type === 'screen' && m.shown === true)).toEqual({ type: 'screen', shown: true });
    device.sendFrame(shot);
    await again.waitForFrames(1);
    expect(again.frames).toEqual([shot]);
    // Only the check's LOGGED_IN completes the sign-in.
    device.send({ type: 'screen', shown: false });
    await again.waitFor((m) => m.type === 'screen' && m.shown === false);
    device.send({ type: 'check', trigger: 'finish', session_state: 'LOGGED_IN' });
    expect(await again.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'COMPLETED', reason: null });
    expect((await accountRow(t, accountId)).status).toBe('READY');
  });

  it('drops input beyond the rate limit and tells the viewer to slow down', async () => {
    const { device, viewer } = await live();
    for (let i = 0; i < 200; i++) viewer.type('a');
    viewer.send({ type: 'finish' }); // its own limit, and this first press passes; it arrives after every forwarded letter
    await device.waitFor((m) => m.type === 'finish');
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'SLOW_DOWN');
    const forwarded = device.messages.filter((m) => m.type === 'text').length;
    expect(forwarded).toBeGreaterThanOrEqual(ENROLLMENT_INPUT_RATE.burst);
    expect(forwarded).toBeLessThan(200);
  });

  it('lets the viewer cancel, which ends the session on both sides', async () => {
    const { accountId, device, viewer } = await live();
    viewer.send({ type: 'cancel' });
    expect(await viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'CANCELLED', reason: null });
    expect(await device.waitFor((m) => m.type === 'end')).toMatchObject({ state: 'CANCELLED' });
    expect(device.messages.filter((m) => m.type === 'cancel')).toEqual([]); // handled in the cloud, never forwarded
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
  });

  it('lets "I\'m signed in" through once, then at most once every 2 seconds', async () => {
    const { device, viewer } = await live();
    for (let i = 0; i < 50; i++) viewer.send({ type: 'finish' });
    viewer.type('after-the-presses'); // arrives after every forwarded press
    await device.waitFor((m) => m.type === 'text' && m.text === 'after-the-presses');
    const forwarded = device.messages.filter((m) => m.type === 'finish').length;
    expect(forwarded).toBeGreaterThanOrEqual(1);
    expect(forwarded).toBeLessThanOrEqual(2); // 2 only if the 50 presses took more than 2 s to arrive
    await viewer.waitFor((m) => m.type === 'status' && m.code === 'SLOW_DOWN');
  });

  it('fails the session and tells the viewer when the worker connection drops', async () => {
    const { accountId, device, viewer } = await live();
    device.socket.terminate();
    expect(await viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'FAILED', reason: 'DEVICE_DISCONNECTED' });
    expect((await accountRow(t, accountId)).status_reason).toBe('ENROLLMENT_NOT_FINISHED');
  });

  it('cuts off a worker connection that stops answering pings', async () => {
    const r = await requested();
    const viewer = await openViewer(server.url, r.id, staff, await ticketFor(r.id)); // first, so setup time cannot race the pings
    const silent = await openDevice(server.url, r.id, r.token, { autoPong: false });
    silent.send({ type: 'ready' });
    expect(await viewer.waitFor((m) => m.type === 'ended', 10_000)).toEqual({ type: 'ended', state: 'FAILED', reason: 'DEVICE_DISCONNECTED' });
    expect(await sessionRow(t, r.id)).toMatchObject({ state: 'FAILED', end_reason: 'DEVICE_DISCONNECTED' });
  });

  it('ends a revoked computer\'s live session on both sockets in the next sweep, and its account does not become READY', async () => {
    const { accountId, principal, device, viewer } = await live();
    await revokeDevice(t.cloud, t.admin, principal.deviceId);
    expect(await viewer.waitFor((m) => m.type === 'ended', 5_000)).toEqual({ type: 'ended', state: 'FAILED', reason: 'DEVICE_REVOKED' });
    expect(await device.waitFor((m) => m.type === 'end', 5_000)).toMatchObject({ state: 'FAILED', reason: 'DEVICE_REVOKED' });
    expect(await device.closed).toBe(1000);
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'DEVICE_REVOKED' });
  });

  it('cuts off a viewer whose dashboard session ended, and keeps the sign-in open for a new viewer', async () => {
    const own = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
    const { id, device, viewer } = await live(own);
    const mark = device.messages.length;
    await t.cloud.db.query('DELETE FROM staff_tokens WHERE token_hash = $1', [sha256Hex(own.sessionToken)]); // what plan C's sign-out does
    expect(await viewer.closed).toBe(4003);
    expect(await device.waitFor((m) => m.type === 'viewer' && m.connected === false, 5_000, mark)).toEqual({ type: 'viewer', connected: false });
    expect((await sessionRow(t, id)).state).toBe('ACTIVE');
    const next = await openViewer(server.url, id, staff, await ticketFor(id));
    expect(await next.waitFor((m) => m.type === 'status')).toEqual({ type: 'status', code: 'BROWSER_READY' });
    await next.close();
  });

  it('refuses a second worker stream for a live session, and a newer viewer replaces the older one', async () => {
    const { id, token, viewer } = await live();
    const devicePath = wsUrl(server.url, `/v1/device/enrollments/${id}/stream`);
    expect(await handshakeStatus(devicePath, { headers: { authorization: `Bearer ${token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } })).toBe(409);
    const newer = await openViewer(server.url, id, staff, await ticketFor(id));
    expect(await viewer.closed).toBe(4001);
    expect(await newer.waitFor((m) => m.type === 'status')).toEqual({ type: 'status', code: 'BROWSER_READY' });
    await newer.close();
  });

  it('ends a session on both sockets when the expiry sweep finds it past its hard end', async () => {
    const { id, device, viewer } = await live();
    await t.cloud.db.query("UPDATE enrollment_sessions SET expires_at = now() - interval '1 second' WHERE enrollment_id = $1", [id]);
    expect(await viewer.waitFor((m) => m.type === 'ended', 5_000)).toEqual({ type: 'ended', state: 'EXPIRED', reason: 'MAX_DURATION' });
    expect(await device.waitFor((m) => m.type === 'end', 5_000)).toMatchObject({ state: 'EXPIRED' });
  });
});

describe('enrollment relay after a cloud restart', () => {
  it('ends sign-ins that were live when the cloud stopped, before it serves anything', async () => {
    const t = await openTestCloud();
    try {
      const { device, accountId } = await signedOutAccount(t);
      const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
      await activateEnrollment(t.cloud, device, enrollment.enrollment_id); // live, as if a previous cloud process held it
      const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
      await server.close();
      expect(await sessionRow(t, enrollment.enrollment_id)).toMatchObject({ state: 'FAILED', end_reason: 'CLOUD_RESTARTED' });
      expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'ENROLLMENT_NOT_FINISHED' });
    } finally {
      await t.close();
    }
  });
});

describe('dashboard sign-in page', () => {
  let t: TestCloud;
  let server: CloudServer;
  let staff: DashboardSession;

  beforeAll(async () => {
    t = await openTestCloud();
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    staff = await dashboardSession(t.cloud, 'ops@dreidas.test', 'admin-pass-1');
  });

  afterAll(async () => {
    await server.close();
    await t.close();
  });

  const get = (p: string, cookie = staff.cookie) => fetch(server.url + p, { headers: { cookie }, redirect: 'manual' });
  const post = (p: string, fields: Record<string, string>, cookie = staff.cookie) =>
    fetch(server.url + p, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });

  const signedOutAccountId = async (): Promise<string> => (await signedOutAccount(t)).accountId;

  it('shows a plain-words start page with a Start button protected by the CSRF value', async () => {
    const accountId = await signedOutAccountId();
    const res = await get(`/admin/accounts/${accountId}/enroll`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="enroll-start"');
    expect(html).toContain('Meta Lister never saves them');
    expect(html).toContain('Needs the salesperson</span> (Signed out. The salesperson needs to sign in again.)'); // the account's reason, in plan C's words
    expect(html).toContain(`name="csrf" value="${staff.csrf}"`);
    expect(html).not.toContain('enroll-screen');
  });

  it('refuses a start without the right CSRF value, starts with it, and then shows the live screen with its own script policy', async () => {
    const accountId = await signedOutAccountId();
    expect((await post(`/admin/accounts/${accountId}/enroll`, { csrf: 'not-the-value' })).status).toBe(403);
    expect((await accountRow(t, accountId)).status).toBe('NEEDS_ATTENTION');
    const started = await post(`/admin/accounts/${accountId}/enroll`, { csrf: staff.csrf });
    expect(started.status).toBe(303);
    expect(started.headers.get('location')).toBe(`/admin/accounts/${accountId}/enroll`);
    expect((await accountRow(t, accountId)).status).toBe('ENROLLING');

    const res = await get(`/admin/accounts/${accountId}/enroll`);
    const policy = res.headers.get('content-security-policy') ?? '';
    expect(policy).toContain("script-src 'self'");
    expect(policy).toContain(`connect-src 'self' ws://${new URL(server.url).host}`);
    expect(policy).toContain("frame-ancestors 'none'");
    const html = await res.text();
    expect(html).toMatch(/data-enrollment-id="enr_[a-z0-9]+"/);
    expect(html).toContain('enroll-screen');
    // #493: the cover that takes the picture's place while the worker hides the screen, hidden until then.
    expect(html).toContain(`<p id="enroll-cover" class="callout" data-testid="enroll-cover" hidden>${esc(SIGNED_IN_SCREEN)}</p>`);
    expect(html).toContain("I'm signed in");
    expect(html).toContain('/admin/assets/enrollment-viewer.js');
    expect(html).toContain('Started by ops@dreidas.test.');
  });

  it('issues a viewer ticket only with the session cookie and the CSRF value', async () => {
    const accountId = await signedOutAccountId();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    const path = `/admin/enrollments/${enrollment.enrollment_id}/ticket`;
    expect((await post(path, { csrf: staff.csrf }, '')).status).toBe(401);
    expect((await post(path, { csrf: 'wrong' })).status).toBe(403);
    const ok = await post(path, { csrf: staff.csrf });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const body = (await ok.json()) as { ticket: string; expires_at: string };
    expect(body.ticket.length).toBeGreaterThanOrEqual(32);
    expect((await redeemViewerTicket(t.cloud, t.admin, enrollment.enrollment_id, body.ticket)).enrollment_id).toBe(enrollment.enrollment_id);
  });

  it('cancels from the page, closes an open viewer, and gives the account back its earlier status', async () => {
    const accountId = await signedOutAccountId();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    const viewer = await openViewer(server.url, enrollment.enrollment_id, staff, (await issueViewerTicket(t.cloud, t.admin, enrollment.enrollment_id)).ticket);
    const res = await post(`/admin/enrollments/${enrollment.enrollment_id}/cancel`, { csrf: staff.csrf });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/admin/accounts/${accountId}/enroll`);
    expect(await viewer.waitFor((m) => m.type === 'ended')).toEqual({ type: 'ended', state: 'CANCELLED', reason: null });
    expect((await sessionRow(t, enrollment.enrollment_id)).state).toBe('CANCELLED');
    expect(await accountRow(t, accountId)).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'LOGGED_OUT' });
    expect(await (await get(`/admin/accounts/${accountId}/enroll`)).text()).toContain('The last sign-in was cancelled');
  });

  it('explains refusals in plain words instead of error codes', async () => {
    // Signed in and working: no Start button, and a form that was open before gets the same plain answer.
    const { device } = await pairTestDevice(t);
    const working = await addTestAccount(t, device);
    const page = await (await get(`/admin/accounts/${working.account_id}/enroll`)).text();
    expect(page).toContain('already signed in and working');
    expect(page).not.toContain('data-testid="enroll-start"');
    const refused = await post(`/admin/accounts/${working.account_id}/enroll`, { csrf: staff.csrf });
    expect(refused.status).toBe(303);
    expect(refused.headers.get('location')).toBe(`/admin/accounts/${working.account_id}/enroll?notice=ACCOUNT_ALREADY_SIGNED_IN`);
    expect(await (await get(refused.headers.get('location')!)).text()).not.toContain('ACCOUNT_ALREADY_SIGNED_IN');

    // A job still held for the account (simulated: the account is paused right after the claim).
    const vehicle = await addTestVehicle(t);
    await requestListingCreate(t.cloud, t.admin, { accountId: working.account_id, vehicleId: vehicle.vehicle_id });
    expect(await claimJob(t.cloud, device)).not.toBeNull();
    await pauseAccount(t.cloud.db, working.account_id, 'LOGGED_OUT');
    const busy = await post(`/admin/accounts/${working.account_id}/enroll`, { csrf: staff.csrf });
    expect(busy.status).toBe(303);
    expect(busy.headers.get('location')).toBe(`/admin/accounts/${working.account_id}/enroll?notice=ACCOUNT_BUSY`);
    const html = await (await get(busy.headers.get('location')!)).text();
    expect(html).toContain('in the middle of a job');
    expect(html).not.toContain('ACCOUNT_BUSY');
  });

  it('offers no sign-in for a site that has no sign-in path', async () => {
    const { device } = await pairTestDevice(t);
    const live = await createAccount(t.cloud, t.admin, {
      deviceId: device.deviceId,
      displayName: 'Live Site',
      platform: 'facebook_marketplace',
      externalHandle: 'someone',
    });
    const page = await (await get(`/admin/accounts/${live.account_id}/enroll`)).text();
    expect(page).toContain('not available for this site yet');
    expect(page).not.toContain('data-testid="enroll-start"');
    const res = await post(`/admin/accounts/${live.account_id}/enroll`, { csrf: staff.csrf });
    expect(res.headers.get('location')).toBe(`/admin/accounts/${live.account_id}/enroll?notice=EXTERNAL_GATE_NOT_PASSED`);
    expect(await t.cloud.db.query('SELECT 1 FROM enrollment_sessions WHERE account_id = $1', [live.account_id])).toEqual([]);
  });

  it('shows who started the sign-in and who opened the live screen', async () => {
    const accountId = await signedOutAccountId();
    const { enrollment } = await startEnrollment(t.cloud, t.admin, accountId);
    const before = await (await get(`/admin/accounts/${accountId}/enroll`)).text();
    expect(before).toContain('Started by ops@dreidas.test. Nobody has opened the live screen yet.');
    const viewer = await openViewer(server.url, enrollment.enrollment_id, staff, (await issueViewerTicket(t.cloud, t.admin, enrollment.enrollment_id)).ticket);
    const after = await (await get(`/admin/accounts/${accountId}/enroll`)).text();
    expect(after).toContain('Live screen opened by: ops@dreidas.test (Dreidas admin).');
    await viewer.close();
  });

  it('hides other tenants\' accounts, sends signed-out visitors to sign in, and ignores unknown notices', async () => {
    const accountId = await signedOutAccountId();
    const outsider = await otherTenantStaff(t);
    const outsiderSession = await dashboardSession(t.cloud, outsider.email, outsider.password);
    expect((await get(`/admin/accounts/${accountId}/enroll`, outsiderSession.cookie)).status).toBe(404);
    expect((await post(`/admin/accounts/${accountId}/enroll`, { csrf: outsiderSession.csrf }, outsiderSession.cookie)).status).toBe(404);
    const signedOut = await get(`/admin/accounts/${accountId}/enroll`, '');
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get('location')).toBe(`/admin/login?next=${encodeURIComponent(`/admin/accounts/${accountId}/enroll`)}`);
    expect(await (await get(`/admin/accounts/${accountId}/enroll?notice=toString`)).text()).not.toContain('enroll-notice');
  });

  it('serves the viewer script, and it is valid JavaScript', async () => {
    const res = await get('/admin/assets/enrollment-viewer.js', '');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    const js = await res.text();
    expect(js).toContain('new WebSocket(');
    expect(() => new Function(js)).not.toThrow();
  });

  it("gives plan C's Accounts page plain words for a sign-in in progress and one that did not finish", async () => {
    expect(lookupWord(ACCOUNT_STATUS_WORDS, 'ENROLLING')).toBe('Signing in now');
    expect(lookupWord(STATUS_REASON_WORDS, 'ENROLLMENT_NOT_FINISHED')).toContain('did not finish');
    const accountId = await signedOutAccountId();
    await startEnrollment(t.cloud, t.admin, accountId);
    const html = await (await get('/admin/accounts')).text();
    expect(html).toContain('Signing in now');
    expect(html).not.toContain('>ENROLLING<');
  });
});
