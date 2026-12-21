// SIMULATED, testmarket only (task dsh-reply-review, D53). Review mode: the AI drafts each buyer reply and a signed-in
// admin sends, edits or skips it on the dashboard. Every Facebook account is a row in the test database, every "send"
// is a SEND_REPLY job this test looks at (nothing is claimed by a real box), and the model is an in-process fake
// adapter: no real model API, no Facebook, no GHL, no G10, no cloudhost.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { activateConfigVersion, createConfigDraft, type ConfigContent } from '../src/cloud/assistant/config/index.js';
import { attachConversationRuntime, pauseConversation, type ModelAdapter, type ModelCall, type ModelResult } from '../src/cloud/assistant/runtime/index.js';
import type { DevicePrincipal, StaffPrincipal } from '../src/cloud/context.js';
import type { Row } from '../src/cloud/db/db.js';
import { createAccount, setAccountReady } from '../src/cloud/services/accounts.js';
import { pauseDealership } from '../src/cloud/services/controls.js';
import { recordHeartbeat } from '../src/cloud/services/devices.js';
import { ingestInbox } from '../src/cloud/services/inbox.js';
import { beginSend, claimJob, completeJob } from '../src/cloud/services/jobs.js';
import { planListings, setListingPolicy } from '../src/cloud/services/listing-planner/index.js';
import { PILOT_MODEL_REPLY_SETTING } from '../src/cloud/services/pilot-gate.js';
import { assignPilotVehicle, setPilotPolicy, setPilotUnattended } from '../src/cloud/services/pilot-policy.js';
import { INBOX_HINT_LIMITS, messageTime, parseInboxAccountSeconds, requestHintedInboxSync,
  countWaitingReplies,
  draftReplyAgain,
  listReplyCards,
  reasonWords,
  scheduleReplyInboxSyncs,
  sendReplyDraft,
  setReplyMode,
  skipReplyDraft,
} from '../src/cloud/services/reply-drafts.js';
import { createDealership, createStaffUser, createTenant, principalForUser } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { PROTOCOL_VERSION, type InboxThread } from '../src/shared/protocol.js';
import { addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { facebookPostingList, setFacebookPostingList } from './helpers/facebook-posting.js';

let t: TestCloud;
let counter = 0;
const admins = new Map<string, StaffPrincipal>();

const RUNTIME_ONLY = { META_LISTER_REPLY_PROVIDER: 'model' };
const ON = { ...RUNTIME_ONLY, [PILOT_MODEL_REPLY_SETTING]: 'enabled' };

const INSTRUCTIONS = 'Be friendly and short. REVIEW-ACTIVE-INSTRUCTIONS.';
const DRAFT = 'Hi there, yes the 2021 Toyota Camry SE is still here. What is the best phone number to reach you?';
const BUYER_PHONE = '214-555-0177';
const BUYER_TEXT = `Is this still available? Call me at ${BUYER_PHONE}`;

const content = (instructions: string): ConfigContent => ({
  instructions,
  settings: { provider: 'http', model: 'fake-model-1', maxDraftChars: 600, timeoutMs: 5000, credentialFile: 'model.key' },
  exampleSets: [],
  replays: [],
});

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

const BASE = new Date('2026-11-18T16:00:00Z'); // 10:00 in America/Chicago
const at = (hours: number) => new Date(BASE.getTime() + hours * 3_600_000);
const id = (row: Row) => row['account_id'] as string;

async function adminOf(tenantId: string): Promise<StaffPrincipal> {
  const known = admins.get(tenantId);
  if (known) return known;
  const staff = principalForUser(await createStaffUser(t.cloud, { tenantId, email: `owner-${++counter}@review.test`, role: 'tenant_admin', password: 'owner-pass-REVIEW-1' }));
  admins.set(tenantId, staff);
  return staff;
}

async function operatorOf(tenantId: string): Promise<StaffPrincipal> {
  return principalForUser(await createStaffUser(t.cloud, { tenantId, email: `op-${++counter}@review.test`, role: 'operator', password: 'op-pass-REVIEW-1' }));
}

/** A READY Facebook account with posting on and one live (SIMULATED) listing; supervised (per-action approvals) by default. */
async function pilotListing(opts: { tenantId?: string; unattended?: boolean; mode?: 'OFF' | 'REVIEW' | 'AUTO' } = {}) {
  const tenantId = opts.tenantId ?? t.tenantId;
  const owner = await adminOf(tenantId);
  const d = (await createDealership(t.cloud, tenantId, `Review Motors ${newId('x')}`))['dealership_id'] as string;
  await setListingPolicy(t.cloud, t.admin, d, { rampInitialDailyCap: null, dailyCreateCapPerAccount: 50, maxOpenListingsPerAccount: 50 });
  const { device } = await pairTestDevice(t, d);
  const created = await createAccount(t.cloud, t.admin, {
    deviceId: device.deviceId,
    displayName: 'Review Seller',
    platform: 'facebook_marketplace',
    platformBaseUrl: 'https://www.facebook.com',
    externalHandle: `review.seller.${++counter}`,
  });
  const account = await setAccountReady(t.cloud, t.admin, created.account_id);
  await recordHeartbeat(t.cloud, device, { agent_version: 'test', protocol_version: PROTOCOL_VERSION, accounts: [{ account_id: id(account), session_state: 'LOGGED_IN' }] });
  await setFacebookPostingList(t.cloud, [...(await facebookPostingList(t.cloud)), id(account)]);
  t.cloud.config.pilotUnattended = true;
  await setPilotPolicy(t.cloud, owner, id(account), {
    allowed_kinds: ['CREATE_LISTING', 'SEND_REPLY'],
    daily_ramp: [{ CREATE_LISTING: 5, SEND_REPLY: 10 }],
    active_hours: '00:00-24:00',
    replies_per_hour: 10,
  });
  await setPilotUnattended(t.cloud, t.admin, id(account), { on: true, acceptanceRef: 'dsh-reply-review SIMULATED run 2026-12-01' }, BASE);
  const vehicle = await addTestVehicle(t, d);
  await assignPilotVehicle(t.cloud, owner, { accountId: id(account), vehicleId: vehicle['vehicle_id'] });
  expect((await planListings(t.cloud, d, BASE)).queued).toHaveLength(1);
  const externalId = `fb_sim_rr_${++counter}`;
  const envelope = await claimJob(t.cloud, device);
  await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
  await completeJob(t.cloud, device, envelope!.job_id, {
    attempt_no: envelope!.attempt_no,
    outcome: 'VERIFIED',
    result: { external_listing_id: externalId, external_url: `https://www.facebook.com/marketplace/item/${externalId}` },
  });
  if (opts.unattended !== true) await setPilotUnattended(t.cloud, t.admin, id(account), { on: false, reason: 'supervised (test)' }, BASE);
  const mode = opts.mode ?? 'REVIEW';
  if (mode !== 'OFF') await setReplyMode(t.cloud, owner, id(account), mode);
  return { device, account, dealershipId: d, tenantId, owner, externalId };
}

const message = (externalListingId: string, n: number, m: number, body = BUYER_TEXT, direction: 'IN' | 'OUT' = 'IN') => ({
  external_message_id: `fbm_${externalListingId}_${n}_${m}`,
  direction,
  body,
  sent_at: new Date(Date.parse('2026-11-18T15:00:00.000Z') + m * 60_000).toISOString(),
});
const thread = (externalListingId: string, n = 1, messages: InboxThread['messages'] = [message(externalListingId, n, 1)]): InboxThread => ({
  external_thread_id: `fbt_${externalListingId}_${n}`,
  external_listing_id: externalListingId,
  buyer_handle: `Pat Buyer${n}`,
  messages,
});
const reportOf = (account: Row, ...threads: InboxThread[]) => ({ account_id: id(account), threads });
const ingest = (device: DevicePrincipal, report: ReturnType<typeof reportOf>, env: Record<string, string> = RUNTIME_ONLY, hours = 1) =>
  ingestInbox(t.cloud, device, report, { now: () => at(hours), env });

const drafts = (accountId: string) => t.cloud.db.query('SELECT * FROM reply_drafts WHERE account_id = $1 ORDER BY created_at, draft_id', [accountId]);
const onlyDraft = async (accountId: string) => {
  const rows = await drafts(accountId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
};
const replies = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SEND_REPLY' ORDER BY created_at, job_id", [accountId]);
const approvals = (accountId: string) => t.cloud.db.query('SELECT * FROM pilot_approvals WHERE account_id = $1 ORDER BY approved_at, approval_id', [accountId]);
const auditsFor = (accountId: string, action: string) =>
  t.cloud.db.query("SELECT * FROM audit_events WHERE data->>'account_id' = $1 AND action = $2 ORDER BY at, audit_id", [accountId, action]);
const auditText = async (tenantId: string, since: Date) =>
  JSON.stringify(await t.cloud.db.query('SELECT action, actor_id, target, data FROM audit_events WHERE tenant_id = $1 AND at >= $2', [tenantId, since]));
const leadOf = async (accountId: string) => (await t.cloud.db.one('SELECT * FROM leads WHERE account_id = $1', [accountId]))!;

async function refusal(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (err) {
    const e = err as { status?: number; code?: string };
    return { status: e.status ?? 0, code: e.code ?? String(err) };
  }
  throw new Error('expected a refusal');
}

// ---- the mode ----

describe('the reply mode of an account', () => {
  it('is OFF by default; an admin sets it, each change is audited; operators, bad values and other tenants are refused', async () => {
    const { account, owner, tenantId } = await pilotListing({ mode: 'OFF' });
    expect((await t.cloud.db.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [id(account)]))!['reply_mode']).toBe('OFF');
    expect(await setReplyMode(t.cloud, owner, id(account), 'REVIEW')).toMatchObject({ account_id: id(account), reply_mode: 'REVIEW', previous: 'OFF' });
    await setReplyMode(t.cloud, owner, id(account), 'AUTO');
    const changes = await auditsFor(id(account), 'ACCOUNT_REPLY_MODE_SET');
    expect(changes.map((a) => [a['data']['from'], a['data']['to'], a['actor_id']])).toEqual([
      ['OFF', 'REVIEW', owner.userId],
      ['REVIEW', 'AUTO', owner.userId],
    ]);
    expect(await refusal(setReplyMode(t.cloud, await operatorOf(tenantId), id(account), 'OFF'))).toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    expect(await refusal(setReplyMode(t.cloud, owner, id(account), 'SOMETIMES'))).toMatchObject({ status: 400, code: 'BAD_REPLY_MODE' });
    const other = (await createTenant(t.cloud, `Review Tenant X ${newId('x')}`))['tenant_id'] as string;
    expect(await refusal(setReplyMode(t.cloud, await adminOf(other), id(account), 'OFF'))).toMatchObject({ status: 404 });
    expect((await t.cloud.db.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [id(account)]))!['reply_mode']).toBe('AUTO');
  });
});

// ---- before any ACTIVE configuration ----

describe('with no ACTIVE assistant configuration', () => {
  it('REVIEW stores the buyer message as FAILED (no approved instructions) and never calls the model', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    const r = await ingest(device, reportOf(account, thread(externalId)));
    expect(r.reply_jobs).toEqual([]);
    const draft = await onlyDraft(id(account));
    expect(draft).toMatchObject({ state: 'FAILED', reason_code: 'NO_ACTIVE_CONFIG', text: null });
    expect(calls).toEqual([]);
    const cards = await listReplyCards(t.cloud, owner);
    const card = cards.waiting.find((c) => c.draft_id === draft['draft_id'])!;
    expect(card).toMatchObject({ state: 'FAILED', text: '' });
    expect(card.reason).toBe(reasonWords('NO_ACTIVE_CONFIG'));
    expect(card.reason).not.toMatch(/[A-Z]{3,}_/);
  });
});

// ---- with an ACTIVE configuration ----

describe('with an ACTIVE assistant configuration', () => {
  beforeAll(async () => {
    const g = await createConfigDraft(t.cloud, t.admin, { dealershipId: null, content: content(INSTRUCTIONS) });
    await activateConfigVersion(t.cloud, t.admin, g.version_id, { reviewNote: 'dsh-reply-review test configuration.' });
  });

  it('REVIEW drafts once per buyer message and stores it; nothing is queued until Send', async () => {
    const since = new Date(Date.now() - 1000);
    const { device, account, externalId, owner, tenantId } = await pilotListing();
    const report = reportOf(account, thread(externalId));
    const r = await ingest(device, report);
    expect(r).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
    expect(calls).toHaveLength(1);
    const draft = await onlyDraft(id(account));
    const lead = await leadOf(id(account));
    expect(draft).toMatchObject({
      state: 'PENDING',
      text: DRAFT,
      intent: 'vehicle_availability',
      tenant_id: tenantId,
      account_id: id(account),
      lead_id: lead['lead_id'],
      in_reply_to_external_message_id: `fbm_${externalId}_1_1`,
      reason_code: null,
    });
    expect(draft['config_sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(draft['prompt_sha256']).toMatch(/^[0-9a-f]{64}$/);
    expect(lead['status']).not.toBe('NEEDS_REVIEW');
    expect(await replies(id(account))).toEqual([]);

    // The same report again (and with the AI reply setting on): no second model call, no second draft, no job.
    await ingest(device, report, ON, 1.1);
    expect(calls).toHaveLength(1);
    expect(await drafts(id(account))).toHaveLength(1);
    expect(await replies(id(account))).toEqual([]);

    const cards = await listReplyCards(t.cloud, owner);
    const card = cards.waiting.find((c) => c.draft_id === draft['draft_id'])!;
    expect(card).toMatchObject({ state: 'PENDING', text: DRAFT, buyer_first_name: 'Pat', account_name: 'Review Seller' });
    expect(card.vehicle_title).toMatch(/\S/);
    expect(card.messages.map((m) => m.body)).toEqual([BUYER_TEXT]);
    expect(await countWaitingReplies(t.cloud.db, owner)).toBeGreaterThanOrEqual(1);

    const text = await auditText(tenantId, since);
    expect(text).not.toContain(BUYER_PHONE);
    expect(text).not.toContain('Is this still available?');
    expect(text).not.toContain(DRAFT);
  });

  it('REVIEW on an account whose unattended policy is on still sends nothing by itself', async () => {
    const { device, account, externalId } = await pilotListing({ unattended: true });
    await ingest(device, reportOf(account, thread(externalId)), ON);
    expect(await replies(id(account))).toEqual([]);
    expect((await onlyDraft(id(account)))['state']).toBe('PENDING');
  });

  it('Send creates exactly one SEND_REPLY job with the shown text and consumes an approval of the same sha256 by the sending admin', async () => {
    const since = new Date(Date.now() - 1000);
    const { device, account, externalId, owner, tenantId } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    const sent = await sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT });
    expect(sent.created).toBe(true);
    const [job, ...more] = await replies(id(account));
    expect(more).toEqual([]);
    expect(job).toMatchObject({ job_id: sent.job_id, state: 'QUEUED' });
    expect(job!['payload']).toMatchObject({ text: DRAFT, in_reply_to_external_message_id: `fbm_${externalId}_1_1` });
    const operation = (await t.cloud.db.one('SELECT * FROM business_operations WHERE operation_id = $1', [job!['operation_id']]))!;
    const [approval, ...others] = await approvals(id(account));
    expect(others).toEqual([]);
    expect(approval).toMatchObject({ kind: 'SEND_REPLY', payload_sha256: operation['payload_hash'], used_job_id: job!['job_id'], approved_by_actor: owner.userId });
    expect((await auditsFor(id(account), 'PILOT_APPROVAL_RECORDED')).map((a) => a['actor_id'])).toEqual([owner.userId]);
    expect(await auditsFor(id(account), 'PILOT_APPROVAL_USED')).toHaveLength(1);
    const requested = await auditsFor(id(account), 'REPLY_REQUESTED');
    expect(requested.map((a) => [a['actor_id'], a['data']['job_id'], a['data']['draft_id']])).toEqual([[owner.userId, job!['job_id'], draft['draft_id']]]);
    expect(await onlyDraft(id(account))).toMatchObject({ state: 'SENT', job_id: job!['job_id'], decided_by: owner.userId, edited: false });

    // A second Send: the same job, nothing new.
    expect(await sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT })).toMatchObject({ job_id: job!['job_id'], created: false });
    expect(await replies(id(account))).toHaveLength(1);
    expect(await approvals(id(account))).toHaveLength(1);

    // The page reads the job: queued, then sent once the box read it back (SIMULATED).
    const sentCard = () => listReplyCards(t.cloud, owner).then((c) => c.sentToday.find((s) => s.draft_id === draft['draft_id'])!);
    expect((await sentCard()).status).toBe('Approved: waiting for the box');
    const envelope = await claimJob(t.cloud, device);
    expect(envelope?.job_id).toBe(job!['job_id']);
    await beginSend(t.cloud, device, envelope!.job_id, envelope!.attempt_no);
    await completeJob(t.cloud, device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: {} });
    expect((await sentCard()).status).toBe('Sent: confirmed by the box');
    expect((await listReplyCards(t.cloud, owner)).waiting.some((c) => c.draft_id === draft['draft_id'])).toBe(false);

    const text = await auditText(tenantId, since);
    expect(text).not.toContain(DRAFT);
    expect(text).not.toContain(BUYER_PHONE);
  });

  it('a double click makes one job', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    const results = await Promise.allSettled([
      sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT }),
      sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT }),
    ]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await replies(id(account))).toHaveLength(1);
    expect(await approvals(id(account))).toHaveLength(1);
  });

  it('an edit is what gets sent; empty, too long and {{placeholder}} texts are refused and change nothing', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    for (const [text, code] of [
      ['   ', 'BAD_REPLY_TEXT'],
      ['x'.repeat(2001), 'BAD_REPLY_TEXT'],
      ['Hi {{first_name}}, it is here.', 'REPLY_PLACEHOLDER'],
      ['Hi }} there', 'REPLY_PLACEHOLDER'],
    ] as const) {
      expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text }))).toMatchObject({ status: 400, code });
    }
    expect(await replies(id(account))).toEqual([]);
    expect(await approvals(id(account))).toEqual([]);
    expect((await onlyDraft(id(account)))['state']).toBe('PENDING');

    const edited = 'Hi Pat, yes it is still here.\r\nWhen could you come by?';
    await sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: edited });
    const [job] = await replies(id(account));
    expect(job!['payload']['text']).toBe('Hi Pat, yes it is still here.\nWhen could you come by?');
    expect(await onlyDraft(id(account))).toMatchObject({ state: 'SENT', edited: true });
  });

  it('Skip marks the draft skipped and creates nothing; a Send after it is refused', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    await skipReplyDraft(t.cloud, owner, draft['draft_id']);
    expect(await onlyDraft(id(account))).toMatchObject({ state: 'SKIPPED', decided_by: owner.userId });
    expect(await replies(id(account))).toEqual([]);
    expect(await approvals(id(account))).toEqual([]);
    expect((await listReplyCards(t.cloud, owner)).waiting.some((c) => c.draft_id === draft['draft_id'])).toBe(false);
    expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT }))).toMatchObject({ status: 409, code: 'DRAFT_NOT_WAITING' });
    // The same message reported again is not drafted again.
    await ingest(device, reportOf(account, thread(externalId)), RUNTIME_ONLY, 1.2);
    expect(calls).toHaveLength(1);
  });

  it('a newer buyer message makes the old draft STALE and drafts again', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    const first = message(externalId, 1, 1);
    await ingest(device, reportOf(account, thread(externalId, 1, [first])));
    const old = await onlyDraft(id(account));
    script = answer({ reply: 'I will check the miles for you. When would you like to see it?' });
    await ingest(device, reportOf(account, thread(externalId, 1, [first, message(externalId, 1, 2, 'And how many miles?')])), RUNTIME_ONLY, 1.5);
    expect(calls).toHaveLength(2);
    const rows = await drafts(id(account));
    expect(rows.map((r) => [r['draft_id'] === old['draft_id'], r['state']])).toEqual([
      [true, 'STALE'],
      [false, 'PENDING'],
    ]);
    expect(rows[1]!['in_reply_to_external_message_id']).toBe(`fbm_${externalId}_1_2`);
    expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId: old['draft_id'], text: DRAFT }))).toMatchObject({ status: 409, code: 'DRAFT_NOT_WAITING' });
    const waiting = (await listReplyCards(t.cloud, owner)).waiting.filter((c) => c.account_id === id(account));
    expect(waiting.map((c) => c.draft_id)).toEqual([rows[1]!['draft_id']]);
    expect(waiting[0]!.messages.map((m) => m.body)).toEqual([BUYER_TEXT, 'And how many miles?']);
  });

  it('a dealer message after the buyer (answered on Facebook) makes the waiting draft STALE without a new draft', async () => {
    const { device, account, externalId } = await pilotListing();
    const first = message(externalId, 1, 1);
    await ingest(device, reportOf(account, thread(externalId, 1, [first])));
    await ingest(device, reportOf(account, thread(externalId, 1, [first, message(externalId, 1, 2, 'Yes it is here.', 'OUT')])), RUNTIME_ONLY, 1.5);
    expect(calls).toHaveLength(1);
    expect((await onlyDraft(id(account)))['state']).toBe('STALE');
  });

  describe('a failed check or model error is stored FAILED; the page offers an empty box to write by hand', () => {
    const failures: [string, Script, (code: string) => void][] = [
      ['a draft that fails the checks', answer({ reply: 'It is yours for $1. We guarantee your financing approval today!' }), (c) => expect(c).toMatch(/\S/)],
      ['a model error', () => ({ ok: false, code: 'PROVIDER_ERROR', message: 'boom' }), (c) => expect(c).toBe('MODEL_PROVIDER_ERROR')],
      ['a timeout', () => ({ ok: false, code: 'TIMEOUT', message: 'slow' }), (c) => expect(c).toBe('MODEL_TIMEOUT')],
      ['a draft that books a time', answer({ reply: DRAFT, bookSlotStart: '2026-11-19T15:00:00.000Z' }), (c) => expect(c).toBe('BOOKING_NOT_IN_REVIEW')],
      ['an adapter that throws', () => Promise.reject(new Error(`leak ${BUYER_PHONE}`)), (c) => expect(c).toMatch(/\S/)],
    ];
    for (const [name, failing, checkCode] of failures) {
      it(`${name}`, async () => {
        const since = new Date(Date.now() - 1000);
        const { device, account, externalId, owner, tenantId } = await pilotListing();
        script = failing;
        await ingest(device, reportOf(account, thread(externalId)));
        expect(calls).toHaveLength(1);
        const draft = await onlyDraft(id(account));
        expect(draft).toMatchObject({ state: 'FAILED', text: null });
        checkCode(draft['reason_code']);
        // Review mode does not pause the conversation: the person answers it on the page.
        expect((await leadOf(id(account)))['status']).not.toBe('NEEDS_REVIEW');
        const card = (await listReplyCards(t.cloud, owner)).waiting.find((c) => c.draft_id === draft['draft_id'])!;
        expect(card).toMatchObject({ state: 'FAILED', text: '' });
        expect(card.reason).toBe(reasonWords(draft['reason_code']));
        expect(card.reason).not.toContain(String(draft['reason_code']));
        expect(await replies(id(account))).toEqual([]);
        // Reported again: still no second model call.
        await ingest(device, reportOf(account, thread(externalId)), RUNTIME_ONLY, 1.3);
        expect(calls).toHaveLength(1);
        // Written by hand: sent like any other.
        await sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: 'Hi Pat, yes it is here. Come by any time.' });
        expect((await replies(id(account))).map((j) => j['payload']['text'])).toEqual(['Hi Pat, yes it is here. Come by any time.']);
        const text = await auditText(tenantId, since);
        expect(text).not.toContain(BUYER_PHONE);
      });
    }
  });

  it('Draft again on a FAILED draft makes one model call per press; on a waiting draft it is refused', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    script = () => ({ ok: false, code: 'PROVIDER_ERROR', message: 'boom' });
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    expect(draft['state']).toBe('FAILED');
    script = answer({ reply: DRAFT });
    const again = await draftReplyAgain(t.cloud, owner, draft['draft_id'], { env: RUNTIME_ONLY });
    expect(again).toMatchObject({ state: 'PENDING', text: DRAFT, reason_code: null });
    expect(calls).toHaveLength(2);
    expect(await refusal(draftReplyAgain(t.cloud, owner, draft['draft_id'], { env: RUNTIME_ONLY }))).toMatchObject({ status: 409, code: 'DRAFT_NOT_FAILED' });
    expect(calls).toHaveLength(2);
    // With the assistant off, the press makes no call and says so.
    await t.cloud.db.query("UPDATE reply_drafts SET state = 'FAILED', text = NULL WHERE draft_id = $1", [draft['draft_id']]);
    expect(await draftReplyAgain(t.cloud, owner, draft['draft_id'], { env: {} })).toMatchObject({ state: 'FAILED', reason_code: 'ASSISTANT_OFF' });
    expect(calls).toHaveLength(2);
  });

  it('with the assistant runtime off, REVIEW stores FAILED (assistant off) and calls nothing', async () => {
    const { device, account, externalId } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)), {});
    expect(await onlyDraft(id(account))).toMatchObject({ state: 'FAILED', reason_code: 'ASSISTANT_OFF' });
    expect(calls).toEqual([]);
  });

  // ai-8 drafted these threads; #458 / #441 (owner, 2026-12-12) reverses it: only a conversation tied to one of our
  // listings is drafted, shown or sent. The lead keeps what staff need to resolve the link (title, price), nothing more.
  describe('a thread about a listing the salesperson posted himself, not the platform (ai-8, reversed by #458)', () => {
    const OWN_TITLE = '2023 Cadillac Escalade ESV Sport Platinum';
    const OWN_PRICE = 7_031_200;
    const OWN_DRAFT = `Thanks for asking about the ${OWN_TITLE}, listed at $70,312. I will check on it for you. When would you like to come in?`;
    const PLAIN_DRAFT = 'Thanks for your message! What is the best phone number to reach you?';
    const own = (n = 1, messages?: InboxThread['messages'], over: Partial<InboxThread> = {}): InboxThread => ({
      ...thread('fb_own_listing', n, messages ?? [message('fb_own_listing', n, 1)]),
      listing_title: OWN_TITLE,
      listing_price_cents: OWN_PRICE,
      ...over,
    });
    const listingsOf = (accountId: string) => t.cloud.db.query('SELECT listing_id FROM listings WHERE account_id = $1 ORDER BY listing_id', [accountId]);
    const cardsOf = async (owner: StaffPrincipal, accountId: string) => (await listReplyCards(t.cloud, owner)).waiting.filter((c) => c.account_id === accountId);
    /** A waiting draft such a thread got before #458 (the ai-8 code wrote these). */
    const oldDraft = async (lead: Row, text: string) => {
      const draftId = newId('rdr');
      await t.cloud.db.query(
        `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, text)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8)`,
        [draftId, lead['tenant_id'], lead['dealership_id'], lead['account_id'], lead['lead_id'], lead['external_thread_id'], lead['first_external_message_id'], text],
      );
      return draftId;
    };

    it('REVIEW does not draft it: no model call, no draft, no card, no job; the lead keeps NEEDS_REVIEW, no listing, and the listed title and price', async () => {
      const since = new Date(Date.now() - 1000);
      script = answer({ reply: OWN_DRAFT });
      const { device, account, owner, tenantId } = await pilotListing();
      const r = await ingest(device, reportOf(account, own()));
      expect(r).toMatchObject({ new_messages: 1, new_leads: 1, reply_jobs: [] });
      expect(calls).toEqual([]);
      const lead = await leadOf(id(account));
      expect(lead).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, vehicle_id: null, listed_title: OWN_TITLE, listed_price_cents: OWN_PRICE });
      expect(await drafts(id(account))).toEqual([]);
      expect(await replies(id(account))).toEqual([]);
      expect(await cardsOf(owner, id(account))).toEqual([]);
      const text = await auditText(tenantId, since);
      expect(text).not.toContain(OWN_DRAFT);
      expect(text).not.toContain('Is this still available?');
    });

    it('a waiting draft it got before #458 has no card and its Send is refused LEAD_NOT_LINKED: no job, no approval, no listing row; the next read marks it', async () => {
      const { device, account, owner } = await pilotListing();
      const listingsBefore = await listingsOf(id(account));
      await ingest(device, reportOf(account, own()));
      const waitingBefore = await countWaitingReplies(t.cloud.db, owner);
      const draftId = await oldDraft(await leadOf(id(account)), OWN_DRAFT);
      expect(await cardsOf(owner, id(account))).toEqual([]);
      expect(await countWaitingReplies(t.cloud.db, owner)).toBe(waitingBefore);
      expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId, text: OWN_DRAFT }))).toEqual({ status: 409, code: 'LEAD_NOT_LINKED' });
      expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId, text: OWN_DRAFT }))).toEqual({ status: 409, code: 'LEAD_NOT_LINKED' });
      expect(await replies(id(account))).toEqual([]);
      expect(await approvals(id(account))).toEqual([]);
      expect(await listingsOf(id(account))).toEqual(listingsBefore);
      expect((await leadOf(id(account)))['listing_id']).toBeNull();

      await ingest(device, reportOf(account, own()), RUNTIME_ONLY, 1.2);
      expect(await onlyDraft(id(account))).toMatchObject({ draft_id: draftId, state: 'STALE', reason_code: 'LEAD_NOT_LINKED', text: OWN_DRAFT });
      expect(calls).toEqual([]);
    });

    it('whatever the model would have said (another price, "available", a mileage), it is never asked: no draft, nothing paused', async () => {
      for (const reply of [
        'It is listed at $65,000. When would you like to come in?',
        'Yes, it is still available! When would you like to come in?',
        'It has 31,200 miles. When would you like to come in?',
      ]) {
        script = answer({ reply });
        const { device, account } = await pilotListing();
        await ingest(device, reportOf(account, own()));
        expect(await drafts(id(account))).toEqual([]);
        const lead = await leadOf(id(account));
        expect(lead['status']).toBe('NEEDS_REVIEW');
        expect(await t.cloud.db.query("SELECT 1 FROM audit_events WHERE target = $1 AND action = 'ASSISTANT_CONVERSATION_PAUSED'", [lead['lead_id']])).toEqual([]);
      }
      expect(calls).toEqual([]);
    });

    it('an older report without the title and price gets no draft either; a later report stores them on the lead, still no draft', async () => {
      script = answer({ reply: PLAIN_DRAFT });
      const { device, account, owner } = await pilotListing();
      await ingest(device, reportOf(account, thread('fb_unknown_listing')));
      expect(calls).toEqual([]);
      expect(await drafts(id(account))).toEqual([]);
      expect(await leadOf(id(account))).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, listed_title: null, listed_price_cents: null });

      await ingest(device, reportOf(account, { ...thread('fb_unknown_listing'), listing_title: OWN_TITLE, listing_price_cents: OWN_PRICE }), RUNTIME_ONLY, 1.2);
      expect(await leadOf(id(account))).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, listed_title: OWN_TITLE, listed_price_cents: OWN_PRICE });
      expect(await drafts(id(account))).toEqual([]);
      expect(await cardsOf(owner, id(account))).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('a title matching one IN_STOCK vehicle of the dealership neither links the lead nor drafts it; two matches do not either', async () => {
      const { device, account, dealershipId } = await pilotListing();
      const camry = { listing_title: '2021 Toyota Camry SE', listing_price_cents: 2_399_500 };
      await ingest(device, reportOf(account, own(1, undefined, camry)));
      expect(calls).toEqual([]);
      expect(await drafts(id(account))).toEqual([]);
      expect(await leadOf(id(account))).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, vehicle_id: null });

      await addTestVehicle(t, dealershipId);
      script = answer({ reply: PLAIN_DRAFT });
      await ingest(device, reportOf(account, own(1, [message('fb_own_listing', 1, 1), message('fb_own_listing', 1, 2, 'Hello?')], camry)), RUNTIME_ONLY, 1.2);
      expect(calls).toEqual([]);
      expect(await drafts(id(account))).toEqual([]);
      expect(await leadOf(id(account))).toMatchObject({ status: 'NEEDS_REVIEW', listing_id: null, vehicle_id: null });
    });

    it('no buyer message, our own newest message, a new buyer message and a paused conversation: none gets a draft', async () => {
      const { device, account } = await pilotListing();
      await ingest(device, reportOf(account, own(1, [message('fb_own_listing', 1, 1, 'Hello from us', 'OUT')])));
      await ingest(device, reportOf(account, own(2, [message('fb_own_listing', 2, 1), message('fb_own_listing', 2, 2, 'We answered on Facebook', 'OUT')])));
      expect(await drafts(id(account))).toEqual([]);
      expect(calls).toEqual([]);

      script = answer({ reply: OWN_DRAFT });
      await ingest(device, reportOf(account, own(3)));
      expect(await drafts(id(account))).toEqual([]);
      const lead = (await t.cloud.db.one("SELECT * FROM leads WHERE account_id = $1 AND external_thread_id = 'fbt_fb_own_listing_3'", [id(account)]))!;
      await pauseConversation(t.cloud, { tenantId: lead['tenant_id'], dealershipId: lead['dealership_id'], leadId: lead['lead_id'], reason: 'TEST_PAUSE' });
      await ingest(device, reportOf(account, own(3, [message('fb_own_listing', 3, 1), message('fb_own_listing', 3, 2, 'Hello?')])), RUNTIME_ONLY, 1.3);
      expect(await drafts(id(account))).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('OFF and AUTO are unchanged: no draft, no job and no model call for such a thread', async () => {
      for (const mode of ['OFF', 'AUTO'] as const) {
        for (const unattended of [false, true]) {
          const { device, account } = await pilotListing({ mode, unattended });
          const r = await ingest(device, reportOf(account, own()), ON);
          expect(r.reply_jobs).toEqual([]);
          expect(await replies(id(account))).toEqual([]);
          expect(await drafts(id(account))).toEqual([]);
          expect((await leadOf(id(account)))['status']).toBe('NEEDS_REVIEW');
        }
      }
      expect(calls).toEqual([]);
    });
  });

  it('OFF and AUTO write no drafts; supervised gets nothing; only AUTO with the unattended policy gets the pil-5a model reply (owner, 2026-12-12)', async () => {
    for (const mode of ['OFF', 'AUTO'] as const) {
      const supervised = await pilotListing({ mode });
      await ingest(supervised.device, reportOf(supervised.account, thread(supervised.externalId)), ON);
      expect(await replies(id(supervised.account))).toEqual([]);
      expect(await drafts(id(supervised.account))).toEqual([]);

      const unattended = await pilotListing({ mode, unattended: true });
      const before = calls.length;
      const r = await ingest(unattended.device, reportOf(unattended.account, thread(unattended.externalId)), ON);
      expect(await drafts(id(unattended.account))).toEqual([]);
      if (mode === 'OFF') {
        // #458: OFF blocks every automatic reply, whatever the unattended policy allows; the model is not even asked.
        expect(r.reply_jobs).toEqual([]);
        expect(calls.length).toBe(before);
        expect(await replies(id(unattended.account))).toEqual([]);
      } else {
        expect(r.reply_jobs).toHaveLength(1);
        expect(calls.length).toBe(before + 1);
        expect((await replies(id(unattended.account))).map((j) => j['payload']['text'])).toEqual([DRAFT]);
      }
    }
  });

  it('a stop refuses the Send in plain words and leaves the draft waiting with no approval behind', async () => {
    const { device, account, externalId, owner, dealershipId } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    await pauseDealership(t.cloud, owner, dealershipId, 'stop (test)');
    expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT }))).toMatchObject({ status: 409, code: 'WORK_PAUSED' });
    expect((await onlyDraft(id(account)))['state']).toBe('PENDING');
    expect(await approvals(id(account))).toEqual([]);
    expect(await replies(id(account))).toEqual([]);
  });

  it('Facebook posting switched off refuses the Send', async () => {
    const { device, account, externalId, owner } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    await setFacebookPostingList(t.cloud, []);
    expect(await refusal(sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT }))).toMatchObject({ status: 409, code: 'PLATFORM_NOT_OPEN' });
    expect(await replies(id(account))).toEqual([]);
  });

  it('only an admin of the tenant sees and acts on its drafts', async () => {
    const { device, account, externalId, owner, tenantId } = await pilotListing();
    await ingest(device, reportOf(account, thread(externalId)));
    const draft = await onlyDraft(id(account));
    const other = (await createTenant(t.cloud, `Review Tenant B ${newId('x')}`))['tenant_id'] as string;
    const stranger = await adminOf(other);
    expect((await listReplyCards(t.cloud, stranger)).waiting).toEqual([]);
    expect(await countWaitingReplies(t.cloud.db, stranger)).toBe(0);
    for (const act of [
      () => sendReplyDraft(t.cloud, stranger, { draftId: draft['draft_id'], text: DRAFT }),
      () => skipReplyDraft(t.cloud, stranger, draft['draft_id']),
      () => draftReplyAgain(t.cloud, stranger, draft['draft_id'], { env: RUNTIME_ONLY }),
    ]) {
      expect(await refusal(act())).toMatchObject({ status: 404 });
    }
    const operator = await operatorOf(tenantId);
    expect((await listReplyCards(t.cloud, operator)).waiting.some((c) => c.draft_id === draft['draft_id'])).toBe(true);
    expect(await refusal(sendReplyDraft(t.cloud, operator, { draftId: draft['draft_id'], text: DRAFT }))).toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    expect(await refusal(skipReplyDraft(t.cloud, operator, draft['draft_id']))).toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    expect((await onlyDraft(id(account)))['state']).toBe('PENDING');
    expect(await replies(id(account))).toEqual([]);
    await sendReplyDraft(t.cloud, owner, { draftId: draft['draft_id'], text: DRAFT });
  });
});

// ---- the inbox schedule ----

describe('an account with its own inbox interval (D64)', () => {
  it('reads the setting, and refuses one that is not account=seconds within 300 to 3600 (the floor after the 2026-12-04 block)', () => {
    expect(parseInboxAccountSeconds(undefined)).toEqual({ intervals: {} });
    expect(parseInboxAccountSeconds('acc_0abc=300, acc_0def=1200')).toEqual({ intervals: { acc_0abc: 300_000, acc_0def: 1_200_000 } });
    for (const bad of ['acc_0abc=5', 'acc_0abc=30', 'acc_0abc=299', 'acc_0abc=9999', 'acc_0abc', 'someone=300']) expect(parseInboxAccountSeconds(bad)).toHaveProperty('problem');
  });
  it('is read again after its own interval while the others wait the usual one', async () => {
    const fast = await pilotListing();
    const usual = await pilotListing();
    const ids = [String(fast.account['account_id']), String(usual.account['account_id'])];
    const first = await scheduleReplyInboxSyncs(t.cloud, { now: BASE, accountIntervalMs: { [ids[0]!]: 30_000 } });
    expect(ids.every((a) => first.scheduledAccounts.includes(a))).toBe(true);
    // The reads end (nothing is live), and a moment later only the fast account is due again.
    await t.cloud.db.query("UPDATE jobs SET state = 'VERIFIED' WHERE kind = 'SYNC_INBOX' AND account_id = ANY($1::text[])", [ids]);
    await t.cloud.db.query("UPDATE business_operations SET created_at = now() - interval '45 seconds' WHERE kind = 'SYNC_INBOX' AND account_id = ANY($1::text[])", [ids]);
    const second = await scheduleReplyInboxSyncs(t.cloud, { now: BASE, accountIntervalMs: { [ids[0]!]: 30_000 } });
    expect(second.scheduledAccounts.includes(ids[0]!)).toBe(true);
    expect(second.scheduledAccounts.includes(ids[1]!)).toBe(false);
  });
});

describe('the inbox hint (D69): the box saw a new message on the open page', () => {
  const syncs = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX' ORDER BY created_at, job_id", [accountId]);
  const finishReads = (accountId: string) => t.cloud.db.query("UPDATE jobs SET state = 'VERIFIED' WHERE kind = 'SYNC_INBOX' AND account_id = $1", [accountId]);
  const ageReads = (accountId: string, seconds: number) =>
    t.cloud.db.query("UPDATE business_operations SET created_at = created_at - make_interval(secs => $2) WHERE kind = 'SYNC_INBOX' AND account_id = $1", [accountId, seconds]);

  it('turns into one ordinary inbox read; a second hint waits for that read and then for the gap', async () => {
    const a = await pilotListing({ mode: 'AUTO' });
    expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toEqual({ queued: true });
    expect(await syncs(id(a.account))).toHaveLength(1);
    expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toMatchObject({ queued: false, reason: 'READ_PENDING' });
    await finishReads(id(a.account));
    const soon = await requestHintedInboxSync(t.cloud, a.device, id(a.account));
    expect(soon).toMatchObject({ queued: false, reason: 'TOO_SOON' });
    expect(soon.retry_after_s).toBeGreaterThan(0);
    expect(soon.retry_after_s).toBeLessThanOrEqual(INBOX_HINT_LIMITS.minGapMs / 1000);
    await ageReads(id(a.account), 60);
    expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toEqual({ queued: true });
    expect(await syncs(id(a.account))).toHaveLength(2);
  });

  it('stops at the hourly limit, counting reads of every kind', async () => {
    const a = await pilotListing({ mode: 'REVIEW' });
    for (let i = 0; i < INBOX_HINT_LIMITS.perHour; i++) {
      expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toEqual({ queued: true });
      await finishReads(id(a.account));
      await ageReads(id(a.account), 60);
    }
    expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toMatchObject({ queued: false, reason: 'HOURLY_LIMIT' });
    expect(await syncs(id(a.account))).toHaveLength(INBOX_HINT_LIMITS.perHour);
  });

  it('asks nothing for an account with replies off, a paused dealership, an account that is not READY, or another box', async () => {
    const off = await pilotListing({ mode: 'OFF' });
    expect(await requestHintedInboxSync(t.cloud, off.device, id(off.account))).toMatchObject({ queued: false, reason: 'NOT_WATCHED' });
    const paused = await pilotListing({ mode: 'AUTO' });
    await pauseDealership(t.cloud, t.admin, paused.dealershipId, 'test pause');
    expect(await requestHintedInboxSync(t.cloud, paused.device, id(paused.account))).toMatchObject({ queued: false, reason: 'PAUSED' });
    const held = await pilotListing({ mode: 'AUTO' });
    await t.cloud.db.query("UPDATE accounts SET status = 'NEEDS_ATTENTION' WHERE account_id = $1", [id(held.account)]);
    expect(await requestHintedInboxSync(t.cloud, held.device, id(held.account))).toMatchObject({ queued: false, reason: 'NOT_WATCHED' });
    const other = await pilotListing({ mode: 'AUTO' });
    expect(await refusal(requestHintedInboxSync(t.cloud, other.device, id(held.account)))).toMatchObject({ status: 404 });
    for (const x of [off, paused, held]) expect(await syncs(id(x.account))).toHaveLength(0);
  });
});

describe('a read that finds Facebook\'s block page', () => {
  it('pauses the account, so no further read, reply or post is handed out for it', async () => {
    const a = await pilotListing({ mode: 'AUTO' });
    expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toEqual({ queued: true });
    const envelope = await claimJob(t.cloud, a.device);
    expect(envelope!.kind).toBe('SYNC_INBOX');
    await completeJob(t.cloud, a.device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { code: 'FACEBOOK_ACCOUNT_RESTRICTED' } });
    const account = await t.cloud.db.one('SELECT status, status_reason FROM accounts WHERE account_id = $1', [id(a.account)]);
    expect(account).toMatchObject({ status: 'NEEDS_ATTENTION', status_reason: 'FACEBOOK_ACCOUNT_RESTRICTED' });
    // Neither the timer nor a hint asks for another read.
    await t.cloud.db.query("UPDATE business_operations SET created_at = created_at - interval '1 hour' WHERE account_id = $1", [id(a.account)]);
    expect((await scheduleReplyInboxSyncs(t.cloud, { now: BASE })).scheduledAccounts).not.toContain(id(a.account));
    expect(await requestHintedInboxSync(t.cloud, a.device, id(a.account))).toMatchObject({ queued: false, reason: 'NOT_WATCHED' });
  });

  it('another not-sent reason pauses nothing', async () => {
    const a = await pilotListing({ mode: 'AUTO' });
    await requestHintedInboxSync(t.cloud, a.device, id(a.account));
    const envelope = await claimJob(t.cloud, a.device);
    await completeJob(t.cloud, a.device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'FAILED_NOT_SENT', reason: 'PRECONDITION_FAILED', result: { code: 'INBOX_UNAVAILABLE' } });
    expect((await t.cloud.db.one('SELECT status FROM accounts WHERE account_id = $1', [id(a.account)]))!['status']).toBe('READY');
  });
});

describe('a message time on a reply card', () => {
  it('is the sent time when it is one, else when the cloud saw it; words from the real inbox never throw', () => {
    expect(messageTime({ sent_at: '2026-12-04T02:55:00Z', observed_at: '2026-12-04T03:00:00Z' })).toBe('2026-12-04T02:55:00.000Z');
    expect(messageTime({ sent_at: 'not a time at all', observed_at: new Date('2026-12-04T03:00:00Z') })).toBe('2026-12-04T03:00:00.000Z');
    expect(messageTime({ sent_at: null, observed_at: null })).toBeNull();
  });
});

describe('the review inbox schedule', () => {
  const syncs = (accountId: string) => t.cloud.db.query("SELECT * FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX' ORDER BY created_at, job_id", [accountId]);
  const mine = (accountId: string, tick: { scheduledAccounts: string[] }) => tick.scheduledAccounts.includes(accountId);

  it('asks one inbox read for a READY account in REVIEW or AUTO inside its hours; never for OFF, never twice, never while another job runs', async () => {
    const review = await pilotListing();
    const auto = await pilotListing({ mode: 'AUTO' });
    const off = await pilotListing({ mode: 'OFF' });
    const tick = await scheduleReplyInboxSyncs(t.cloud, { now: BASE });
    expect(mine(id(review.account), tick)).toBe(true);
    expect(mine(id(auto.account), tick)).toBe(true);
    expect(mine(id(off.account), tick)).toBe(false);
    const [job] = await syncs(id(review.account));
    expect(job).toMatchObject({ state: 'QUEUED' });
    expect(await syncs(id(off.account))).toEqual([]);
    // A review read is not unattended work: no usage row, so claimJob does not hold it while unattended is off.
    expect(await t.cloud.db.query('SELECT * FROM pilot_usage WHERE job_id = $1', [job!['job_id']])).toEqual([]);
    // Not again while it is live.
    expect(mine(id(review.account), await scheduleReplyInboxSyncs(t.cloud, { now: BASE }))).toBe(false);
    expect(await syncs(id(review.account))).toHaveLength(1);
    // Done, but read less than the interval ago: not yet.
    const envelope = await claimJob(t.cloud, review.device);
    expect(envelope?.job_id).toBe(job!['job_id']);
    await completeJob(t.cloud, review.device, envelope!.job_id, { attempt_no: envelope!.attempt_no, outcome: 'VERIFIED', result: { threads: [] } });
    expect(mine(id(review.account), await scheduleReplyInboxSyncs(t.cloud, { now: BASE }))).toBe(false);
    // With a zero interval it is due again.
    expect(mine(id(review.account), await scheduleReplyInboxSyncs(t.cloud, { now: BASE, intervalMs: 0 }))).toBe(true);
  });

  it('reads at any hour (D61), and leaves alone an account with a stop, with a job of the account claimed, or with posting off', async () => {
    const hours = await pilotListing();
    await setPilotPolicy(t.cloud, hours.owner, id(hours.account), { active_hours: '09:00-10:00' });
    const stopped = await pilotListing();
    await pauseDealership(t.cloud, stopped.owner, stopped.dealershipId, 'stop (test)');
    const busy = await pilotListing();
    const off = await pilotListing();
    // A job of the account claimed by its box (a reply on its way).
    await t.cloud.db.query("UPDATE jobs SET state = 'CLAIMED' WHERE job_id = (SELECT job_id FROM jobs WHERE account_id = $1 LIMIT 1)", [id(busy.account)]);
    await setFacebookPostingList(t.cloud, (await facebookPostingList(t.cloud)).filter((a) => a !== id(off.account)));
    const tick = await scheduleReplyInboxSyncs(t.cloud, { now: at(2) }); // 12:00 in Chicago, outside 09:00-10:00
    for (const a of [stopped, busy, off]) {
      expect(mine(id(a.account), tick)).toBe(false);
      expect(await syncs(id(a.account))).toEqual([]);
    }
    // D61: the posting windows do not hold back reading buyers' messages.
    expect(mine(id(hours.account), tick)).toBe(true);
  });
});
