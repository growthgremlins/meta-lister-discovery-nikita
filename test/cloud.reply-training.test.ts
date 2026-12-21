// The reply training export (#471, owner decision 2026-12-12 §5): one JSONL row per decided reply draft (the AI's
// suggestion against what a person approved), redacted before it leaves the database, for one tenant, platform admin
// only, only conversations tied to one of our listings, every export audited, and a retention setting that is off until
// the owner picks the period. SIMULATED: synthetic tenants, testmarket accounts and fixture rows written straight into
// PGlite; the only server is the cloud on 127.0.0.1 port 0. Nothing talks to Facebook or a model.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffPrincipal } from '../src/cloud/context.js';
import { startCloudServer, type CloudServer } from '../src/cloud/server.js';
import {
  attachTrainingRetention,
  dropExpiredTrainingText,
  exportReplyTraining,
  parseTrainingRetention,
  TRAINING_EXPORT_FORMAT,
  trainingJsonl,
  type TrainingExportRow,
} from '../src/cloud/services/reply-training.js';
import { createDealership, createStaffUser, createTenant, principalForUser, staffLogin } from '../src/cloud/services/tenancy.js';
import { newId } from '../src/shared/ids.js';
import { silentLogger } from '../src/shared/log.js';
import { addTestAccount, addTestVehicle, openTestCloud, pairTestDevice, type TestCloud } from './helpers/cloud.js';
import { cleanEnv, runEntry } from './helpers/entrypoints.js';
import { CookieClient } from './helpers/http-client.js';

const NOW = new Date();
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const CONFIG_SHA = 'c'.repeat(64);
const PROMPT_SHA = 'd'.repeat(64);
const PASSWORD = 'fixture-staff-password-1';

let t: TestCloud;
let server: CloudServer;
let tenantB = '';
let dealershipB = '';
let otherDealershipA = '';
let approver: StaffPrincipal;
let tenantAdminA: StaffPrincipal;
let adminToken = '';
let tenantToken = '';

interface Seller {
  tenantId: string;
  dealershipId: string;
  accountId: string;
  deviceId: string;
  listingId: string;
}
let sellerA: Seller;
let sellerA2: Seller;
let sellerB: Seller;

let seq = 0;
const threadIds: string[] = [];
const messageIds: string[] = [];

async function seller(dealershipId: string): Promise<Seller> {
  const { device } = await pairTestDevice(t, dealershipId);
  const account = await addTestAccount(t, device);
  const vehicle = await addTestVehicle(t, dealershipId);
  const listingId = newId('lst');
  await t.cloud.db.query(
    `INSERT INTO listings (listing_id, tenant_id, dealership_id, account_id, vehicle_id, status, external_listing_id) VALUES ($1, $2, $3, $4, $5, 'LIVE', $6)`,
    [listingId, device.tenantId, dealershipId, account['account_id'], vehicle['vehicle_id'], `98765432101234${++seq}`],
  );
  return { tenantId: device.tenantId, dealershipId, accountId: account['account_id'], deviceId: device.deviceId, listingId };
}

interface Conversation {
  s: Seller;
  linked?: boolean;
  buyer?: string;
  state: 'SENT' | 'SKIPPED' | 'STALE' | 'PENDING' | 'DRAFTING' | 'FAILED';
  kind?: 'REPLY';
  suggestion?: string | null;
  finalText?: string;
  jobState?: 'VERIFIED' | 'FAILED' | 'UNKNOWN' | 'QUEUED' | 'CANCELLED';
  decidedMinutesAgo?: number;
  turns?: Array<['IN' | 'OUT', string]>;
  answer: string;
  buyerAgainAfterMinutes?: number;
  intent?: string;
  reason?: string;
  edited?: boolean;
}

/** One buyer conversation with its draft (and, for SENT, its send operation and job), every timestamp set. */
async function conversation(c: Conversation): Promise<{ draftId: string; threadId: string; answerId: string }> {
  const db = t.cloud.db;
  const n = ++seq;
  const threadId = `${1_209_834_756_000_000 + n}`;
  threadIds.push(threadId);
  const decided = ago(c.decidedMinutesAgo ?? 60);
  const base = new Date(decided.getTime() - 30 * 60_000);
  const leadId = newId('lead');
  const answerId = `mid.$cAAB${n}x${'7'.repeat(12)}`;
  messageIds.push(answerId);
  await db.query(
    `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, listing_id, buyer_handle, first_external_message_id, first_message_body, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'NEW')`,
    [leadId, c.s.tenantId, c.s.dealershipId, c.s.accountId, threadId, c.linked === false ? null : c.s.listingId, c.buyer ?? 'Maria Gonzalez', answerId, c.answer],
  );
  const message = async (id: string, direction: string, body: string, at: Date) =>
    db.query(
      `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, observed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [newId('msg'), c.s.tenantId, c.s.dealershipId, c.s.accountId, threadId, id, direction, body, at],
    );
  const turns = c.turns ?? [];
  for (const [i, [direction, body]] of turns.entries()) {
    const id = `mid.$cTURN${n}_${i}_${'3'.repeat(10)}`;
    messageIds.push(id);
    await message(id, direction, body, new Date(base.getTime() + i * 60_000));
  }
  const answeredAt = new Date(base.getTime() + turns.length * 60_000);
  await message(answerId, 'IN', c.answer, answeredAt);
  if (c.buyerAgainAfterMinutes !== undefined) {
    await message(`mid.$cLATER${n}`, 'IN', 'Still there?', new Date(decided.getTime() + c.buyerAgainAfterMinutes * 60_000));
  }
  let jobId: string | null = null;
  if (c.state === 'SENT') {
    const operationId = newId('op');
    jobId = newId('job');
    const payload = JSON.stringify({ text: c.finalText ?? c.suggestion ?? '', external_thread_id: threadId, in_reply_to_external_message_id: answerId });
    const key = `send_reply:${c.s.accountId}:${threadId}:${answerId}`;
    await db.query(
      `INSERT INTO business_operations (operation_id, tenant_id, dealership_id, account_id, kind, operation_key, target_key, payload, payload_hash, state)
       VALUES ($1, $2, $3, $4, 'SEND_REPLY', $5, $6, $7::jsonb, $8, 'DONE')`,
      [operationId, c.s.tenantId, c.s.dealershipId, c.s.accountId, key, `thread:${threadId}`, payload, 'e'.repeat(64)],
    );
    await db.query(
      `INSERT INTO jobs (job_id, tenant_id, dealership_id, device_id, account_id, operation_id, kind, target_key, has_side_effect, payload, payload_hash, state, created_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'SEND_REPLY', $7, true, $8::jsonb, $9, $10, $11, $12)`,
      [jobId, c.s.tenantId, c.s.dealershipId, c.s.deviceId, c.s.accountId, operationId, `thread:${threadId}`, payload, 'e'.repeat(64), c.jobState ?? 'VERIFIED', decided, new Date(decided.getTime() + 120_000)],
    );
  }
  const draftId = newId('rdr');
  const decidedState = c.state === 'SENT' || c.state === 'SKIPPED';
  await db.query(
    `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, text, intent,
       config_sha256, prompt_sha256, reason_code, edited, job_id, decided_by, decided_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [
      draftId, c.s.tenantId, c.s.dealershipId, c.s.accountId, leadId, threadId, answerId, c.state, c.suggestion ?? null, c.intent ?? 'AVAILABILITY',
      CONFIG_SHA, PROMPT_SHA, c.reason ?? null, c.edited ?? false, jobId, decidedState ? approver.userId : null, decidedState ? decided : null, answeredAt, decided,
    ],
  );
  return { draftId, threadId, answerId };
}

const MARIA_ASKS = "Hi Sam, is the 2021 Toyota Camry SE still available? I'm Maria, call (469) 555-0142 or maria.g@outlook.com";
const AI_SAYS = 'Hi Maria! Yes, the 2021 Toyota Camry SE is available at $23,995. You can find us at 4512 Oak Lawn Ave, Dallas, TX 75219.';
const PERSON_SENDS = 'Hi Maria, yes it is available for $23,995. Text me at 214-555-0199. Sam';
const LEAKS = ['Maria', 'Gonzalez', 'Sam', 'Seller', '469', '555-0142', 'outlook', '214-555-0199', '4512', 'Oak Lawn', '75219', 'facebook.com/maria'];

/** A whole value the cloud generated: an id from newId, a hash of this export, or a time. */
const GENERATED = /^(?:[a-z]+_[0-9a-z]{9}[0-9a-f]{16}|h_[0-9a-f]{16}|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/;

/**
 * The leaks found in JSON lines. Random ids hold a short number such as 469 by chance, so short numbers are looked for
 * with the whole generated values blanked; a text that only contains such a value stays. The rest is looked for everywhere.
 */
function leaksIn(jsonl: string, leaks: string[]): string[] {
  const blank = (_key: string, v: unknown) => (typeof v === 'string' && GENERATED.test(v) ? '' : v);
  const withoutGenerated = jsonl.trimEnd().split('\n').map((line) => JSON.stringify(JSON.parse(line), blank)).join('\n');
  return leaks.filter((leak) => (/^\d{1,5}$/.test(leak) ? withoutGenerated : jsonl).includes(leak));
}

const w = { sent: '', skipped: '', stale: '', pending: '', unlinked: '', otherTenant: '', otherDealership: '', failedSend: '', sentThread: '', sentAnswer: '' };

beforeAll(async () => {
  t = await openTestCloud();
  server = await startCloudServer({ cloud: t.cloud, reaperIntervalMs: 0, logger: silentLogger });
  tenantB = (await createTenant(t.cloud, 'Training Tenant B'))['tenant_id'] as string;
  dealershipB = (await createDealership(t.cloud, tenantB, 'Training Motors B'))['dealership_id'] as string;
  otherDealershipA = (await createDealership(t.cloud, t.tenantId, 'Training Motors A2'))['dealership_id'] as string;
  approver = principalForUser(await createStaffUser(t.cloud, { tenantId: t.tenantId, email: 'approver@training.test', role: 'tenant_admin', password: PASSWORD }));
  tenantAdminA = approver;
  sellerA = await seller(t.dealershipId);
  sellerA2 = await seller(otherDealershipA);
  sellerB = await seller(dealershipB);
  await t.cloud.db.query(
    `INSERT INTO assistant_config_versions (version_id, scope, scope_key, tenant_id, dealership_id, version_number, state, source, instructions, settings, example_sets, replays, content_sha256, created_by)
     VALUES ($1, 'DEALERSHIP', $2, $3, $2, 1, 'ACTIVE', 'MANUAL', 'fixture', $4::jsonb, '[]'::jsonb, '[]'::jsonb, $5, $6)`,
    [newId('acv'), t.dealershipId, t.tenantId, JSON.stringify({ provider: 'anthropic', model: 'fixture-model-1' }), CONFIG_SHA, approver.userId],
  );

  const sent = await conversation({
    s: sellerA,
    state: 'SENT',
    suggestion: AI_SAYS,
    finalText: PERSON_SENDS,
    edited: true,
    decidedMinutesAgo: 120,
    turns: [
      ['IN', 'Hello, my profile is https://www.facebook.com/maria.gonzalez.5243'],
      ['OUT', 'Hi Maria, thanks for writing. This is Sam Seller.'],
      ['IN', 'Thread 1209834756123499 says you have a Camry'],
    ],
    answer: MARIA_ASKS,
    buyerAgainAfterMinutes: 90,
  });
  [w.sent, w.sentThread, w.sentAnswer] = [sent.draftId, sent.threadId, sent.answerId];
  w.skipped = (await conversation({ s: sellerA, state: 'SKIPPED', suggestion: 'We open at 9.', answer: 'What time do you open?', decidedMinutesAgo: 100, reason: null as unknown as string })).draftId;
  w.stale = (await conversation({ s: sellerA, state: 'STALE', suggestion: 'It is still here.', answer: 'Is it still there?', decidedMinutesAgo: 90 })).draftId;
  w.failedSend = (await conversation({ s: sellerA, state: 'SENT', suggestion: 'Yes, come by.', jobState: 'FAILED', answer: 'Can I see it today?', decidedMinutesAgo: 80, buyerAgainAfterMinutes: 60 * 30 })).draftId;
  w.pending = (await conversation({ s: sellerA, state: 'PENDING', suggestion: 'Waiting one.', answer: 'Hello?' })).draftId;
  await conversation({ s: sellerA, state: 'DRAFTING', answer: 'Drafting one' });
  await conversation({ s: sellerA, state: 'FAILED', reason: 'MODEL_ERROR', answer: 'Failed one' });
  w.unlinked = (await conversation({ s: sellerA, linked: false, state: 'SENT', suggestion: 'Personal chat', answer: 'Hey, about the party' })).draftId;
  w.otherDealership = (await conversation({ s: sellerA2, state: 'SENT', suggestion: 'Other lot', answer: 'Other lot question' })).draftId;
  w.otherTenant = (await conversation({ s: sellerB, state: 'SENT', suggestion: 'Tenant B reply', answer: 'Tenant B question' })).draftId;

  adminToken = (await staffLogin(t.cloud, 'ops@dreidas.test', 'admin-pass-1'))!.token;
  tenantToken = (await staffLogin(t.cloud, 'approver@training.test', PASSWORD))!.token;
});

afterAll(async () => {
  await server?.close();
  await t?.close();
});

const rowOf = (rows: TrainingExportRow[], draftId: string) => rows.find((r) => r.draft_id === draftId);

describe('who may export, and for whom', () => {
  it('refuses anyone but the Dreidas admin', async () => {
    await expect(exportReplyTraining(t.cloud, tenantAdminA, { tenantId: t.tenantId })).rejects.toMatchObject({ status: 403, code: 'PLATFORM_ADMIN_ONLY' });
  });

  it('refuses without a tenant, with an unknown tenant and with a dealership of another tenant', async () => {
    for (const tenantId of [undefined, null, '', '   ']) {
      await expect(exportReplyTraining(t.cloud, t.admin, { tenantId })).rejects.toMatchObject({ status: 400, code: 'TENANT_REQUIRED' });
    }
    await expect(exportReplyTraining(t.cloud, t.admin, { tenantId: 'ten_nope' })).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_TENANT' });
    await expect(exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, dealershipId: dealershipB })).rejects.toMatchObject({ status: 404, code: 'NO_SUCH_DEALERSHIP' });
  });

  it('one row per decided draft (sent, skipped, stale) of that tenant, only for conversations tied to one of our listings', async () => {
    const exp = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW });
    const ids = exp.rows.map((r) => r.draft_id).sort();
    expect(ids).toEqual([w.sent, w.skipped, w.stale, w.failedSend, w.otherDealership].sort());
    expect(exp.rows.every((r) => r.tenant_id === t.tenantId)).toBe(true);
    expect(exp.row_count).toBe(5);
    expect(exp.truncated).toBe(false);
    for (const missing of [w.pending, w.unlinked, w.otherTenant]) expect(ids).not.toContain(missing);
  });

  it('a dealership narrows it; tenant B never sees tenant A', async () => {
    const one = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, dealershipId: otherDealershipA, now: NOW });
    expect(one.rows.map((r) => r.draft_id)).toEqual([w.otherDealership]);
    const b = await exportReplyTraining(t.cloud, t.admin, { tenantId: tenantB, now: NOW });
    expect(b.rows.map((r) => r.draft_id)).toEqual([w.otherTenant]);
    expect(trainingJsonl(b)).not.toContain(t.tenantId);
  });
});

describe('what a row holds', () => {
  it('the suggestion against the approved text, the context, the versions and the outcome', async () => {
    const exp = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW });
    const row = rowOf(exp.rows, w.sent)!;
    expect(row).toMatchObject({
      format: TRAINING_EXPORT_FORMAT,
      kind: 'REPLY',
      state: 'SENT',
      edited: true,
      intent: 'AVAILABILITY',
      reason_code: null,
      approver: approver.userId,
      send_outcome: 'VERIFIED',
      buyer_wrote_again_24h: true,
      versions: { config_sha256: CONFIG_SHA, prompt_sha256: PROMPT_SHA, model: 'fixture-model-1' },
      vehicle: { year: 2021, make: 'Toyota', model: 'Camry', trim: 'SE', price_usd: 23995 },
      tenant_id: t.tenantId,
      dealership_id: t.dealershipId,
      account_id: sellerA.accountId,
    });
    expect(row.decided_at).toBe(ago(120).toISOString());
    expect(row.ai_suggestion).toContain('2021 Toyota Camry SE is available at $23,995');
    expect(row.approved_text).toContain('available for $23,995');
    expect(row.buyer_message).toContain('2021 Toyota Camry SE still available?');
    expect(row.previous_turns.map((x) => x.from)).toEqual(['buyer', 'dealer', 'buyer']);
    // Facebook ids are hashed with the export's salt: one export links them, the raw id never appears.
    expect(row.thread).toMatch(/^h_[0-9a-f]{16}$/);
    expect(row.answers_message).toMatch(/^h_[0-9a-f]{16}$/);
    expect(row.previous_turns.every((x) => /^h_[0-9a-f]{16}$/.test(x.message ?? ''))).toBe(true);

    const failed = rowOf(exp.rows, w.failedSend)!;
    expect(failed).toMatchObject({ send_outcome: 'FAILED', buyer_wrote_again_24h: false, edited: false });
    expect(failed.approved_text).toBe('Yes, come by.');
    expect(rowOf(exp.rows, w.skipped)).toMatchObject({ state: 'SKIPPED', approved_text: null, send_outcome: 'NOT_SENT', approver: approver.userId });
    expect(rowOf(exp.rows, w.stale)).toMatchObject({ state: 'STALE', approved_text: null, send_outcome: 'NOT_SENT', approver: null, decided_at: null });
  });

  it('redacts every name, phone, email, address, link and Facebook id, and keeps the vehicle', async () => {
    const exp = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW });
    const jsonl = trainingJsonl(exp);
    expect(leaksIn(jsonl, [...LEAKS, w.sentThread, w.sentAnswer, '1209834756123499', ...threadIds, ...messageIds])).toEqual([]);
    expect(jsonl).toContain('2021 Toyota Camry SE');
    expect(jsonl).toContain('$23,995');
    // JSONL: one JSON object per line, nothing else.
    const lines = jsonl.trimEnd().split('\n');
    expect(lines).toHaveLength(exp.row_count);
    for (const line of lines) expect(JSON.parse(line)).toHaveProperty('format', TRAINING_EXPORT_FORMAT);
  });

  it('the leak check passes a random id that holds 469 and catches 469 in every text field', async () => {
    const exp = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW });
    const row = rowOf(exp.rows, w.sent)!;
    const turn = row.previous_turns[0]!;
    const check = (change: Partial<TrainingExportRow>) => leaksIn(trainingJsonl({ ...exp, rows: [{ ...row, ...change }] }), LEAKS);
    expect(check({ thread: 'h_c469ac8a0d47daf6', answers_message: 'h_914512d5e2e7011f', previous_turns: [{ ...turn, message: 'h_cf667bc975219355' }] })).toEqual([]);
    expect(check({ draft_id: 'rdr_0mhw3k2p1c469ac8a0d47daf6', decided_at: '2026-12-15T10:00:00.469Z' })).toEqual([]);
    for (const field of ['ai_suggestion', 'approved_text', 'buyer_message'] as const) {
      expect(check({ [field]: 'Call (469) any time' })).toEqual(['469']);
      expect(check({ [field]: '469' })).toEqual(['469']);
      expect(check({ [field]: 'See h_c469ac8a0d47daf6' })).toEqual(['469']);
      expect(check({ [field]: 'At 4512 Oak, 75219' })).toEqual(['4512', '75219']);
    }
    expect(check({ previous_turns: [{ ...turn, text: 'Call (469) any time' }] })).toEqual(['469']);
  });

  it('two exports hash the same thread differently', async () => {
    const one = rowOf((await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW })).rows, w.sent)!;
    const two = rowOf((await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW })).rows, w.sent)!;
    expect(one.thread).not.toBe(two.thread);
  });
});

describe('the audit', () => {
  it('each export is audited: who, when, tenant, dealership, row count; never any text', async () => {
    const before = await t.cloud.db.one<{ n: string }>(`SELECT count(*)::text AS n FROM audit_events WHERE action = 'REPLY_TRAINING_EXPORTED'`);
    const exp = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, dealershipId: t.dealershipId, now: NOW });
    const rows = await t.cloud.db.query(`SELECT * FROM audit_events WHERE action = 'REPLY_TRAINING_EXPORTED' ORDER BY at DESC`);
    expect(rows.length).toBe(Number(before!.n) + 1);
    const last = rows.find((r) => r['data']['export_id'] === exp.export_id)!;
    expect(last).toMatchObject({ tenant_id: t.tenantId, actor_type: 'staff', actor_id: t.admin.userId, target: t.tenantId });
    expect(last['data']).toMatchObject({ export_id: exp.export_id, dealership_id: t.dealershipId, row_count: exp.row_count, truncated: false, retention_days: null });
    const data = JSON.stringify(last['data']);
    expect(leaksIn(data, ['Camry', 'available', ...LEAKS])).toEqual([]);
  });

  it('a refused export is not counted as an export', async () => {
    const count = async () => Number((await t.cloud.db.one<{ n: string }>(`SELECT count(*)::text AS n FROM audit_events WHERE action = 'REPLY_TRAINING_EXPORTED'`))!.n);
    const before = await count();
    await expect(exportReplyTraining(t.cloud, tenantAdminA, { tenantId: t.tenantId })).rejects.toBeTruthy();
    await expect(exportReplyTraining(t.cloud, t.admin, { tenantId: '' })).rejects.toBeTruthy();
    expect(await count()).toBe(before);
  });
});

describe('retention (owner decision pending: off by default)', () => {
  it('the setting is off unless a period is given; a bad value is a settings problem', () => {
    expect(parseTrainingRetention(undefined)).toEqual({ days: null });
    expect(parseTrainingRetention('')).toEqual({ days: null });
    expect(parseTrainingRetention('off')).toEqual({ days: null });
    expect(parseTrainingRetention('365')).toEqual({ days: 365 });
    for (const bad of ['abc', '5', '0', '-1', '36500', '12.5', '365d']) expect(parseTrainingRetention(bad)).toHaveProperty('problem');
  });

  it('main.ts refuses a bad period at start (exit 2) and names the setting', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'training-main-'));
    try {
      const run = runEntry('src/cloud/main.ts', cleanEnv({ CLOUD_DATA_DIR: path.join(dir, 'data'), CLOUD_PORT: '0', META_LISTER_TRAINING_RETENTION_DAYS: '7' }));
      const err = (await run.then(() => null, (e: unknown) => e)) as { code: number; stderr: string } | null;
      expect(err).not.toBeNull();
      expect(err!.code).toBe(2);
      expect(err!.stderr).toMatch(/META_LISTER_TRAINING_RETENTION_DAYS must be off or between 30 and 3650 days/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('with a period, the export never reads a draft decided before it', async () => {
    attachTrainingRetention(t.cloud, 30);
    try {
      // Move one decided draft 40 days back: it leaves the export, the others stay.
      await t.cloud.db.query(`UPDATE reply_drafts SET decided_at = $2, updated_at = $2 WHERE draft_id = $1`, [w.skipped, ago(40 * 24 * 60)]);
      const exp = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW });
      expect(exp.rows.map((r) => r.draft_id)).not.toContain(w.skipped);
      expect(exp.rows.map((r) => r.draft_id)).toContain(w.sent);
      expect(exp.retention_days).toBe(30);
    } finally {
      attachTrainingRetention(t.cloud, null);
    }
    const off = await exportReplyTraining(t.cloud, t.admin, { tenantId: t.tenantId, now: NOW });
    expect(off.rows.map((r) => r.draft_id)).toContain(w.skipped);
    expect(off.retention_days).toBeNull();
  });

  it('the sweep drops the text of decided drafts older than the period and keeps the rows (the counts)', async () => {
    const old = await conversation({ s: sellerA, state: 'SENT', suggestion: 'Old suggestion', answer: 'Old question', decidedMinutesAgo: 400 * 24 * 60 });
    const oldPending = await conversation({ s: sellerA, state: 'PENDING', suggestion: 'Old but waiting', answer: 'Old waiting', decidedMinutesAgo: 400 * 24 * 60 });
    const total = async () => Number((await t.cloud.db.one<{ n: string }>('SELECT count(*)::text AS n FROM reply_drafts'))!.n);
    const before = await total();
    expect(await dropExpiredTrainingText(t.cloud.db, 365, NOW)).toBe(1);
    expect(await total()).toBe(before);
    const text = async (id: string) => (await t.cloud.db.one('SELECT text, state FROM reply_drafts WHERE draft_id = $1', [id]))!;
    expect(await text(old.draftId)).toMatchObject({ text: null, state: 'SENT' });
    expect(await text(oldPending.draftId)).toMatchObject({ text: 'Old but waiting', state: 'PENDING' });
    expect((await text(w.sent))['text']).toBe(AI_SAYS);
    expect(await dropExpiredTrainingText(t.cloud.db, 365, NOW)).toBe(0);
  });
});

describe('the admin API route', () => {
  const url = (q: string) => `${server.url}/v1/admin/reply-training/export${q}`;
  it('401 without a token, 403 for tenant staff, 400 without a tenant, JSONL for the Dreidas admin', async () => {
    expect((await fetch(url(`?tenant_id=${t.tenantId}`))).status).toBe(401);
    expect((await fetch(url(`?tenant_id=${t.tenantId}`), { headers: { authorization: `Bearer ${tenantToken}` } })).status).toBe(403);
    const none = await fetch(url(''), { headers: { authorization: `Bearer ${adminToken}` } });
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: 'TENANT_REQUIRED' });
    const res = await fetch(url(`?tenant_id=${t.tenantId}&dealership_id=${otherDealershipA}`), { headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="reply-training-[\w-]+\.jsonl"$/);
    const body = await res.text();
    expect(body.trimEnd().split('\n').map((l) => JSON.parse(l).draft_id)).toEqual([w.otherDealership]);
  });
});

describe('the System health page', () => {
  async function signedIn(tenantId: string | null, role: 'platform_admin' | 'tenant_admin'): Promise<CookieClient> {
    const email = `training-page-${++seq}@dashboard.test`;
    await createStaffUser(t.cloud, { tenantId, email, role, password: PASSWORD });
    const client = new CookieClient(server.url);
    const form = await client.text('/admin/login');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
    expect((await client.postForm('/admin/login', { email, password: PASSWORD, csrf, next: '' })).status).toBe(303);
    return client;
  }

  it('the Dreidas admin gets the Download training data form; dealership staff do not', async () => {
    const root = await signedIn(null, 'platform_admin');
    const page = await (await root.request('/admin/health')).text();
    expect(page).toContain('Download training data');
    expect(page).toContain(`href="/admin/health/training-data?tenant=${tenantB}"`);
    expect(page).toContain(`href="/admin/health/training-data?tenant=${t.tenantId}&amp;dealership=${otherDealershipA}"`);
    expect(page).toContain('Training Tenant B');
    expect(page).toMatch(/Kept until the owner picks a period|kept until/i);
    const staff = await signedIn(t.tenantId, 'tenant_admin');
    expect(await (await staff.request('/admin/health')).text()).not.toContain('Download training data');
  });

  it('the download is a JSONL attachment for the Dreidas admin; refused for dealership staff and without a tenant', async () => {
    const root = await signedIn(null, 'platform_admin');
    const res = await root.request(`/admin/health/training-data?tenant=${tenantB}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="reply-training-/);
    expect((await res.text()).trimEnd().split('\n').map((l) => JSON.parse(l).draft_id)).toEqual([w.otherTenant]);
    expect((await root.request('/admin/health/training-data?tenant=')).status).toBe(400);
    const staff = await signedIn(t.tenantId, 'tenant_admin');
    expect((await staff.request(`/admin/health/training-data?tenant=${t.tenantId}`)).status).toBe(403);
  });
});
