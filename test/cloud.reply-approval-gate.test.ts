// SIMULATED, test database only (issue #458, owner decision 2026-12-12: every outgoing Marketplace reply needs a person's
// approval). Every Facebook account is a row here, every "send" is a SEND_REPLY job this test looks at or claims as a fake
// box, and the model is an in-process fake adapter: no real model API, no Facebook, no GHL.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { attachConversationRuntime, type ModelAdapter, type ModelCall, type ModelResult } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { AUDIT_ACTION_WORDS, FAILURE_WORDS, lookupWord } from '../src/cloud/dashboard/words.js';
import { startCloudServer } from '../src/cloud/server.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox, queueBookingConfirmation } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob, requestReconcile } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { addSalespersonAccount } from '../src/cloud/services/onboarding.js';
import { PILOT_MODEL_REPLY_SETTING } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import {
  countWaitingReplies,
  draftReplyAgain,
  listReplyCards,
  replyProgress,
  REPLY_PROGRESS_WORDS,
  requestHintedInboxSync,
  retireUnlinkedReplyDrafts,
  sendReplyDraft,
  setReplyMode,
} from '../src/cloud/services/reply-drafts.js';
import { createDealership, createStaffUser, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';
import { CookieClient } from './helpers/http-client.js';

let t: TestCloud;
let counter = 0;
const RUNTIME_ONLY = { META_LISTER_REPLY_PROVIDER: 'model' };
const MODEL_REPLIES = { ...RUNTIME_ONLY, [PILOT_MODEL_REPLY_SETTING]: 'enabled' };
const DRAFT = 'Hi there, yes it is still here. When would you like to see it?';

const calls: ModelCall[] = [];
type Script = (call: ModelCall) => Promise<ModelResult> | ModelResult;
const answer: Script = () => ({ ok: true, text: JSON.stringify({ intent: 'vehicle_availability', confidence: 0.9, reply: DRAFT }) });
let script: Script = answer;
const adapter: ModelAdapter = { api: 'anthropic', complete: async (call) => (calls.push(call), script(call)) };

const content = (): ConfigContent => ({
  instructions: 'Be short. APPROVAL-GATE-TEST.',
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
  exampleSets: [],
  replays: [],
});

beforeAll(async () => {
  t = await openTestCloud();
  attachConversationRuntime(t.cloud, { adapter });
  const g = await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content() });
  await activateConfigVersion(t.cloud, t.admin, g.version_id, { reviewNote: '#458 test configuration.' });
});
beforeEach(() => {
  calls.length = 0;
  script = answer;
});
afterEach(async () => {
  await setFacebookPostingList(t.cloud, []);
  t.cloud.config.pilotUnattended = false;
});
afterAll(async () => {
  attachConversationRuntime(t.cloud, null);
  await t.close();
});

const BASE = new Date('2026-11-18T16:00:00Z');
const at = (hours: number) => new Date(BASE.getTime() + hours * 3_600_000);
const id = (row: Row) => row['account_id'] as string;

async function adminOf(tenantId: string): Promise<StaffPrincipal> {
  return principalForUser(await createStaffUser(t.cloud, { tenantId, email: `gate-${++counter}@approval.test`, role: 'tenant_admin', password: 'gate-pass-APPROVAL-1' }));
}

/** A READY Facebook account, posting on, one live (SIMULATED) listing, its unattended policy ON with SEND_REPLY allowed. */
async function pilotListing(mode: 'OFF' | 'REVIEW' | 'AUTO', opts: { kinds?: string[] } = {}) {
  const owner = await adminOf(t.tenantId);
  const d = (await createDealership(t.cloud, t.tenantId, `Gate Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Gate Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `gate.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), id(account)]);
  t.cloud.config.pilotUnattended = true;
  const kinds = opts.kinds ?? ['CREATE_LISTING', 'SEND_REPLY'];
  await setPilotPolicy(t.cloud, owner, id(account), {
    allowed_kinds: kinds,
    daily_ramp: [Object.fromEntries(kinds.map((k) => [k, 10]))],
    active_hours: '00:00-24:00',
    replies_per_hour: 10,
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: '#458 SIMULATED' }, BASE);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, owner, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
  const externalId = `fb_sim_gate_${++counter}`;
  const envelope = await claimJob(t.cloud, device);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, envelope!.job_id, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
  await setReplyMode(t.cloud, owner, id(account), mode);
  return { device, account, dealershipId: d, owner, externalId };
}

const thread = (externalListingId: string | null, n = 1, m = 1): InboxThread => ({
  external_thread_id: `fbt_${externalListingId ?? 'theirs'}_${n}`,
  external_listing_id: externalListingId,
  buyer_handle: `Pat Buyer${n}`,
  messages: Array.from({ length: m }, (_, i) => ({
    external_message_id: `fbm_${externalListingId ?? 'theirs'}_${n}_${i + 1}`,
    direction: 'IN' as const,
    body: `Is it still available? (${i + 1})`,
    sent_at: new Date(Date.parse('2026-11-18T15:00:00.000Z') + (i + 1) * 60_000).toISOString(),
  })),
});
const ingest = (device: DevicePrincipal, account: Row, threads: InboxThread[], env: Record<string, string> = {}, hours = 1) =>
  ingestInbox(t.cloud, device, { account_id: id(account), threads }, { now: () => at(hours), env });
const replies = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SEND_REPLY' ORDER BY created_at, job_id", [accountId]);
const drafts = (accountId: string) => t.cloud.db.query('SELECT * FROM reply_drafts WHERE account_id = $1 ORDER BY created_at, draft_id', [accountId]);
const leadOf = async (accountId: string, threadId: string) => (await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1 AND external_thread_id = $2', [accountId, threadId]))!;
const claimReply = async (device: DevicePrincipal) => {
  const envelope = await claimJob(t.cloud, device);
  return envelope?.kind === 'SEND_REPLY' ? envelope : null;
};

async function refusal(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (err) {
    const e = err as { status?: number; code?: string };
    return { status: e.status ?? 0, code: e.code ?? String(err) };
  }
  throw new Error('expected a refusal');
}

// ---- 1. ownership (#441): only a conversation tied to one of our listings is drafted, shown or sent ----

describe('ownership: an unlinked conversation is never drafted, shown or sent (#441)', () => {
  it('REVIEW: a thread about a listing that is not ours gets no draft, no model call, no card and no job; the lead stays for staff', async () => {
    const { device, account, owner } = await pilotListing('REVIEW');
    await ingest(device, account, [thread(null)], MODEL_REPLIES);
    expect(calls).toEqual([]);
    expect(await drafts(id(account))).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
    expect(await leadOf(id(account), 'fbt_theirs_1')).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null });
    expect((await listReplyCards(t.cloud, owner)).waiting.filter((c) => c.account_id === id(account))).toEqual([]);
  });

  it('an undecided draft of an unlinked lead (made before #458) leaves the queue, is marked not deleted, and cannot be sent or drafted again', async () => {
    const { device, account, owner } = await pilotListing('REVIEW');
    await ingest(device, account, [thread(null)]);
    const lead = await leadOf(id(account), 'fbt_theirs_1');
    const draftId = newId('rdr');
    await t.cloud.db.query(
      `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, text)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8)`,
      [draftId, lead['tenant_id'], lead['dealership_id'], id(account), lead['lead_id'], lead['external_thread_id'], 'fbm_theirs_1_1', DRAFT],
    );
    const before = await countWaitingReplies(t.cloud.db, owner);
    expect((await listReplyCards(t.cloud, owner)).waiting.some((c) => c.draft_id === draftId)).toBe(false);
    expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId, text: DRAFT }))).toMatchObject({ status: 409, code: 'LEAD_NOT_LINKED' });
    await t.cloud.db.query("UPDATE reply_drafts SET state = 'FAILED', text = NULL WHERE draft_id = $1", [draftId]);
    expect(await refusal(draftReplyAgain(t.cloud, owner, draftId, { env: RUNTIME_ONLY }))).toMatchObject({ status: 409, code: 'LEAD_NOT_LINKED' });
    expect(calls).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
    expect(await retireUnlinkedReplyDrafts(t.cloud.db)).toBeGreaterThanOrEqual(1);
    expect(await t.cloud.db.one('SELECT state, reason_code FROM reply_drafts WHERE draft_id = $1', [draftId])).toEqual({ state: 'STALE', reason_code: 'LEAD_NOT_LINKED' });
    expect(await countWaitingReplies(t.cloud.db, owner)).toBe(before);
  });
});

// ---- 2. every SEND_REPLY path needs a person's approval in REVIEW ----

describe('in REVIEW every reply needs an approved draft', () => {
  it('automatic replies (template and model) and hints queue no reply; the approved draft is the only job and the box gets it', async () => {
    const { device, account, owner, externalId } = await pilotListing('REVIEW');
    expect(await requestHintedInboxSync(t.cloud, device, id(account))).toMatchObject({ queued: true });
    await ingest(device, account, [thread(externalId, 1)], {});
    await ingest(device, account, [thread(externalId, 2)], MODEL_REPLIES);
    expect(await replies(id(account))).toEqual([]);
    const pending = (await drafts(id(account))).filter((d) => d['state'] === 'PENDING');
    expect(pending).toHaveLength(1); // the model draft; the template path drafts nothing by itself
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: pending[0]!['draft_id'], text: DRAFT });
    expect((await replies(id(account))).map((j) => j['job_id'])).toEqual([sent.job_id]);
    await t.cloud.db.query("UPDATE jobs SET state = 'CANCELLED' WHERE account_id = $1 AND kind = 'SYNC_INBOX' AND state = 'QUEUED'", [id(account)]);
    expect((await claimReply(device))?.job_id).toBe(sent.job_id);
  });

  it('a reply the model was writing when the account left AUTO is not queued', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    script = async (call) => {
      await setReplyMode(t.cloud, owner, id(account), 'REVIEW');
      return answer(call);
    };
    const r = await ingest(device, account, [thread(externalId)], MODEL_REPLIES);
    expect(calls).toHaveLength(1);
    expect(r.reply_jobs).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
  });

  it('a failed automatic reply is not retried and a booking confirmation is not queued after the switch', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [job] = await replies(id(account));
    expect(job).toBeDefined();
    // The box sent nothing (SIMULATED): the reply FAILED, which D89 would ask for again in AUTO.
    await t.cloud.db.query("UPDATE jobs SET state = 'FAILED', failure_reason = 'FAILED_NOT_SENT', finished_at = now() WHERE job_id = $1", [job!['job_id']]);
    await t.cloud.db.query("UPDATE business_operations SET state = 'FAILED' WHERE operation_id = $1", [job!['operation_id']]);
    await setReplyMode(t.cloud, owner, id(account), 'REVIEW');
    await ingest(device, account, [thread(externalId)], {}, 1.5);
    expect(await replies(id(account))).toHaveLength(1);
    const lead = await leadOf(id(account), `fbt_${externalId}_1`);
    const booked = await t.cloud.db.tx((tx) => queueBookingConfirmation(tx, t.cloud, lead['lead_id'], 'fbm_x_confirm', 'See you at 3pm.'));
    expect(booked).toEqual({ refused: 'REPLY_REVIEW' });
    expect(await replies(id(account))).toHaveLength(1);
  });

  it('an unapproved reply that slipped into the queue is never handed to the box; the next read cancels it and drafts instead', async () => {
    const { device, account, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [auto] = await replies(id(account));
    expect(auto).toMatchObject({ state: 'QUEUED' });
    // As if a read committed its reply just after the switch (no cancel ran for it).
    await t.cloud.db.query("UPDATE accounts SET reply_mode = 'REVIEW' WHERE account_id = $1", [id(account)]);
    expect(await claimReply(device)).toBeNull();
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 1.5);
    expect((await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [auto!['job_id']]))!['state']).toBe('CANCELLED');
    expect((await drafts(id(account))).map((d) => d['state'])).toEqual(['PENDING']);
  });
});

// ---- 2b. owner decision 2026-12-12: OFF blocks every automatic reply; automatic replies only in AUTO ----

describe('in OFF no automatic reply goes out, whatever the unattended policy allows', () => {
  it('the template and the model reply are refused at admission: no job, no model call, no draft', async () => {
    const { device, account, externalId } = await pilotListing('OFF');
    const template = await ingest(device, account, [thread(externalId, 1)], {});
    const model = await ingest(device, account, [thread(externalId, 2)], MODEL_REPLIES);
    expect(template.reply_jobs).toEqual([]);
    expect(model.reply_jobs).toEqual([]);
    expect(calls).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
    expect(await drafts(id(account))).toEqual([]);
  });

  it('a reply the model was writing when the account went from AUTO to OFF is not queued', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    script = async (call) => {
      await setReplyMode(t.cloud, owner, id(account), 'OFF');
      return answer(call);
    };
    const r = await ingest(device, account, [thread(externalId)], MODEL_REPLIES);
    expect(calls).toHaveLength(1);
    expect(r.reply_jobs).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
  });

  it('a failed automatic reply is not retried and a booking confirmation is not queued in OFF', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [job] = await replies(id(account));
    expect(job).toBeDefined();
    await t.cloud.db.query("UPDATE jobs SET state = 'FAILED', failure_reason = 'FAILED_NOT_SENT', finished_at = now() WHERE job_id = $1", [job!['job_id']]);
    await t.cloud.db.query("UPDATE business_operations SET state = 'FAILED' WHERE operation_id = $1", [job!['operation_id']]);
    await setReplyMode(t.cloud, owner, id(account), 'OFF');
    await ingest(device, account, [thread(externalId)], {}, 1.5);
    expect(await replies(id(account))).toHaveLength(1);
    const lead = await leadOf(id(account), `fbt_${externalId}_1`);
    const booked = await t.cloud.db.tx((tx) => queueBookingConfirmation(tx, t.cloud, lead['lead_id'], 'fbm_x_confirm', 'See you at 3pm.'));
    expect(booked).toEqual({ refused: 'PILOT_KIND_NOT_ALLOWED' });
    expect(await replies(id(account))).toHaveLength(1);
  });

  it('an automatic reply that slipped into the queue is never handed to the box while the account is OFF', async () => {
    const { device, account, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [auto] = await replies(id(account));
    expect(auto).toMatchObject({ state: 'QUEUED' });
    // As if a read committed its reply just after the switch (no cancel ran for it).
    await t.cloud.db.query("UPDATE accounts SET reply_mode = 'OFF' WHERE account_id = $1", [id(account)]);
    expect(await claimReply(device)).toBeNull();
    await ingest(device, account, [thread(externalId)], {}, 1.5);
    expect(await claimReply(device)).toBeNull();
    expect((await t.cloud.db.one('SELECT state FROM jobs WHERE job_id = $1', [auto!['job_id']]))!['state']).toBe('QUEUED');
    expect(await replies(id(account))).toHaveLength(1);
  });

  it('AUTO still sends the automatic reply (the only mode that does)', async () => {
    const { device, account, externalId } = await pilotListing('AUTO');
    const r = await ingest(device, account, [thread(externalId)], {});
    expect(r.reply_jobs).toHaveLength(1);
    await t.cloud.db.query("UPDATE jobs SET state = 'CANCELLED' WHERE account_id = $1 AND kind = 'SYNC_INBOX' AND state = 'QUEUED'", [id(account)]);
    expect((await claimReply(device))?.job_id).toBe(r.reply_jobs[0]);
  });
});

// ---- 3. leaving AUTO cancels the queued unapproved replies in the same transaction ----

describe('switching away from AUTO', () => {
  for (const to of ['REVIEW', 'OFF'] as const) {
    it(`AUTO -> ${to} cancels queued automatic replies, keeps approved ones and never touches a claimed one`, async () => {
      const { device, account, owner, externalId } = await pilotListing('AUTO');
      await ingest(device, account, [thread(externalId, 1), thread(externalId, 2)], {});
      const [first, second] = await replies(id(account));
      const claimed = await claimReply(device);
      expect(claimed?.job_id).toBe(first!['job_id']);
      const result = await setReplyMode(t.cloud, owner, id(account), to);
      expect(result.cancelled_reply_jobs).toEqual([second!['job_id']]);
      const state = async (jobId: string) => (await t.cloud.db.one('SELECT state, failure_reason FROM jobs WHERE job_id = $1', [jobId]))!;
      expect(await state(first!['job_id'])).toMatchObject({ state: 'CLAIMED' });
      expect(await state(second!['job_id'])).toEqual({ state: 'CANCELLED', failure_reason: 'REPLY_MODE_CHANGED' });
      const op = await t.cloud.db.one('SELECT state FROM business_operations WHERE operation_id = $1', [second!['operation_id']]);
      expect(op!['state']).toBe('CANCELLED');
      const audits = await t.cloud.db.query("SELECT data FROM audit_events WHERE action = 'REPLY_CANCELLED_BY_MODE_CHANGE' AND target = $1", [second!['job_id']]);
      expect(audits.map((a) => a['data'])).toEqual([expect.objectContaining({ account_id: id(account), from: 'AUTO', to })]);
    });
  }
});

// ---- 3b. review of PR #463: a reply a check found not sent comes back as a fresh job of the same operation ----

/** The account's queued inbox reads are dropped, so the next claim can only be a reply (or a check). */
const dropQueuedReads = (accountId: string) =>
  t.cloud.db.query("UPDATE jobs SET state = 'CANCELLED' WHERE account_id = $1 AND kind = 'SYNC_INBOX' AND state = 'QUEUED'", [accountId]);
const jobState = async (jobId: string) => (await t.cloud.db.one('SELECT state, failure_reason FROM jobs WHERE job_id = $1', [jobId]))!;

describe('an automatic reply a check found not sent, after the account left AUTO', () => {
  for (const to of ['REVIEW', 'OFF'] as const) {
    it(`AUTO -> ${to}: the fresh try of the same reply is never handed to the box${to === 'REVIEW' ? '; the next read stops it and drafts instead' : ''}`, async () => {
      const { device, account, owner, externalId } = await pilotListing('AUTO');
      await ingest(device, account, [thread(externalId)], {});
      await dropQueuedReads(id(account));
      const envelope = (await claimReply(device))!;
      expect(envelope).not.toBeNull();
      await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
      await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
      expect(await t.cloud.db.query('SELECT 1 FROM pilot_usage WHERE job_id = $1', [envelope.job_id])).toHaveLength(1);
      // An UNKNOWN reply is the box's and the check's: the switch leaves it alone.
      expect((await setReplyMode(t.cloud, owner, id(account), to)).cancelled_reply_jobs).toEqual([]);
      // The real reconcile path (jobs.ts resolveReconciliation): the box's check reports the reply definitely not in the
      // chat, as an adapter whose absence is definitive would (no Facebook adapter says so today; #450 may).
      await requestReconcile(t.cloud, t.admin, envelope.job_id);
      const look = (await claimJob(t.cloud, device))!;
      expect(look.kind).toBe('VERIFY_OPERATION');
      await completeJob(t.cloud, device, look.job_id, { attempt_no: look.attempt_no, outcome: 'VERIFIED', result: { present: false, absence_definitive: true } });
      const [first, again] = await replies(id(account));
      expect(first).toMatchObject({ job_id: envelope.job_id, state: 'FAILED', failure_reason: 'NOT_PRESENT_AFTER_RECONCILE' });
      expect(again).toMatchObject({ state: 'QUEUED', operation_id: first!['operation_id'] });
      // The fresh job has no pilot_usage row of its own: only its operation's first job was let through unattended.
      expect(await t.cloud.db.query('SELECT 1 FROM pilot_usage WHERE job_id = $1', [again!['job_id']])).toEqual([]);
      expect(await claimJob(t.cloud, device)).toBeNull();
      expect(await jobState(again!['job_id'])).toMatchObject({ state: 'QUEUED' });

      await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 1.5);
      await dropQueuedReads(id(account));
      if (to === 'REVIEW') {
        expect(await jobState(again!['job_id'])).toEqual({ state: 'CANCELLED', failure_reason: 'REPLY_MODE_CHANGED' });
        expect((await drafts(id(account))).map((d) => d['state'])).toEqual(['PENDING']);
      } else {
        expect(await jobState(again!['job_id'])).toMatchObject({ state: 'QUEUED' });
        expect(await drafts(id(account))).toEqual([]);
      }
      expect(await claimJob(t.cloud, device)).toBeNull();
    });
  }

  it('AUTO: the fresh try of a reply a check found not sent still goes out', async () => {
    const { device, account, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    await dropQueuedReads(id(account));
    const envelope = (await claimReply(device))!;
    await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
    await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
    await requestReconcile(t.cloud, t.admin, envelope.job_id);
    const look = (await claimJob(t.cloud, device))!;
    await completeJob(t.cloud, device, look.job_id, { attempt_no: look.attempt_no, outcome: 'VERIFIED', result: { present: false, absence_definitive: true } });
    const [, again] = await replies(id(account));
    expect((await claimReply(device))?.job_id).toBe(again!['job_id']);
  });

  it('REVIEW: the draft a person approves for a message whose automatic reply the switch stopped goes to the box, with its own text', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [auto] = await replies(id(account));
    expect(await t.cloud.db.query('SELECT 1 FROM pilot_usage WHERE job_id = $1', [auto!['job_id']])).toHaveLength(1);
    expect((await setReplyMode(t.cloud, owner, id(account), 'REVIEW')).cancelled_reply_jobs).toEqual([auto!['job_id']]);
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 1.5);
    const [draft] = await drafts(id(account));
    expect(draft).toMatchObject({ state: 'PENDING', text: DRAFT });
    expect(auto!['payload']['text']).not.toBe(DRAFT); // the template reply the switch stopped said something else
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    const job = (await t.cloud.db.one('SELECT * FROM jobs WHERE job_id = $1', [sent.job_id]))!;
    // The same buyer message, so the same operation as the stopped automatic reply, now carrying the approved text.
    expect(job).toMatchObject({ operation_id: auto!['operation_id'], state: 'QUEUED' });
    expect(job['payload']['text']).toBe(DRAFT);
    await dropQueuedReads(id(account));
    expect((await claimReply(device))?.job_id).toBe(sent.job_id);
  });
});

// ---- 3b. #473 item 1: a person-approved reply that a check found not sent goes out again, with the person's text ----

/** The approved reply goes UNKNOWN on the box; the real reconcile path finds it definitely not in the chat (#450 may make a Facebook check say so). */
async function approvedReplyFoundAbsent(device: DevicePrincipal, jobId: string): Promise<void> {
  const envelope = (await claimReply(device))!;
  expect(envelope.job_id).toBe(jobId);
  await beginSend(t.cloud, device, envelope.job_id, envelope.attempt_no);
  await completeJob(t.cloud, device, envelope.job_id, { attempt_no: envelope.attempt_no, outcome: 'UNKNOWN', reason: 'NO_CONFIRMATION_AFTER_SEND' });
  await requestReconcile(t.cloud, t.admin, envelope.job_id);
  const look = (await claimJob(t.cloud, device))!;
  expect(look.kind).toBe('VERIFY_OPERATION');
  await completeJob(t.cloud, device, look.job_id, { attempt_no: look.attempt_no, outcome: 'VERIFIED', result: { present: false, absence_definitive: true } });
}

describe('#473: a person-approved reply a check found not sent', () => {
  it('reopened after the switch stopped its automatic reply: the fresh try is not held, survives the next read and goes to the box with the approved text', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [auto] = await replies(id(account));
    expect((await setReplyMode(t.cloud, owner, id(account), 'REVIEW')).cancelled_reply_jobs).toEqual([auto!['job_id']]);
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 1.5);
    const [draft] = await drafts(id(account));
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    await dropQueuedReads(id(account));
    await approvedReplyFoundAbsent(device, sent.job_id);

    const all = await replies(id(account));
    expect(all.map((j) => [j['job_id'], j['state']])).toEqual([
      [auto!['job_id'], 'CANCELLED'],
      [sent.job_id, 'FAILED'],
      [all[2]!['job_id'], 'QUEUED'],
    ]);
    const again = all[2]!;
    expect(again).toMatchObject({ operation_id: auto!['operation_id'], payload_hash: all[1]!['payload_hash'] });
    expect(again['payload']['text']).toBe(DRAFT);

    // The next inbox read does not take it for an unapproved reply.
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 2);
    await dropQueuedReads(id(account));
    expect(await jobState(again['job_id'])).toMatchObject({ state: 'QUEUED' });
    expect((await drafts(id(account))).map((d) => d['state'])).toEqual(['SENT']);
    // The Replies page follows the fresh try, not the failed one.
    const sentCard = async () => (await listReplyCards(t.cloud, owner)).sentToday.find((c) => c.draft_id === draft!['draft_id']);
    expect(await sentCard()).toMatchObject({ progress: 'QUEUED', text: DRAFT });
    // It is not held as an automatic reply, so the box gets it.
    expect((await claimReply(device))?.job_id).toBe(again['job_id']);
    expect(await sentCard()).toMatchObject({ progress: 'SENDING' });
  });

  it('approved in REVIEW from the start: the fresh try survives the next read and goes to the box', async () => {
    const { device, account, owner, externalId } = await pilotListing('REVIEW');
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES);
    const [draft] = await drafts(id(account));
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    await dropQueuedReads(id(account));
    await approvedReplyFoundAbsent(device, sent.job_id);
    const [, again] = await replies(id(account));
    expect(again).toMatchObject({ state: 'QUEUED' });

    await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 1.5);
    await dropQueuedReads(id(account));
    expect(await jobState(again!['job_id'])).toMatchObject({ state: 'QUEUED' });
    expect((await claimReply(device))?.job_id).toBe(again!['job_id']);
  });

  it('a switch to OFF keeps the fresh try of an approved reply, as it keeps the first try', async () => {
    const { device, account, owner, externalId } = await pilotListing('REVIEW');
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES);
    const [draft] = await drafts(id(account));
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    await dropQueuedReads(id(account));
    await approvedReplyFoundAbsent(device, sent.job_id);
    const [, again] = await replies(id(account));
    // OFF keeps approved replies (the switch cancels only unapproved ones), as for the first try.
    expect((await setReplyMode(t.cloud, owner, id(account), 'OFF')).cancelled_reply_jobs).toEqual([]);
    expect(await jobState(again!['job_id'])).toMatchObject({ state: 'QUEUED' });
  });

  it('Send after the reopen: a second Send returns the same job (created false); a message answered meanwhile is ALREADY_ANSWERED', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    await setReplyMode(t.cloud, owner, id(account), 'REVIEW');
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES, 1.5);
    const [draft] = await drafts(id(account));
    const first = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    expect(first.created).toBe(true);
    expect(await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT })).toEqual({ ...first, created: false });

    // Another account: its automatic reply is stopped by the switch, but the stopped operation cannot be reopened (its
    // ticket reads as confirmed, as after a check found it in the chat). Send refuses instead of sending it twice.
    const other = await pilotListing('AUTO');
    await ingest(other.device, other.account, [thread(other.externalId)], {});
    const [stopped] = await replies(id(other.account));
    await setReplyMode(t.cloud, other.owner, id(other.account), 'REVIEW');
    await ingest(other.device, other.account, [thread(other.externalId)], MODEL_REPLIES, 1.5);
    const [waiting] = await drafts(id(other.account));
    await t.cloud.db.query("UPDATE jobs SET state = 'VERIFIED' WHERE job_id = $1", [stopped!['job_id']]);
    expect(await refusal(sendReplyDraft(t.cloud, other.owner, { draftId: waiting!['draft_id'], text: DRAFT }))).toEqual({ status: 409, code: 'ALREADY_ANSWERED' });
  });
});

// ---- 3c. review of PR #463: the stop by a mode change reads in plain words on the dashboard (D53) ----

describe('a reply stopped by the switch away from AUTO, on the dashboard', () => {
  it('the job page and the jobs list say why in words, the codes only in small print', async () => {
    const { device, account, owner, externalId } = await pilotListing('AUTO');
    await ingest(device, account, [thread(externalId)], {});
    const [auto] = await replies(id(account));
    expect((await setReplyMode(t.cloud, owner, id(account), 'REVIEW')).cancelled_reply_jobs).toEqual([auto!['job_id']]);
    const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const reasonWords = lookupWord(FAILURE_WORDS, 'REPLY_MODE_CHANGED');
    const auditWords = lookupWord(AUDIT_ACTION_WORDS, 'REPLY_CANCELLED_BY_MODE_CHANGE');
    expect(reasonWords).toBeDefined();
    expect(auditWords).toBeDefined();

    const email = `gate-page-${++counter}@approval.test`;
    const password = 'gate-page-pass-APPROVAL-1';
    await createStaffUser(t.cloud, { tenantId: t.tenantId, email, role: 'tenant_admin', password });
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      const client = new CookieClient(server.url);
      const form = await client.text('/admin/login');
      const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
      expect((await client.postForm('/admin/login', { email, password, csrf, next: '' })).status).toBe(303);
      for (const path of [`/admin/jobs/${auto!['job_id']}`, '/admin/jobs?state=CANCELLED']) {
        const page = await client.text(path);
        expect(page.status, path).toBe(200);
        expect(page.body, path).toContain(`${html(reasonWords!)} <small>(REPLY_MODE_CHANGED)</small>`);
        // The code is never the only thing shown.
        expect(page.body.replace(/<small>\(REPLY_MODE_CHANGED\)<\/small>/g, ''), path).not.toContain('REPLY_MODE_CHANGED');
      }
      const job = (await client.text(`/admin/jobs/${auto!['job_id']}`)).body;
      expect(job).toContain(`${html(auditWords!)} <small>(REPLY_CANCELLED_BY_MODE_CHANGE)</small>`);
      expect(job.replace(/<small>\(REPLY_CANCELLED_BY_MODE_CHANGE\)<\/small>/g, '')).not.toContain('REPLY_CANCELLED_BY_MODE_CHANGE');
    } finally {
      await server.close();
    }
  });
});

// ---- 4. the unattended policy's SEND_REPLY is not needed for approved sends ----

describe('approved sends without SEND_REPLY in the unattended policy', () => {
  it('REVIEW sends an approved draft and the box gets it while the policy allows no SEND_REPLY', async () => {
    const { device, account, owner, externalId } = await pilotListing('REVIEW', { kinds: ['CREATE_LISTING'] });
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES);
    const [draft] = await drafts(id(account));
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    expect((await claimReply(device))?.job_id).toBe(sent.job_id);
  });
});

// ---- 5. defaults ----

describe('a new salesperson starts in REVIEW', () => {
  it('a Facebook salesperson added on the dashboard starts in REVIEW; a testmarket one stays OFF', async () => {
    const owner = await adminOf(t.tenantId);
    const d = (await createDealership(t.cloud, t.tenantId, `Gate New ${newId('x')}`))['dealership_id'] as string;
    const { device } = await pairTestDevice(t, d);
    const fb = await addSalespersonAccount(t.cloud, owner, { deviceId: device.deviceId, displayName: 'New Seller', platformBaseUrl: 'https://www.facebook.com', externalHandle: `new.seller.${++counter}`, platform: 'facebook_marketplace' }, 'GM, in person');
    const tm = await addSalespersonAccount(t.cloud, owner, { deviceId: device.deviceId, displayName: 'Test Seller', platformBaseUrl: 'http://127.0.0.1:4100', externalHandle: null }, 'GM, in person');
    expect(fb['reply_mode']).toBe('REVIEW');
    expect(tm['reply_mode']).toBe('OFF');
  });

  it('an account added through the admin API (POST /v1/admin/accounts) starts the same way: Facebook in REVIEW, testmarket OFF', async () => {
    const server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
    try {
      const post = async (urlPath: string, body: unknown, token?: string) => {
        const res = await fetch(server.url + urlPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const token = (await post('/v1/admin/login', { email: 'ops@dreidas.test', password: 'admin-pass-1' })).body['token'] as string;
      const d = (await createDealership(t.cloud, t.tenantId, `Gate Api ${newId('x')}`))['dealership_id'] as string;
      const { device } = await pairTestDevice(t, d);
      const fb = await post('/v1/admin/accounts', { device_id: device.deviceId, display_name: 'Api Seller', platform: 'facebook_marketplace', platform_base_url: 'https://www.facebook.com', external_handle: `api.seller.${++counter}` }, token);
      const tm = await post('/v1/admin/accounts', { device_id: device.deviceId, display_name: 'Api Test Seller', platform: 'testmarket', platform_base_url: 'http://127.0.0.1:4100', external_handle: `api.tm.${counter}` }, token);
      expect([fb.status, tm.status]).toEqual([201, 201]);
      const mode = async (accountId: unknown) => (await t.cloud.db.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [accountId]))!['reply_mode'];
      expect([fb.body['reply_mode'], await mode(fb.body['account_id'])]).toEqual(['REVIEW', 'REVIEW']);
      expect([tm.body['reply_mode'], await mode(tm.body['account_id'])]).toEqual(['OFF', 'OFF']);
    } finally {
      await server.close();
    }
  });
});

// ---- 6. status truth ----

describe('what a reply card says', () => {
  it('says sent only when the box confirmed it; approval alone is not sent', () => {
    expect(replyProgress('PENDING', null)).toBe('AWAITING_APPROVAL');
    expect(replyProgress('SENT', null)).toBe('APPROVED');
    expect(replyProgress('SENT', 'QUEUED')).toBe('QUEUED');
    expect(replyProgress('SENT', 'CLAIMED')).toBe('SENDING');
    expect(replyProgress('SENT', 'SENDING')).toBe('SENDING');
    expect(replyProgress('SENT', 'VERIFIED')).toBe('CONFIRMED_SENT');
    expect(replyProgress('SENT', 'FAILED')).toBe('FAILED');
    expect(replyProgress('SENT', 'UNKNOWN')).toBe('UNRESOLVED');
    const sentWords = Object.entries(REPLY_PROGRESS_WORDS).filter(([, w]) => /\bsent\b/i.test(w.status) && !/not sent/i.test(w.status));
    expect(sentWords.map(([k]) => k)).toEqual(['CONFIRMED_SENT']);
  });

  it('the approved list shows the job state: queued after Send, confirmed only after the box verified it', async () => {
    const { device, account, owner, externalId } = await pilotListing('REVIEW');
    await ingest(device, account, [thread(externalId)], MODEL_REPLIES);
    const [draft] = await drafts(id(account));
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft!['draft_id'], text: DRAFT });
    const item = async () => (await listReplyCards(t.cloud, owner)).sentToday.find((s) => s.draft_id === draft!['draft_id'])!;
    expect((await item()).progress).toBe('QUEUED');
    const envelope = await claimReply(device);
    expect(envelope?.job_id).toBe(sent.job_id);
    expect((await item()).progress).toBe('SENDING');
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: {} });
    expect((await item()).progress).toBe('CONFIRMED_SENT');
  });
});
