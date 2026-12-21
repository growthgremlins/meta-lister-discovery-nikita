// Issue #380: staff "Don't send" for one queued reply, an audited cancel of a QUEUED SEND_REPLY job. Testmarket rows and
// SIMULATED Facebook pilot rows in the test database only: every "box" is this test calling the device services by hand,
// the model is an in-process fake adapter. No Facebook, no real model API, no G10, no cloudhost.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { attachConversationRuntime, type ModelAdapter, type ModelCall, type ModelResult } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import { csrfToken } from '../src/cloud/dashboard/session.js';
import { AUDIT_ACTION_WORDS, ERROR_WORDS, FAILURE_WORDS } from '../src/cloud/dashboard/words.js';
import type { Row } from '../src/cloud/db/db.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import {
  beginSend,
  CHECK_SETTLED_BY_READ_REASON,
  claimJob,
  completeJob,
  REPLY_SETTLED_BY_READ_AUDIT_ACTION,
  requestInboxSync,
  requestListingCreate,
  requestReconcile,
} from '../src/cloud/services/jobs.js';
import { openUnknownWatchCard } from '../src/cloud/services/unknown-watch.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { PILOT_MODEL_REPLY_SETTING } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import {
  cancelQueuedReply,
  CHECK_NOT_NEEDED_REASON,
  markReplyNotSent,
  REPLY_CANCEL_AUDIT_ACTION,
  REPLY_CANCEL_REASON,
  REPLY_NOT_SENT_AUDIT_ACTION,
  REPLY_NOT_SENT_REASON,
} from '../src/cloud/services/reply-cancel.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { HttpError } from '../src/shared/http.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger, type Logger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let server: CloudServer;

// ---- the fake model (in process, no network), for the Facebook pilot path ----

const calls: ModelCall[] = [];
type Script = (call: ModelCall) => Promise<ModelResult> | ModelResult;
const answer = (reply: string): Script => () => ({ ok: true, text: JSON.stringify({ intent: 'vehicle_availability', confidence: 0.9, reply }) });
// No times in the drafts: the reply guard refuses a time the model made up (INVENTED_TIME) before any job exists.
const STALE_DRAFT = 'Yes, it is still here. When would you like to come and see it?';
const FRESH_DRAFT = 'Yes, it is still available. What day suits you for a test drive?';
let script: Script = answer(STALE_DRAFT);
const adapter: ModelAdapter = {
  api: 'anthropic',
  complete: async (call) => {
    calls.push(call);
    return script(call);
  },
};

beforeAll(async () => {
  t = await openTestCloud();
  attachConversationRuntime(t.cloud, { adapter });
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
});
beforeEach(() => {
  calls.length = 0;
  script = answer(STALE_DRAFT);
});
afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});
afterAll(async () => {
  attachConversationRuntime(t.cloud, null);
  await server?.close();
  await t?.close();
});

// ---- staff ----

let counter = 0;
const PASSWORD = 'fixture-staff-password-380';

/** TEST FIXTURE: a staff member of a tenant with a labelled fixture password. */
async function staffOf(tenantId: string, role: 'tenant_admin' | 'operator' = 'tenant_admin') {
  const email = `staff${++counter}@reply-cancel.test`;
  const user = await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
  return { email, password: PASSWORD, principal: principalForUser(user) as StaffPrincipal };
}

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers['authorization'] = `Bearer ${opts.token}`;
  const res = await fetch(server.url + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
}

async function apiToken(who: { email: string; password: string }): Promise<string> {
  const res = await call('POST', '/v1/admin/login', { body: { email: who.email, password: who.password } });
  expect(res.status).toBe(200);
  return res.body.token as string;
}

function csrfFrom(html: string): string {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  if (!match) throw new Error('no csrf field on the page');
  return match[1]!;
}

/** Signs in through the real dashboard form. Returns the client and this session's CSRF value. */
async function signIn(who: { email: string; password: string }): Promise<{ client: CookieClient; csrf: string }> {
  const client = new CookieClient(server.url);
  const form = await client.text('/admin/login');
  const res = await client.postForm('/admin/login', { email: who.email, password: who.password, csrf: csrfFrom(form.body), next: '' });
  expect(res.status).toBe(303);
  const token = client.cookies.get('ml_staff');
  if (!token) throw new Error('sign-in did not set the session cookie');
  return { client, csrf: csrfToken(t.cloud, token) };
}

// ---- a queued reply on a testmarket account (the template reply, as in test/cloud.inbox.test.ts) ----

let listingCounter = 0;

/** A testmarket account with one LIVE listing and one buyer message, answered by one QUEUED SEND_REPLY job. */
async function queuedReply() {
  const { device } = await pairTestDevice(t);
  const account = await addTestAccount(t, device);
  const vehicle = await addTestVehicle(t);
  const externalId = `tml_cancel_${++listingCounter}`;
  const { job: create } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
  const envelope = (await claimJob(t.cloud, device))!;
  await beginSend(t.cloud, device, create.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, create.job_id, {
    attempt_no: envelope.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `http://tm/listings/${externalId}` },
  });
  const report = {
    account_id: account.account_id as string,
    threads: [
      {
        external_thread_id: `tmt_${externalId}`,
        external_listing_id: externalId,
        buyer_handle: 'Jordan Buyer',
        messages: [{ external_message_id: `tmm_${externalId}`, direction: 'IN' as const, body: 'Is this still available?', sent_at: '2026-12-08T10:00:00.000Z' }],
      },
    ],
  };
  const ingested = await ingestInbox(t.cloud, device, report, { env: {} });
  expect(ingested.reply_jobs).toHaveLength(1);
  const job = (await jobRow(ingested.reply_jobs[0]!))!;
  expect(job).toMatchObject({ kind: 'SEND_REPLY', state: 'QUEUED' });
  const lead = (await t.cloud.db.one('SELECT * FROM leads WHERE lead_id = $1', [job['payload']['lead_id']]))!;
  return { device, account, report, job, lead, createJobId: create.job_id as string };
}

const jobRow = (jobId: string) => t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [jobId]);
const operationRow = (operationId: string) => t.cloud.db.one('SELECT * FROM business_operations WHERE operation_id = $1', [operationId]);
const cancelAudits = (jobId: string) => t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND target = $2', [REPLY_CANCEL_AUDIT_ACTION, jobId]);
const auditCount = async () => (await t.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM audit_events'))!.n;

/** The job, its operation and the audit log, to compare before and after a refused cancel. */
async function snapshot(job: Row) {
  return { job: await jobRow(job['job_id']), operation: await operationRow(job['operation_id']), audits: await auditCount() };
}

// ---- the route ----

describe('POST /v1/admin/jobs/:jobId/cancel', () => {
  it('cancels a QUEUED reply and its operation, with one audit row naming the staff member, the job, the operation and the lead', async () => {
    const { job, lead, account } = await queuedReply();
    const staff = await staffOf(t.tenantId);
    const token = await apiToken(staff);
    const before = await auditCount();

    const res = await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`, { token });
    expect(res.status).toBe(200);
    expect(res.body.job).toMatchObject({ job_id: job['job_id'], state: 'CANCELLED', failure_reason: 'CANCELLED_BY_STAFF' });
    expect(res.body.operation).toMatchObject({ operation_id: job['operation_id'], state: 'CANCELLED' });

    const after = (await jobRow(job['job_id']))!;
    expect(after).toMatchObject({ state: 'CANCELLED', failure_reason: REPLY_CANCEL_REASON, lease_expires_at: null, attempt_no: job['attempt_no'] });
    expect(REPLY_CANCEL_REASON).toBe('CANCELLED_BY_STAFF');
    expect(after['finished_at']).not.toBeNull();
    expect((await operationRow(job['operation_id']))!['state']).toBe('CANCELLED');

    const audits = await cancelAudits(job['job_id']);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenant_id: t.tenantId,
      actor_type: 'staff',
      actor_id: staff.principal.userId,
      action: 'REPLY_CANCELLED_BY_STAFF',
      target: job['job_id'],
    });
    expect(audits[0]!['data']).toEqual({
      job_id: job['job_id'],
      operation_id: job['operation_id'],
      lead_id: lead['lead_id'],
      account_id: account.account_id,
      dealership_id: t.dealershipId,
      previous_state: 'QUEUED',
    });
    // The audit row never carries the reply text.
    expect(JSON.stringify(audits[0])).not.toContain(job['payload']['text']);
    expect(await auditCount()).toBe(before + 1);
  });

  it('works for any staff member of the tenant, as "Check what happened" does (an operator)', async () => {
    const { job } = await queuedReply();
    const operator = await staffOf(t.tenantId, 'operator');
    const res = await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`, { token: await apiToken(operator) });
    expect(res.status).toBe(200);
    expect((await jobRow(job['job_id']))!['state']).toBe('CANCELLED');
    expect(await cancelAudits(job['job_id'])).toHaveLength(1);
  });

  for (const state of ['CLAIMED', 'SENDING', 'UNKNOWN', 'VERIFIED', 'FAILED', 'CANCELLED'] as const) {
    it(`refuses a reply in ${state} with 409 and changes nothing`, async () => {
      const { job } = await queuedReply();
      await t.cloud.db.query('UPDATE jobs SET state = $2 WHERE job_id = $1', [job['job_id'], state]);
      const before = await snapshot(job);
      const res = await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`, { token: await apiToken(await staffOf(t.tenantId)) });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('JOB_NOT_QUEUED');
      const now = await snapshot(job);
      expect(now.job).toEqual(before.job);
      expect(now.operation).toEqual(before.operation);
      expect(await cancelAudits(job['job_id'])).toEqual([]);
    });
  }

  it('refuses a second cancel of the same reply with 409: one audit row in all', async () => {
    const { job } = await queuedReply();
    const token = await apiToken(await staffOf(t.tenantId));
    expect((await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`, { token })).status).toBe(200);
    const before = await snapshot(job);
    expect((await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`, { token })).status).toBe(409);
    expect(await snapshot(job)).toEqual(before);
    expect(await cancelAudits(job['job_id'])).toHaveLength(1);
  });

  it('refuses a QUEUED job that is not a reply with 409 and changes nothing', async () => {
    const { account } = await queuedReply();
    const vehicle = await addTestVehicle(t);
    const { job: create } = await requestListingCreate(t.cloud, t.admin, { accountId: account.account_id, vehicleId: vehicle.vehicle_id });
    expect(create['state']).toBe('QUEUED');
    const before = await snapshot(create);
    const res = await call('POST', `/v1/admin/jobs/${create['job_id']}/cancel`, { token: await apiToken(await staffOf(t.tenantId)) });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('JOB_NOT_A_REPLY');
    expect(await snapshot(create)).toEqual(before);
  });

  it("is a 404 for another dealership group's staff (another tenant), and changes nothing", async () => {
    const { job } = await queuedReply();
    const other = await createTenant(t.cloud, `Other Group ${newId('x')}`);
    await createDealership(t.cloud, other.tenant_id, 'Other Motors');
    const stranger = await staffOf(other.tenant_id);
    const before = await snapshot(job);
    const res = await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`, { token: await apiToken(stranger) });
    expect(res.status).toBe(404);
    const now = await snapshot(job);
    expect(now.job).toEqual(before.job);
    expect(now.operation).toEqual(before.operation);
    expect(await cancelAudits(job['job_id'])).toEqual([]);
  });

  it('needs a signed-in staff member, and a job that exists', async () => {
    const { job } = await queuedReply();
    expect((await call('POST', `/v1/admin/jobs/${job['job_id']}/cancel`)).status).toBe(401);
    expect((await jobRow(job['job_id']))!['state']).toBe('QUEUED');
    const res = await call('POST', '/v1/admin/jobs/job_does_not_exist/cancel', { token: await apiToken(await staffOf(t.tenantId)) });
    expect(res.status).toBe(404);
  });
});

// ---- the job lock: a cancel and a claim never both win ----

describe('a cancel and a claim of the same reply', () => {
  it('a cancelled reply is never handed to the box', async () => {
    const { device, job } = await queuedReply();
    const staff = (await staffOf(t.tenantId)).principal;
    await cancelQueuedReply(t.cloud, staff, job['job_id']);
    expect(await claimJob(t.cloud, device)).toBeNull();
    expect((await jobRow(job['job_id']))!['state']).toBe('CANCELLED');
  });

  it('a reply the box picked up first is refused (409) and left to the box', async () => {
    const { device, job } = await queuedReply();
    const staff = (await staffOf(t.tenantId)).principal;
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.job_id).toBe(job['job_id']);
    const before = await snapshot(job);
    await expect(cancelQueuedReply(t.cloud, staff, job['job_id'])).rejects.toMatchObject({ status: 409, code: 'JOB_NOT_QUEUED' });
    expect(await snapshot(job)).toEqual(before);
    // The box goes on as usual.
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: {} });
    expect((await jobRow(job['job_id']))!['state']).toBe('VERIFIED');
  });

  it('at the same time: exactly one wins, and the loser changes nothing', async () => {
    for (let i = 0; i < 3; i++) {
      const { device, job } = await queuedReply();
      const staff = (await staffOf(t.tenantId)).principal;
      const [cancel, claim] = await Promise.allSettled([cancelQueuedReply(t.cloud, staff, job['job_id']), claimJob(t.cloud, device)]);
      const state = (await jobRow(job['job_id']))!['state'];
      const operation = (await operationRow(job['operation_id']))!['state'];
      if (cancel.status === 'fulfilled') {
        expect(claim).toEqual({ status: 'fulfilled', value: null });
        expect([state, operation]).toEqual(['CANCELLED', 'CANCELLED']);
        expect(await cancelAudits(job['job_id'])).toHaveLength(1);
      } else {
        expect(cancel.reason).toBeInstanceOf(HttpError);
        expect(cancel.reason).toMatchObject({ status: 409 });
        expect(claim.status === 'fulfilled' && claim.value?.job_id).toBe(job['job_id']);
        expect([state, operation]).toEqual(['CLAIMED', 'PENDING']);
        expect(await cancelAudits(job['job_id'])).toEqual([]);
      }
    }
  });
});

// ---- after the cancel, the buyer message is open again for a reply ----

describe('a cancelled reply\'s buyer message gets a new reply request on the next read', () => {
  it('testmarket template reply: the same report queues a fresh reply on the same operation (OPERATION_REREQUESTED)', async () => {
    const { device, job, report } = await queuedReply();
    // Before the cancel the same report asks for nothing new.
    expect((await ingestInbox(t.cloud, device, report, { env: {} })).reply_jobs).toEqual([]);
    await cancelQueuedReply(t.cloud, (await staffOf(t.tenantId)).principal, job['job_id']);

    const next = await ingestInbox(t.cloud, device, report, { env: {} });
    expect(next.reply_jobs).toHaveLength(1);
    const fresh = (await jobRow(next.reply_jobs[0]!))!;
    expect(fresh['job_id']).not.toBe(job['job_id']);
    expect(fresh).toMatchObject({ kind: 'SEND_REPLY', state: 'QUEUED', operation_id: job['operation_id'] });
    expect(fresh['payload']).toMatchObject({ lead_id: job['payload']['lead_id'], in_reply_to_external_message_id: job['payload']['in_reply_to_external_message_id'] });
    expect((await operationRow(job['operation_id']))!['state']).toBe('PENDING');
    const reopened = await t.cloud.db.query("SELECT * FROM audit_events WHERE action = 'OPERATION_REREQUESTED' AND target = $1", [job['operation_id']]);
    expect(reopened).toHaveLength(1);
    expect(reopened[0]!['data']).toMatchObject({ previous_state: 'CANCELLED', previous_job_id: job['job_id'], previous_reason: 'CANCELLED_BY_STAFF', job_id: fresh['job_id'] });
    // And the box gets the fresh one, not the cancelled one.
    expect((await claimJob(t.cloud, device))?.job_id).toBe(fresh['job_id']);
  });

  describe('Facebook pilot model reply (SIMULATED; the path the live pilot uses)', () => {
    const ON = { META_LISTER_REPLY_PROVIDER: 'model', [PILOT_MODEL_REPLY_SETTING]: 'enabled' };
    const BASE = new Date('2026-11-18T16:00:00Z'); // 10:00 in America/Chicago
    const at = (hours: number) => new Date(BASE.getTime() + hours * 3_600_000);
    const content = (instructions: string): ConfigContent => ({
      instructions,
      settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
      exampleSets: [],
      replays: [],
    });

    beforeAll(async () => {
      const g = await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content('Be short. Offer a visit. #380 test instructions.') });
      await activateConfigVersion(t.cloud, t.admin, g.version_id, { reviewNote: '#380 test configuration.' });
    });

    /** A READY, listed Facebook pilot account (unattended, SIMULATED) with one live listing the planner made. */
    async function pilotListing() {
      const owner = (await staffOf(t.tenantId)).principal;
      const d = (await createDealership(t.cloud, t.tenantId, `Cancel Motors ${newId('x')}`))['dealership_id'] as string;
      await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
      const { device } = await pairTestDevice(t, d);
      const created = await createAccount(t.cloud, t.admin, {
        deviceId: device.deviceId,
        displayName: 'Pilot Seller',
        platform: 'facebook_marketplace',
        platformBaseUrl: 'https://www.facebook.com',
        externalHandle: `cancel.seller.${++counter}`,
      });
      const account = await setAccountReady(t.cloud, t.admin, created.account_id);
      const accountId = account['account_id'] as string;
      await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: accountId, session_state: 'LOGGED_IN' }] });
      await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), accountId]);
      t.cloud.config.pilotUnattended = true;
      await setPilotPolicy(t.cloud, owner, accountId, {
        allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'],
        daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }],
        active_hours: '00:00-24:00',
        replies_per_hour: 10,
      });
      await setPilotUnattended(t.cloud, t.admin, accountId, { on: true, acceptanceRef: '#380 SIMULATED run' }, BASE);
      // #458 (owner, 2026-12-12): automatic replies only in AUTO; these tests cancel and settle automatic replies.
      await t.cloud.db.query("UPDATE accounts SET reply_mode = 'AUTO' WHERE account_id = $1", [accountId]);
      const vehicle = await addTestVehicle(t, d);
      await assignPilotVehicle(t.cloud, owner, { accountId, vehicleId: vehicle['vehicle_id'] });
      expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
      const externalId = `fb_sim_380_${++listingCounter}`;
      const envelope = await claimJob(t.cloud, device);
      await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
      await completeJob(t.cloud, device, envelope!.job_id, {
        attempt_no: envelope!.attempt_no,
        outcome: 'VERIFIED',
        result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
      });
      return { device, accountId, externalId, tenantId: t.tenantId };
    }

    const thread = (externalListingId: string): InboxThread => ({
      external_thread_id: `fbt_${externalListingId}`,
      external_listing_id: externalListingId,
      buyer_handle: 'Trainer D Buyer',
      messages: [{ external_message_id: `fbm_${externalListingId}`, direction: 'IN', body: 'Is this still available?', sent_at: '2026-11-18T15:00:00.000Z' }],
    });
    const ingest = (device: DevicePrincipal, accountId: string, externalId: string, hours: number) =>
      ingestInbox(t.cloud, device, { account_id: accountId, threads: [thread(externalId)] }, { now: () => at(hours), env: ON });
    const replies = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SEND_REPLY' ORDER BY created_at, job_id", [accountId]);

    it('the next read asks the model again and queues the fresh draft; the stale one is never handed out', async () => {
      const { device, accountId, externalId } = await pilotListing();
      const first = await ingest(device, accountId, externalId, 1);
      expect(first.reply_jobs).toHaveLength(1);
      expect(calls).toHaveLength(1);
      const [stale] = await replies(accountId);
      expect(stale).toMatchObject({ state: 'QUEUED' });
      expect(stale!['payload']['text']).toBe(STALE_DRAFT);
      // Before the cancel a repeated read calls nothing.
      expect((await ingest(device, accountId, externalId, 1.1)).reply_jobs).toEqual([]);
      expect(calls).toHaveLength(1);

      await cancelQueuedReply(t.cloud, (await staffOf(t.tenantId)).principal, stale!['job_id']);
      script = answer(FRESH_DRAFT);
      const next = await ingest(device, accountId, externalId, 1.2);
      expect(next.reply_jobs).toHaveLength(1);
      expect(calls).toHaveLength(2);
      const all = await replies(accountId);
      expect(all.map((j) => [j['state'], j['payload']['text']])).toEqual([
        ['CANCELLED', STALE_DRAFT],
        ['QUEUED', FRESH_DRAFT],
      ]);
      expect(all[1]!['operation_id']).toBe(stale!['operation_id']);
      expect((await claimJob(t.cloud, device))?.job_id).toBe(all[1]!['job_id']);
    });

    // ---- #374, owner option A (2026-12-08): "It wasn't sent" for a reply whose result is unknown ----

    /** A pilot reply the box tried and could not confirm: job UNKNOWN, operation IN_DOUBT (the live Trainer D case). */
    async function unknownReply() {
      const p = await pilotListing();
      expect((await ingest(p.device, p.accountId, p.externalId, 1)).reply_jobs).toHaveLength(1);
      const envelope = (await claimJob(t.cloud, p.device))!;
      await beginSend(t.cloud, p.device, envelope.job_id, envelope.attempt_no);
      await completeJob(t.cloud, p.device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_RESPONSE_AFTER_SEND' });
      const job = (await jobRow(envelope.job_id))!;
      expect(job).toMatchObject({ kind: 'SEND_REPLY', state: 'UNKNOWN' });
      expect((await operationRow(job['operation_id']))!['state']).toBe('IN_DOUBT');
      return { ...p, job };
    }

    /** One inbox read of the account asked for now, finished VERIFIED by the box. */
    async function readFinished(device: DevicePrincipal, accountId: string) {
      const sync = await requestInboxSync(t.cloud, t.admin, accountId);
      const claim = (await claimJob(t.cloud, device))!;
      expect(claim.job_id).toBe(sync.job['job_id']);
      await completeJob(t.cloud, device, claim.job_id, { attempt_no: claim.attempt_no, outcome: 'VERIFIED', result: {} });
    }

    const notSentAudits = (jobId: string) => t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND target = $2', [REPLY_NOT_SENT_AUDIT_ACTION, jobId]);

    it('#374 not-sent: after a read shows no reply from us, the reply closes as not sent and the next read asks the model again', async () => {
      const { device, accountId, externalId, job } = await unknownReply();
      const staff = await staffOf(t.tenantId, 'operator');
      // While the reply is IN_DOUBT a read asks for nothing (the buyer stays unanswered: the live failure).
      expect((await ingest(device, accountId, externalId, 1.1)).reply_jobs).toEqual([]);
      expect(calls).toHaveLength(1);
      await readFinished(device, accountId);

      const res = await call('POST', `/v1/admin/jobs/${job['job_id']}/not-sent`, { token: await apiToken(staff) });
      expect(res.status).toBe(200);
      expect(res.body.job).toMatchObject({ state: 'FAILED', failure_reason: REPLY_NOT_SENT_REASON });
      expect((await operationRow(job['operation_id']))!['state']).toBe('CANCELLED');
      const audits = await notSentAudits(job['job_id']);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actor_type: 'staff', actor_id: staff.principal.userId });
      expect(audits[0]!['data']).toMatchObject({ job_id: job['job_id'], operation_id: job['operation_id'], lead_id: job['payload']['lead_id'], previous_state: 'UNKNOWN' });
      expect(JSON.stringify(audits[0]!['data'])).not.toContain(STALE_DRAFT);

      script = answer(FRESH_DRAFT);
      const next = await ingest(device, accountId, externalId, 1.2);
      expect(next.reply_jobs).toHaveLength(1);
      expect(calls).toHaveLength(2);
      const all = await replies(accountId);
      expect(all.map((j) => [j['state'], j['payload']['text']])).toEqual([
        ['FAILED', STALE_DRAFT],
        ['QUEUED', FRESH_DRAFT],
      ]);
      expect(all[1]!['operation_id']).toBe(job['operation_id']);
      // A second press finds nothing unknown.
      const again = await call('POST', `/v1/admin/jobs/${job['job_id']}/not-sent`, { token: await apiToken(staff) });
      expect(again).toMatchObject({ status: 409, body: { error: 'REPLY_NOT_UNKNOWN' } });
      expect(await notSentAudits(job['job_id'])).toHaveLength(1);
    });

    it('#374 not-sent is refused, changing nothing, until an inbox read has finished since the reply', async () => {
      const { job } = await unknownReply();
      const before = await snapshot(job);
      await expect(markReplyNotSent(t.cloud, (await staffOf(t.tenantId)).principal, job['job_id'])).rejects.toMatchObject({ status: 409, code: 'NO_INBOX_CHECK_SINCE' });
      expect(await snapshot(job)).toEqual(before);
    });

    it('#374 not-sent is refused, changing nothing, when a read stored a reply from us in that chat after the reply', async () => {
      const { device, accountId, externalId, job } = await unknownReply();
      await readFinished(device, accountId);
      // A message of ours that is not the reply's text (a person typed one in the chat): the reply itself stays UNKNOWN.
      const seen: InboxThread = { ...thread(externalId), messages: [...thread(externalId).messages, { external_message_id: `fbm_out_${externalId}`, direction: 'OUT', body: 'A person answered here.', sent_at: '2026-11-18T17:05:00.000Z' }] };
      await ingestInbox(t.cloud, device, { account_id: accountId, threads: [seen] }, { now: () => at(1.3), env: ON });
      const before = await snapshot(job);
      await expect(markReplyNotSent(t.cloud, (await staffOf(t.tenantId)).principal, job['job_id'])).rejects.toMatchObject({ status: 409, code: 'REPLY_SEEN_IN_CHAT' });
      expect(await snapshot(job)).toEqual(before);
      expect(await notSentAudits(job['job_id'])).toEqual([]);
    });

    it('#374 not-sent cancels a check still waiting for the box, and is refused while the box runs one', async () => {
      const { device, accountId, job } = await unknownReply();
      const staff = (await staffOf(t.tenantId)).principal;
      await readFinished(device, accountId);
      const { job: check } = await requestReconcile(t.cloud, staff, job['job_id']);
      // The box has the check: refused.
      await t.cloud.db.query("UPDATE jobs SET state = 'CLAIMED' WHERE job_id = $1", [check['job_id']]);
      const before = await snapshot(job);
      await expect(markReplyNotSent(t.cloud, staff, job['job_id'])).rejects.toMatchObject({ status: 409, code: 'CHECK_RUNNING' });
      expect(await snapshot(job)).toEqual(before);
      // The check is still waiting: it is cancelled with the reply.
      await t.cloud.db.query("UPDATE jobs SET state = 'QUEUED' WHERE job_id = $1", [check['job_id']]);
      const done = await markReplyNotSent(t.cloud, staff, job['job_id']);
      expect(done.cancelled_checks).toEqual([check['job_id']]);
      expect(await jobRow(check['job_id'])).toMatchObject({ state: 'CANCELLED', failure_reason: CHECK_NOT_NEEDED_REASON });
      expect((await operationRow(check['operation_id']))!['state']).toBe('CANCELLED');
    });

    it('#374 not-sent refuses a waiting reply, a job that is not a reply, and another tenant (404)', async () => {
      const p = await pilotListing();
      await ingest(p.device, p.accountId, p.externalId, 1);
      const [waiting] = await replies(p.accountId);
      const staff = (await staffOf(t.tenantId)).principal;
      await expect(markReplyNotSent(t.cloud, staff, waiting!['job_id'])).rejects.toMatchObject({ status: 409, code: 'REPLY_NOT_UNKNOWN' });
      const { createJobId } = await queuedReply();
      await expect(markReplyNotSent(t.cloud, staff, createJobId)).rejects.toMatchObject({ status: 409, code: 'JOB_NOT_A_REPLY' });
      const { job } = await unknownReply();
      const other = await createTenant(t.cloud, `Other Group ${newId('x')}`);
      const outsider = (await staffOf(other['tenant_id'] as string)).principal;
      const before = await snapshot(job);
      await expect(markReplyNotSent(t.cloud, outsider, job['job_id'])).rejects.toMatchObject({ status: 404 });
      expect(await snapshot(job)).toEqual(before);
    });

    it('#374 the job page of an unknown reply offers not-sent with what to check; pressing it returns to the job with its history', async () => {
      const { device, accountId, job } = await unknownReply();
      await readFinished(device, accountId);
      const staff = await staffOf(t.tenantId, 'operator');
      const { client, csrf } = await signIn(staff);
      const jobPath = `/admin/jobs/${job['job_id']}`;
      const action = `action="/admin/jobs/${job['job_id']}/not-sent"`;
      const page = (await client.text(jobPath)).body;
      expect(page).toContain(action);
      expect(page).toContain('open the buyer&#39;s chat and look first');
      const leadPath = `/admin/leads/${job['payload']['lead_id']}`;
      expect((await client.text(leadPath)).body).toContain(action);
      const res = await client.postForm(`/admin/jobs/${job['job_id']}/not-sent`, { csrf, back: 'job' });
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(jobPath);
      const after = (await client.text(jobPath)).body;
      expect(after).not.toContain(action);
      expect(after).toContain(FAILURE_WORDS[REPLY_NOT_SENT_REASON]!.replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
      expect(after).toContain(AUDIT_ACTION_WORDS[REPLY_NOT_SENT_AUDIT_ACTION]!.replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
    });

    // ---- #374 (live 2026-12-08 21:33Z): the box sent both replies and could not confirm either; the next read showed them ----

    const settledAudits = (jobId: string) => t.cloud.db.query('SELECT * FROM audit_events WHERE action = $1 AND target = $2', [REPLY_SETTLED_BY_READ_AUDIT_ACTION, jobId]);
    /** The pilot chat as a read reports it: the buyer's message, then `after` (ours or the buyer's). */
    const chatWith = (externalId: string, after: InboxThread['messages'], before: InboxThread['messages'] = []): InboxThread => ({
      ...thread(externalId),
      messages: [...before, ...thread(externalId).messages, ...after],
    });
    const ours = (externalId: string, body: string, n = 1): InboxThread['messages'][number] => ({
      external_message_id: `fbm_out_${n}_${externalId}`,
      direction: 'OUT',
      body,
      sent_at: '2026-11-18T17:05:00.000Z',
    });

    it('#374 a read that shows the reply after the buyer message settles it as sent: job VERIFIED, operation DONE, lead REPLIED, its waiting check cancelled, its card closed', async () => {
      const { device, accountId, externalId, job } = await unknownReply();
      const staff = (await staffOf(t.tenantId)).principal;
      const { job: check } = await requestReconcile(t.cloud, staff, job['job_id']);
      await openUnknownWatchCard(t.cloud.db, job, 'CHECK_NOT_CONFIRMED');
      const modelCalls = calls.length;

      const report = { account_id: accountId, threads: [chatWith(externalId, [ours(externalId, STALE_DRAFT)])] };
      const res = await ingestInbox(t.cloud, device, report, { now: () => at(1.3), env: ON });
      expect(res.reply_jobs).toEqual([]);
      expect(calls).toHaveLength(modelCalls);

      const settled = (await jobRow(job['job_id']))!;
      expect(settled).toMatchObject({ state: 'VERIFIED', failure_reason: null });
      expect(settled['result']).toEqual({ external_message_id: `fbm_out_1_${externalId}`, reconciled_by: 'inbox_read' });
      expect((await operationRow(job['operation_id']))!['state']).toBe('DONE');
      expect((await t.cloud.db.one('SELECT status FROM leads WHERE lead_id = $1', [job['payload']['lead_id']]))!['status']).toBe('REPLIED');
      expect(await jobRow(check['job_id'])).toMatchObject({ state: 'CANCELLED', failure_reason: CHECK_SETTLED_BY_READ_REASON });
      expect((await operationRow(check['operation_id']))!['state']).toBe('CANCELLED');
      expect(await t.cloud.db.one('SELECT state, resolved_by FROM unknown_watch_cards WHERE job_id = $1', [job['job_id']])).toEqual({ state: 'KEPT_GOING', resolved_by: 'inbox_read' });
      const audits = await settledAudits(job['job_id']);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actor_type: 'device', actor_id: device.deviceId });
      expect(audits[0]!['data']).toEqual({
        job_id: job['job_id'],
        operation_id: job['operation_id'],
        lead_id: job['payload']['lead_id'],
        external_message_id: `fbm_out_1_${externalId}`,
        cancelled_checks: [check['job_id']],
      });
      expect(JSON.stringify(audits[0]!['data'])).not.toContain(STALE_DRAFT);

      // The same read again changes nothing; the settled reply is never asked for again.
      await ingestInbox(t.cloud, device, report, { now: () => at(1.4), env: ON });
      expect(await settledAudits(job['job_id'])).toHaveLength(1);
      expect((await replies(accountId)).map((j) => j['state'])).toEqual(['VERIFIED']);
      expect(calls).toHaveLength(modelCalls);
      // A check the box picks up later finds its target settled and changes nothing (resolveReconciliation).
      await expect(markReplyNotSent(t.cloud, staff, job['job_id'])).rejects.toMatchObject({ status: 409, code: 'REPLY_NOT_UNKNOWN' });
    });

    it.each([
      ['our message holds other text', (x: string) => chatWith(x, [ours(x, 'A person answered here.')])],
      ['the same text is only before the buyer message it answers', (x: string) => chatWith(x, [], [ours(x, STALE_DRAFT, 0)])],
      ['the read does not hold the buyer message it answers', (x: string) => ({ ...thread(x), messages: [{ external_message_id: `fbm_other_${x}`, direction: 'IN' as const, body: 'Hello?' }, ours(x, STALE_DRAFT)] })],
      ['the text differs by a space', (x: string) => chatWith(x, [ours(x, `${STALE_DRAFT} `)])],
    ])('#374 a read leaves the reply UNKNOWN when %s', async (_why, chat) => {
      const { device, accountId, externalId, job } = await unknownReply();
      const before = await snapshot(job);
      await ingestInbox(t.cloud, device, { account_id: accountId, threads: [chat(externalId)] }, { now: () => at(1.3), env: ON });
      expect(await snapshot(job)).toEqual(before);
      expect(await settledAudits(job['job_id'])).toEqual([]);
    });

    it('#374 a read settles only an UNKNOWN reply of that chat: a reply another account sent the same text is untouched', async () => {
      const a = await unknownReply();
      const b = await unknownReply();
      const beforeB = await snapshot(b.job);
      await ingestInbox(t.cloud, a.device, { account_id: a.accountId, threads: [chatWith(a.externalId, [ours(a.externalId, STALE_DRAFT)])] }, { now: () => at(1.3), env: ON });
      expect((await jobRow(a.job['job_id']))!['state']).toBe('VERIFIED');
      // b's job and operation are unchanged (the audit log grew by a's one settled row only).
      expect(await snapshot(b.job)).toEqual({ ...beforeB, audits: beforeB.audits + 1 });
      expect(await settledAudits(b.job['job_id'])).toEqual([]);
    });

    it('#374: each read logs one line with the decision for every chat, ids and codes only (no message, name or draft)', async () => {
      const { device, accountId, externalId } = await pilotListing();
      const lines: { msg: string; fields: Record<string, unknown> }[] = [];
      const logger: Logger = { log: (_level, msg, fields) => void lines.push({ msg, fields: fields ?? {} }), child: () => logger };
      const read = (hours: number) =>
        ingestInbox(t.cloud, device, { account_id: accountId, threads: [thread(externalId)] }, { now: () => at(hours), env: ON, logger });
      const chats = () => lines.at(-1)!.fields['chats'] as { lead: string; n: number; latest: string; op: string; decision: string }[];

      await read(1);
      expect(lines.map((l) => l.msg)).toEqual(['inbox ingest']);
      expect(lines[0]!.fields).toMatchObject({ account_id: accountId, new_messages: 1, new_leads: 1, reply_jobs: 1 });
      expect(chats()).toEqual([{ lead: expect.stringMatching(/^lead_/), n: 1, latest: `IN fbm_${externalId}`.slice(0, 19), op: 'none', decision: 'model_queued' }]);

      await read(1.1);
      expect(chats()).toMatchObject([{ op: 'PENDING', decision: 'answered_before' }]);

      const [stale] = await replies(accountId);
      await cancelQueuedReply(t.cloud, (await staffOf(t.tenantId)).principal, stale!['job_id']);
      script = answer(FRESH_DRAFT);
      await read(1.2);
      expect(chats()).toMatchObject([{ op: 'CANCELLED', decision: 'model_queued' }]);

      const all = JSON.stringify(lines);
      for (const secret of ['Is this still available', 'Trainer D', STALE_DRAFT, FRESH_DRAFT]) expect(all).not.toContain(secret);
    });
  });
});

// ---- the dashboard ----

describe('the "Don\'t send" button', () => {
  it('shows on the lead page only for a waiting reply, and pressing it cancels that reply and returns to the lead', async () => {
    const { job, lead, device, report } = await queuedReply();
    const staff = await staffOf(t.tenantId);
    const { client, csrf } = await signIn(staff);
    const leadPath = `/admin/leads/${lead['lead_id']}`;
    const action = `action="/admin/jobs/${job['job_id']}/cancel"`;

    const page = await client.text(leadPath);
    expect(page.status).toBe(200);
    expect(page.body).toContain(action);
    expect(page.body).toContain('Don&#39;t send');
    expect(page.body.match(/\/cancel"/g)).toHaveLength(1);

    const res = await client.postForm(`/admin/jobs/${job['job_id']}/cancel`, { csrf, back: 'lead' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(leadPath);
    expect((await jobRow(job['job_id']))!['state']).toBe('CANCELLED');
    const audits = await cancelAudits(job['job_id']);
    expect(audits).toHaveLength(1);
    expect(audits[0]!['actor_id']).toBe(staff.principal.userId);

    // A cancelled reply has no button; the fresh reply of the next read has one.
    expect((await client.text(leadPath)).body).not.toContain(action);
    const next = await ingestInbox(t.cloud, device, report, { env: {} });
    const after = (await client.text(leadPath)).body;
    expect(after).toContain(`action="/admin/jobs/${next.reply_jobs[0]}/cancel"`);
    expect(after.match(/\/cancel"/g)).toHaveLength(1);
  });

  it('shows on the job page of a waiting reply with what it does; pressing it there returns to the job, whose history shows who stopped it', async () => {
    const { job } = await queuedReply();
    const staff = await staffOf(t.tenantId, 'operator');
    const { client, csrf } = await signIn(staff);
    const jobPath = `/admin/jobs/${job['job_id']}`;
    const page = await client.text(jobPath);
    expect(page.body).toContain(`action="/admin/jobs/${job['job_id']}/cancel"`);
    expect(page.body).toContain('Nothing has been sent yet.');

    const res = await client.postForm(`/admin/jobs/${job['job_id']}/cancel`, { csrf, back: 'job' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(jobPath);
    const after = (await client.text(jobPath)).body;
    expect(after).not.toContain('/cancel"');
    expect(after).toContain(AUDIT_ACTION_WORDS[REPLY_CANCEL_AUDIT_ACTION]!.replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
    expect(after).toContain(FAILURE_WORDS['CANCELLED_BY_STAFF']!.replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
    expect(after).toContain(staff.principal.userId);
  });

  it('has no button for a reply the box has picked up, or for a job that is not a reply', async () => {
    const { job, device, lead, createJobId } = await queuedReply();
    const { client } = await signIn(await staffOf(t.tenantId));
    await claimJob(t.cloud, device);
    expect((await jobRow(job['job_id']))!['state']).toBe('CLAIMED');
    expect((await client.text(`/admin/leads/${lead['lead_id']}`)).body).not.toContain('/cancel"');
    expect((await client.text(`/admin/jobs/${job['job_id']}`)).body).not.toContain('/cancel"');
    expect((await client.text(`/admin/jobs/${createJobId}`)).body).not.toContain('/cancel"');
  });

  it('refuses without the CSRF value, and shows plain words for a reply that is no longer waiting', async () => {
    const { job, device } = await queuedReply();
    const { client, csrf } = await signIn(await staffOf(t.tenantId));
    const before = await snapshot(job);
    const forged = await client.postForm(`/admin/jobs/${job['job_id']}/cancel`, { csrf: 'not-the-csrf', back: 'lead' });
    expect(forged.status).toBe(403);
    expect(await snapshot(job)).toEqual(before);

    await claimJob(t.cloud, device);
    const late = await client.postForm(`/admin/jobs/${job['job_id']}/cancel`, { csrf, back: 'lead' });
    expect(late.status).toBe(409);
    expect(await late.text()).toContain(ERROR_WORDS['JOB_NOT_QUEUED']!.replace(/'/g, '&#39;'));
    expect((await jobRow(job['job_id']))!['state']).toBe('CLAIMED');
  });

  it("is a not-found page for another dealership group's staff, and changes nothing", async () => {
    const { job } = await queuedReply();
    const other = await createTenant(t.cloud, `Other Group ${newId('x')}`);
    const { client, csrf } = await signIn(await staffOf(other.tenant_id));
    const before = await snapshot(job);
    const res = await client.postForm(`/admin/jobs/${job['job_id']}/cancel`, { csrf, back: 'job' });
    expect(res.status).toBe(404);
    expect(await snapshot(job)).toEqual(before);
  });
});
