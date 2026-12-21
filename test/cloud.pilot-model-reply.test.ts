// SIMULATED, testmarket only (task pil-5a-facebook-model-reply; D38, D40, gate P5). The ai-5 model reply for a Facebook
// pilot account behind META_LISTER_PILOT_MODEL_REPLY (absent: off). Every Facebook account is a row in the test
// database, every "send" is this test settling a SEND_REPLY job by hand (the read-back is SIMULATED), and the model is
// an in-process fake adapter: no real model API, no Facebook, no GHL, no G10, no cloudhost. Clocks are injected.
// Live use stays owner-gated (P3 activation per account, Trainer D-approved ACTIVE instructions, P7).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { attachConversationRuntime, resumeConversation, type ModelAdapter, type ModelCall, type ModelResult } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, pauseAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership, pausePlatform, resumeDealership, resumePlatform } from '../src/cloud/services/controls.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox, previewReply, replyText } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { approvePilotWork, parsePilotModelReplySetting, PILOT_MODEL_REPLY_SETTING } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { runUnknownWatch } from '../src/cloud/services/unknown-watch.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';

let t: TestCloud;
let counter = 0;
const admins = new Map<string, StaffPrincipal>();

/** Both settings the pilot model reply needs: the ai-5 runtime and the pilot switch. */
const ON = { META_LISTER_REPLY_PROVIDER: 'model', [PILOT_MODEL_REPLY_SETTING]: 'enabled' };
/** The ai-5 runtime alone: the pilot switch absent. */
const RUNTIME_ONLY = { META_LISTER_REPLY_PROVIDER: 'model' };

const INSTRUCTIONS = 'Be friendly and short. Offer a visit. PIL5A-ACTIVE-INSTRUCTIONS.';
const DRAFT_INSTRUCTIONS = 'PIL5A-DRAFT-ONLY-INSTRUCTIONS never to be used.';
const DRAFT = 'Hi there, yes the 2021 Toyota Camry SE is still here. What is the best phone number to reach you?';
const BUYER_PHONE = '214-555-0142';
const BUYER_EMAIL = 'pat.buyer@example.test';
const BUYER_TEXT = `Is this still available? Text me at ${BUYER_PHONE} or ${BUYER_EMAIL}`;

const content = (instructions: string): ConfigContent => ({
  instructions,
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
  exampleSets: [],
  replays: [],
});

// ---- the fake model (in process, no network) ----

const calls: ModelCall[] = [];
type Script = (call: ModelCall) => Promise<ModelResult> | ModelResult;
const answer = (o: Record<string, unknown>): Script => () => ({ ok: true, text: JSON.stringify({ intent: 'vehicle_availability', confidence: 0.9, ...o }) });
let script: Script = answer({ reply: DRAFT });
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
});
beforeEach(() => {
  calls.length = 0;
  script = answer({ reply: DRAFT });
});
afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});
afterAll(async () => {
  attachConversationRuntime(t.cloud, null);
  await t.close();
});

// ---- fixtures (as in test/cloud.pilot-unattended-wiring.test.ts) ----

const BASE = new Date('2026-11-18T16:00:00Z'); // 10:00 in America/Chicago, day 1 of the ramp
const at = (hours: number) => new Date(BASE.getTime() + hours * 3_600_000);
const id = (row: Row) => row['account_id'] as string;

async function adminOf(tenantId: string): Promise<StaffPrincipal> {
  const known = admins.get(tenantId);
  if (known) return known;
  const staff = principalForUser(await createStaffUser(t.cloud, { tenantId, email: `owner-${++counter}@pil5a.test`, role: 'tenant_admin', password: 'owner-pass-SECRET-5a' }));
  admins.set(tenantId, staff);
  return staff;
}

async function dealership(tenantId = t.tenantId): Promise<string> {
  const d = (await createDealership(t.cloud, tenantId, `Pil5a Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  return d;
}

interface Opts {
  tenantId?: string;
  repliesPerHour?: number;
  /** false: the account is listed but its policy stays SUPERVISED (per-action approvals, pil-3). */
  unattended?: boolean;
}

/** A READY, listed Facebook pilot account with one live (SIMULATED) listing the planner made. */
async function pilotListing(opts: Opts = {}) {
  const tenantId = opts.tenantId ?? t.tenantId;
  const owner = await adminOf(tenantId);
  const d = await dealership(tenantId);
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Pilot Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `pil5a.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  // #458 (owner, 2026-12-12): automatic replies only in AUTO; these tests are about the automatic model reply.
  await t.cloud.db.query("UPDATE accounts SET reply_mode = 'AUTO' WHERE account_id = $1", [id(account)]);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, owner, id(account), {
    allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'],
    daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }],
    active_hours: '00:00-24:00',
    replies_per_hour: opts.repliesPerHour ?? 10,
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'pil-5a SIMULATED run 2026-11-19' }, BASE);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, owner, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
  const externalId = `fb_sim_5a_${++counter}`;
  const envelope = await claimJob(t.cloud, device);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, envelope!.job_id, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
  if (opts.unattended === false) await setPilotUnattended(t.cloud, t.admin, id(account), { on: false, reason: 'supervised (test)' }, BASE);
  return { device, account, dealershipId: d, tenantId, owner, externalId };
}

const thread = (externalListingId: string, n = 1, body = BUYER_TEXT): InboxThread => ({
  external_thread_id: `fbt_${externalListingId}_${n}`,
  external_listing_id: externalListingId,
  buyer_handle: `Buyer ${n}`,
  messages: [{ external_message_id: `fbm_${externalListingId}_${n}`, direction: 'IN', body, sent_at: '2026-11-18T15:00:00.000Z' }],
});
const reportOf = (account: Row, ...threads: InboxThread[]) => ({ account_id: id(account), threads });
const ingest = (device: DevicePrincipal, report: ReturnType<typeof reportOf>, env: Record<string, string>, hours = 1) =>
  ingestInbox(t.cloud, device, report, { now: () => at(hours), env });

const replies = (accountId: string) => t.cloud.db.query('SELECT * FROM jobs WHERE account_id = $1 AND kind = $2 ORDER BY created_at, job_id', [accountId, 'SEND_REPLY']);
const usage = (accountId: string) => t.cloud.db.query("SELECT * FROM pilot_usage WHERE account_id = $1 AND kind = 'SEND_REPLY'", [accountId]);
const leadOf = async (accountId: string) => (await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1', [accountId]))!;
/** This account's audit rows of one action (the fixtures share a tenant, so rows are matched by account). */
const auditsFor = (accountId: string, action: string) =>
  t.cloud.db.query("SELECT * FROM audit_events WHERE data->>'account_id' = $1 AND action = $2 ORDER BY at, audit_id", [accountId, action]);
/** Every audit row of this account's tenant written since `since`, as text. */
const auditText = async (tenantId: string, since: Date) =>
  JSON.stringify(await t.cloud.db.query('SELECT action, actor_id, target, data FROM audit_events WHERE tenant_id = $1 AND at >= $2', [tenantId, since]));
const templateFor = (n: number) => (listingLike: Row) => replyText(`Buyer ${n}`, listingLike);

async function listingRow(accountId: string): Promise<Row> {
  return (await t.cloud.db.one(
    `SELECT l.*, v.year, v.make, v.model, v.trim, v.price_cents, v.status AS vehicle_status FROM listings l JOIN vehicles v ON v.vehicle_id = l.vehicle_id WHERE l.account_id = $1`,
    [accountId],
  ))!;
}

function expectNoSecretsOrBuyerText(text: string) {
  expect(text).not.toContain(BUYER_PHONE);
  expect(text).not.toContain(BUYER_EMAIL);
  expect(text).not.toContain('Is this still available?');
  expect(text).not.toContain(INSTRUCTIONS);
  expect(text).not.toContain(DRAFT);
  expect(text).not.toContain('owner-pass-SECRET-5a');
}

// ---- the setting ----

describe('the setting', () => {
  it('is off unless exactly enabled', () => {
    expect(parsePilotModelReplySetting(undefined)).toEqual({ enabled: false });
    expect(parsePilotModelReplySetting('')).toEqual({ enabled: false });
    expect(parsePilotModelReplySetting('disabled')).toEqual({ enabled: false });
    expect(parsePilotModelReplySetting(' enabled ')).toEqual({ enabled: true });
    const bad = parsePilotModelReplySetting('yes-please');
    expect(bad).toEqual({ problem: `${PILOT_MODEL_REPLY_SETTING} must be enabled or disabled` });
    expect(JSON.stringify(bad)).not.toContain('yes-please');
  });
});

// ---- before any ACTIVE configuration exists ----

describe('with only a DRAFT assistant configuration (D38: no model reply from instructions that are not ACTIVE)', () => {
  beforeAll(async () => {
    await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content(DRAFT_INSTRUCTIONS) });
  });

  it('the setting on gives the template reply; the model is never called', async () => {
    const { device, account, externalId } = await pilotListing();
    const r = await ingest(device, reportOf(account, thread(externalId)), ON);
    expect(r.reply_jobs).toHaveLength(1);
    expect((await replies(id(account))).map((j) => j['payload']['text'])).toEqual([templateFor(1)(await listingRow(id(account)))]);
    expect(calls).toEqual([]);
  });
});

// ---- with an ACTIVE global configuration ----

describe('with an ACTIVE assistant configuration', () => {
  beforeAll(async () => {
    const g = await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content(INSTRUCTIONS) });
    await activateConfigVersion(t.cloud, t.admin, g.version_id, { reviewNote: 'pil-5a test configuration.' });
  });

  it('setting absent: exactly the template path, the model never called (runtime on or off)', async () => {
    for (const env of [{}, RUNTIME_ONLY, { ...RUNTIME_ONLY, [PILOT_MODEL_REPLY_SETTING]: 'disabled' }, { ...RUNTIME_ONLY, [PILOT_MODEL_REPLY_SETTING]: 'yes-please' }]) {
      const { device, account, externalId } = await pilotListing();
      const r = await ingest(device, reportOf(account, thread(externalId)), env);
      expect(r.reply_jobs).toHaveLength(1);
      const [job] = await replies(id(account));
      expect(job!['payload']['text']).toBe(templateFor(1)(await listingRow(id(account))));
      expect(await usage(id(account))).toHaveLength(1);
    }
    expect(calls).toEqual([]);
  });

  it('setting on without the ai-5 runtime selected: the template path', async () => {
    const { device, account, externalId } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)), { [PILOT_MODEL_REPLY_SETTING]: 'enabled' });
    expect((await replies(id(account))).map((j) => j['payload']['text'])).toEqual([templateFor(1)(await listingRow(id(account)))]);
    expect(calls).toEqual([]);
  });

  it('setting on, all conditions met: one model reply through SEND_REPLY, counted by the ramp, settled by read-back; a repeat calls nothing', async () => {
    const since = new Date(Date.now() - 1000);
    const { device, account, externalId, tenantId, dealershipId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    const r = await ingest(device, report, ON);
    expect(r).toMatchObject({ new_messages: 1, new_leads: 1 });
    expect(r.reply_jobs).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.system).toContain(INSTRUCTIONS);
    expect(calls[0]!.system).not.toContain(DRAFT_INSTRUCTIONS);

    const [job] = await replies(id(account));
    expect(job).toMatchObject({ job_id: r.reply_jobs[0], state: 'QUEUED', tenant_id: tenantId, dealership_id: dealershipId, device_id: device.deviceId });
    const lead = await leadOf(id(account));
    expect(job!['payload']).toMatchObject({ lead_id: lead['lead_id'], external_thread_id: `fbt_${externalId}_1`, in_reply_to_external_message_id: `fbm_${externalId}_1`, text: DRAFT });
    expect(await usage(id(account))).toHaveLength(1);
    expect(await auditsFor(id(account), 'PILOT_MODEL_REPLY_QUEUED')).toHaveLength(1);
    const used = await auditsFor(id(account), 'PILOT_UNATTENDED_USED');
    expect(used.filter((a) => a['target'] === job!['job_id'])).toHaveLength(1);

    // The same report again: no second model call, no second job.
    expect((await ingest(device, report, ON, 1.1)).reply_jobs).toEqual([]);
    expect(calls).toHaveLength(1);

    // The box sends it and reads it back (SIMULATED).
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.job_id).toBe(job!['job_id']);
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: {} });
    expect((await replies(id(account)))[0]).toMatchObject({ state: 'VERIFIED' });
    expect(await leadOf(id(account))).toMatchObject({ status: 'REPLIED' });
    expect((await ingest(device, report, ON, 1.2)).reply_jobs).toEqual([]);
    expect(calls).toHaveLength(1);

    expectNoSecretsOrBuyerText(await auditText(tenantId, since));
  });

  it('the ramp still counts it: beyond the hourly limit the model is not called and nothing is queued; an hour later it is', async () => {
    const { device, account, externalId } = await pilotListing({ repliesPerHour: 1 });
    const report = reportOf(account, thread(externalId, 1), thread(externalId, 2));
    const first = await ingest(device, report, ON, 1);
    expect(first.reply_jobs).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(await usage(id(account))).toHaveLength(1);
    expect(await ingest(device, report, ON, 1.5)).toMatchObject({ reply_jobs: [] });
    expect(calls).toHaveLength(1);
    const later = await ingest(device, report, ON, 2.01);
    expect(later.reply_jobs).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect((await replies(id(account))).map((j) => j['payload']['text'])).toEqual([DRAFT, DRAFT]);
  });

  describe('a model failure sends no model text and never a blind resend (chosen: no reply, the lead paused for staff, an audit row)', () => {
    const failures: [string, Script, string][] = [
      ['a model error', () => ({ ok: false, code: 'PROVIDER_ERROR', message: 'boom' }), 'MODEL_PROVIDER_ERROR'],
      ['a timeout', () => ({ ok: false, code: 'TIMEOUT', message: 'took too long' }), 'MODEL_TIMEOUT'],
      ['an empty draft', answer({ reply: '' }), 'MODEL_'],
      ['an invalid answer', () => ({ ok: true, text: 'this is not json at all' }), 'MODEL_'],
      ['an adapter that throws', () => Promise.reject(new Error(`leak ${BUYER_PHONE}`)), ''],
    ];
    for (const [name, failing, reason] of failures) {
      it(`${name}: no SEND_REPLY job, no template, no usage, PILOT_MODEL_REPLY_NOT_SENT; later reports call nothing until staff resume`, async () => {
        const since = new Date(Date.now() - 1000);
        const { device, account, externalId, tenantId, owner } = await pilotListing();
        const report = reportOf(account, thread(externalId));
        script = failing;
        const r = await ingest(device, report, ON);
        expect(r).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
        expect(await replies(id(account))).toEqual([]);
        expect(await usage(id(account))).toEqual([]);
        expect(calls).toHaveLength(1);
        const lead = await leadOf(id(account));
        expect(lead['status']).toBe('NEEDS_REVIEW');
        const notSent = await auditsFor(id(account), 'PILOT_MODEL_REPLY_NOT_SENT');
        expect(notSent).toHaveLength(1);
        expect(notSent[0]).toMatchObject({ target: lead['lead_id'] });
        expect(String(notSent[0]!['data']['reason'])).toContain(reason);
        expect(await claimJob(t.cloud, device)).toBeNull();

        // The box reports the same thread again: nothing is drafted or sent.
        script = answer({ reply: DRAFT });
        expect((await ingest(device, report, ON, 1.2)).reply_jobs).toEqual([]);
        expect(calls).toHaveLength(1);
        expect(await replies(id(account))).toEqual([]);
        expectNoSecretsOrBuyerText(await auditText(tenantId, since));

        // Recovery: staff resume the conversation; the next report drafts once and queues it.
        await resumeConversation(t.cloud, owner, lead['lead_id']);
        expect((await ingest(device, report, ON, 1.3)).reply_jobs).toHaveLength(1);
        expect(calls).toHaveLength(2);
        expect((await replies(id(account))).map((j) => j['payload']['text'])).toEqual([DRAFT]);
      });
    }
  });

  it('a draft that fails the output checks is not sent', async () => {
    const { device, account, externalId, tenantId } = await pilotListing();
    script = answer({ reply: 'It is yours for $1. We guarantee your financing approval today!' });
    expect((await ingest(device, reportOf(account, thread(externalId)), ON)).reply_jobs).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
    expect((await leadOf(id(account)))['status']).toBe('NEEDS_REVIEW');
    expect(await auditsFor(id(account), 'PILOT_MODEL_REPLY_NOT_SENT')).toHaveLength(1);
  });

  it('a DRAFT dealership override is never used: the model gets only the ACTIVE instructions', async () => {
    const { device, account, externalId, dealershipId } = await pilotListing();
    await createConfigDraft(t.cloud, t.admin, { dealershipId, content: content(DRAFT_INSTRUCTIONS) });
    expect((await ingest(device, reportOf(account, thread(externalId)), ON)).reply_jobs).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.system).toContain(INSTRUCTIONS);
    expect(calls[0]!.system).not.toContain(DRAFT_INSTRUCTIONS);
  });

  describe('pause and stop take effect before the send', () => {
    it('a paused account (M10) gets no model call and no reply; once READY again the next report gets one', async () => {
      const { device, account, externalId } = await pilotListing();
      const report = reportOf(account, thread(externalId));
      await pauseAccount(t.cloud.db, id(account), 'security check (test)');
      expect((await ingest(device, report, ON)).reply_jobs).toEqual([]);
      expect(calls).toEqual([]);
      await setAccountReady(t.cloud, t.admin, id(account));
      expect((await ingest(device, report, ON, 2)).reply_jobs).toHaveLength(1);
      expect(calls).toHaveLength(1);
    });

    it('a dealership stop: no model call, no reply; after the resume the next report gets one', async () => {
      const { device, account, externalId, dealershipId, owner } = await pilotListing();
      const report = reportOf(account, thread(externalId));
      await pauseDealership(t.cloud, owner, dealershipId, 'emergency stop (test)');
      try {
        expect((await ingest(device, report, ON)).reply_jobs).toEqual([]);
        expect(calls).toEqual([]);
        expect(await replies(id(account))).toEqual([]);
      } finally {
        await resumeDealership(t.cloud, owner, dealershipId, 'resume (test)');
      }
      expect((await ingest(device, report, ON, 2)).reply_jobs).toHaveLength(1);
    });

    it('a platform pause: no model call, no reply', async () => {
      const { device, account, externalId } = await pilotListing();
      await pausePlatform(t.cloud, t.admin, 'platform pause (test)');
      try {
        expect((await ingest(device, reportOf(account, thread(externalId)), ON)).reply_jobs).toEqual([]);
        expect(calls).toEqual([]);
      } finally {
        await resumePlatform(t.cloud, t.admin, 'resume (test)');
      }
    });

    for (const [name, stop] of [
      ['the account is paused', async (a: Row) => pauseAccount(t.cloud.db, id(a), 'restriction (test)')],
      ['the dealership is stopped', async (a: Row, owner: StaffPrincipal) => void (await pauseDealership(t.cloud, owner, a['dealership_id'], 'stop (test)'))],
      ['the unattended policy is turned off', async (a: Row) => void (await setPilotUnattended(t.cloud, t.admin, id(a), { on: false, reason: 'off (test)' }, BASE))],
    ] as const) {
      it(`while the model drafts, ${name}: the draft is not queued (audit row), no usage`, async () => {
        const { device, account, externalId, tenantId, owner } = await pilotListing();
        script = async (call) => {
          await stop(account, owner);
          return answer({ reply: DRAFT })(call);
        };
        try {
          expect((await ingest(device, reportOf(account, thread(externalId)), ON)).reply_jobs).toEqual([]);
          expect(calls).toHaveLength(1);
          expect(await replies(id(account))).toEqual([]);
          expect(await usage(id(account))).toEqual([]);
          const notSent = await auditsFor(id(account), 'PILOT_MODEL_REPLY_NOT_SENT');
          expect(notSent).toHaveLength(1);
          expectNoSecretsOrBuyerText(JSON.stringify(notSent));
        } finally {
          await resumeDealership(t.cloud, owner, account['dealership_id'], 'resume (test)').catch(() => undefined);
        }
      });
    }
  });

  it('a reply whose outcome is UNKNOWN is never drafted or sent again', async () => {
    const { device, account, externalId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    const r = await ingest(device, report, ON);
    expect(r.reply_jobs).toHaveLength(1);
    const envelope = await claimJob(t.cloud, device);
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', result: {} });
    expect((await replies(id(account)))[0]).toMatchObject({ state: 'UNKNOWN' });
    for (const hours of [1.5, 3, 30]) expect((await ingest(device, report, ON, hours)).reply_jobs).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(await replies(id(account))).toHaveLength(1);
    expect(await usage(id(account))).toHaveLength(1);
    const handed = await claimJob(t.cloud, device);
    expect(handed?.job_id).not.toBe(envelope!.job_id);
  });

  // D89 (owner 2026-12-07, after live job_0mxdmv3qw7fd0d3a977f62058: refused before anything was typed, and that buyer
  // message then never got another reply). A reply that ended FAILED sent nothing; it is asked for again on the next
  // reads with its own stored text, at most MAX_REPLY_TRIES tickets, within REPLY_RETRY_HOURS of the last failure.
  const notSent = async (device: DevicePrincipal) => {
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.kind).toBe('SEND_REPLY');
    await completeJob(t.cloud, device, envelope!.job_id, {
      attempt_no: envelope!.attempt_no,
      outcome: 'FAILED_NOT_SENT',
      reason: 'PRECONDITION_FAILED',
      result: { error: 'Error: FACEBOOK_REPLY_UNREADABLE:HISTORY_INCOMPLETE', code: 'FACEBOOK_REPLY_UNREADABLE:HISTORY_INCOMPLETE' },
    });
  };

  it('a reply that was not sent is sent again with the same text on the next reads, twice at most; the model is not called again', async () => {
    const { device, account, externalId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    expect((await ingest(device, report, ON)).reply_jobs).toHaveLength(1);
    await notSent(device);
    const again = await ingest(device, report, ON, 1.2);
    expect(again.reply_jobs).toHaveLength(1);
    await notSent(device);
    expect((await ingest(device, report, ON, 1.4)).reply_jobs).toHaveLength(1);
    await notSent(device);
    // Three tickets: the buyer message now waits for staff, as every failed reply did before D89.
    for (const hours of [1.6, 3]) expect((await ingest(device, report, ON, hours)).reply_jobs).toEqual([]);
    const all = await replies(id(account));
    expect(all.map((j) => j['state'])).toEqual(['FAILED', 'FAILED', 'FAILED']);
    expect(new Set(all.map((j) => j['operation_id'])).size).toBe(1);
    expect(all.map((j) => j['payload']['text'])).toEqual([DRAFT, DRAFT, DRAFT]);
    expect(calls).toHaveLength(1);
    expect(await usage(id(account))).toHaveLength(3); // each try counts against the account's reply limits
  });

  it('a reply that was not sent is not sent again once its last failure is older than the retry window', async () => {
    const { device, account, externalId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    expect((await ingest(device, report, ON)).reply_jobs).toHaveLength(1);
    await notSent(device);
    await t.cloud.db.query("UPDATE jobs SET finished_at = now() - interval '7 hours' WHERE account_id = $1 AND kind = 'SEND_REPLY'", [id(account)]);
    expect((await ingest(device, report, ON, 2)).reply_jobs).toEqual([]);
    expect(await replies(id(account))).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('a reply that was not sent is not sent again while the conversation is paused for staff', async () => {
    const { device, account, externalId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    expect((await ingest(device, report, ON)).reply_jobs).toHaveLength(1);
    await notSent(device);
    await t.cloud.db.query("UPDATE leads SET status = 'NEEDS_REVIEW' WHERE account_id = $1", [id(account)]);
    expect((await ingest(device, report, ON, 2)).reply_jobs).toEqual([]);
    expect(await replies(id(account))).toHaveLength(1);
  });

  /** D94: the reply ends UNKNOWN `hoursAgo`, then three spaced looks read the chat and do not find it. */
  const sentThenNeverFound = async (device: DevicePrincipal, hoursAgo: number) => {
    const envelope = (await claimJob(t.cloud, device))!;
    expect(envelope.kind).toBe('SEND_REPLY');
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', result: { found: false } });
    const ended = Date.now() - hoursAgo * 3_600_000;
    await t.cloud.db.query('UPDATE jobs SET updated_at = $2 WHERE job_id = $1', [envelope.job_id, new Date(ended)]);
    for (const minutes of [0, 15, 60]) {
      const now = new Date(ended + minutes * 60_000);
      await runUnknownWatch(t.cloud, now);
      const look = (await claimJob(t.cloud, device))!;
      expect(look.kind).toBe('VERIFY_OPERATION');
      await completeJob(t.cloud, device, look.job_id, { attempt_no: look.attempt_no, outcome: 'VERIFIED', result: { present: false, absence_definitive: false } });
      await t.cloud.db.query('UPDATE jobs SET finished_at = $2 WHERE job_id = $1', [look.job_id, now]);
    }
    const sweep = await runUnknownWatch(t.cloud, new Date(ended + 61 * 60_000));
    expect(sweep.settled).toEqual([{ jobId: envelope.job_id, happened: false, because: 'LOOKED_AND_NOT_THERE' }]);
  };

  it('D94: a reply three looks did not find is sent again with the same text', async () => {
    const { device, account, externalId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    expect((await ingest(device, report, ON)).reply_jobs).toHaveLength(1);
    await sentThenNeverFound(device, 1.1);
    expect((await ingest(device, report, ON, 1.2)).reply_jobs).toHaveLength(1);
    const all = await replies(id(account));
    expect(all.map((j) => [j['state'], j['payload']['text']])).toEqual([['FAILED', DRAFT], ['QUEUED', DRAFT]]);
    expect(calls).toHaveLength(1);
  });

  it('D94: a reply settled as not sent long after it was written is not sent late', async () => {
    const { device, account, externalId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    expect((await ingest(device, report, ON)).reply_jobs).toHaveLength(1);
    await sentThenNeverFound(device, 7);
    expect((await ingest(device, report, ON, 2)).reply_jobs).toEqual([]);
    expect(await replies(id(account))).toHaveLength(1);
  });

  it('D88/#344: an UNKNOWN reply holds a later reply on the same chat at hand-out, and only that chat', async () => {
    const { device, account, externalId } = await pilotListing();
    const r = await ingest(device, reportOf(account, thread(externalId)), ON);
    expect(r.reply_jobs).toHaveLength(1);
    const envelope = await claimJob(t.cloud, device);
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'UNKNOWN', result: {} });
    // A later reply on the same chat (same target_key), and one on another chat, both QUEUED.
    const queueReply = async (suffix: string, targetKey: string) => {
      await t.cloud.db.query(
        `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
         SELECT operation_id || $1, tenant_id, dealership_id, account_id, kind, operation_key || $1, $2, payload, payload_hash, 'PENDING'
         FROM business_operations WHERE operation_id = $3`,
        [suffix, targetKey, envelope!.operation_id],
      );
      await t.cloud.db.query(
        `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state, priority)
         SELECT job_id || $1, tenant_id, dealership_id, device_id, account_id, operation_id || $1, kind, $2, has_side_effect, payload, payload_hash, 'QUEUED', priority
         FROM jobs WHERE job_id = $3`,
        [suffix, targetKey, envelope!.job_id],
      );
      return `${envelope!.job_id}${suffix}`;
    };
    const sameKey = (await t.cloud.db.one<{ k: string }>('SELECT target_key AS k FROM jobs WHERE job_id = $1', [envelope!.job_id]))!.k;
    await queueReply('_same', sameKey);
    const other = await queueReply('_other', `${sameKey}:another-chat`);
    const handed = await claimJob(t.cloud, device);
    expect(handed?.job_id).toBe(other);
    await beginSend(t.cloud, device, handed!.job_id, handed!.attempt_no);
    await completeJob(t.cloud, device, handed!.job_id, { attempt_no: handed!.attempt_no, outcome: 'VERIFIED', result: {} });
    // The same chat's later reply stays QUEUED while the earlier one is UNKNOWN; nothing is sent again.
    expect(await claimJob(t.cloud, device)).toBeNull();
    expect((await t.cloud.db.one<{ state: string }>('SELECT state FROM jobs WHERE job_id = $1', [`${envelope!.job_id}_same`]))!.state).toBe('QUEUED');
    expect((await t.cloud.db.one<{ state: string }>('SELECT state FROM jobs WHERE job_id = $1', [envelope!.job_id]))!.state).toBe('UNKNOWN');
  });

  it('a SUPERVISED pilot account (per-action approvals) gets no automatic model reply, and the system never uses an owner approval', async () => {
    const { device, account, externalId, owner } = await pilotListing({ unattended: false });
    const report = reportOf(account, thread(externalId));
    expect((await ingest(device, report, ON)).reply_jobs).toEqual([]);
    const lead = await leadOf(id(account));
    const preview = await previewReply(t.cloud, owner, { leadId: lead['lead_id'], text: DRAFT });
    await approvePilotWork(t.cloud, owner, { accountId: id(account), kind: 'SEND_REPLY', payloadSha256: preview.payload_sha256 });
    expect((await ingest(device, report, ON, 1.1)).reply_jobs).toEqual([]);
    expect(calls).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
    expect(await t.cloud.db.query('SELECT * FROM pilot_approvals WHERE account_id = $1 AND used_job_id IS NOT NULL', [id(account)])).toEqual([]);
  });

  it("tenant isolation: each tenant's model reply uses only its own thread, rows and audit; another tenant's box gets 404", async () => {
    const tenantB = (await createTenant(t.cloud, `Pil5a Tenant B ${newId('x')}`))['tenant_id'] as string;
    const a = await pilotListing();
    const b = await pilotListing({ tenantId: tenantB });
    const ta = thread(a.externalId, 1, 'A-ONLY question about the Camry?');
    const tb = thread(b.externalId, 1, 'B-ONLY question about the Camry?');
    await ingest(a.device, reportOf(a.account, ta), ON);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0])).toContain('A-ONLY');
    expect(JSON.stringify(calls[0])).not.toContain('B-ONLY');
    await ingest(b.device, reportOf(b.account, tb), ON);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1])).toContain('B-ONLY');
    expect(JSON.stringify(calls[1])).not.toContain('A-ONLY');
    const [ja] = await replies(id(a.account));
    const [jb] = await replies(id(b.account));
    expect(ja).toMatchObject({ tenant_id: a.tenantId, dealership_id: a.dealershipId, device_id: a.device.deviceId });
    expect(jb).toMatchObject({ tenant_id: tenantB, dealership_id: b.dealershipId, device_id: b.device.deviceId });
    const queuedB = await auditsFor(id(b.account), 'PILOT_MODEL_REPLY_QUEUED');
    expect(queuedB).toHaveLength(1);
    expect(queuedB[0]).toMatchObject({ tenant_id: tenantB });
    expect(JSON.stringify(queuedB)).not.toContain(id(a.account));
    // Tenant B's box cannot report tenant A's account.
    await expect(ingest(b.device, reportOf(a.account, thread(a.externalId, 2)), ON)).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(2);
  });
});
