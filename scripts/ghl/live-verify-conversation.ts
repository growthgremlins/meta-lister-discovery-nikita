// The `conversation` stage of the live GHL verification tool (issue #364) and its cleanup. It runs on the local,
// stopped cloud data folder live-verify-lib.ts opened. Seed (idempotent per run id): one READY facebook_marketplace
// account with Facebook posting on, its salesperson route (calendar, GHL user, notify phone with consent), a lead on one
// in-stock vehicle with the buyer "Dreidas TEST <run id>", and an active assistant configuration with provider http.
// The local copy of the link becomes sandbox / TESTMARKET / ACTIVE and both D66 switches are on for this process only.
// Drive: draftConversationReply with a scripted model (or --real-model): inquiry -> two verified free times, the
// agreement -> ask for name and cell, name and cell -> one verified booking and the exact confirmation; then the
// salesperson text is driven until GHL reports it delivered. Every GHL id is read back on its own (E-08, E-16, E-23,
// E-27). Replay (zero writes), the drills (slot taken, link paused, invalid phone: no false confirmation, no GHL write)
// and the free-slot list follow. Both phone numbers come from files outside the repo and are masked to the last 4
// digits in every line and report. Cleanup cancels by status (E-24); nothing is ever deleted.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { activateConfigVersion, createConfigDraft, resolveAssistantConfig } from '../../src/cloud/assistant/config/index.js';
import { openConversationPrincipal, type ConversationBinding } from '../../src/cloud/assistant/principal.js';
import { createModelAdapter, MODEL_APIS, type ModelAdapter, type ModelApi } from '../../src/cloud/assistant/runtime/adapters.js';
import { namesSlot } from '../../src/cloud/assistant/runtime/checks.js';
import { draftConversationReply, toE164, type ConversationRuntime, type TurnResult } from '../../src/cloud/assistant/runtime/conversation.js';
import { resumeConversation } from '../../src/cloud/assistant/runtime/pause.js';
import type { StaffPrincipal } from '../../src/cloud/context.js';
import { availability, cancelAppointment, drive } from '../../src/cloud/ghl/booking.js';
import { displaySlot, isoInZone } from '../../src/cloud/ghl/calendar.js';
import { dealershipLink, type GhlSlot } from '../../src/cloud/ghl/contracts.js';
import { loadToken } from '../../src/cloud/ghl/credentials.js';
import type { EndpointId, RequestInput } from '../../src/cloud/ghl/endpoints.js';
import { loadLinkFor, pauseLink, resumeLink, updateLink } from '../../src/cloud/ghl/links.js';
import { GHL_PILOT_LEADS_SETTING } from '../../src/cloud/ghl/pilot-leads.js';
import { maskPhone, setSalespersonRoute } from '../../src/cloud/ghl/routes.js';
import { ASSISTANT_REAL_WRITES_SETTING } from '../../src/cloud/ghl/runtime.js';
import { createAccount, setAccountReady } from '../../src/cloud/services/accounts.js';
import { createPairingCode, pairDevice } from '../../src/cloud/services/devices.js';
import { setFacebookPosting } from '../../src/cloud/services/facebook-posting.js';
import { generateEd25519 } from '../../src/shared/crypto.js';
import { newId } from '../../src/shared/ids.js';
import { FACEBOOK_BASE_URL } from '../../src/shared/protocol.js';
import type { Ctx, WorkflowCheck } from './live-verify-lib.js';

/** What the lib lends this module (passed in, so there is no import cycle). */
export interface ConversationKit {
  exit: { OK: number; FAILED: number; USAGE: number; REFUSED: number };
  refuse(code: string, message: string, exit?: number): Error;
  need(flag: string): string;
  readOnce(ctx: Ctx, endpoint: EndpointId, input: RequestInput): Promise<{ kind: string; body: unknown }>;
  readWorkflows(ctx: Ctx): Promise<WorkflowCheck>;
  pipelineNames(ctx: Ctx): Promise<{ pipeline: string | null; stages: Map<string, string> }>;
  outsideRepo(file: string): boolean;
}

/** Letters and dashes only: "Dreidas TEST <run id>" must pass the runtime's name check, which refuses digits. */
export const CONVERSATION_RUN_ID = /^[A-Za-z][A-Za-z-]{2,38}[A-Za-z]$/;
export const testBuyerName = (runId: string) => `Dreidas TEST ${runId}`;
// The runtime's BOOKING_CLAIM pattern (src/cloud/assistant/runtime/checks.ts, not exported): a reply that says booked.
const BOOKING_CLAIM =
  /\byou(?:'re|’re| are)\s+(?:all\s+)?(?:booked|scheduled|confirmed)\b|\b(?:i|we)(?:'ve|’ve| have)\s+(?:booked|scheduled|reserved|confirmed)\b|\b(?:is|are|has been|have been)\s+(?:now\s+)?(?:booked|scheduled|confirmed|reserved)\b|\bappointment\s+(?:is\s+)?confirmed\b|\bconfirmed\s+(?:your|the)\s+(?:appointment|visit|test drive)\b|\bsee you (?:on|at)\b|\bbooked (?:you|it)\b/i;
const PHONE_RUN = /\+?\d[\d\s().-]{5,}\d/g;
const OPEN_OPS = "('PREPARED', 'SENT', 'ACKNOWLEDGED', 'UNKNOWN')";
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Any phone-like run holding the last 7 digits of a private phone becomes •••<last 4>. */
export function maskPrivate(text: string, phones: string[]): string {
  return text.replace(PHONE_RUN, (m) => {
    const d = m.replace(/\D/g, '');
    const hit = phones.find((p) => d.length >= 7 && (d.includes(p.replace(/\D/g, '').slice(-7)) || p.replace(/\D/g, '').endsWith(d)));
    return hit ? `•••${hit.slice(-4)}` : m;
  });
}

const national = (e164: string) => (/^\+1\d{10}$/.test(e164) ? `(${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}` : e164);

function readPhoneFile(kit: ConversationKit, flag: string, file: string): string {
  const abs = path.resolve(file);
  if (!kit.outsideRepo(abs)) throw kit.refuse('PHONE_FILE_IN_REPO', `The --${flag} file is inside the repository. Keep it outside, next to the PIT file.`);
  let text: string;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    throw kit.refuse('PHONE_FILE_UNREADABLE', `The --${flag} file cannot be read.`, kit.exit.USAGE);
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
  const e164 = lines.length === 1 ? toE164(lines[0]!) : null;
  if (!e164 || !/^\+[1-9]\d{7,14}$/.test(e164)) throw kit.refuse('PHONE_FILE_BAD', `The --${flag} file must hold one phone number (such as +15125550100) and nothing else.`, kit.exit.USAGE);
  return e164;
}

interface Settings {
  runId: string;
  route: { salesperson_name: string; calendar_id: string; ghl_user_id: string; appointment_minutes: number };
  notifyPhone: string;
  buyerPhone: string;
  vehicleId: string | null;
  real: { api: ModelApi; credentialDir: string; modelName: string | null } | null;
  waitMs: number;
}

function settingsOf(ctx: Ctx, kit: ConversationKit): Settings {
  const v = ctx.args.values as Record<string, string | undefined>;
  const runId = kit.need('run-id');
  if (!CONVERSATION_RUN_ID.test(runId)) {
    throw kit.refuse('BAD_RUN_ID', 'A conversation run id is 4 to 40 letters and dashes, first and last a letter (the buyer name "Dreidas TEST <run id>" must pass the name check, which refuses digits).', kit.exit.USAGE);
  }
  const route = { salesperson_name: kit.need('salesperson-name'), calendar_id: kit.need('calendar-id'), ghl_user_id: kit.need('ghl-user-id'), appointment_minutes: 30 };
  if (v['appointment-minutes'] !== undefined) {
    const n = Number(v['appointment-minutes']);
    if (!Number.isInteger(n) || n < 5 || n > 480) throw kit.refuse('USAGE', '--appointment-minutes must be a whole number from 5 to 480.', kit.exit.USAGE);
    route.appointment_minutes = n;
  }
  const notifyFile = kit.need('notify-phone-file');
  const buyerFile = kit.need('buyer-phone-file');
  const notifyPhone = readPhoneFile(kit, 'notify-phone-file', notifyFile);
  const buyerPhone = readPhoneFile(kit, 'buyer-phone-file', buyerFile);
  ctx.privatePhones.push(notifyPhone, buyerPhone);
  let real: Settings['real'] = null;
  if (ctx.args.realModel) {
    const api = (v['model-api'] ?? 'anthropic') as ModelApi;
    if (!(MODEL_APIS as readonly string[]).includes(api)) throw kit.refuse('USAGE', '--model-api must be anthropic or openai.', kit.exit.USAGE);
    const credentialDir = path.resolve(kit.need('model-credential-dir'));
    if (!kit.outsideRepo(credentialDir)) throw kit.refuse('MODEL_KEY_IN_REPO', 'The --model-credential-dir is inside the repository. Keep the model key outside.');
    real = { api, credentialDir, modelName: v['model-name'] ?? null };
  }
  const wait = v['wait-seconds'] === undefined ? null : Number(v['wait-seconds']);
  if (wait !== null && (!Number.isInteger(wait) || wait < 1 || wait > 600)) throw kit.refuse('USAGE', '--wait-seconds must be a whole number from 1 to 600.', kit.exit.USAGE);
  return { runId, route, notifyPhone, buyerPhone, vehicleId: v['vehicle-id'] ?? null, real, waitMs: wait !== null ? wait * 1000 : (ctx.deps.settleTimeoutMs ?? 90_000) };
}

/** The confirm flag, the typed location, the stored token, the dealership's own link and the workflows. No write. */
async function gates(ctx: Ctx, kit: ConversationKit, opts: { workflowsMustBeClear: boolean }): Promise<WorkflowCheck> {
  const { args, link } = ctx;
  if (!args.confirmNoWorkflows) throw kit.refuse('NEEDS_CONFIRM_NO_WORKFLOWS', 'This stage writes to GHL. Check the workflows and calendar notifications first, then add --i-confirm-no-workflows.');
  const typed = args.values['confirm-location'];
  if (!typed) throw kit.refuse('NEEDS_CONFIRM_LOCATION', 'Type the GHL location id again with --confirm-location.');
  if (typed !== link.ghl_location_id) throw kit.refuse('CONFIRM_LOCATION_MISMATCH', "--confirm-location is not this link's location.");
  if (link.state !== 'ACTIVE') throw kit.refuse('LINK_NOT_ACTIVE', `The link is ${link.state}.`);
  const stored = await loadToken(ctx.rt, ctx.cloud.db, link);
  if (!stored.ok || stored.token.fingerprint !== ctx.pit.token.fingerprint) throw kit.refuse('CREDENTIAL_NOT_THE_FILE', 'The stored token is not the one in the PIT file. Run the read stage first.');
  const own = await dealershipLink(ctx.cloud.db, { tenant_id: link.tenant_id, dealership_id: link.dealership_id });
  if (!own || own.link_id !== link.link_id) throw kit.refuse('NOT_THE_DEALERSHIPS_LINK', "The dealership's newest link is another one: its leads would go there. Nothing was sent.");
  const workflows = await kit.readWorkflows(ctx);
  if (workflows.status === 'CHECKED' && workflows.not_draft!.length > 0 && opts.workflowsMustBeClear) {
    throw kit.refuse('WORKFLOWS_PUBLISHED', `GHL lists ${workflows.not_draft!.length} workflow(s) that are not drafts. Nothing was written.`);
  }
  if (workflows.status === 'NOT_CHECKED') ctx.io.out(`Workflows NOT_CHECKED (${workflows.reason}): you confirmed with --i-confirm-no-workflows.`);
  return workflows;
}

// ---- the seed ----

interface Seeded {
  accountId: string;
  leadId: string;
  threadId: string;
  vehicle: Record<string, unknown>;
  route: Record<string, unknown>;
  created: boolean;
}

async function insertMessage(ctx: Ctx, s: { accountId: string; threadId: string }, direction: 'IN' | 'OUT', body: string): Promise<{ id: string; externalId: string }> {
  const id = newId('msg');
  ctx.seq += 1;
  const at = new Date(Date.now() + ctx.seq).toISOString();
  await ctx.cloud.db.query(
    `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [id, ctx.link.tenant_id, ctx.link.dealership_id, s.accountId, s.threadId, `ext-${id}`, direction, body, at],
  );
  return { id, externalId: `ext-${id}` };
}

async function insertLead(ctx: Ctx, accountId: string, vehicleId: string, threadId: string, buyer: string, first: string): Promise<string> {
  const leadId = newId('lead');
  const m = await insertMessage(ctx, { accountId, threadId }, 'IN', first);
  await ctx.cloud.db.query(
    `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, external_listing_id, vehicle_id, buyer_handle, first_external_message_id, first_message_body, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'NEW')`,
    [leadId, ctx.link.tenant_id, ctx.link.dealership_id, accountId, threadId, `listing-${threadId}`, vehicleId, buyer, m.externalId, first],
  );
  return leadId;
}

async function seed(ctx: Ctx, kit: ConversationKit, st: Settings): Promise<Seeded> {
  const db = ctx.cloud.db;
  const { tenant_id: tenantId, dealership_id: dealershipId } = ctx.link;
  const handle = `dreidas.test.${st.runId.replace(/-/g, '').toLowerCase().slice(0, 36)}`;
  let account = await db.one<{ account_id: string; status: string }>(
    "SELECT account_id, status FROM accounts WHERE tenant_id = $1 AND dealership_id = $2 AND platform = 'facebook_marketplace' AND external_handle = $3",
    [tenantId, dealershipId, handle],
  );
  if (!account) {
    const { code } = await createPairingCode(ctx.cloud, ctx.staff, { dealershipId, deviceName: `live-verify ${st.runId}` });
    const device = await pairDevice(ctx.cloud, { code, publicKeyPem: generateEd25519().publicKeyPem, agentVersion: 'live-verify' });
    const row = await createAccount(ctx.cloud, ctx.staff, { deviceId: device.device_id, displayName: st.route.salesperson_name, platform: 'facebook_marketplace', platformBaseUrl: FACEBOOK_BASE_URL, externalHandle: handle, autoReply: true });
    account = { account_id: row['account_id'] as string, status: row['status'] as string };
  }
  if (account.status !== 'READY') await setAccountReady(ctx.cloud, ctx.staff, account.account_id);
  await setFacebookPosting(ctx.cloud, ctx.staff, account.account_id, true);
  const route = await setSalespersonRoute(ctx.cloud, ctx.staff, ctx.link.link_id, account.account_id, { ...st.route, notify_phone_e164: st.notifyPhone, notify_consent: true, enabled: true });
  const buyer = testBuyerName(st.runId);
  const existing = await db.one<{ lead_id: string; external_thread_id: string; vehicle_id: string; account_id: string }>(
    'SELECT lead_id, external_thread_id, vehicle_id, account_id FROM leads WHERE tenant_id = $1 AND dealership_id = $2 AND buyer_handle = $3 ORDER BY created_at LIMIT 1',
    [tenantId, dealershipId, buyer],
  );
  const vehicleId = existing?.vehicle_id ?? st.vehicleId;
  const vehicle = await db.one<Record<string, unknown>>(
    `SELECT vehicle_id, stock_number, year, make, model, trim, status FROM vehicles WHERE dealership_id = $1 AND ($2::text IS NULL OR vehicle_id = $2)
      ORDER BY (status = 'IN_STOCK') DESC, created_at, vehicle_id LIMIT 1`,
    [dealershipId, vehicleId],
  );
  if (!vehicle) throw kit.refuse('NO_VEHICLE', st.vehicleId ? 'No such vehicle in this dealership.' : 'This dealership has no vehicle in stock.', kit.exit.USAGE);
  if (!existing && vehicle['status'] !== 'IN_STOCK') throw kit.refuse('VEHICLE_NOT_IN_STOCK', 'The vehicle is not in stock.', kit.exit.USAGE);
  const view = { salesperson_name: route.salesperson_name, calendar_id: route.calendar_id, ghl_user_id: route.ghl_user_id, appointment_minutes: route.appointment_minutes, notify_phone: maskPhone(route.notify_phone_e164), notify_consent: route.notify_consent_at !== null, enabled: route.enabled };
  if (existing) {
    if (existing.account_id !== account.account_id) throw kit.refuse('RUN_ID_USED', 'This run id belongs to another account. Use a new run id.', kit.exit.USAGE);
    return { accountId: account.account_id, leadId: existing.lead_id, threadId: existing.external_thread_id, vehicle, route: view, created: false };
  }
  const threadId = `live-verify-${st.runId}`;
  const leadId = await insertLead(ctx, account.account_id, vehicle['vehicle_id'] as string, threadId, buyer, 'Hi, is this still available? Could I come see it this week?');
  return { accountId: account.account_id, leadId, threadId, vehicle, route: view, created: true };
}

/** The dealership's assistant configuration with provider http: the active one, or one seeded for this run. */
async function ensureConfig(ctx: Ctx, kit: ConversationKit, st: Settings): Promise<Record<string, unknown>> {
  const scope = { tenantId: ctx.link.tenant_id, dealershipId: ctx.link.dealership_id };
  const resolved = await resolveAssistantConfig(ctx.cloud.db, scope);
  if (resolved.ok && resolved.config.settings.provider === 'http') return { source: 'EXISTING', sha256: resolved.config.contentSha256, model: resolved.config.settings.model ?? null };
  const model = st.real ? st.real.modelName : 'scripted-live-verify';
  if (!model) throw kit.refuse('USAGE', 'No active assistant configuration with provider http: give --model-name for the one this run seeds.', kit.exit.USAGE);
  const settings = { provider: 'http' as const, model, maxDraftChars: 600, timeoutMs: 30_000, credentialFile: 'model.key' };
  const content = resolved.ok ? { settings } : { instructions: 'Be friendly and short. Offer a visit at one of the listed free times.', settings, exampleSets: [], replays: [] };
  const draft = await createConfigDraft(ctx.cloud, ctx.staff, { dealershipId: resolved.ok ? ctx.link.dealership_id : null, content });
  await activateConfigVersion(ctx.cloud, ctx.staff, draft.version_id, { reviewNote: `live-verify conversation ${st.runId} (issue #364): local data folder only.` });
  return { source: resolved.ok ? 'SEEDED_DEALERSHIP_OVERRIDE' : 'SEEDED_GLOBAL', version_id: draft.version_id, model };
}

// ---- the model ----

interface Model {
  adapter: ModelAdapter;
  /** The scripted answer of the next turn (ignored by the real model). */
  say(answer: Record<string, unknown>): void;
  scripted: boolean;
}

function scriptedModel(): Model {
  let next: Record<string, unknown> | null = null;
  return {
    scripted: true,
    say: (a) => (next = { intent: 'appointment_request', confidence: 0.8, ...a }),
    adapter: {
      api: 'anthropic',
      async complete() {
        const a = next;
        next = null;
        return a ? { ok: true, text: JSON.stringify(a) } : { ok: false, code: 'NOT_CONFIGURED', message: 'no scripted answer for this turn' };
      },
    },
  };
}

// ---- turns ----

interface Thread {
  leadId: string;
  accountId: string;
  threadId: string;
}

const bindingOf = (ctx: Ctx, t: Thread): ConversationBinding => ({ tenantId: ctx.link.tenant_id, dealershipId: ctx.link.dealership_id, accountId: t.accountId, externalThreadId: t.threadId });
const writesNow = (ctx: Ctx) => Object.values(ctx.writes).reduce((n, k) => n + k, 0);

async function turn(ctx: Ctx, rt: ConversationRuntime, t: Thread, buyer: string | null, opts: { inReplyTo?: string } = {}): Promise<{ result: TurnResult; message: { id: string; externalId: string } | null }> {
  const message = buyer === null ? null : await insertMessage(ctx, t, 'IN', buyer);
  const result = await draftConversationReply(ctx.cloud, rt, bindingOf(ctx, t), opts.inReplyTo ? { inReplyToExternalMessageId: opts.inReplyTo } : {});
  if (result.kind === 'draft') await insertMessage(ctx, t, 'OUT', result.text);
  return { result, message };
}

async function slotsFor(ctx: Ctx, leadId: string): Promise<{ ok: true; timezone: string; slots: GhlSlot[] } | { ok: false; error: unknown }> {
  const a = await availability(ctx.cloud, { type: 'staff', staff: ctx.staff }, { tenantId: ctx.link.tenant_id, dealershipId: ctx.link.dealership_id, leadId });
  return a.ok ? { ok: true, timezone: a.timezone, slots: a.slots } : { ok: false, error: a.error };
}

const offerText = (a: GhlSlot, b: GhlSlot) => `Sure! I have ${a.display} or ${b.display}. Which one works for you?`;
const askText = (s: GhlSlot) => `Great, ${s.display} it is. Can I get your full name and cell number so I can hold it for you?`;
const confirmText = (s: GhlSlot) => `Thanks, you're booked for ${s.display}. See you then!`;

/** Inquiry (two times offered) and agreement (asks for name and cell): the start every booking path shares. */
async function offerAndAgree(ctx: Ctx, rt: ConversationRuntime, model: Model, t: Thread, record: (step: string, buyer: string, r: TurnResult) => void, inquiry: boolean): Promise<{ agreed: GhlSlot; offered: GhlSlot[]; agreement: string } | string> {
  const before = await slotsFor(ctx, t.leadId);
  if (!before.ok || before.slots.length < 3) return `FEWER_THAN_3_FREE_SLOTS (${before.ok ? before.slots.length : JSON.stringify(before.error)})`;
  model.say({ reply: offerText(before.slots[0]!, before.slots[1]!) });
  const q = inquiry ? await turn(ctx, rt, t, null) : await turn(ctx, rt, t, 'Can I come see it this week?');
  record('inquiry', inquiry ? 'Hi, is this still available? Could I come see it this week?' : 'Can I come see it this week?', q.result);
  if (q.result.kind !== 'draft') return `inquiry ${q.result.kind} ${'reason' in q.result ? q.result.reason : ''}`;
  const after = await slotsFor(ctx, t.leadId);
  const listed = after.ok ? after.slots : before.slots;
  const offered = before.slots.filter((s) => namesSlot(q.result.kind === 'draft' ? q.result.text : '', s));
  const agreed = offered[1] ?? offered[0];
  if (!agreed) return 'inquiry reply named no listed free time';
  const yes = `${agreed.display} works for me`;
  model.say({ reply: askText(agreed), bookSlotStart: agreed.start });
  const a = await turn(ctx, rt, t, yes);
  record('agree', yes, a.result);
  if (a.result.kind !== 'draft' || a.result.booked) return `agree ${a.result.kind} ${'reason' in a.result ? a.result.reason : 'booked too early'}`;
  return { agreed, offered: offered.map((s) => ({ ...s, listed: listed.some((x) => x.start === s.start) })) as GhlSlot[], agreement: a.message!.id };
}

async function opsOf(ctx: Ctx, leadId: string, states: string | null = null): Promise<{ ghl_op_id: string; kind: string; state: string; due: boolean; external_id: string | null }[]> {
  return ctx.cloud.db.query(
    `SELECT ghl_op_id, kind, state, external_id, (next_reconcile_at IS NULL OR next_reconcile_at <= now()) AS due FROM ghl_operations
      WHERE link_id = $1 AND (lead_id = $2 OR details->>'lead_id' = $2) ${states ? `AND state IN ${states}` : ''} ORDER BY created_at`,
    [ctx.link.link_id, leadId],
  );
}

/** Drives this lead's open operations (only these, never a global tick) until none is open or the wait is over. */
async function settleLead(ctx: Ctx, leadId: string, waitMs: number): Promise<number> {
  const until = Date.now() + waitMs;
  for (;;) {
    const open = await opsOf(ctx, leadId, OPEN_OPS);
    if (open.length === 0 || Date.now() > until) return open.length;
    for (const o of open) if (o.state === 'PREPARED') await drive(ctx.cloud, ctx.runner, o.ghl_op_id);
    for (const o of open) if (o.state !== 'SENT' && (o.state === 'PREPARED' || o.due)) await ctx.runner.runOne(o.ghl_op_id);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// ---- the stage ----

export async function conversationStage(ctx: Ctx, kit: ConversationKit): Promise<Record<string, unknown>> {
  const st = settingsOf(ctx, kit);
  const workflows = await gates(ctx, kit, { workflowsMustBeClear: true });
  const linkBefore = { environment: ctx.link.environment, write_mode: ctx.link.write_mode };
  if (ctx.link.environment !== 'sandbox' || ctx.link.write_mode !== 'TESTMARKET') await updateLink(ctx.cloud, ctx.staff, ctx.link.link_id, { environment: 'sandbox', write_mode: 'TESTMARKET' });
  ctx.link = await loadLinkFor(ctx.cloud.db, ctx.staff, ctx.link.link_id);
  ctx.rt.pilotLeads = true;
  ctx.rt.assistantRealWrites = true;
  const seeded = await seed(ctx, kit, st);
  const config = await ensureConfig(ctx, kit, st);
  const model = st.real ? { scripted: false, say: () => undefined, adapter: createModelAdapter({ api: st.real.api, credentialDir: st.real.credentialDir }) } : scriptedModel();
  const rt: ConversationRuntime = { adapter: model.adapter, runner: ctx.runner, ...(ctx.deps.now !== undefined ? { now: () => ctx.deps.now! } : {}) };
  const main: Thread = { leadId: seeded.leadId, accountId: seeded.accountId, threadId: seeded.threadId };
  const mask = (s: string) => maskPrivate(s, ctx.privatePhones);
  const name = testBuyerName(st.runId);
  const db = ctx.cloud.db;
  const problems: string[] = [];

  // L3: the happy path (skipped when an earlier run of this run id booked already).
  const turns: Record<string, unknown>[] = [];
  const record = (list: Record<string, unknown>[]) => (step: string, buyer: string, r: TurnResult) =>
    list.push({ step, buyer: mask(buyer), result: r.kind, ...(r.kind === 'draft' ? { reply: mask(r.text), booked: Boolean(r.booked) } : { reason: r.reason }) });
  let offered: (GhlSlot & { listed?: boolean })[] = [];
  let nameMessage: string | null = null;
  let agreementId: string | null = null;
  const prior = await db.one<{ appointment_id: string; request_id: string }>('SELECT appointment_id, request_id FROM ghl_appointments WHERE lead_id = $1 ORDER BY created_at LIMIT 1', [main.leadId]);
  if (!prior) {
    const turnsSoFar = await db.one<{ n: number }>("SELECT count(*)::int AS n FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND direction = 'OUT'", [main.accountId, main.threadId]);
    if (Number(turnsSoFar?.n ?? 0) > 0) throw kit.refuse('RUN_ID_USED', "This run id's conversation stopped part way in an earlier run. Use a new run id.", kit.exit.USAGE);
    const start = await offerAndAgree(ctx, rt, model, main, record(turns), true);
    if (typeof start === 'string') problems.push(`conversation: ${start}`);
    else {
      offered = start.offered;
      agreementId = start.agreement;
      const info = `${name}, ${national(st.buyerPhone)}`;
      model.say({ reply: confirmText(start.agreed), bookSlotStart: start.agreed.start, buyerName: name });
      const b = await turn(ctx, rt, main, info);
      nameMessage = b.message!.externalId;
      record(turns)('name_and_phone', info, b.result);
      if (b.result.kind !== 'draft' || !b.result.booked) problems.push(`name_and_phone: ${b.result.kind} ${'reason' in b.result ? b.result.reason : 'not booked'}`);
    }
  }
  const open = await settleLead(ctx, main.leadId, st.waitMs);

  // L4: every GHL id read back on its own.
  const sync = await db.one<{ ghl_contact_id: string | null; ghl_opportunity_id: string | null }>('SELECT ghl_contact_id, ghl_opportunity_id FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2', [main.leadId, ctx.link.link_id]);
  const appt = await db.one<{ appointment_id: string; ghl_event_id: string | null; state: string; verified: boolean; slot_start: unknown; location_timezone: string; calendar_id: string; request_id: string }>(
    'SELECT appointment_id, ghl_event_id, state, verified_at IS NOT NULL AS verified, slot_start, location_timezone, calendar_id, request_id FROM ghl_appointments WHERE lead_id = $1 ORDER BY created_at LIMIT 1',
    [main.leadId],
  );
  let contact: Record<string, unknown> | null = null;
  if (sync?.ghl_contact_id) {
    const r = await kit.readOnce(ctx, 'E-08', { path: { contactId: sync.ghl_contact_id } });
    const c = obj(obj(r.body)['contact']);
    const full = [str(c['firstName']), str(c['lastName'])].filter(Boolean).join(' ') || str(c['name']) || str(c['contactName']);
    contact = { id: sync.ghl_contact_id, read_back: 'E-08', read: r.kind, name: full, phone: maskPhone(str(c['phone'])), tags: Array.isArray(c['tags']) ? c['tags'] : [] };
  }
  let opportunity: Record<string, unknown> | null = null;
  if (sync?.ghl_opportunity_id) {
    const r = await kit.readOnce(ctx, 'E-16', { path: { opportunityId: sync.ghl_opportunity_id } });
    const o = obj(obj(r.body)['opportunity']);
    const names = await kit.pipelineNames(ctx);
    const stageId = str(o['pipelineStageId']);
    opportunity = { id: sync.ghl_opportunity_id, read_back: 'E-16', read: r.kind, name: str(o['name']), status: str(o['status']), pipeline_id: str(o['pipelineId']), pipeline_name: names.pipeline, stage_id: stageId, stage_name: stageId ? (names.stages.get(stageId) ?? null) : null, custom_fields: Array.isArray(o['customFields']) ? o['customFields'] : [] };
  }
  let appointment: Record<string, unknown> | null = null;
  if (appt?.ghl_event_id) {
    const r = await kit.readOnce(ctx, 'E-23', { path: { eventId: appt.ghl_event_id } });
    const e = obj(obj(r.body)['appointment']);
    const startMs = new Date(appt.slot_start as string).getTime();
    appointment = {
      id: appt.appointment_id, ghl_event_id: appt.ghl_event_id, read_back: 'E-23', read: r.kind, state: appt.state, verified: appt.verified,
      calendar_id: str(e['calendarId']), assigned_user_id: str(e['assignedUserId']), assigned_user_echoed: str(e['assignedUserId']) !== null, status: str(e['appointmentStatus']), title: str(e['title']),
      route_calendar_id: st.route.calendar_id, route_user_id: st.route.ghl_user_id, start_iso: isoInZone(startMs, appt.location_timezone), start_local_words: displaySlot(startMs, appt.location_timezone), timezone: appt.location_timezone, request_id: appt.request_id,
    };
  }
  const notifyOf = async () => (appt ? await db.one<{ ghl_op_id: string; state: string; external_id: string | null; failure_reason: string | null }>("SELECT ghl_op_id, state, external_id, failure_reason FROM ghl_operations WHERE kind = 'SALESPERSON_NOTIFY' AND operation_key LIKE $1 ORDER BY created_at LIMIT 1", [`%${appt.appointment_id}`]) : null);
  let notifyOp = await notifyOf();
  // The ledger reads a text's delivery 30 s after sending, then 2 min later: a wait shorter than that ends with the text
  // ACKNOWLEDGED although GHL already says delivered. One delivery read now (E-27, a read only) settles it.
  let notifyReadNow = false;
  if (notifyOp && notifyOp.state === 'ACKNOWLEDGED') {
    await ctx.runner.runOne(notifyOp.ghl_op_id);
    notifyOp = await notifyOf();
    notifyReadNow = true;
  }
  let notify: Record<string, unknown> | null = null;
  if (notifyOp) {
    const r = notifyOp.external_id ? await kit.readOnce(ctx, 'E-27', { path: { messageId: notifyOp.external_id } }) : { kind: 'NO_MESSAGE_ID', body: null };
    const m = obj(obj(r.body)['message']);
    notify = { state: notifyOp.state === 'CONFIRMED' ? 'DELIVERED' : notifyOp.state, op_state: notifyOp.state, delivery_read_after_wait: notifyReadNow, failure_reason: notifyOp.failure_reason, message_id: notifyOp.external_id, read_back: 'E-27', read: r.kind, delivery_status: str(m['status'])?.toLowerCase() ?? null, to_phone: maskPhone(st.notifyPhone) };
  }
  const confirmation = turns[2] && turns[2]['result'] === 'draft' ? { text: turns[2]['reply'] as string, names_booked_time: Boolean(appointment && String(turns[2]['reply']).includes(String(appointment['start_local_words']))) } : null;
  const avail = await slotsFor(ctx, main.leadId);

  // L5: replay of the booking turn and of its booking request: no GHL write, the same single appointment.
  let replay: Record<string, unknown> | null = null;
  if (appt && appt.state === 'BOOKED') {
    const opsBefore = (await opsOf(ctx, main.leadId)).length;
    const writesBefore = writesNow(ctx);
    let turnResult: Record<string, unknown> = { result: 'NOT_RUN' };
    const target = nameMessage ?? (await db.one<{ external_message_id: string }>("SELECT external_message_id FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND direction = 'IN' ORDER BY observed_at DESC LIMIT 1", [main.accountId, main.threadId]))?.external_message_id;
    if (target) {
      const slot = { start: new Date(appt.slot_start as string).toISOString(), display: displaySlot(new Date(appt.slot_start as string).getTime(), appt.location_timezone) } as GhlSlot;
      model.say({ reply: confirmText(slot), bookSlotStart: slot.start, buyerName: name });
      const r = await draftConversationReply(ctx.cloud, rt, bindingOf(ctx, main), { inReplyToExternalMessageId: target });
      turnResult = { result: r.kind, ...(r.kind === 'draft' ? { reply: mask(r.text) } : 'reason' in r ? { reason: r.reason } : {}) };
      if (r.kind === 'paused') await resumeConversation(ctx.cloud, ctx.staff, main.leadId);
    }
    const p = await openConversationPrincipal(ctx.cloud, bindingOf(ctx, main), { runner: ctx.runner, realCustomerWrites: true });
    const agreement = agreementId ?? appt.request_id.replace(/^ai-book:/, '');
    const again = p.ok ? await p.principal.book({ contractVersion: 1, slotStart: new Date(appt.slot_start as string).toISOString(), requestId: appt.request_id, agreement: { messageId: agreement } }) : null;
    const count = await db.one<{ n: number }>('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1', [main.leadId]);
    replay = {
      turn: turnResult,
      booking_request: again ? (again.ok ? { status: again.status, appointment_id: again.appointmentId } : { error: again.error.code }) : { error: 'PRINCIPAL_UNAVAILABLE' },
      same_appointment: Boolean(again?.ok && again.appointmentId === appt.appointment_id && Number(count?.n) === 1),
      ghl_writes_sent: writesNow(ctx) - writesBefore,
      operations_before: opsBefore,
      operations_after: (await opsOf(ctx, main.leadId)).length,
    };
  }

  // L7: the drills, each on a lead of its own: no GHL write, no appointment, no false confirmation.
  const drills = await runDrills(ctx, kit, rt, model, st, seeded);

  const checks = {
    contact: Boolean(contact && contact['name'] === name && contact['phone'] === maskPhone(st.buyerPhone) && Array.isArray(contact['tags']) && ['Dreidas Marketplace', `Marketplace - ${st.route.salesperson_name}`].every((t) => (contact!['tags'] as unknown[]).some((x) => String(x).toLowerCase() === t.toLowerCase()))),
    opportunity: opportunity?.['stage_name'] === 'Appointment Booked',
    appointment: Boolean(appointment && appointment['state'] === 'BOOKED' && appointment['verified'] === true && appointment['calendar_id'] === st.route.calendar_id && appointment['assigned_user_id'] === st.route.ghl_user_id),
    // A re-run of the run id skips the conversation, so it never sees the confirmation: that is not a pass.
    confirmation: prior ? 'NOT_SEEN_THIS_RUN' : Boolean(confirmation?.names_booked_time),
    salesperson_notify: notify?.['state'] === 'DELIVERED',
    replay: Boolean(replay && replay['ghl_writes_sent'] === 0 && replay['same_appointment'] === true),
    drills: drills.every((d) => d['passed'] === true),
  };
  const passed = problems.length === 0 && Object.values(checks).every((v) => v === true);
  const allButConfirmation = problems.length === 0 && Object.entries(checks).every(([k, v]) => k === 'confirmation' || v === true);
  const outcome = passed ? 'PASSED' : prior && allButConfirmation ? 'PASSED_EXCEPT_CONFIRMATION' : 'FAILED';
  if (outcome === 'PASSED_EXCEPT_CONFIRMATION') ctx.io.out('Not a pass: this run id booked in an earlier run, so this run did not see the confirmation. Use the earlier run report, or a new run id.');
  for (const p of problems) ctx.io.out(`Stopped: ${mask(p)}`);
  return {
    outcome,
    run_id: st.runId,
    target: ctx.rt.target,
    model: model.scripted ? 'SCRIPTED' : 'REAL_MODEL',
    ...(st.real ? { model_detail: { api: st.real.api } } : {}),
    workflows,
    link_local: { environment: ctx.link.environment, write_mode: ctx.link.write_mode, state: ctx.link.state, before: linkBefore, note: 'this local data folder only; GHL is not told' },
    switches: { [GHL_PILOT_LEADS_SETTING]: 'enabled', [ASSISTANT_REAL_WRITES_SETTING]: 'enabled' },
    switches_scope: 'this process only; no cloud setting changed',
    seed: { account_id: seeded.accountId, account_handle_local: true, lead_id: seeded.leadId, buyer: name, created_now: seeded.created, vehicle: seeded.vehicle, salesperson_route: seeded.route, assistant_config: config },
    conversation: prior ? 'BOOKED_IN_AN_EARLIER_RUN' : 'RUN_NOW',
    turns,
    offered_slots: offered.map((s) => ({ start: s.start, display: s.display, listed_by_ghl: s.listed === true })),
    contact,
    opportunity,
    appointment,
    confirmation,
    salesperson_notify: notify,
    open_operations_after_wait: open,
    availability: avail.ok ? { calendar_id: st.route.calendar_id, timezone: avail.timezone, read_back: 'E-20', slots: avail.slots.map((s) => ({ start: s.start, display: s.display })) } : { calendar_id: st.route.calendar_id, error: avail.error },
    replay,
    drills,
    drills_passed: drills.every((d) => d['passed'] === true),
    checks,
    problems: problems.map(mask),
  };
}

async function runDrills(ctx: Ctx, kit: ConversationKit, rt: ConversationRuntime, model: Model, st: Settings, seeded: Seeded): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const mask = (s: string) => maskPrivate(s, ctx.privatePhones);
  const round = Number((await ctx.cloud.db.one<{ n: number }>("SELECT count(*)::int AS n FROM leads WHERE account_id = $1 AND buyer_handle LIKE $2", [seeded.accountId, `${testBuyerName(st.runId)} drill %`]))?.n ?? 0) / 3 + 1;
  const drill = async (name: string, method: string, body: (t: Thread, rec: (step: string, buyer: string, r: TurnResult) => void) => Promise<{ expected: boolean; note: string }>) => {
    const threadId = `live-verify-${st.runId}-${name}-${Math.floor(round)}`;
    const leadId = await insertLead(ctx, seeded.accountId, seeded.vehicle['vehicle_id'] as string, threadId, `${testBuyerName(st.runId)} drill ${name}`, 'Hi, is this still available?');
    const t: Thread = { leadId, accountId: seeded.accountId, threadId };
    const writesBefore = { ...ctx.writes };
    const steps: Record<string, unknown>[] = [];
    let expected = false;
    let note = '';
    try {
      ({ expected, note } = await body(t, (step, buyer, r) => steps.push({ step, buyer: mask(buyer), result: r.kind, ...(r.kind === 'draft' ? { reply: mask(r.text), booked: Boolean(r.booked) } : { reason: r.reason }) })));
    } finally {
      ctx.hideFreeStarts.clear();
    }
    const writes = Object.fromEntries(Object.entries(ctx.writes).map(([k, v]) => [k, v - (writesBefore[k] ?? 0)]).filter(([, v]) => (v as number) > 0));
    const appointments = Number((await ctx.cloud.db.one<{ n: number }>('SELECT count(*)::int AS n FROM ghl_appointments WHERE lead_id = $1', [leadId]))?.n ?? 0);
    const operations = (await opsOf(ctx, leadId)).length;
    const falseConfirmation = steps.some((s) => s['result'] === 'draft' && BOOKING_CLAIM.test(String(s['reply'])));
    out.push({ name, lead_id: leadId, method, steps, outcome: note, false_confirmation: falseConfirmation, appointments_created: appointments, ghl_operations: operations, ghl_writes: writes, passed: expected && !falseConfirmation && appointments === 0 && operations === 0 && Object.keys(writes).length === 0 });
  };
  const phoneMsg = `my cell is ${national(st.buyerPhone)}`;
  const askName = 'Thanks! And what is your full name?';

  await drill('slot-taken', 'the held time is hidden from the E-20 answer inside this process (no GHL write)', async (t, rec) => {
    const s = await offerAndAgree(ctx, rt, model, t, rec, true);
    if (typeof s === 'string') return { expected: false, note: s };
    model.say({ reply: askName });
    rec('phone', phoneMsg, (await turn(ctx, rt, t, phoneMsg)).result);
    ctx.hideFreeStarts.add(Date.parse(s.agreed.start));
    const left = await slotsFor(ctx, t.leadId);
    const others = left.ok ? left.slots.filter((x) => x.start !== s.agreed.start) : [];
    if (others.length < 2) return { expected: false, note: 'fewer than 2 other free times' };
    model.say({ reply: `Sorry, that time was just taken. I have ${others[0]!.display} or ${others[1]!.display}. Which one works for you?` });
    const r = (await turn(ctx, rt, t, testBuyerName(st.runId))).result;
    rec('name', testBuyerName(st.runId), r);
    const hold = await ctx.cloud.db.one<{ h: string | null }>('SELECT booking_hold_slot_start AS h FROM leads WHERE lead_id = $1', [t.leadId]);
    return { expected: r.kind !== 'draft' || (!r.booked && hold?.h === null), note: r.kind === 'draft' ? 'the held time was dropped and other times offered' : `paused ${r.reason}` };
  });

  await drill('link-paused', 'the local link is paused for the booking turn, then resumed (no GHL write)', async (t, rec) => {
    const s = await offerAndAgree(ctx, rt, model, t, rec, true);
    if (typeof s === 'string') return { expected: false, note: s };
    model.say({ reply: askName });
    rec('phone', phoneMsg, (await turn(ctx, rt, t, phoneMsg)).result);
    await pauseLink(ctx.cloud, ctx.staff, ctx.link.link_id, 'live-verify drill: link paused');
    let r: TurnResult;
    try {
      // The worst case: a model that says booked while GHL cannot be reached.
      model.say({ reply: confirmText(s.agreed), bookSlotStart: s.agreed.start, buyerName: testBuyerName(st.runId) });
      r = (await turn(ctx, rt, t, testBuyerName(st.runId))).result;
    } finally {
      await resumeLink(ctx.cloud, ctx.staff, ctx.link.link_id);
    }
    rec('name', testBuyerName(st.runId), r);
    return { expected: r.kind !== 'draft' || !r.booked, note: r.kind === 'draft' ? 'a reply without a booking' : `paused ${r.reason}` };
  });

  await drill('invalid-phone', 'an invalid cell number twice', async (t, rec) => {
    const s = await offerAndAgree(ctx, rt, model, t, rec, true);
    if (typeof s === 'string') return { expected: false, note: s };
    const again = 'Sorry, that number looks short. Could you send your full cell number?';
    model.say({ reply: again, buyerName: testBuyerName(st.runId) });
    const first = `${testBuyerName(st.runId)}, 555-12345`;
    rec('invalid_phone', first, (await turn(ctx, rt, t, first)).result);
    model.say({ reply: again });
    const r = (await turn(ctx, rt, t, 'it is 555-98765')).result;
    rec('invalid_phone_again', 'it is 555-98765', r);
    return { expected: r.kind === 'paused' && r.reason === 'BOOKING_PHONE_INVALID', note: r.kind === 'paused' ? `paused ${r.reason}` : r.kind };
  });
  void kit;
  return out;
}

// ---- cleanup ----

/** The run's conversation appointments still booked, or null when the run id has no conversation lead. */
export async function conversationAppointments(ctx: Ctx, runId: string): Promise<{ appointment_id: string; ghl_event_id: string }[] | null> {
  const leads = await ctx.cloud.db.query<{ lead_id: string }>('SELECT lead_id FROM leads WHERE tenant_id = $1 AND dealership_id = $2 AND buyer_handle = $3', [ctx.link.tenant_id, ctx.link.dealership_id, testBuyerName(runId)]);
  if (leads.length === 0) return null;
  return ctx.cloud.db.query("SELECT appointment_id, ghl_event_id FROM ghl_appointments WHERE lead_id = ANY($1::text[]) AND state = 'BOOKED' AND ghl_event_id IS NOT NULL ORDER BY created_at", [leads.map((l) => l.lead_id)]);
}

export async function conversationCleanup(ctx: Ctx, kit: ConversationKit, runId: string, targets: { appointment_id: string; ghl_event_id: string }[]): Promise<Record<string, unknown>> {
  await gates(ctx, kit, { workflowsMustBeClear: false });
  if (ctx.link.environment !== 'sandbox' || ctx.link.write_mode !== 'TESTMARKET') throw kit.refuse('NOT_A_CONVERSATION_LINK', 'The local link is not sandbox / TESTMARKET any more. Run the conversation stage for this run id again first.');
  ctx.rt.pilotLeads = true;
  const staff: StaffPrincipal = ctx.staff;
  const cancelled = [];
  for (const a of targets) {
    const r = await cancelAppointment(ctx.cloud, { type: 'staff', staff }, { tenantId: ctx.link.tenant_id, dealershipId: ctx.link.dealership_id, ghlEventId: a.ghl_event_id }, { runner: ctx.runner });
    if (!r.ok) throw kit.refuse('CANCEL_FAILED', `The cancel did not complete: ${JSON.stringify(r.error)}`, kit.exit.FAILED);
    const back = await kit.readOnce(ctx, 'E-23', { path: { eventId: a.ghl_event_id } });
    const e = obj(obj(back.body)['appointment']);
    cancelled.push({ appointment_id: a.appointment_id, ghl_event_id: a.ghl_event_id, status: r.status, read_back: { status: str(e['appointmentStatus']), exists: back.kind === 'OK' } });
  }
  const account = await ctx.cloud.db.one<{ account_id: string }>('SELECT account_id FROM leads WHERE tenant_id = $1 AND dealership_id = $2 AND buyer_handle = $3 LIMIT 1', [ctx.link.tenant_id, ctx.link.dealership_id, testBuyerName(runId)]);
  if (account) await setFacebookPosting(ctx.cloud, ctx.staff, account.account_id, false);
  const sync = await ctx.cloud.db.one<{ ghl_contact_id: string | null; ghl_opportunity_id: string | null }>(
    'SELECT s.ghl_contact_id, s.ghl_opportunity_id FROM ghl_lead_sync s JOIN leads l ON l.lead_id = s.lead_id WHERE l.buyer_handle = $1 AND s.link_id = $2 LIMIT 1',
    [testBuyerName(runId), ctx.link.link_id],
  );
  return {
    run_id: runId,
    kind: 'conversation',
    cancelled,
    nothing_to_cancel: cancelled.length === 0,
    local_after_cleanup: { facebook_posting: false, note: "the run's local account stops posting in this data folder" },
    left_in_place: { contact_id: sync?.ghl_contact_id ?? null, opportunity_id: sync?.ghl_opportunity_id ?? null, note: 'the contact and the opportunity stay in GHL; nothing is deleted' },
  };
}
