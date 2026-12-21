import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { InboxReport } from '../../shared/protocol.js';
import type { Cloud, DevicePrincipal, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { accountTarget } from './accounts.js';
import {
  loadAccountForStaff,
  lockWorkDevice,
  requestOperation,
  settleUnknownRepliesFromRead,
  tryPilotWork,
  unattendedPolicyInEffect,
  type OperationInput,
  type OperationResult,
  type RequestActor,
} from './jobs.js';
import { assertPilotAdmin, consumePilotApproval, gateWork, OPEN_PLATFORMS, pilotModelReplyEnabled, pilotPreview, type PilotPreview } from './pilot-gate.js';
import { systemPilot, systemPilotRequest, type SystemPilot } from './pilot-policy.js';
import { assertTenantAccess, audit, notFound, usd } from './util.js';
import { listingTitle } from './vehicles.js';
import { createLogger, silentLogger, type Logger } from '../../shared/log.js';
import { isAttachmentLabel } from '../../shared/inbox-text.js';
import { draftConversationReply, type ConversationRuntime } from '../assistant/runtime/conversation.js';
import { pauseConversation } from '../assistant/runtime/pause.js';
import { conversationRuntimeFor } from '../assistant/runtime/registry.js';
import { resolveAssistantConfig } from '../assistant/config/index.js';
import { draftReviews, reviewAtIngest, type ReviewCandidate } from './reply-drafts.js';

/**
 * Inbox ingress (blueprint M08 + L01). Messages are deduplicated by their external id. The first buyer message in a
 * thread about a listing we know creates exactly one lead with full provenance. The newest unanswered buyer message gets
 * exactly one grounded reply operation. Threads about listings we cannot identify are flagged, never auto-answered.
 *
 * pil-4d: on a Facebook pilot account the automatic reply is the system principal's SEND_REPLY through the unattended
 * policy (pilot-policy.ts), only while that policy is in effect and allows SEND_REPLY. `opts.now` is the clock its
 * limits are counted with (tests inject one). A reply the policy refuses (its hourly or daily limit, active hours, a
 * stop) is not queued; the message and lead are stored, and a later report asks again: nothing was sent, so that is
 * not a retry of an external action.
 *
 * pil-5a: with META_LISTER_PILOT_MODEL_REPLY=enabled (absent: off) and the conversation runtime on, that pilot reply is
 * the ai-5 model draft instead of the template, only while the dealership's assistant configuration is ACTIVE (D38) and
 * the policy would admit the reply now (no account pause, dealership stop or platform pause, within its limits and
 * hours); see pilotModelCandidate and modelReply. `opts.env` is where both settings are read (default process.env;
 * tests pass their own). SIMULATED, testmarket only until D40: no live Facebook reply has been sent by this path.
 */
export async function ingestInbox(
  cloud: Cloud,
  device: DevicePrincipal,
  report: InboxReport,
  opts: { now?: () => Date; env?: Record<string, string | undefined>; logger?: Logger } = {},
): Promise<{ new_messages: number; new_leads: number; reply_jobs: string[] }> {
  const env = opts.env ?? process.env;
  // #374 diagnostics (owner OK 2026-12-08): one line per read with each chat's latest message (direction and short id)
  // and why a reply was or was not asked for. Ids and codes only: never a message, a name or a listing title.
  const quiet = Boolean(process.env['VITEST']) || process.env['NODE_ENV'] === 'test';
  const log = opts.logger ?? (quiet ? silentLogger : createLogger({ svc: 'cloud', component: 'inbox' }));
  const notes: InboxChatNote[] = [];
  const candidateNotes = new Map<ReplyCandidate, InboxChatNote>();
  // The conversation runtime (ai-5) is on only with META_LISTER_REPLY_PROVIDER=model. Off, this is today's path exactly.
  const runtime = conversationRuntimeFor(cloud, env);
  // pil-5a: the pilot account's model reply needs both settings; either one absent keeps the template reply.
  const pilotModel = runtime !== null && pilotModelReplyEnabled(env);
  const candidates: ReplyCandidate[] = [];
  // dsh-reply-review (D53): REVIEW accounts' drafts, written after this transaction commits; nothing is sent from here.
  const reviewCandidates: ReviewCandidate[] = [];
  const ingested = await cloud.db.tx(async (tx) => {
    // Lock order as in jobs.ts: the account (KEY SHARE: a move that committed first makes this a 404), then the device.
    const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 AND device_id = $2 FOR KEY SHARE', [report.account_id, device.deviceId]);
    if (!account) throw notFound('NO_SUCH_ACCOUNT');
    await lockWorkDevice(tx, device.deviceId);
    // pil-4d: the unattended pilot, only with META_LISTER_PILOT_UNATTENDED=enabled, and only for a READY, listed account
    // whose policy is UNATTENDED and allows SEND_REPLY. A paused account (NEEDS_ATTENTION after a security check or a
    // restriction, M10; DISABLED) gets no automatic reply, so nothing waits from the pause to go out after staff make it
    // READY again. The reply passes the same gate as the planner's work (gateWork) and the admission checks the policy
    // again under its lock.
    const pilot = cloud.config.pilotUnattended ? await systemPilot(cloud, opts.now, tx) : undefined;
    const pilotReplies =
      !OPEN_PLATFORMS.has(account['platform']) && account['status'] === 'READY' && (await unattendedPolicyInEffect(tx, pilot, account, 'SEND_REPLY'));
    let newMessages = 0;
    let newLeads = 0;
    const replyJobs: string[] = [];
    // pil-5a: this report's model-reply candidates so far, counted by each later candidate's admission dry run.
    const admittedModelReplies: { lead: Row; inReplyTo: string }[] = [];

    for (const thread of report.threads) {
      for (const message of thread.messages) {
        const inserted = await tx.one(
          `INSERT INTO messages (message_id, tenant_id, dealership_id, account_id, external_thread_id, external_message_id, direction, body, sent_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (account_id, external_message_id) DO NOTHING RETURNING message_id`,
          [newId('msg'), account['tenant_id'], account['dealership_id'], account['account_id'], thread.external_thread_id, message.external_message_id, message.direction, message.body, message.sent_at ?? null],
        );
        if (inserted) newMessages++;
      }

      // #374: an attachment's label (the listing card: "One rich content attachment attached") is nobody's message. It is
      // stored as reported, but never the buyer's first or latest message, so a card after the buyer's newest message
      // cannot make an answered message look like the latest one (the buyer's newest message left unanswered).
      const said = thread.messages.filter((m) => !isAttachmentLabel(m.body));
      const firstInbound = said.find((m) => m.direction === 'IN');
      if (!firstInbound) {
        notes.push({ thread: shortId(thread.external_thread_id), n: thread.messages.length, decision: 'no_buyer_message' });
        continue;
      }
      const listing = thread.external_listing_id
        ? await tx.one(
            `SELECT l.*, v.year, v.make, v.model, v.trim, v.price_cents, v.status AS vehicle_status
             FROM listings l JOIN vehicles v ON v.vehicle_id = l.vehicle_id WHERE l.account_id = $1 AND l.external_listing_id = $2`,
            [account['account_id'], thread.external_listing_id],
          )
        : undefined;

      let lead = await tx.one(
        `INSERT INTO leads (lead_id, tenant_id, dealership_id, account_id, external_thread_id, external_listing_id, listing_id, vehicle_id,
                            buyer_handle, first_external_message_id, first_message_body, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (account_id, external_thread_id) DO NOTHING RETURNING *`,
        [
          newId('lead'),
          account['tenant_id'],
          account['dealership_id'],
          account['account_id'],
          thread.external_thread_id,
          thread.external_listing_id,
          listing?.['listing_id'] ?? null,
          listing?.['vehicle_id'] ?? null,
          thread.buyer_handle,
          firstInbound.external_message_id,
          firstInbound.body,
          listing ? 'NEW' : 'NEEDS_REVIEW',
        ],
      );
      if (lead) newLeads++;
      else lead = (await tx.one('SELECT * FROM leads WHERE account_id = $1 AND external_thread_id = $2', [account['account_id'], thread.external_thread_id]))!;
      // ai-8: a thread about a listing that is not ours may carry its title and price as Facebook shows them (optional
      // report fields; an older worker sends neither, and then nothing stored is touched). Kept on the lead for the
      // review draft only; the lead's status and provenance are unchanged.
      const listedTitle = thread.listing_title?.trim() || null;
      if (listedTitle && !listing && lead['listing_id'] === null) {
        const listedPrice = thread.listing_price_cents ?? null;
        lead =
          (await tx.one(
            `UPDATE leads SET listed_title = $2, listed_price_cents = $3, updated_at = now()
             WHERE lead_id = $1 AND (listed_title IS DISTINCT FROM $2 OR listed_price_cents IS DISTINCT FROM $3) RETURNING *`,
            [lead['lead_id'], listedTitle, listedPrice],
          )) ?? lead;
      }

      // #374: a reply the box sent but could not confirm is settled here when this read shows it after the buyer message.
      const settled = await settleUnknownRepliesFromRead(tx, cloud, device, account, lead, said);

      const latest = said[said.length - 1]!;
      const note: InboxChatNote = { lead: lead['lead_id'], n: thread.messages.length, latest: `${latest.direction} ${shortId(latest.external_message_id)}`, decision: 'none' };
      if (settled.length > 0) note.settled = settled.length;
      notes.push(note);
      if (latest.direction === 'IN') note.op = (await replyOperationState(tx, account, lead, latest.external_message_id)) ?? 'none';
      if (account['reply_mode'] === 'REVIEW') {
        // D53: a person sends each reply from the Replies page; this only stores the draft to write (no job, no
        // template reply, no unattended reply, whatever the other settings say).
        const review = await reviewAtIngest(tx, { account, lead, latest, listing, runtimeOn: runtime !== null });
        if (review) reviewCandidates.push(review);
        note.decision = review ? 'review_draft' : 'review_none';
        continue;
      }
      // Auto-reply is for the open platforms (pilot gate, pil-3). A Facebook account gets one only while its unattended
      // policy is in effect (pil-4d, SIMULATED until D40); otherwise staff reply by hand there, one approved payload at
      // a time (requestReplySend).
      if (!OPEN_PLATFORMS.has(account['platform']) && !pilotReplies) {
        note.decision = 'no_reply_policy';
        continue;
      }
      const notNow = !account['auto_reply']
        ? 'auto_reply_off'
        : !listing
          ? 'no_listing'
          : lead['status'] === 'NEEDS_REVIEW'
            ? 'lead_needs_review'
            : latest.direction !== 'IN'
              ? 'latest_is_ours'
              : null;
      if (notNow !== null || !listing) {
        note.decision = notNow ?? 'no_listing';
        continue;
      }
      // D89: a reply to this buyer message that ended FAILED (nothing sent) is asked for again with its own stored text.
      const retryText = await failedReplyToRetry(tx, account, lead, latest.external_message_id);
      if (retryText !== null) {
        if (pilotReplies) {
          const attempt = await pilotReplyWork(tx, account, lead, pilot!, latest.external_message_id, retryText, { reopenFailed: true });
          if ('done' in attempt && attempt.done.created) replyJobs.push(attempt.done.job['job_id']);
          note.decision = 'done' in attempt ? (attempt.done.created ? 'retry_queued' : 'retry_exists') : `retry_refused:${attempt.refused}`;
        } else {
          const retried = await requestOperation(tx, replyOperationInput(account, lead, latest.external_message_id, retryText), {
            onPayloadMismatch: 'return_existing',
            actor: { type: 'system', id: INBOX_AUTO_REPLY_ACTOR_ID },
            reopenFailed: true,
          });
          if (retried.created) replyJobs.push(retried.job['job_id']);
          note.decision = retried.created ? 'retry_queued' : 'retry_exists';
        }
        continue;
      }
      if (pilotReplies) {
        if (pilotModel && (await modelConfigActive(tx, account))) {
          // pil-5a: the model reply. The model is called after this transaction commits (no HTTP inside a transaction).
          if (await pilotModelCandidate(tx, account, lead, pilot!, latest.external_message_id, admittedModelReplies)) {
            const c: ReplyCandidate = { tenantId: account['tenant_id'], dealershipId: account['dealership_id'], accountId: account['account_id'], leadId: lead['lead_id'], externalThreadId: thread.external_thread_id, externalMessageId: latest.external_message_id, buyerHandle: thread.buyer_handle, listing, pilot: { now: pilot!.now } };
            candidates.push(c);
            candidateNotes.set(c, note);
            note.decision = 'model_asked';
          } else {
            note.decision = note.op !== 'none' && note.op !== 'CANCELLED' ? 'answered_before' : 'not_admitted';
          }
          continue;
        }
        // The deterministic reply: the setting absent, the runtime off, or no ACTIVE assistant configuration.
        const attempt = await pilotReplyWork(tx, account, lead, pilot!, latest.external_message_id, replyText(thread.buyer_handle, listing));
        if ('done' in attempt && attempt.done.created) replyJobs.push(attempt.done.job['job_id']);
        note.decision = 'done' in attempt ? (attempt.done.created ? 'template_queued' : 'template_exists') : `refused:${attempt.refused}`;
        continue;
      }
      if (runtime) {
        // The model is called after this transaction commits (no HTTP inside a transaction), and only for a buyer
        // message that has no reply operation yet, so a repeated report does not call the model again.
        const known = await tx.one('SELECT state FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [
          account['tenant_id'],
          replyOperationInput(account, lead, latest.external_message_id, '').operationKey,
        ]);
        if (!known || known['state'] === 'CANCELLED') {
          const c: ReplyCandidate = { tenantId: account['tenant_id'], dealershipId: account['dealership_id'], accountId: account['account_id'], leadId: lead['lead_id'], externalThreadId: thread.external_thread_id, externalMessageId: latest.external_message_id, buyerHandle: thread.buyer_handle, listing };
          candidates.push(c);
          candidateNotes.set(c, note);
          note.decision = 'model_asked';
        } else {
          note.decision = 'answered_before';
        }
        continue;
      }
      const { job, created } = await requestOperation(
        tx,
        replyOperationInput(account, lead, latest.external_message_id, replyText(thread.buyer_handle, listing)),
        { onPayloadMismatch: 'return_existing' },
      );
      if (created) replyJobs.push(job['job_id']);
      note.decision = created ? 'template_queued' : 'template_exists';
    }
    return { new_messages: newMessages, new_leads: newLeads, reply_jobs: replyJobs };
  });
  await draftReviews(cloud, runtime, reviewCandidates);
  if (runtime) {
    for (const c of candidates) {
      const outcome = await modelReply(cloud, device, runtime, c);
      if (outcome.job) ingested.reply_jobs.push(outcome.job);
      const note = candidateNotes.get(c);
      if (note) note.decision = `model_${outcome.why}`;
    }
  }
  log.log('info', 'inbox ingest', {
    account_id: report.account_id,
    new_messages: ingested.new_messages,
    new_leads: ingested.new_leads,
    reply_jobs: ingested.reply_jobs.length,
    chats: notes,
  });
  return ingested;
}

/** The system principal of the automatic reply on a Facebook pilot account (pil-4d), recorded on its audit entries. */
export const INBOX_AUTO_REPLY_ACTOR_ID = 'inbox-auto-reply';

/**
 * #374 diagnostics: one chat of a read as the "inbox ingest" log line shows it. `latest` is the last reported message's
 * direction and the start of its id; `op` the state of the reply operation for it ('none': no reply asked yet);
 * `decision` why a reply was or was not asked for (answered_before, not_admitted, model_queued, model_skip:<reason>,
 * latest_is_ours, ...). Ids and codes only.
 */
export interface InboxChatNote {
  lead?: string;
  thread?: string;
  n: number;
  latest?: string;
  op?: string;
  /** How many of this chat's UNKNOWN replies this read showed, so settled as sent (#374). */
  settled?: number;
  decision: string;
}

/** The start of an id: enough to tell two apart in a log, never a whole Facebook id. */
const shortId = (id: string): string => (id.length > 16 ? id.slice(0, 16) : id);

/** The state of the reply operation for one buyer message, or null when none was asked for. */
async function replyOperationState(tx: Db, account: Row, lead: Row, inReplyTo: string): Promise<string | null> {
  const op = await tx.one('SELECT state FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [
    account['tenant_id'],
    replyOperationInput(account, lead, inReplyTo, '').operationKey,
  ]);
  return op ? String(op['state']) : null;
}

/**
 * One system SEND_REPLY on a pilot account through the unattended policy (pil-4d): the pilot gate, the operation and the
 * policy's admission (limits, hours, the usage row, PILOT_UNATTENDED_USED) behind tryPilotWork's savepoint, so a
 * refusal leaves nothing behind. The system principal never consumes a pil-3 approval (consumePilotApproval).
 */
async function pilotReplyWork(
  tx: Db,
  account: Row,
  lead: Row,
  pilot: SystemPilot,
  inReplyTo: string,
  text: string,
  opts: { reopenFailed?: boolean } = {},
): Promise<{ done: OperationResult } | { refused: string }> {
  const actor: RequestActor = { type: 'system', id: INBOX_AUTO_REPLY_ACTOR_ID, pilot: systemPilotRequest(pilot) };
  return tryPilotWork(tx, async () => {
    gateWork(account, { kind: 'system', pilot });
    const result = await requestOperation(tx, replyOperationInput(account, lead, inReplyTo, text), {
      onPayloadMismatch: 'return_existing',
      actor,
      ...(opts.reopenFailed ? { reopenFailed: true } : {}),
    });
    await consumePilotApproval(tx, account, result, actor.pilot);
    return result;
  });
}

/** D89: how many tickets one reply operation gets in all (the first and two more), and for how long after its last failure. */
export const MAX_REPLY_TRIES = 3;
export const REPLY_RETRY_HOURS = 6;

/**
 * D89 (owner 2026-12-07): the stored text of this buyer message's reply when that reply may be asked for again, else
 * null. Only a reply operation that is FAILED: every ticket of it FAILED, and a FAILED ticket provably sent nothing
 * (FAILED_NOT_SENT, a lease that expired before begin-send, or a reconcile that found it absent; requestOperation's
 * reopen rule checks the tickets again). At most MAX_REPLY_TRIES tickets, and only within REPLY_RETRY_HOURS of the last
 * failure (the cloud's clock, as the tickets' finished_at), so an old reply is not sent late. The same text again: no
 * new model call and no new booking. The caller sends it through the same pilot gate and limits as a first reply. A
 * VERIFIED, UNKNOWN, queued or CANCELLED reply is never touched here (UNKNOWN is settled only by a read).
 */
async function failedReplyToRetry(tx: Db, account: Row, lead: Row, inReplyTo: string): Promise<string | null> {
  const op = await tx.one('SELECT operation_id, state, payload FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [
    account['tenant_id'],
    replyOperationInput(account, lead, inReplyTo, '').operationKey,
  ]);
  if (!op || op['state'] !== 'FAILED') return null;
  const text = (op['payload'] as { text?: unknown } | null)?.text;
  if (typeof text !== 'string' || text === '') return null;
  const tickets = (await tx.one(
    `SELECT count(*)::int AS tries, coalesce(max(finished_at) > now() - ($2::int * interval '1 hour'), false) AS recent
       FROM jobs WHERE operation_id = $1`,
    [op['operation_id'], REPLY_RETRY_HOURS],
  ))!;
  return tickets['tries'] < MAX_REPLY_TRIES && tickets['recent'] === true ? text : null;
}

/** D38: the dealership's assistant configuration is ACTIVE (ACTIVE versions only are read) and names the model provider. */
export async function modelConfigActive(tx: Db, account: Row): Promise<boolean> {
  const resolved = await resolveAssistantConfig(tx, { tenantId: account['tenant_id'], dealershipId: account['dealership_id'] });
  return resolved.ok && resolved.config.settings.provider === 'http';
}

/**
 * pil-5a: whether a pilot account's buyer message gets a model draft. Never for a message whose reply operation exists
 * in any state but CANCELLED (queued, sending, VERIFIED, FAILED or UNKNOWN): a repeated report does not call the model
 * again, and an UNKNOWN reply is never drafted or sent again (it is settled only by a read). Then a dry run of the very
 * work the send will do (pilotReplyWork with a placeholder text), always undone: a pause, a stop, the limits or the
 * active hours refuse it here, before any model call or booking. The dry run first replays the candidates this report
 * already accepted (`ahead`), so the hourly and daily limits count them and no draft is made only to be refused. The
 * send checks all of it again (pilotModelSend). An accepted candidate is added to `ahead`.
 */
async function pilotModelCandidate(
  tx: Db,
  account: Row,
  lead: Row,
  pilot: SystemPilot,
  inReplyTo: string,
  ahead: { lead: Row; inReplyTo: string }[],
): Promise<boolean> {
  const known = await tx.one('SELECT state FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [
    account['tenant_id'],
    replyOperationInput(account, lead, inReplyTo, '').operationKey,
  ]);
  if (known && known['state'] !== 'CANCELLED') return false;
  const probe = (l: Row, m: string) => pilotReplyWork(tx, account, l, pilot, m, 'pil-5a admission probe, never stored');
  await tx.query('SAVEPOINT pilot_model_probe');
  try {
    for (const earlier of ahead) await probe(earlier.lead, earlier.inReplyTo);
    const admitted = 'done' in (await probe(lead, inReplyTo));
    if (admitted) ahead.push({ lead, inReplyTo });
    return admitted;
  } finally {
    await tx.query('ROLLBACK TO SAVEPOINT pilot_model_probe');
    await tx.query('RELEASE SAVEPOINT pilot_model_probe');
  }
}

/** pil-5a: a pilot model reply that was not queued. Ids and a reason code only: never the draft, prompt, a secret or buyer text. */
async function pilotModelNotSent(db: Db, c: ReplyCandidate, reason: string): Promise<void> {
  await audit(db, {
    tenantId: c.tenantId,
    actorType: 'system',
    actorId: INBOX_AUTO_REPLY_ACTOR_ID,
    action: 'PILOT_MODEL_REPLY_NOT_SENT',
    target: c.leadId,
    data: { dealership_id: c.dealershipId, account_id: c.accountId, in_reply_to_external_message_id: c.externalMessageId, reason },
  });
}

interface ReplyCandidate {
  tenantId: string;
  dealershipId: string;
  accountId: string;
  leadId: string;
  externalThreadId: string;
  externalMessageId: string;
  buyerHandle: string;
  listing: Row;
  /** pil-5a: a Facebook pilot account's reply, sent only through the unattended policy; the clock its limits count with. */
  pilot?: { now: () => Date };
}

/**
 * One reply with the conversation runtime on: the model's checked draft, or today's deterministic reply when the
 * dealership has no model configuration. A paused conversation gets nothing. The reply is the same SEND_REPLY operation
 * (same key, same pilot rules) as without the runtime, and the draft answers the same buyer message the key names; the
 * account and lead are checked again because the model call ran outside the ingest transaction.
 *
 * The runtime books before this transaction (the GHL write is HTTP). When it booked but its confirmation is not the
 * queued reply (the account moved, auto-reply was turned off, the lead was paused, or another reply to this message is
 * already queued), the appointment stands without the buyer being told: the lead is flagged
 * (ASSISTANT_BOOKING_UNCONFIRMED, with the appointment) and paused (BOOKED_REPLY_NOT_QUEUED) for staff.
 *
 * pil-5a, a Facebook pilot account (c.pilot): when the turn fails (a model error or timeout, an empty or invalid answer,
 * a draft that fails the output checks, any runtime error) the chosen behaviour is NO reply: no model text and no
 * template either. The runtime has paused the conversation (the lead is NEEDS_REVIEW), so later reports neither draft nor
 * send until staff resume it; PILOT_MODEL_REPLY_NOT_SENT records the reason code. Nothing was sent, so nothing is retried.
 * The send is checked again after the model call (pilotModelSend), so a pause or stop during the call stops it.
 */
async function modelReply(cloud: Cloud, device: DevicePrincipal, runtime: ConversationRuntime, c: ReplyCandidate): Promise<{ job: string | null; why: string }> {
  const turn = await draftConversationReply(
    cloud,
    runtime,
    { tenantId: c.tenantId, dealershipId: c.dealershipId, accountId: c.accountId, externalThreadId: c.externalThreadId },
    { inReplyToExternalMessageId: c.externalMessageId },
  );
  if (turn.kind === 'paused' && c.pilot) await pilotModelNotSent(cloud.db, c, turn.reason);
  if (turn.kind === 'paused' || turn.kind === 'skip' || turn.kind === 'refused') return { job: null, why: `${turn.kind}:${turn.reason}` };
  const text = turn.kind === 'draft' ? turn.text : replyText(c.buyerHandle, c.listing);
  const queued = await cloud.db.tx(async (tx): Promise<{ job: string | null; carriesText: boolean; why?: string }> => {
    const none = { job: null, carriesText: false, why: 'not_open' };
    const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 AND device_id = $2 FOR KEY SHARE', [c.accountId, device.deviceId]);
    if (!account) {
      if (c.pilot) await pilotModelNotSent(tx, c, 'ACCOUNT_MOVED');
      return { ...none, why: 'ACCOUNT_MOVED' };
    }
    await lockWorkDevice(tx, device.deviceId);
    if (c.pilot) return pilotModelSend(tx, cloud, account, c, text, turn.kind === 'draft' ? turn : null);
    if (!OPEN_PLATFORMS.has(account['platform']) || !account['auto_reply']) return none;
    const lead = await tx.one('SELECT * FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND account_id = $3', [c.leadId, c.tenantId, c.accountId]);
    if (!lead || lead['status'] === 'NEEDS_REVIEW') return none;
    const { job, created } = await requestOperation(tx, replyOperationInput(account, lead, c.externalMessageId, text), { onPayloadMismatch: 'return_existing' });
    // An existing job counts only when it carries this very text (an earlier identical request).
    return { job: created ? (job['job_id'] as string) : null, carriesText: (job['payload'] as { text?: unknown } | null)?.text === text };
  });
  if (turn.kind === 'draft' && turn.booked && !queued.carriesText) {
    await audit(cloud.db, {
      tenantId: c.tenantId,
      actorType: 'system',
      actorId: `assistant:ai:conv:${c.leadId}`,
      action: 'ASSISTANT_BOOKING_UNCONFIRMED',
      target: c.leadId,
      data: {
        dealership_id: c.dealershipId,
        appointment_id: turn.booked.appointmentId,
        slot_start: turn.booked.slotStart,
        in_reply_to_external_message_id: c.externalMessageId,
        config_sha256: turn.configSha256,
      },
    });
    await pauseConversation(cloud, { tenantId: c.tenantId, dealershipId: c.dealershipId, leadId: c.leadId, reason: 'BOOKED_REPLY_NOT_QUEUED', configSha256: turn.configSha256 });
    (runtime.logger ?? silentLogger).child({ component: 'ai-runtime' }).log('warn', 'booking confirmation not queued', { tenantId: c.tenantId, dealershipId: c.dealershipId, leadId: c.leadId, outcome: 'BOOKED_REPLY_NOT_QUEUED' });
  }
  return { job: queued.job, why: queued.job ? 'queued' : `not_queued:${queued.why ?? 'exists'}` };
}

/**
 * pil-5a: the send half of a pilot account's model reply, inside modelReply's transaction with the account and device
 * locked. Checked again after the model call: the account READY with auto-reply on, the unattended policy still in effect
 * for SEND_REPLY, the lead not paused, then the same pilot gate and policy admission as the template reply
 * (pilotReplyWork), so the ramp and hourly limit count it. A refusal is recorded with its code and queues nothing.
 */
async function pilotModelSend(
  tx: Db,
  cloud: Cloud,
  account: Row,
  c: ReplyCandidate,
  text: string,
  draft: { configSha256: string; promptSha256: string; intent: string } | null,
): Promise<{ job: string | null; carriesText: boolean; why?: string }> {
  const notSent = async (reason: string) => {
    await pilotModelNotSent(tx, c, reason);
    return { job: null, carriesText: false, why: reason };
  };
  const pilot = cloud.config.pilotUnattended ? await systemPilot(cloud, c.pilot!.now, tx) : undefined;
  if (account['status'] !== 'READY' || !account['auto_reply']) return notSent('ACCOUNT_NOT_READY');
  if (!pilot || !(await unattendedPolicyInEffect(tx, pilot, account, 'SEND_REPLY'))) return notSent('PILOT_NOT_UNATTENDED');
  const lead = await tx.one('SELECT * FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND account_id = $3', [c.leadId, c.tenantId, c.accountId]);
  if (!lead || lead['status'] === 'NEEDS_REVIEW') return notSent('LEAD_NEEDS_REVIEW');
  const attempt = await pilotReplyWork(tx, account, lead, pilot, c.externalMessageId, text);
  if ('refused' in attempt) return notSent(attempt.refused);
  const { job, created, operation } = attempt.done;
  if (created && draft) {
    await audit(tx, {
      tenantId: c.tenantId,
      actorType: 'system',
      actorId: INBOX_AUTO_REPLY_ACTOR_ID,
      action: 'PILOT_MODEL_REPLY_QUEUED',
      target: c.leadId,
      data: {
        dealership_id: c.dealershipId,
        account_id: c.accountId,
        job_id: job['job_id'],
        in_reply_to_external_message_id: c.externalMessageId,
        payload_sha256: operation['payload_hash'],
        config_sha256: draft.configSha256,
        prompt_sha256: draft.promptSha256 || null,
        intent: draft.intent,
      },
    });
  }
  return { job: created ? (job['job_id'] as string) : null, carriesText: (job['payload'] as { text?: unknown } | null)?.text === text };
}

/**
 * Issue #363: queues the reply that confirms a booking GHL verified late (ghl/after-booking.ts), inside the caller's
 * transaction, through the same reply queue and checks as the automatic reply: replyOperationInput on an open platform
 * with auto-reply on, or pilotReplyWork (the pilot gate and unattended policy) on a Facebook account. Nothing about how
 * replies are sent changes. Queues nothing, with a reason, when the account takes no automatic reply (REVIEW mode,
 * auto-reply off, a pilot account outside its unattended policy), the lead is paused, or another reply to the message
 * exists.
 */
export async function queueBookingConfirmation(tx: Db, cloud: Cloud, leadId: string, inReplyToExternalMessageId: string, text: string): Promise<{ jobId: string } | { refused: string }> {
  const lead = await tx.one('SELECT * FROM leads WHERE lead_id = $1', [leadId]);
  if (!lead) return { refused: 'NO_LEAD' };
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 AND tenant_id = $2 FOR KEY SHARE', [lead['account_id'], lead['tenant_id']]);
  if (!account) return { refused: 'NO_ACCOUNT' };
  await lockWorkDevice(tx, account['device_id']);
  if (account['reply_mode'] === 'REVIEW') return { refused: 'REPLY_REVIEW' };
  if (!account['auto_reply']) return { refused: 'AUTO_REPLY_OFF' };
  if (lead['status'] === 'NEEDS_REVIEW') return { refused: 'LEAD_NEEDS_REVIEW' };
  let result: OperationResult;
  if (OPEN_PLATFORMS.has(account['platform'])) {
    result = await requestOperation(tx, replyOperationInput(account, lead, inReplyToExternalMessageId, text), { onPayloadMismatch: 'return_existing' });
  } else {
    const pilot = cloud.config.pilotUnattended ? await systemPilot(cloud, undefined, tx) : undefined;
    if (account['status'] !== 'READY' || !pilot || !(await unattendedPolicyInEffect(tx, pilot, account, 'SEND_REPLY'))) return { refused: 'PILOT_NOT_UNATTENDED' };
    const attempt = await pilotReplyWork(tx, account, lead, pilot, inReplyToExternalMessageId, text);
    if ('refused' in attempt) return { refused: attempt.refused };
    result = attempt.done;
  }
  // An existing reply to this message counts only when it carries this very text.
  if ((result.job['payload'] as { text?: unknown } | null)?.text !== text) return { refused: 'REPLY_EXISTS' };
  return { jobId: result.job['job_id'] as string };
}

/** The SEND_REPLY operation of one answer to one buyer message; auto-reply and staff replies share key and payload. */
export function replyOperationInput(account: Row, lead: Row, inReplyToExternalMessageId: string, text: string): OperationInput {
  return {
    tenantId: account['tenant_id'],
    dealershipId: account['dealership_id'],
    accountId: account['account_id'],
    deviceId: account['device_id'],
    kind: 'SEND_REPLY',
    operationKey: `send_reply:${account['account_id']}:${lead['external_thread_id']}:${inReplyToExternalMessageId}`,
    targetKey: `thread:${lead['external_thread_id']}`,
    payload: {
      account: accountTarget(account),
      lead_id: lead['lead_id'],
      external_thread_id: lead['external_thread_id'],
      in_reply_to_external_message_id: inReplyToExternalMessageId,
      text,
    },
  };
}

export const MAX_REPLY_LENGTH = 2000;

/**
 * Loads a lead for a staff reply and builds the reply's operation input: an answer to the thread's newest buyer message.
 * The account goes through the pilot gate like every staff request (loadAccountForStaff).
 */
async function prepareStaffReply(
  tx: Db,
  cloud: Cloud,
  staff: StaffPrincipal,
  leadId: string,
  text: unknown,
): Promise<{ account: Row; lead: Row; input: OperationInput }> {
  if (typeof text !== 'string' || text.trim() === '' || text.length > MAX_REPLY_LENGTH) throw new HttpError(400, 'BAD_REPLY_TEXT');
  const lead = await tx.one('SELECT * FROM leads WHERE lead_id = $1', [leadId]);
  if (!lead) throw notFound('NO_SUCH_LEAD');
  assertTenantAccess(staff, lead['tenant_id']);
  const account = await loadAccountForStaff(tx, cloud, staff, lead['account_id']);
  const inbound = await tx.one(
    `SELECT external_message_id FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND direction = 'IN'
     ORDER BY observed_at DESC, message_id DESC LIMIT 1`,
    [lead['account_id'], lead['external_thread_id']],
  );
  if (!inbound) throw new HttpError(409, 'NO_BUYER_MESSAGE');
  return { account, lead, input: replyOperationInput(account, lead, inbound['external_message_id'], text) };
}

/**
 * A reply staff write by hand (task pil-3). On the pilot account it needs an owner approval of the exact payload
 * (pilot-preview, pilot-approve), consumed with the job's creation. Asking again with the same text returns the same
 * job; another text for the same buyer message is refused (409 OPERATION_KEY_PAYLOAD_MISMATCH). The audit entry never
 * holds the text.
 */
export async function requestReplySend(cloud: Cloud, staff: StaffPrincipal, input: { leadId: string; text: unknown }): Promise<OperationResult> {
  return cloud.db.tx(async (tx) => {
    const { account, lead, input: operation } = await prepareStaffReply(tx, cloud, staff, input.leadId, input.text);
    const result = await requestOperation(tx, operation, { onPayloadMismatch: 'error', actor: { type: 'staff', id: staff.userId } });
    await consumePilotApproval(tx, account, result);
    if (result.created) {
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'REPLY_REQUESTED',
        target: lead['lead_id'],
        data: { job_id: result.job['job_id'], payload_sha256: result.operation['payload_hash'] },
      });
    }
    return result;
  });
}

/** pilot-preview for a reply: the exact SEND_REPLY payload and its sha256. Creates nothing but the audit entry. */
export async function previewReply(cloud: Cloud, staff: StaffPrincipal, input: { leadId: string; text: unknown }): Promise<PilotPreview> {
  return cloud.db.tx(async (tx) => {
    const { account, input: operation } = await prepareStaffReply(tx, cloud, staff, input.leadId, input.text);
    await assertPilotAdmin(tx, staff, account);
    return pilotPreview(tx, staff, operation);
  });
}

/** Deterministic first reply (lean M0). Grounded only in the vehicle's recorded facts and listing state. */
export function replyText(buyerHandle: string, listing: Row): string {
  const firstName = buyerHandle.trim().split(/\s+/)[0] || 'there';
  const vehicle = listingTitle(listing);
  if (listing['status'] === 'RETIRED' || listing['status'] === 'RETIRING' || listing['vehicle_status'] === 'SOLD') {
    return `Hi ${firstName}, thanks for reaching out about the ${vehicle}. That vehicle is no longer available.`;
  }
  return `Hi ${firstName}, thanks for your message about the ${vehicle}. It's available at ${usd(listing['price_cents'])}. When would you like to come see it or take a test drive?`;
}

export async function listLeads(cloud: Cloud, staff: StaffPrincipal): Promise<Row[]> {
  return cloud.db.query('SELECT * FROM leads WHERE ($1::text IS NULL OR tenant_id = $1) ORDER BY created_at', [
    staff.role === 'platform_admin' ? null : staff.tenantId,
  ]);
}
