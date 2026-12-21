import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { ingestInbox, previewReply, requestReplySend } from '../src/cloud/services/inbox.js';
import {
  beginSend,
  claimJob,
  completeJob,
  inboxSchedulerPrincipal,
  listingPlannerPrincipal,
  previewListingWork,
  requestInboxSync,
  requestListingCreate,
  requestListingRetire,
  requestListingUpdate,
  requestReconcile,
  systemRequestListingCreate,
  systemRequestListingRetire,
  systemRequestListingUpdate,
  systemRequestScheduledInboxSync,
} from '../src/cloud/services/jobs.js';
import { approvePilotWork, parsePilotAutoAssignSetting, retiredPilotSettingsProblem, type PilotPreview } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle } from '../src/cloud/services/pilot-policy.js';
import { createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { updateVehicle } from '../src/cloud/services/vehicles.js';
import { newId } from '../src/shared/ids.js';
import { sha256Hex } from '../src/shared/crypto.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { setFacebookPostingList } from './helpers/facebook-posting.js';

/*
 * The Facebook pilot gate (task pil-3). SIMULATED: every Facebook account here is a row in the test database; nothing
 * talks to Facebook, the G10 or cloudhost. Results are testmarket only.
 */

let t: TestCloud;
let tenantAdmin: StaffPrincipal;
let operator: StaffPrincipal;
let counter = 0;

beforeAll(async () => {
  t = await openTestCloud();
  tenantAdmin = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'owner@pilot.test', role: 'tenant_admin', password: 'owner-pass-1' }),
  );
  operator = principalForUser(
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'op@pilot.test', role: 'operator', password: 'op-pass-1' }),
  );
});

afterAll(async () => {
  await t.close();
});

afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
});

const REPLY_TEXT = 'Hi Pat, yes it is still available. SECRET-REPLY-TEXT-41';

/** A Facebook account on its own box: READY unless asked otherwise (META_LISTER_FACEBOOK_SIGN_IN is off here). */
async function addFacebookAccount(opts: { ready?: boolean } = {}): Promise<{ device: DevicePrincipal; account: Row }> {
  const { device } = await pairTestDevice(t);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Pilot Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `pilot.seller.${++counter}`,
  });
  const account = opts.ready === false ? created : await setAccountReady(t.cloud, t.admin, created.account_id);
  return { device, account };
}

/** D47: the account's Facebook posting switch on, every other account's off (what the single setting used to name). */
const pilot = (account: Row) => setFacebookPostingList(t.cloud, [account['account_id']]);

/** D47: a Facebook CREATE_LISTING always needs the vehicle assigned to that account (as the pil-4a list required). */
const assign = (account: Row, vehicle: Row) =>
  assignPilotVehicle(t.cloud, tenantAdmin, { accountId: account['account_id'], vehicleId: vehicle['vehicle_id'] });

/** A LIVE listing written straight into the table, for the paths that need one before any create was allowed. */
async function insertLiveListing(account: Row, vehicle: Row): Promise<Row> {
  return (await t.cloud.db.one(
    `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id, verified_vehicle_version)
     VALUES ($1, $2, $3, $4, $5, 'LIVE', $6, $7) RETURNING *`,
    [newId('lst'), account['tenant_id'], account['dealership_id'], account['account_id'], vehicle['vehicle_id'], `fb_${++counter}`, vehicle['version']],
  ))!;
}

/** A buyer thread on the account, so there is a lead to answer. */
async function addLead(device: DevicePrincipal, account: Row, externalListingId: string | null = null): Promise<{ lead: Row; reply_jobs: string[] }> {
  const thread = `th_${++counter}`;
  const ingested = await ingestInbox(t.cloud, device, {
    account_id: account['account_id'],
    threads: [
      {
        external_thread_id: thread,
        external_listing_id: externalListingId,
        buyer_handle: 'Pat Buyer',
        messages: [{ external_message_id: `m_${counter}`, direction: 'IN', body: 'Is this still available?' }],
      },
    ],
  });
  const lead = (await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1 AND external_thread_id = $2', [account['account_id'], thread]))!;
  return { lead, reply_jobs: ingested.reply_jobs };
}

const jobsOf = async (accountId: string) =>
  (await t.cloud.db.query('SELECT * FROM jobs WHERE account_id = $1 ORDER BY created_at, job_id', [accountId])) as Row[];
const operationsOf = async (accountId: string) =>
  Number((await t.cloud.db.one('SELECT count(*)::int AS n FROM business_operations WHERE account_id = $1', [accountId]))!['n']);
const approvalRow = (approvalId: string) => t.cloud.db.one('SELECT * FROM pilot_approvals WHERE approval_id = $1', [approvalId]);

const approve = (account: Row, kind: string, payloadSha256: string, minutes?: number) =>
  approvePilotWork(t.cloud, tenantAdmin, { accountId: account['account_id'], kind, payloadSha256, ...(minutes ? { minutes } : {}) });

/** The same canonical payload with one byte changed, hashed: what an approval of a slightly different payload holds. */
function offByOneByte(preview: PilotPreview): string {
  const i = preview.canonical_payload.indexOf('"account"') + 2;
  const c = preview.canonical_payload;
  return sha256Hex(c.slice(0, i) + String.fromCharCode(c.charCodeAt(i) + 1) + c.slice(i + 1));
}

const refused = (code: string) => expect.objectContaining({ status: 409, code });

async function claimAndVerifyCreate(device: DevicePrincipal, jobId: string) {
  const envelope = await claimJob(t.cloud, device);
  expect(envelope?.job_id).toBe(jobId);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, jobId, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: `fb_${++counter}`, external_url: `https://www.facebook.com/marketplace/item/${counter}` },
  });
}

describe('the setting', () => {
  it('D47: either retired pilot list setting is a problem that names the setting and never the value; absent or empty is none', () => {
    expect(retiredPilotSettingsProblem({})).toBeNull();
    expect(retiredPilotSettingsProblem({ META_LISTER_PILOT_FACEBOOK_ACCOUNT: '  ', META_LISTER_PILOT_FACEBOOK_ACCOUNTS: '' })).toBeNull();
    const line = 'Facebook posting is now switched on per account in the dashboard (D47); remove the setting from cloud.env';
    const one = retiredPilotSettingsProblem({ META_LISTER_PILOT_FACEBOOK_ACCOUNT: 'acc_SECRET-VALUE' });
    expect(one).toBe(`META_LISTER_PILOT_FACEBOOK_ACCOUNT: ${line}`);
    const ids = [newId('acc'), newId('acc'), newId('acc'), newId('acc'), newId('acc')];
    const many = retiredPilotSettingsProblem({ META_LISTER_PILOT_FACEBOOK_ACCOUNTS: ids.join(',') });
    expect(many).toBe(`META_LISTER_PILOT_FACEBOOK_ACCOUNTS: ${line}`);
    const both = retiredPilotSettingsProblem({ META_LISTER_PILOT_FACEBOOK_ACCOUNT: ids[0], META_LISTER_PILOT_FACEBOOK_ACCOUNTS: ids.join(',') });
    expect(both).toBe(`META_LISTER_PILOT_FACEBOOK_ACCOUNT and META_LISTER_PILOT_FACEBOOK_ACCOUNTS: ${line}`);
    for (const problem of [one, many, both]) {
      expect(problem).not.toContain('SECRET');
      for (const id of ids) expect(problem).not.toContain(id);
    }
  });

  it('D47: main.ts refuses to start (exit 2) while META_LISTER_PILOT_FACEBOOK_ACCOUNT is set, naming the setting and never the value', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pilot-main-'));
    const run = runEntry(
      'src/cloud/main.ts',
      cleanEnv({ CLOUD_DATA_DIR: path.join(dir, 'data'), CLOUD_PORT: '0', META_LISTER_PILOT_FACEBOOK_ACCOUNT: 'acc_NOT-AN-ID-SECRET-77' }),
    );
    const err = (await run.then(() => null, (e: unknown) => e)) as { code: number; stderr: string; stdout: string } | null;
    expect(err).not.toBeNull();
    expect(err!.code).toBe(2);
    expect(err!.stderr).toContain(
      'Not starting: META_LISTER_PILOT_FACEBOOK_ACCOUNT: Facebook posting is now switched on per account in the dashboard (D47); remove the setting from cloud.env.',
    );
    expect(`${err!.stderr}${err!.stdout}`).not.toContain('NOT-AN-ID-SECRET-77');
  }, 60_000);

  it('pil-4f: reads META_LISTER_PILOT_AUTO_ASSIGN as off unless it is exactly enabled, a bad value as a problem without the value', () => {
    expect(parsePilotAutoAssignSetting(undefined)).toEqual({ enabled: false });
    expect(parsePilotAutoAssignSetting('')).toEqual({ enabled: false });
    expect(parsePilotAutoAssignSetting(' disabled ')).toEqual({ enabled: false });
    expect(parsePilotAutoAssignSetting('enabled')).toEqual({ enabled: true });
    expect(parsePilotAutoAssignSetting('yes-SECRET')).toEqual({ problem: 'META_LISTER_PILOT_AUTO_ASSIGN must be enabled or disabled' });
  });

  it('pil-4f: main.ts refuses a bad META_LISTER_PILOT_AUTO_ASSIGN at start (exit 2) without showing the value', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pilot-auto-main-'));
    const err = (await runEntry(
      'src/cloud/main.ts',
      cleanEnv({ CLOUD_DATA_DIR: path.join(dir, 'data'), CLOUD_PORT: '0', META_LISTER_PILOT_AUTO_ASSIGN: 'always-SECRET-41' }),
    ).then(() => null, (e: unknown) => e)) as { code: number; stderr: string; stdout: string } | null;
    expect(err).not.toBeNull();
    expect(err!.code).toBe(2);
    expect(err!.stderr).toMatch(/Not starting: META_LISTER_PILOT_AUTO_ASSIGN must be enabled or disabled/);
    expect(`${err!.stderr}${err!.stdout}`).not.toContain('SECRET-41');
  }, 60_000);
});

describe('with the setting absent', () => {
  it('refuses staff and the system principal every kind of work for a READY Facebook account', async () => {
    const { device, account } = await addFacebookAccount();
    const vehicle = await addTestVehicle(t);
    const listing = await insertLiveListing(account, vehicle);
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { priceCents: 2_199_500 });
    const { lead } = await addLead(device, account);
    const id = account['account_id'];

    // staff
    await expect(requestListingCreate(t.cloud, t.admin, { accountId: id, vehicleId: vehicle.vehicle_id })).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    await expect(requestListingUpdate(t.cloud, t.admin, listing['listing_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    await expect(requestListingRetire(t.cloud, t.admin, listing['listing_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    await expect(requestReplySend(t.cloud, t.admin, { leadId: lead['lead_id'], text: REPLY_TEXT })).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    await expect(requestInboxSync(t.cloud, t.admin, id)).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    // preview and approve too
    await expect(previewListingWork(t.cloud, tenantAdmin, { kind: 'RETIRE_LISTING', listingId: listing['listing_id'] })).rejects.toEqual(
      refused('PLATFORM_NOT_OPEN'),
    );
    await expect(approve(account, 'RETIRE_LISTING', 'a'.repeat(64))).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));

    // the system principal: listing planner and inbox scheduler
    const planner = listingPlannerPrincipal(t.tenantId, t.dealershipId);
    await t.cloud.db.tx(async (tx) => {
      await expect(systemRequestListingCreate(tx, planner, { accountId: id, vehicleId: vehicle.vehicle_id })).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    });
    await t.cloud.db.tx(async (tx) => {
      await expect(systemRequestListingUpdate(tx, planner, listing['listing_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    });
    await t.cloud.db.tx(async (tx) => {
      await expect(systemRequestListingRetire(tx, planner, listing['listing_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    });
    const scheduled = await t.cloud.db.tx((tx) =>
      systemRequestScheduledInboxSync(tx, inboxSchedulerPrincipal(t.tenantId, t.dealershipId), {
        accountId: id,
        notRequestedSince: new Date().toISOString(),
        onlineWithinSeconds: 3600,
      }),
    );
    expect(scheduled).toEqual({ skipped: 'NOT_READY', created: false });

    expect(await jobsOf(id)).toEqual([]);
    expect(await operationsOf(id)).toBe(0);
  });
});

describe('with the setting set', () => {
  it('refuses another Facebook account, and the pilot account while it is not READY', async () => {
    const { account: other } = await addFacebookAccount();
    const { account: notReady } = await addFacebookAccount({ ready: false });
    expect(notReady['status']).not.toBe('READY');
    const vehicle = await addTestVehicle(t);

    await pilot(notReady);
    await expect(requestListingCreate(t.cloud, t.admin, { accountId: other['account_id'], vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused('PLATFORM_NOT_OPEN'),
    );
    await expect(requestInboxSync(t.cloud, t.admin, other['account_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    await expect(requestListingCreate(t.cloud, t.admin, { accountId: notReady['account_id'], vehicleId: vehicle.vehicle_id })).rejects.toEqual(
      refused('PLATFORM_NOT_OPEN'),
    );
    await expect(requestInboxSync(t.cloud, t.admin, notReady['account_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    await expect(approve(notReady, 'CREATE_LISTING', 'a'.repeat(64))).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    expect(await jobsOf(other['account_id'])).toEqual([]);
    expect(await jobsOf(notReady['account_id'])).toEqual([]);
  });

  it('refuses the system principal, the planner, the scheduled inbox sync and auto-reply for the pilot account', async () => {
    const { device, account } = await addFacebookAccount();
    expect(account['auto_reply']).toBe(true);
    const vehicle = await addTestVehicle(t);
    const listing = await insertLiveListing(account, vehicle);
    await pilot(account);
    const id = account['account_id'];
    const planner = listingPlannerPrincipal(t.tenantId, t.dealershipId);

    const second = await addTestVehicle(t); // before the transaction: PGlite has one connection
    await t.cloud.db.tx(async (tx) => {
      await expect(systemRequestListingCreate(tx, planner, { accountId: id, vehicleId: second.vehicle_id })).rejects.toEqual(
        refused('PLATFORM_NOT_OPEN'),
      );
    });
    await t.cloud.db.tx(async (tx) => {
      await expect(systemRequestListingRetire(tx, planner, listing['listing_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
    });
    const scheduled = await t.cloud.db.tx((tx) =>
      systemRequestScheduledInboxSync(tx, inboxSchedulerPrincipal(t.tenantId, t.dealershipId), {
        accountId: id,
        notRequestedSince: new Date().toISOString(),
        onlineWithinSeconds: 3600,
      }),
    );
    expect(scheduled).toEqual({ skipped: 'NOT_READY', created: false });

    // A buyer writes about the pilot account's LIVE listing: the lead is NEW, and still no automatic reply.
    const { lead, reply_jobs } = await addLead(device, account, listing['external_listing_id']);
    expect(lead['status']).toBe('NEW');
    expect(reply_jobs).toEqual([]);
    expect(await jobsOf(id)).toEqual([]);
  });

  it('allows a staff inbox sync of the pilot account without an approval, and hands it out only while the setting holds', async () => {
    const { device, account } = await addFacebookAccount();
    await pilot(account);
    const sync = await requestInboxSync(t.cloud, t.admin, account['account_id']);
    expect(sync.created).toBe(true);
    expect(sync.job).toMatchObject({ kind: 'SYNC_INBOX', state: 'QUEUED' });

    // Unset the setting (a restart): the queued job waits and is not handed out.
    await setFacebookPostingList(t.cloud, []);
    expect(await claimJob(t.cloud, device)).toBeNull();
    await pilot(account);
    expect((await claimJob(t.cloud, device))?.job_id).toBe(sync.job['job_id']);
  });

  it('lets only tenant admins preview and approve, and only for the pilot account', async () => {
    const { account } = await addFacebookAccount();
    const { device: tmDevice } = await pairTestDevice(t);
    const testmarket = await addTestAccount(t, tmDevice);
    const vehicle = await addTestVehicle(t);
    await pilot(account);
    await assign(account, vehicle);
    const input = { kind: 'CREATE_LISTING' as const, accountId: account['account_id'], vehicleId: vehicle.vehicle_id };
    await expect(previewListingWork(t.cloud, operator, input)).rejects.toEqual(expect.objectContaining({ status: 403, code: 'ADMIN_ONLY' }));
    await expect(approvePilotWork(t.cloud, operator, { accountId: account['account_id'], kind: 'CREATE_LISTING', payloadSha256: 'a'.repeat(64) })).rejects.toEqual(
      expect.objectContaining({ status: 403, code: 'ADMIN_ONLY' }),
    );
    await expect(previewListingWork(t.cloud, tenantAdmin, { ...input, accountId: testmarket.account_id })).rejects.toEqual(refused('NOT_THE_PILOT_ACCOUNT'));
    await expect(approve(account, 'SYNC_INBOX', 'a'.repeat(64))).rejects.toEqual(expect.objectContaining({ status: 400, code: 'BAD_APPROVAL_KIND' }));
    await expect(approve(account, 'CREATE_LISTING', 'A'.repeat(64))).rejects.toEqual(expect.objectContaining({ status: 400, code: 'BAD_PAYLOAD_SHA256' }));
    await expect(approve(account, 'CREATE_LISTING', 'a'.repeat(64), 61)).rejects.toEqual(expect.objectContaining({ status: 400, code: 'BAD_APPROVAL_MINUTES' }));

    const preview = await previewListingWork(t.cloud, tenantAdmin, input);
    expect(preview.payload_sha256).toBe(sha256Hex(preview.canonical_payload));
    expect(await jobsOf(account['account_id'])).toEqual([]);
    expect(await operationsOf(account['account_id'])).toBe(0);
    const approval = await approve(account, 'CREATE_LISTING', preview.payload_sha256);
    const minutes = (Date.parse(approval.expires_at) - Date.parse(approval.approved_at)) / 60_000;
    expect(minutes).toBe(30);
    // The table itself refuses an approval longer than 60 minutes.
    await expect(
      t.cloud.db.query("UPDATE pilot_approvals SET expires_at = approved_at + interval '61 minutes' WHERE approval_id = $1", [approval.approval_id]),
    ).rejects.toThrow();
  });
});

describe('approvals on the pilot account', () => {
  it('a create needs a matching unused, unexpired approval; the job consumes it; a replay consumes nothing', async () => {
    const { device, account } = await addFacebookAccount();
    const { account: other } = await addFacebookAccount();
    const vehicle = await addTestVehicle(t);
    const id = account['account_id'];
    const input = { kind: 'CREATE_LISTING' as const, accountId: id, vehicleId: vehicle.vehicle_id };
    const request = () => requestListingCreate(t.cloud, t.admin, { accountId: id, vehicleId: vehicle.vehicle_id });

    // The wrong account: an approval of the other account's create, for this one's payload hash, is never used here.
    await pilot(other);
    const otherVehicle = await addTestVehicle(t);
    await assign(other, otherVehicle);
    const otherPreview = await previewListingWork(t.cloud, tenantAdmin, { kind: 'CREATE_LISTING', accountId: other['account_id'], vehicleId: otherVehicle.vehicle_id });
    expect(otherPreview.account_id).toBe(other['account_id']);

    await pilot(account);
    await assign(account, vehicle);
    const preview = await previewListingWork(t.cloud, tenantAdmin, input);
    expect(await previewListingWork(t.cloud, tenantAdmin, input)).toEqual(preview); // stable between preview and request
    await t.cloud.db.query(
      `INSERT INTO pilot_approvals (approval_id, tenant_id, dealership_id, account_id, kind, payload_sha256, approved_by_actor, expires_at)
       VALUES ($1, $2, $3, $4, 'CREATE_LISTING', $5, 'test', now() + interval '30 minutes')`,
      [newId('pap'), t.tenantId, t.dealershipId, other['account_id'], preview.payload_sha256],
    );

    // no approval (only the other account's)
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    // the wrong kind
    await approve(account, 'UPDATE_LISTING', preview.payload_sha256);
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    // a hash off by one payload byte
    await approve(account, 'CREATE_LISTING', offByOneByte(preview));
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    // an expired one
    const expired = await approve(account, 'CREATE_LISTING', preview.payload_sha256, 5);
    await t.cloud.db.query(
      "UPDATE pilot_approvals SET approved_at = now() - interval '2 hours', expires_at = now() - interval '110 minutes' WHERE approval_id = $1",
      [expired.approval_id],
    );
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    // a used one (bound to another job of the account)
    const sync = await requestInboxSync(t.cloud, t.admin, id);
    const used = await approve(account, 'CREATE_LISTING', preview.payload_sha256);
    await t.cloud.db.query('UPDATE pilot_approvals SET used_job_id = $2, used_at = now() WHERE approval_id = $1', [used.approval_id, sync.job['job_id']]);
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    // An edited payload: approve this one, change the vehicle, the request carries another payload and is refused.
    const good = await approve(account, 'CREATE_LISTING', preview.payload_sha256);
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { priceCents: 2_000_000 });
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    expect((await approvalRow(good.approval_id))?.['used_job_id']).toBeNull();
    expect((await jobsOf(id)).map((j) => j['kind'])).toEqual(['SYNC_INBOX']);

    // Everything matches: the new preview, approved twice; the job is created and consumes exactly one.
    const edited = await previewListingWork(t.cloud, tenantAdmin, input);
    expect(edited.payload_sha256).not.toBe(preview.payload_sha256);
    const first = await approve(account, 'CREATE_LISTING', edited.payload_sha256);
    const spare = await approve(account, 'CREATE_LISTING', edited.payload_sha256);
    const created = await request();
    expect(created.created).toBe(true);
    expect(created.job['payload_hash']).toBe(edited.payload_sha256);
    expect(await approvalRow(first.approval_id)).toMatchObject({ used_job_id: created.job['job_id'] });
    expect((await approvalRow(spare.approval_id))?.['used_job_id']).toBeNull();

    // An idempotent replay returns the same job and consumes nothing.
    const replay = await request();
    expect(replay.created).toBe(false);
    expect(replay.job['job_id']).toBe(created.job['job_id']);
    expect((await approvalRow(spare.approval_id))?.['used_job_id']).toBeNull();
    const usedCount = await t.cloud.db.one('SELECT count(*)::int AS n FROM pilot_approvals WHERE account_id = $1 AND used_job_id IS NOT NULL', [id]);
    expect(usedCount!['n']).toBe(2); // the one bound by hand above, and the one this create consumed

    // Handed out while the setting holds, and verified as a LIVE listing. The inbox sync above is cancelled first, so
    // the create is the account's next job.
    await t.cloud.db.query("UPDATE jobs SET state = 'CANCELLED', finished_at = now() WHERE job_id = $1", [sync.job['job_id']]);
    await claimAndVerifyCreate(device, created.job['job_id']);
    const listing = (await t.cloud.db.one('SELECT * FROM listings WHERE listing_id = $1', [created.listing['listing_id']]))!;
    expect(listing['status']).toBe('LIVE');
  });

  it('ops-1e: a create that FAILED (nothing sent) is reopened only with a fresh approval of the new payload, consumed once', async () => {
    const { device, account } = await addFacebookAccount();
    const vehicle = await addTestVehicle(t);
    const id = account['account_id'];
    const input = { kind: 'CREATE_LISTING' as const, accountId: id, vehicleId: vehicle.vehicle_id };
    const request = () => requestListingCreate(t.cloud, t.admin, { accountId: id, vehicleId: vehicle.vehicle_id });
    await pilot(account);
    await assign(account, vehicle);

    const preview = await previewListingWork(t.cloud, tenantAdmin, input);
    const firstApproval = await approve(account, 'CREATE_LISTING', preview.payload_sha256);
    const first = await request();
    expect(await approvalRow(firstApproval.approval_id)).toMatchObject({ used_job_id: first.job['job_id'] });
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.job_id).toBe(first.job['job_id']);
    await completeJob(t.cloud, device, first.job['job_id'], { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED' });
    const operationState = async () => (await t.cloud.db.one('SELECT state FROM business_operations WHERE operation_id = $1', [first.operation['operation_id']]))!['state'];
    const rerequests = async () =>
      (await t.cloud.db.query("SELECT 1 FROM audit_events WHERE target = $1 AND action = 'OPERATION_REREQUESTED'", [first.operation['operation_id']])).length;
    expect(await operationState()).toBe('FAILED');

    // The old approval is used up: a re-request without a fresh one is refused and reopens nothing.
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    expect(await operationState()).toBe('FAILED');
    expect((await jobsOf(id)).map((j) => j['state'])).toEqual(['FAILED']);
    expect(await rerequests()).toBe(0);

    // The cause is fixed (the price); an approval of the old payload does not cover the new one.
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { priceCents: 1_999_900 });
    const stale = await approve(account, 'CREATE_LISTING', preview.payload_sha256);
    await expect(request()).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    expect(await operationState()).toBe('FAILED');
    expect((await approvalRow(stale.approval_id))?.['used_job_id']).toBeNull();

    // An approval of the new payload's sha reopens it and is consumed exactly once.
    const fixed = await previewListingWork(t.cloud, tenantAdmin, input);
    expect(fixed.operation_key).toBe(first.operation['operation_key']);
    expect(fixed.payload_sha256).not.toBe(preview.payload_sha256);
    const good = await approve(account, 'CREATE_LISTING', fixed.payload_sha256);
    const spare = await approve(account, 'CREATE_LISTING', fixed.payload_sha256);
    const again = await request();
    expect(again.created).toBe(true);
    expect(again.operation['operation_id']).toBe(first.operation['operation_id']);
    expect(again.job).toMatchObject({ state: 'QUEUED', payload_hash: fixed.payload_sha256 });
    expect(await operationState()).toBe('PENDING');
    expect(await approvalRow(good.approval_id)).toMatchObject({ used_job_id: again.job['job_id'] });
    expect((await approvalRow(spare.approval_id))?.['used_job_id']).toBeNull();
    expect(await rerequests()).toBe(1);

    // An idempotent replay returns the new job and consumes nothing.
    const replay = await request();
    expect(replay.created).toBe(false);
    expect(replay.job['job_id']).toBe(again.job['job_id']);
    expect((await approvalRow(spare.approval_id))?.['used_job_id']).toBeNull();
    expect((await approvalRow(stale.approval_id))?.['used_job_id']).toBeNull();
    expect((await jobsOf(id)).map((j) => j['state'])).toEqual(['FAILED', 'QUEUED']);

    // The reopened create is handed out while the setting holds and verified as a LIVE listing.
    await claimAndVerifyCreate(device, again.job['job_id']);
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [again.listing['listing_id']]))!['status']).toBe('LIVE');
  });

  it('an update and a retire each need their own approval of the exact payload', async () => {
    const { account } = await addFacebookAccount();
    const vehicle = await addTestVehicle(t);
    const listing = await insertLiveListing(account, vehicle);
    await updateVehicle(t.cloud, t.admin, vehicle.vehicle_id, { priceCents: 2_111_100 });
    await pilot(account);
    const listingId = listing['listing_id'];

    const update = await previewListingWork(t.cloud, tenantAdmin, { kind: 'UPDATE_LISTING', listingId });
    await expect(requestListingUpdate(t.cloud, t.admin, listingId)).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    await approve(account, 'UPDATE_LISTING', offByOneByte(update));
    await approve(account, 'RETIRE_LISTING', update.payload_sha256);
    await expect(requestListingUpdate(t.cloud, t.admin, listingId)).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    const updateApproval = await approve(account, 'UPDATE_LISTING', update.payload_sha256);
    const updated = await requestListingUpdate(t.cloud, t.admin, listingId);
    expect(updated.created).toBe(true);
    expect(await approvalRow(updateApproval.approval_id)).toMatchObject({ used_job_id: updated.job['job_id'] });
    expect((await requestListingUpdate(t.cloud, t.admin, listingId)).created).toBe(false);

    const retire = await previewListingWork(t.cloud, tenantAdmin, { kind: 'RETIRE_LISTING', listingId });
    await expect(requestListingRetire(t.cloud, t.admin, listingId)).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    // A refused retire leaves the listing LIVE.
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [listingId]))!['status']).toBe('LIVE');
    const retireApproval = await approve(account, 'RETIRE_LISTING', retire.payload_sha256);
    const retired = await requestListingRetire(t.cloud, t.admin, listingId);
    expect(retired.created).toBe(true);
    expect(await approvalRow(retireApproval.approval_id)).toMatchObject({ used_job_id: retired.job['job_id'] });
    expect((await t.cloud.db.one('SELECT status FROM listings WHERE listing_id = $1', [listingId]))!['status']).toBe('RETIRING');
  });

  it('a staff reply needs an approval of its exact text, and no audit entry holds the text', async () => {
    const { device, account } = await addFacebookAccount();
    const vehicle = await addTestVehicle(t);
    const listing = await insertLiveListing(account, vehicle);
    await pilot(account);
    const { lead } = await addLead(device, account, listing['external_listing_id']);
    const leadId = lead['lead_id'];

    const preview = await previewReply(t.cloud, tenantAdmin, { leadId, text: REPLY_TEXT });
    expect(preview).toMatchObject({ kind: 'SEND_REPLY', payload: expect.objectContaining({ text: REPLY_TEXT }) });
    await expect(requestReplySend(t.cloud, t.admin, { leadId, text: REPLY_TEXT })).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    await approve(account, 'SEND_REPLY', offByOneByte(preview));
    await approve(account, 'CREATE_LISTING', preview.payload_sha256);
    const approval = await approve(account, 'SEND_REPLY', preview.payload_sha256);
    // An edited text is another payload: refused, and the approval stays unused.
    await expect(requestReplySend(t.cloud, t.admin, { leadId, text: `${REPLY_TEXT}!` })).rejects.toEqual(refused('PILOT_APPROVAL_REQUIRED'));
    expect((await approvalRow(approval.approval_id))?.['used_job_id']).toBeNull();

    const sent = await requestReplySend(t.cloud, t.admin, { leadId, text: REPLY_TEXT });
    expect(sent.created).toBe(true);
    expect(sent.job).toMatchObject({ kind: 'SEND_REPLY', payload_hash: preview.payload_sha256 });
    expect(await approvalRow(approval.approval_id)).toMatchObject({ used_job_id: sent.job['job_id'] });
    const replay = await requestReplySend(t.cloud, t.admin, { leadId, text: REPLY_TEXT });
    expect(replay).toMatchObject({ created: false, job: expect.objectContaining({ job_id: sent.job['job_id'] }) });
    await expect(requestReplySend(t.cloud, t.admin, { leadId, text: 'Another answer.' })).rejects.toEqual(refused('OPERATION_KEY_PAYLOAD_MISMATCH'));

    const audits = await t.cloud.db.query("SELECT action, data::text AS data FROM audit_events WHERE action LIKE 'PILOT_%' OR action = 'REPLY_REQUESTED'");
    expect(audits.map((a) => a['action'])).toEqual(expect.arrayContaining(['PILOT_PREVIEWED', 'PILOT_APPROVAL_RECORDED', 'PILOT_APPROVAL_USED', 'REPLY_REQUESTED']));
    for (const a of audits) expect(a['data']).not.toContain('SECRET-REPLY-TEXT');
  });

  it('a reconcile of the pilot account is refused once the setting is unset', async () => {
    const { account } = await addFacebookAccount();
    await pilot(account);
    const sync = await requestInboxSync(t.cloud, t.admin, account['account_id']);
    await t.cloud.db.query("UPDATE jobs SET state = 'UNKNOWN' WHERE job_id = $1", [sync.job['job_id']]);
    await setFacebookPostingList(t.cloud, []);
    await expect(requestReconcile(t.cloud, t.admin, sync.job['job_id'])).rejects.toEqual(refused('PLATFORM_NOT_OPEN'));
  });
});

describe('testmarket', () => {
  it('is unchanged: staff, the planner and auto-reply get work without any approval, with the setting set or not', async () => {
    const { account: fb } = await addFacebookAccount();
    const { device } = await pairTestDevice(t);
    const account = await addTestAccount(t, device);
    for (const setting of [null, fb['account_id']]) {
      await setFacebookPostingList(t.cloud, setting === null ? [] : [setting]);
      const vehicle = await addTestVehicle(t);
      const staffCreate = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
      expect(staffCreate.created).toBe(true);
      const systemCreate = await t.cloud.db.tx((tx) =>
        systemRequestListingCreate(tx, listingPlannerPrincipal(t.tenantId, t.dealershipId), { accountId: account.account_id, vehicleId: vehicle.vehicle_id }),
      );
      expect(systemCreate).toMatchObject({ created: false, job: expect.objectContaining({ job_id: staffCreate.job['job_id'] }) });
    }
    const vehicle = await addTestVehicle(t);
    const listing = await insertLiveListing(account, vehicle);
    const { reply_jobs } = await addLead(device, account, listing['external_listing_id']);
    expect(reply_jobs).toHaveLength(1);
    expect(Number((await t.cloud.db.one('SELECT count(*)::int AS n FROM pilot_approvals WHERE account_id = $1', [account.account_id]))!['n'])).toBe(0);
  });
});

describe('the admin API', () => {
  let server: CloudServer;
  let token: string;
  let operatorToken: string;

  async function call(method: string, route: string, opts: { token?: string; body?: unknown } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
    const res = await fetch(server.url + route, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  beforeAll(async () => {
    server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0 });
    token = String((await call('POST', '/v1/admin/login', { body: { email: 'owner@pilot.test', password: 'owner-pass-1' } })).body['token']);
    operatorToken = String((await call('POST', '/v1/admin/login', { body: { email: 'op@pilot.test', password: 'op-pass-1' } })).body['token']);
  });

  afterAll(async () => {
    await server.close();
  });

  it('previews, approves and requests a reply over HTTP; an operator is refused', async () => {
    const { device, account } = await addFacebookAccount();
    await pilot(account);
    const { lead } = await addLead(device, account);
    const previewBody = { kind: 'SEND_REPLY', lead_id: lead['lead_id'], text: REPLY_TEXT };
    expect((await call('POST', '/v1/admin/pilot/preview', { token: operatorToken, body: previewBody })).status).toBe(403);
    expect((await call('POST', '/v1/admin/pilot/preview', { token, body: { ...previewBody, extra: 1 } })).status).toBe(400);
    const preview = await call('POST', '/v1/admin/pilot/preview', { token, body: previewBody });
    expect(preview.status).toBe(200);
    expect(preview.body['payload_sha256']).toBe(sha256Hex(String(preview.body['canonical_payload'])));
    expect(await jobsOf(account['account_id'])).toEqual([]);

    const reply = () => call('POST', `/v1/admin/leads/${lead['lead_id']}/reply`, { token, body: { text: REPLY_TEXT } });
    expect(await reply()).toMatchObject({ status: 409, body: { error: 'PILOT_APPROVAL_REQUIRED' } });
    const approvalBody = { account_id: account['account_id'], kind: 'SEND_REPLY', payload_sha256: preview.body['payload_sha256'], minutes: 10 };
    expect((await call('POST', '/v1/admin/pilot/approvals', { token: operatorToken, body: approvalBody })).status).toBe(403);
    expect((await call('POST', '/v1/admin/pilot/approvals', { token, body: { ...approvalBody, minutes: 61 } })).status).toBe(400);
    const approval = await call('POST', '/v1/admin/pilot/approvals', { token, body: approvalBody });
    expect(approval.status).toBe(201);
    expect(approval.body).toMatchObject({ approval_id: expect.stringMatching(/^pap_/), expires_at: expect.any(String) });
    const sent = await reply();
    expect(sent.status).toBe(201);
    expect((await reply()).status).toBe(200);
  });

  /** Runs ops/tools/meta-lister-admin.mjs as its own process (async: this process keeps serving the cloud). */
  async function cli(args: string[], adminToken: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env, META_LISTER_CLOUD_URL: server.url, META_LISTER_ADMIN_TOKEN: adminToken };
    delete env['META_LISTER_ADMIN_PASSWORD'];
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.resolve('ops/tools/meta-lister-admin.mjs'), ...args], {
        env,
        timeout: 30_000,
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string; stderr?: string };
      return { code: typeof e.code === 'number' ? e.code : -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  }

  it('the CLI previews, approves and requests a create (pilot-preview, pilot-approve, pilot-request)', async () => {
    const { account } = await addFacebookAccount();
    const vehicle = await addTestVehicle(t);
    await pilot(account);
    await assign(account, vehicle);
    const target = ['--kind', 'CREATE_LISTING', '--account', account['account_id'], '--vehicle', vehicle.vehicle_id];
    const preview = await cli(['pilot-preview', ...target], token);
    expect(preview.code, preview.stderr).toBe(0);
    const shown = JSON.parse(preview.stdout) as { payload_sha256: string; canonical_payload: string };
    expect(shown.payload_sha256).toBe(sha256Hex(shown.canonical_payload));
    expect(await jobsOf(account['account_id'])).toEqual([]);

    const early = await cli(['pilot-request', ...target], token);
    expect(early.code).toBe(1);
    expect(early.stderr).toContain('PILOT_APPROVAL_REQUIRED');
    expect((await cli(['pilot-approve', '--account', account['account_id'], '--kind', 'CREATE_LISTING', '--sha256', shown.payload_sha256], operatorToken)).code).toBe(1);
    const approved = await cli(['pilot-approve', '--account', account['account_id'], '--kind', 'CREATE_LISTING', '--sha256', shown.payload_sha256, '--minutes', '15'], token);
    expect(approved.code, approved.stderr).toBe(0);
    expect(JSON.parse(approved.stdout)).toMatchObject({ approval_id: expect.stringMatching(/^pap_/), expires_at: expect.any(String) });
    const requested = await cli(['pilot-request', ...target], token);
    expect(requested.code, requested.stderr).toBe(0);
    expect(JSON.parse(requested.stdout)).toMatchObject({ kind: 'CREATE_LISTING', state: 'QUEUED', payload_sha256: shown.payload_sha256, created: true });
  });

  it('the CLI reads a reply from --text-file, and refuses a bad kind as a usage error', async () => {
    const { device, account } = await addFacebookAccount();
    await pilot(account);
    const { lead } = await addLead(device, account);
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'pilot-cli-')), 'reply.txt');
    writeFileSync(file, `${REPLY_TEXT}\n`);
    const preview = await cli(['pilot-preview', '--kind', 'SEND_REPLY', '--lead', lead['lead_id'], '--text-file', file], token);
    expect(preview.code, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout).payload_sha256).toBe((await previewReply(t.cloud, tenantAdmin, { leadId: lead['lead_id'], text: REPLY_TEXT })).payload_sha256);
    expect((await cli(['pilot-preview', '--kind', 'SYNC_INBOX', '--account', account['account_id']], token)).code).toBe(2);
  });
});
