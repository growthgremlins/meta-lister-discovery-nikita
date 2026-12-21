import { createHash } from 'node:crypto';
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import { silentLogger, type Logger } from '../../shared/log.js';
import { loadDealershipFields } from '../assistant/dealership-fields.js';
import { bookingTextFailure, namesPerson } from '../assistant/runtime/checks.js';
import { draftConversationReply, phoneIn, type ConversationRuntime, type TurnResult } from '../assistant/runtime/conversation.js';
import { buildSoldFollowUp } from '../assistant/runtime/sold-follow-up.js';
import { conversationRuntimeFor } from '../assistant/runtime/registry.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import { ONLINE_WITHIN_SECONDS } from '../dashboard/devices-page.js';
import type { Db, Row } from '../db/db.js';
import { bookAppointment, checkSlot, drive } from '../ghl/booking.js';
import { readBookingIndependently } from '../ghl/booking-ops.js';
import { dealershipLink, getLeadSyncStatus, pendingLeadContactOp, requestLeadSync, type LeadSyncActor } from '../ghl/contracts.js';
import { salespersonRouteFor } from '../ghl/routes.js';
import { GhlRunner } from '../ghl/runner.js';
import { activePause, pausedScopeSql } from './controls.js';
import { FACEBOOK_PLATFORM, facebookPostingOn, facebookPostingOnSql } from './facebook-posting.js';
import { accountTarget } from './accounts.js';
import { MAX_REPLY_LENGTH, modelConfigActive, replyOperationInput } from './inbox.js';
import { isSessionProblem, LIVE_INBOX_JOB_STATES, loadAccountForStaff, lockWorkDevice, requestOperation } from './jobs.js';
import { consumePilotApproval, gateWork, OPEN_PLATFORMS, pilotPreview, recordPilotApproval, staffRequester } from './pilot-gate.js';
import { insideWindows, localTime, policyWindows, replyApprovalCarriesOverSql } from './pilot-policy.js';
import { assertTenantAccess, audit, iso, notFound, usd } from './util.js';
import { listingTitle } from './vehicles.js';

/*
 * Reply review (task dsh-reply-review, owner decision D53, 2026-12-01): "ok as long as the approve each draft isnt setup
 * wonky and easy to access" and "everything should be able to be done on the dashboard". SIMULATED in tests; no live
 * Facebook action is taken by this file, it only queues jobs the box runs.
 *
 * Each account has a reply mode (migration 0036): OFF (default, today's behaviour), REVIEW and AUTO (exactly the pil-5a
 * unattended path, unchanged). In REVIEW:
 *  - ingestInbox stores one reply_drafts row per newest buyer message of a thread about one of our listings (never for
 *    a NEEDS_REVIEW lead or an account that is not READY), or about a listing the salesperson posted himself (task
 *    ai-8: its lead stays NEEDS_REVIEW with no listing; drafted unless the conversation was paused; the prompt names
 *    the listing's title and price as Facebook shows them, unverified, or the one IN_STOCK vehicle the title matches),
 *    and after its transaction commits the assistant drafts it
 *    once (draftConversationReply with review: no calendar, no times offered, no booking, no CRM write, nothing
 *    paused). The UNIQUE (account, message) row is what makes it once: a repeated report calls nothing.
 *  - A failed check, a model error, no ACTIVE configuration or the assistant off is stored FAILED with a reason code;
 *    the page shows it in plain words with an empty box to write the reply by hand.
 *  - A newer buyer message (or a dealer message written on Facebook) makes the waiting draft STALE.
 *  - Nothing reaches a buyer until a signed-in admin of the tenant presses Send: sendReplyDraft records the approval of
 *    the exact payload's sha256 and consumes it with the SEND_REPLY job in one transaction (the pil-3 gate, every check
 *    of consumePilotApproval: the posting switch, stops and pauses). Skip creates nothing.
 * Drafting needs no unattended policy (it sends nothing); sending passes every gate. The draft text is buyer-facing
 * text: it is never written to a log or an audit entry (ids, states and reason codes only).
 */

export const REPLY_MODES = ['OFF', 'REVIEW', 'AUTO'] as const;
export type ReplyMode = (typeof REPLY_MODES)[number];
export const isReplyMode = (v: unknown): v is ReplyMode => typeof v === 'string' && (REPLY_MODES as readonly string[]).includes(v);

/** What a person sees for each mode. */
export const REPLY_MODE_LABELS: Record<ReplyMode, string> = { OFF: 'Off', REVIEW: 'Review each reply', AUTO: 'Automatic' };

/** Observed 2026-11-30: reading the inbox marks the buyer's conversation read in the salesperson's own Facebook inbox. */
export const READ_MARKING_NOTE = "Buyer conversations will show as read in this salesperson's Facebook inbox";

export const WAITING_STATES = ['DRAFTING', 'PENDING', 'FAILED'] as const;
/** #482: a booking proposal a person approved: being booked, booked (reply not queued yet), or not booked. */
export const BOOKING_STATES = ['BOOKING', 'BOOKED', 'BOOKING_FAILED'] as const;
/** How long a draft may sit in DRAFTING (a crashed process) before Draft again may take it over. */
const STUCK_DRAFTING_MINUTES = 5;
/** The approval Send records lives this long; it is consumed in the same transaction. */
const SEND_APPROVAL_MINUTES = 10;
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');

const isAdminRole = (staff: StaffPrincipal) => staff.role === 'platform_admin' || staff.role === 'tenant_admin';
function assertAdmin(staff: StaffPrincipal): void {
  if (!isAdminRole(staff)) throw new HttpError(403, 'ADMIN_ONLY');
}

// ---- the mode ----

/** Sets an account's reply mode. Admins of the account's tenant only; audited ACCOUNT_REPLY_MODE_SET (from, to). */
export async function setReplyMode(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
  mode: unknown,
): Promise<{ account_id: string; reply_mode: ReplyMode; previous: ReplyMode; cancelled_reply_jobs: string[] }> {
  if (!isReplyMode(mode)) throw new HttpError(400, 'BAD_REPLY_MODE', 'the mode must be OFF, REVIEW or AUTO');
  return cloud.db.tx(async (tx) => {
    const account = await tx.one('SELECT account_id, tenant_id, dealership_id, reply_mode FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
    if (!account) throw notFound('NO_SUCH_ACCOUNT');
    assertTenantAccess(staff, account['tenant_id']);
    assertAdmin(staff);
    const previous = account['reply_mode'] as ReplyMode;
    if (previous !== mode) {
      await tx.query('UPDATE accounts SET reply_mode = $2, updated_at = now() WHERE account_id = $1', [accountId, mode]);
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'ACCOUNT_REPLY_MODE_SET',
        target: accountId,
        data: { account_id: accountId, dealership_id: account['dealership_id'], from: previous, to: mode },
      });
    }
    // #458: leaving AUTO stops every reply no person approved that the box has not taken yet, in this transaction.
    // A claimed, sending or UNKNOWN one is left to the box and the reconcile, never sent again.
    const cancelled = previous !== mode && mode !== 'AUTO'
      ? await cancelUnapprovedQueuedReplies(tx, account, { actorId: staff.userId, from: previous, to: mode })
      : [];
    // #482: a booking proposal waits only in REVIEW; leaving it leaves the proposal unsent and unbooked.
    if (previous === 'REVIEW' && mode !== 'REVIEW') await staleWaitingProposals(tx, accountId);
    return { account_id: accountId, reply_mode: mode, previous, cancelled_reply_jobs: cancelled };
  });
}

/**
 * #482: every booking proposal of the account still waiting becomes STALE (nothing was booked or sent for it), and so
 * does one not booked for good (nothingBooked), as at ingest. BOOKING, BOOKED and an unresolved BOOKING_FAILED never do:
 * an appointment may stand under the draft id.
 */
async function staleWaitingProposals(tx: Db, accountId: string): Promise<void> {
  await tx.query(
    `UPDATE reply_drafts SET state = 'STALE', updated_at = now()
     WHERE account_id = $1 AND kind = 'REPLY' AND proposal_slot_start IS NOT NULL
       AND (state = ANY($2::text[]) OR (state = 'BOOKING_FAILED' AND COALESCE(reason_code, '') <> ALL($3::text[])))`,
    [accountId, [...WAITING_STATES], [...RESUMABLE_BOOKING_FAILURES]],
  );
}

/**
 * The per-account Book and send switch (#482, D98, owner decision D-c: off by default, per account). Admins of the
 * account's tenant only; audited ACCOUNT_REVIEW_BOOKING_SET (from, to). Turned off, waiting proposals become STALE and
 * REVIEW is exactly as before (a draft that names a time is refused BOOKING_NOT_IN_REVIEW, no calendar read).
 */
export async function setReviewBooking(
  cloud: Cloud,
  staff: StaffPrincipal,
  accountId: string,
  enabled: unknown,
): Promise<{ account_id: string; review_booking: boolean; previous: boolean }> {
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'BAD_REVIEW_BOOKING', 'review_booking must be true or false');
  return cloud.db.tx(async (tx) => {
    const account = await tx.one('SELECT account_id, tenant_id, dealership_id, review_booking FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
    if (!account) throw notFound('NO_SUCH_ACCOUNT');
    assertTenantAccess(staff, account['tenant_id']);
    assertAdmin(staff);
    const previous = account['review_booking'] === true;
    if (previous !== enabled) {
      await tx.query('UPDATE accounts SET review_booking = $2, updated_at = now() WHERE account_id = $1', [accountId, enabled]);
      await audit(tx, {
        tenantId: account['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'ACCOUNT_REVIEW_BOOKING_SET',
        target: accountId,
        data: { account_id: accountId, dealership_id: account['dealership_id'], from: previous, to: enabled },
      });
      if (!enabled) await staleWaitingProposals(tx, accountId);
    }
    return { account_id: accountId, review_booking: enabled, previous };
  });
}

// ---- drafting ----

/** True when the lead's latest pause or resume (pause.ts) is a pause: a person stopped the conversation. */
export async function pausedConversation(tx: Db, lead: Row): Promise<boolean> {
  const last = await tx.one(
    `SELECT action FROM audit_events WHERE tenant_id = $1 AND target = $2
       AND action IN ('ASSISTANT_CONVERSATION_PAUSED', 'ASSISTANT_CONVERSATION_RESUMED')
     ORDER BY at DESC, audit_id DESC LIMIT 1`,
    [lead['tenant_id'], lead['lead_id']],
  );
  return last?.['action'] === 'ASSISTANT_CONVERSATION_PAUSED';
}

/** A draft the ingest stored as DRAFTING: drafted after the ingest transaction commits. */
export interface ReviewCandidate {
  draftId: string;
  tenantId: string;
  dealershipId: string;
  accountId: string;
  externalThreadId: string;
  externalMessageId: string;
}

const configActive = (db: Db, tenantId: string, dealershipId: string) => modelConfigActive(db, { tenant_id: tenantId, dealership_id: dealershipId });

/**
 * A message's time for a card. sent_at is text as the box read it: the real Facebook inbox gives words ("8:55 PM"),
 * not a timestamp (seen live 2026-12-04, where it took the Replies page down). A value that is not a time falls back to
 * when the cloud first saw the message.
 */
export function messageTime(m: Row): string | null {
  for (const v of [m['sent_at'], m['observed_at']]) {
    if (v === null || v === undefined || v === '') continue;
    const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return null;
}

/**
 * Called by ingestInbox, inside its transaction, for each thread of a REVIEW account (after the messages and the lead are
 * stored). Marks the lead's waiting drafts for older messages STALE, then stores one row for the newest buyer message
 * when it should be drafted. Returns the candidate to draft after commit, or null (nothing to draft, already known,
 * or stored FAILED at once because the assistant is off or has no ACTIVE configuration: no model call then).
 */
export async function reviewAtIngest(
  tx: Db,
  input: { account: Row; lead: Row; latest: { external_message_id: string; direction: string }; listing: Row | undefined; runtimeOn: boolean },
): Promise<ReviewCandidate | null> {
  const { account, lead, latest, listing } = input;
  const answering = latest.direction === 'IN' ? latest.external_message_id : null;
  // #482: a proposal not booked for good (nothingBooked) waits like a draft and goes STALE too. BOOKING, BOOKED and an
  // unresolved BOOKING_FAILED never do: an appointment may stand under the draft id, and only Book and send settles it.
  await tx.query(
    `UPDATE reply_drafts SET state = 'STALE', updated_at = now()
     WHERE lead_id = $1 AND kind = 'REPLY' AND ($3::text IS NULL OR in_reply_to_external_message_id <> $3)
       AND (state = ANY($2::text[]) OR (state = 'BOOKING_FAILED' AND COALESCE(reason_code, '') <> ALL($4::text[])))`,
    [lead['lead_id'], [...WAITING_STATES], answering, [...RESUMABLE_BOOKING_FAILURES]],
  );
  if (answering === null || account['status'] !== 'READY') return null;
  // sold-1: a sold follow-up still waiting for this conversation answers it; it is redrafted from the newer message
  // when a person sends it, so no second draft is written for the same buyer.
  if (await tx.one("SELECT 1 FROM reply_drafts WHERE lead_id = $1 AND kind = 'SOLD_FOLLOW_UP' AND state = ANY($2::text[])", [lead['lead_id'], [...WAITING_STATES]])) {
    return null;
  }
  // #458 / #441: only a conversation tied to one of our listings is drafted. An unlinked lead gets no draft, no model
  // call and no card; a draft it still had waits no more (marked, not deleted). Staff resolve the link on the lead.
  if (lead['listing_id'] === null) {
    await retireUnlinkedReplyDrafts(tx, lead['lead_id']);
    return null;
  }
  if (!listing || lead['status'] === 'NEEDS_REVIEW') return null;
  const operationKey = replyOperationInput(account, lead, answering, '').operationKey;
  // #458: an automatic reply queued for this message before the switch (held at dispatch) is cancelled, then drafted.
  if (account['reply_mode'] === 'REVIEW') {
    await cancelUnapprovedQueuedReplies(tx, account, { actorId: null, from: 'AUTO', to: 'REVIEW', operationKey });
  }
  const known = await tx.one('SELECT state FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [
    account['tenant_id'],
    operationKey,
  ]);
  if (known && known['state'] !== 'CANCELLED') return null; // already answered (by hand, or before the mode changed)
  let state = 'DRAFTING';
  let reason: string | null = null;
  if (!input.runtimeOn) [state, reason] = ['FAILED', 'ASSISTANT_OFF'];
  else if (!(await configActive(tx, account['tenant_id'], account['dealership_id']))) [state, reason] = ['FAILED', 'NO_ACTIVE_CONFIG'];
  const row = await tx.one(
    `INSERT INTO reply_drafts (draft_id, tenant_id, dealership_id, account_id, lead_id, external_thread_id, in_reply_to_external_message_id, state, reason_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (account_id, in_reply_to_external_message_id) DO NOTHING RETURNING draft_id`,
    [newId('rdr'), account['tenant_id'], account['dealership_id'], account['account_id'], lead['lead_id'], lead['external_thread_id'], answering, state, reason],
  );
  if (!row || state !== 'DRAFTING') return null;
  return {
    draftId: row['draft_id'],
    tenantId: account['tenant_id'],
    dealershipId: account['dealership_id'],
    accountId: account['account_id'],
    externalThreadId: lead['external_thread_id'],
    externalMessageId: answering,
  };
}

/**
 * One review turn for one DRAFTING row: one model call at most, then the row becomes PENDING (the draft), FAILED (a
 * reason code) or stays as a person left it (each update needs state DRAFTING, so a Send, Skip or newer message that
 * came first wins). Never throws.
 */
export async function draftReview(cloud: Cloud, runtime: ConversationRuntime, c: ReviewCandidate): Promise<void> {
  let turn: TurnResult;
  try {
    // #482: the account's Book and send switch lets the turn offer real times and propose a booking (writing nothing).
    const switched = (await cloud.db.one('SELECT review_booking FROM accounts WHERE account_id = $1 AND tenant_id = $2', [c.accountId, c.tenantId]))?.['review_booking'] === true;
    turn = await draftConversationReply(
      cloud,
      runtime,
      { tenantId: c.tenantId, dealershipId: c.dealershipId, accountId: c.accountId, externalThreadId: c.externalThreadId },
      { inReplyToExternalMessageId: c.externalMessageId, review: true, ...(switched ? { reviewBooking: true } : {}) },
    );
  } catch {
    turn = { kind: 'refused', reason: 'RUNTIME_ERROR' };
  }
  try {
    if (turn.kind === 'draft' && !turn.booked && turn.proposal) {
      const pr = turn.proposal;
      await cloud.db.query(
        `UPDATE reply_drafts SET state = 'PENDING', text = $2, intent = $3, config_sha256 = $4, prompt_sha256 = $5, reason_code = NULL,
                proposal_slot_start = $6, proposal_slot_display = $7, proposal_calendar_id = $8, proposal_agreement_message_id = $9,
                proposal_contact_message_id = $10, proposal_buyer_name = $11, updated_at = now()
         WHERE draft_id = $1 AND state = 'DRAFTING'`,
        [
          c.draftId,
          turn.text,
          turn.intent,
          turn.configSha256,
          turn.promptSha256 || null,
          pr.slot.start,
          pr.slot.display,
          await proposalCalendar(cloud.db, c),
          pr.agreementMessageId,
          pr.contactMessageId,
          pr.buyerName?.slice(0, 200) ?? null,
        ],
      );
      return;
    }
    if (turn.kind === 'draft' && !turn.booked) {
      await cloud.db.query(
        `UPDATE reply_drafts SET state = 'PENDING', text = $2, intent = $3, config_sha256 = $4, prompt_sha256 = $5, reason_code = NULL, updated_at = now()
         WHERE draft_id = $1 AND state = 'DRAFTING'`,
        [c.draftId, turn.text, turn.intent, turn.configSha256, turn.promptSha256 || null],
      );
      return;
    }
    const reason = turn.kind === 'draft' ? 'BOOKING_NOT_IN_REVIEW' : turn.reason;
    // (A booked turn never comes from review: draftConversationReply books nothing there.)
    await cloud.db.query(
      `UPDATE reply_drafts SET state = 'FAILED', text = NULL, reason_code = $2, updated_at = now() WHERE draft_id = $1 AND state = 'DRAFTING'`,
      [c.draftId, reason],
    );
  } catch {
    // The row stays DRAFTING; after STUCK_DRAFTING_MINUTES the page offers Draft again. Nothing is logged (no buyer text).
  }
}

/** The calendar a proposal's slot is on (#482): the account's salesperson route on the dealership's link, else the link's. */
async function proposalCalendar(db: Db, c: ReviewCandidate): Promise<string | null> {
  const link = await dealershipLink(db, { tenant_id: c.tenantId, dealership_id: c.dealershipId });
  if (!link) return null;
  const route = await salespersonRouteFor(db, { linkId: link.link_id, accountId: c.accountId });
  return route?.calendar_id ?? link.calendar_id ?? null;
}

/** Drafts the candidates one after the other (after the ingest commit). With the runtime off there are none. */
export async function draftReviews(cloud: Cloud, runtime: ConversationRuntime | null, candidates: readonly ReviewCandidate[]): Promise<void> {
  if (!runtime) return;
  for (const c of candidates) await draftReview(cloud, runtime, c);
}

async function lockDraftFor(tx: Db, staff: StaffPrincipal, draftId: string): Promise<Row> {
  const draft = await tx.one('SELECT * FROM reply_drafts WHERE draft_id = $1 FOR UPDATE', [draftId]);
  if (!draft) throw notFound('NO_SUCH_DRAFT');
  assertTenantAccess(staff, draft['tenant_id']);
  return draft;
}

/**
 * Draft again: one model call per press, for a FAILED draft (or one stuck in DRAFTING). Refused for any other state
 * (409 DRAFT_NOT_FAILED). With the assistant off or no ACTIVE configuration it stays FAILED with that reason and calls
 * nothing. Returns the row as it ends.
 */
export async function draftReplyAgain(
  cloud: Cloud,
  staff: StaffPrincipal,
  draftId: string,
  opts: { env?: Record<string, string | undefined> } = {},
): Promise<Row> {
  const runtime = conversationRuntimeFor(cloud, opts.env ?? process.env);
  const prepared = await cloud.db.tx(async (tx) => {
    const draft = await lockDraftFor(tx, staff, draftId);
    assertAdmin(staff);
    const stuck = draft['state'] === 'DRAFTING' && new Date(draft['updated_at']).getTime() < Date.now() - STUCK_DRAFTING_MINUTES * 60_000;
    // #482: a proposal not booked for good (no booking under its id) is drafted again like a failed draft.
    const notBooked = nothingBooked(draft) && !(await bookingTried(tx, draft));
    if (draft['state'] !== 'FAILED' && !stuck && !notBooked) throw new HttpError(409, 'DRAFT_NOT_FAILED');
    if (draft['kind'] === 'SOLD_FOLLOW_UP') {
      // sold-1: written again from the template and the stock as it is now (no model call).
      const mode = (await tx.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [draft['account_id']]))!['reply_mode'];
      if (mode === 'OFF') throw new HttpError(409, 'REVIEW_OFF');
      const sale = (await tx.one('SELECT * FROM vehicle_sales WHERE sale_id = $1', [draft['sale_id']]))!;
      if (sale['undone_at'] !== null) throw new HttpError(409, 'SALE_UNDONE');
      const lead = (await tx.one('SELECT * FROM leads WHERE lead_id = $1', [draft['lead_id']]))!;
      const anchor = (await newestThreadMessage(tx, draft['account_id'], draft['external_thread_id'])) ?? draft['anchor_external_message_id'];
      await redraftFollowUp(tx, staff, draft, sale, lead, anchor);
      return { draft, drafting: false };
    }
    const account = (await tx.one('SELECT reply_mode FROM accounts WHERE account_id = $1', [draft['account_id']]))!;
    if (account['reply_mode'] !== 'REVIEW') throw new HttpError(409, 'REVIEW_OFF');
    if (draft['kind'] === 'REPLY' && !(await tx.one('SELECT 1 FROM leads WHERE lead_id = $1 AND listing_id IS NOT NULL', [draft['lead_id']]))) {
      throw new HttpError(409, 'LEAD_NOT_LINKED');
    }
    let reason: string | null = null;
    if (!runtime) reason = 'ASSISTANT_OFF';
    else if (!(await configActive(tx, draft['tenant_id'], draft['dealership_id']))) reason = 'NO_ACTIVE_CONFIG';
    await tx.query(
      `UPDATE reply_drafts SET state = $2, text = NULL, intent = NULL, reason_code = $3, updated_at = now() WHERE draft_id = $1`,
      [draftId, reason ? 'FAILED' : 'DRAFTING', reason],
    );
    if (notBooked) await clearProposal(tx, draftId);
    await audit(tx, {
      tenantId: draft['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REPLY_DRAFT_REQUESTED_AGAIN',
      target: draftId,
      data: { draft_id: draftId, account_id: draft['account_id'], dealership_id: draft['dealership_id'], outcome: reason ?? 'DRAFTING' },
    });
    return { draft, drafting: reason === null };
  });
  if (prepared.drafting && runtime) {
    const d = prepared.draft;
    await draftReview(cloud, runtime, {
      draftId,
      tenantId: d['tenant_id'],
      dealershipId: d['dealership_id'],
      accountId: d['account_id'],
      externalThreadId: d['external_thread_id'],
      externalMessageId: d['in_reply_to_external_message_id'],
    });
  }
  return (await cloud.db.one('SELECT * FROM reply_drafts WHERE draft_id = $1', [draftId]))!;
}

// ---- send and skip ----

/** The reply text as it will be sent: line ends made \n, trimmed; 1..2000 characters, no {{ or }}. */
export function replyTextToSend(text: unknown): string {
  if (typeof text !== 'string') throw new HttpError(400, 'BAD_REPLY_TEXT');
  const clean = text.replace(/\r\n?/g, '\n').trim();
  if (clean === '' || clean.length > MAX_REPLY_LENGTH) throw new HttpError(400, 'BAD_REPLY_TEXT');
  if (clean.includes('{{') || clean.includes('}}')) throw new HttpError(400, 'REPLY_PLACEHOLDER');
  return clean;
}

/**
 * Send: one click by a signed-in admin of the tenant. In one transaction: the account through the staff pilot gate, the
 * draft locked and checked (still waiting, not answered some other way), the exact SEND_REPLY payload previewed, its
 * sha256 approved by this admin and consumed by the job (on a Facebook pilot account; consumePilotApproval re-checks
 * the posting switch and any stop), REPLY_REQUESTED audited with the approving user. Any refusal rolls all of it back.
 * A second Send (or a double click) returns the job the first one made, created false.
 */
export async function sendReplyDraft(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { draftId: string; text: unknown },
): Promise<{ draft_id: string; job_id: string; created: boolean }> {
  assertAdmin(staff);
  const text = replyTextToSend(input.text);
  const outcome = await cloud.db.tx((tx) => sendDraftInTx(tx, cloud, staff, input.draftId, text));
  // sold-1: the follow-up's conversation got a newer message; its redraft is stored (committed) for a person to read.
  if (outcome.kind === 'redrafted') throw new HttpError(409, 'FOLLOW_UP_REDRAFTED', 'the buyer wrote again; the follow-up was written again for you to read');
  // #482: a proposal not booked, answered by hand after the buyer wrote again; it is marked STALE (committed).
  if (outcome.kind === 'stale') throw new HttpError(409, 'DRAFT_STALE', 'the buyer wrote again; nothing was sent');
  return { draft_id: outcome.draft_id, job_id: outcome.job_id, created: outcome.created };
}

/** 'stale' only for a hand-written reply to a proposal not booked (givenText given), never for a stored draft text. */
export type DraftSendOutcome =
  | { kind: 'sent'; draft_id: string; job_id: string; created: boolean }
  | { kind: 'redrafted'; draft_id: string }
  | { kind: 'stale'; draft_id: string };

/** The newest message of a conversation (either direction), or null when none is stored. */
export async function newestThreadMessage(db: Db, accountId: string, externalThreadId: string): Promise<string | null> {
  const row = await db.one(
    `SELECT external_message_id FROM messages WHERE account_id = $1 AND external_thread_id = $2
     ORDER BY observed_at DESC, sent_at DESC NULLS LAST, message_id DESC LIMIT 1`,
    [accountId, externalThreadId],
  );
  return row ? (row['external_message_id'] as string) : null;
}

/**
 * Writes a sold follow-up again from the stock as it is now, anchored on the conversation's newest message (sold-1).
 * PENDING with the new text, or FAILED with the check that failed. Audited with ids only.
 */
async function redraftFollowUp(tx: Db, staff: StaffPrincipal, draft: Row, sale: Row, lead: Row, anchor: string): Promise<void> {
  const sold = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [sale['vehicle_id']]))!;
  const built = await buildSoldFollowUp(tx, { sold, lead, buyerName: sale['buyer_name'] });
  await tx.query(
    `UPDATE reply_drafts SET state = $2, text = $3, reason_code = $4, anchor_external_message_id = $5, updated_at = now() WHERE draft_id = $1`,
    [draft['draft_id'], built.failure ? 'FAILED' : 'PENDING', built.failure ? null : built.text, built.failure ? built.failure.name : null, anchor],
  );
  await audit(tx, {
    tenantId: draft['tenant_id'],
    actorType: 'staff',
    actorId: staff.userId,
    action: 'SOLD_FOLLOW_UP_REDRAFTED',
    target: draft['draft_id'],
    data: { draft_id: draft['draft_id'], sale_id: sale['sale_id'], account_id: draft['account_id'], dealership_id: draft['dealership_id'], outcome: built.failure ? 'FAILED' : 'PENDING' },
  });
}

/**
 * The one-click send, inside the caller's transaction (sendReplyDraft, and Send all of sold follow-ups, one draft per
 * transaction). text null sends the stored draft text. A SOLD_FOLLOW_UP may be sent from an account in REVIEW or AUTO
 * (never OFF, never by itself): its sale must stand, its text must not name the buyer of record, and when the
 * conversation got a newer message since it was drafted it is redrafted instead (returns kind 'redrafted').
 */
export async function sendDraftInTx(tx: Db, cloud: Cloud, staff: StaffPrincipal, draftId: string, givenText: string | null): Promise<DraftSendOutcome> {
  assertAdmin(staff);
  const peek = await tx.one('SELECT draft_id, tenant_id, account_id, state, job_id FROM reply_drafts WHERE draft_id = $1', [draftId]);
  if (!peek) throw notFound('NO_SUCH_DRAFT');
  assertTenantAccess(staff, peek['tenant_id']);
  if (peek['state'] === 'SENT') return { kind: 'sent', draft_id: draftId, job_id: peek['job_id'], created: false };
  // Lock order as everywhere: the account, then its device, then the draft.
  const account = await loadAccountForStaff(tx, cloud, staff, peek['account_id']);
  const draft = await lockDraftFor(tx, staff, draftId);
  if (draft['state'] === 'SENT') return { kind: 'sent', draft_id: draftId, job_id: draft['job_id'], created: false };
  // #482: a booking proposal is sent only by Book and send, after the booking was made and verified (BOOKED), with the
  // exact text the person approved; a plain Send of it would confirm a visit nobody booked.
  const bookedConfirmation = draft['state'] === 'BOOKED' && givenText !== null && sha256Hex(givenText) === draft['approved_sha256'];
  // A proposal not booked for good may be answered with a reply the person writes (the page's box starts empty).
  const writtenAfterNoBooking = nothingBooked(draft) && givenText !== null;
  const allowed = bookedConfirmation || writtenAfterNoBooking;
  if (!allowed && !(WAITING_STATES as readonly string[]).includes(draft['state'])) throw new HttpError(409, 'DRAFT_NOT_WAITING');
  if (!allowed && draft['proposal_slot_start'] !== null) throw new HttpError(409, 'BOOK_AND_SEND_ONLY', 'this reply confirms a visit: use Book and send');
  // That written reply answers the buyer's agreement: a newer message (stored before the ingest marked it) makes it STALE.
  if (writtenAfterNoBooking && (await staleIfNewer(tx, draft))) return { kind: 'stale', draft_id: draftId };
  const followUp = draft['kind'] === 'SOLD_FOLLOW_UP';
  if (followUp ? account['reply_mode'] === 'OFF' : account['reply_mode'] !== 'REVIEW') throw new HttpError(409, 'REVIEW_OFF');
  const lead = await tx.one('SELECT * FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND account_id = $3', [draft['lead_id'], draft['tenant_id'], draft['account_id']]);
  if (!lead) throw notFound('NO_SUCH_LEAD');
  if (lead['listing_id'] === null) throw new HttpError(409, 'LEAD_NOT_LINKED');
  let inReplyTo = draft['in_reply_to_external_message_id'] as string;
  let sale: Row | undefined;
  if (followUp) {
    sale = (await tx.one('SELECT * FROM vehicle_sales WHERE sale_id = $1', [draft['sale_id']]))!;
    if (sale['undone_at'] !== null) throw new HttpError(409, 'SALE_UNDONE');
    if (await pausedConversation(tx, lead)) throw new HttpError(409, 'CONVERSATION_PAUSED');
    const newest = await newestThreadMessage(tx, draft['account_id'], draft['external_thread_id']);
    if (newest !== null && newest !== draft['anchor_external_message_id']) {
      await redraftFollowUp(tx, staff, draft, sale, lead, newest);
      return { kind: 'redrafted', draft_id: draftId };
    }
    inReplyTo = draft['anchor_external_message_id'];
  }
  const text = givenText ?? replyTextToSend(draft['state'] === 'PENDING' ? draft['text'] : null);
  // Never the buyer of record's name to another buyer (an edit could add it).
  if (sale && namesPerson(text, sale['buyer_name'])) throw new HttpError(409, 'NAMES_BUYER', 'the reply names the buyer of the sold vehicle');
  const operation = replyOperationInput(account, lead, inReplyTo, text);
  if (sale) operation.operationKey = `sold_follow_up:${sale['sale_id']}:${lead['lead_id']}`;
  const known = await tx.one('SELECT state FROM business_operations WHERE tenant_id = $1 AND operation_key = $2', [account['tenant_id'], operation.operationKey]);
  if (known && known['state'] !== 'CANCELLED') throw new HttpError(409, 'ALREADY_ANSWERED');
  if (gateWork(account, await staffRequester(tx, account)) === 'pilot') {
    const preview = await pilotPreview(tx, staff, operation);
    await recordPilotApproval(tx, staff, account, 'SEND_REPLY', preview.payload_sha256, SEND_APPROVAL_MINUTES);
  }
  // #458: a CANCELLED operation for this message (an automatic reply the switch away from AUTO stopped, or a reply staff
  // stopped) is reopened with the text this person approved, not refused for its other text. requestOperation's reopen
  // rule still refuses while any ticket of it is live; losing that race to another request is ALREADY_ANSWERED.
  const reopening = known?.['state'] === 'CANCELLED';
  const result = await requestOperation(tx, operation, { onPayloadMismatch: reopening ? 'return_existing' : 'error', actor: { type: 'staff', id: staff.userId } });
  if (reopening && !result.created) throw new HttpError(409, 'ALREADY_ANSWERED');
  await consumePilotApproval(tx, account, result);
  const edited = draft['text'] === null || draft['text'] !== text;
  await audit(tx, {
    tenantId: account['tenant_id'],
    actorType: 'staff',
    actorId: staff.userId,
    action: 'REPLY_REQUESTED',
    target: lead['lead_id'],
    data: {
      job_id: result.job['job_id'],
      payload_sha256: result.operation['payload_hash'],
      draft_id: draftId,
      account_id: account['account_id'],
      dealership_id: account['dealership_id'],
      edited,
      ...(sale ? { sale_id: sale['sale_id'] } : {}),
    },
  });
  await tx.query(
    `UPDATE reply_drafts SET state = 'SENT', job_id = $2, decided_by = $3, decided_at = now(), edited = $4, updated_at = now() WHERE draft_id = $1`,
    [draftId, result.job['job_id'], staff.userId, edited],
  );
  return { kind: 'sent', draft_id: draftId, job_id: result.job['job_id'], created: result.created };
}

// ---- Book and send (#482, D98) ----

/** A BOOKING_FAILED proposal whose booking may stand under request id = draft id: pressing again resumes it, never books twice. */
export const RESUMABLE_BOOKING_FAILURES: ReadonlySet<string> = new Set(['BOOKING_BOOKING_UNKNOWN', 'BOOKING_IN_PROGRESS', 'BOOKING_NOT_VERIFIED']);

/**
 * A BOOKING_FAILED proposal whose failure is final: nothing stands under its id, so a person may write the reply, skip
 * it or (bookingTried false) draft it again. An unresolved one (RESUMABLE_BOOKING_FAILURES) only takes Book and send.
 */
export function nothingBooked(draft: Row): boolean {
  return draft['state'] === 'BOOKING_FAILED' && !RESUMABLE_BOOKING_FAILURES.has(String(draft['reason_code'] ?? ''));
}

/** Whether a booking request was made under the draft's id (bookAppointment replays it, so the id cannot book again). */
async function bookingTried(db: Db, draft: Row): Promise<boolean> {
  return (await db.query('SELECT 1 FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2 LIMIT 1', [draft['tenant_id'], draft['draft_id']])).length > 0;
}

/** Draft again of a proposal not booked: the row becomes an ordinary draft again (the audit keeps the slot and the outcome). */
async function clearProposal(tx: Db, draftId: string): Promise<void> {
  await tx.query(
    `UPDATE reply_drafts SET proposal_slot_start = NULL, proposal_slot_display = NULL, proposal_calendar_id = NULL, proposal_agreement_message_id = NULL,
            proposal_contact_message_id = NULL, proposal_buyer_name = NULL, approved_text = NULL, approved_sha256 = NULL, decided_by = NULL, decided_at = NULL
     WHERE draft_id = $1`,
    [draftId],
  );
}

export type BookAndSendResult =
  | { draft_id: string; state: 'SENT'; job_id: string; created: boolean; appointment_id: string | null }
  | { draft_id: string; state: 'STALE' }
  | { draft_id: string; state: 'BOOKING' }
  | { draft_id: string; state: 'BOOKING_FAILED'; reason: string };

export interface BookAndSendOptions {
  runner?: GhlRunner;
  now?: () => number;
  /** Test hooks: after the ledger booked and verified it (before the independent read), and before the send. */
  hooks?: { afterBooked?: (appointmentId: string) => Promise<void>; beforeSend?: () => Promise<void> };
}

/** The send gates of a proposal, checked before any GHL write and again on a resume (409 with the gate's code). */
async function bookingGates(tx: Db, draft: Row): Promise<void> {
  const account = await tx.one('SELECT account_id, tenant_id, dealership_id, platform, reply_mode, review_booking FROM accounts WHERE account_id = $1 AND tenant_id = $2', [
    draft['account_id'],
    draft['tenant_id'],
  ]);
  if (!account) throw notFound('NO_SUCH_ACCOUNT');
  if (account['reply_mode'] !== 'REVIEW') throw new HttpError(409, 'REVIEW_OFF');
  if (account['review_booking'] !== true) throw new HttpError(409, 'REVIEW_BOOKING_OFF');
  const lead = await tx.one('SELECT listing_id FROM leads WHERE lead_id = $1 AND tenant_id = $2 AND account_id = $3', [draft['lead_id'], draft['tenant_id'], draft['account_id']]);
  if (!lead) throw notFound('NO_SUCH_LEAD');
  if (lead['listing_id'] === null) throw new HttpError(409, 'LEAD_NOT_LINKED');
  if (account['platform'] === FACEBOOK_PLATFORM && !(await facebookPostingOn(tx, account['account_id']))) throw new HttpError(409, 'PLATFORM_NOT_OPEN');
  if ((await activePause(tx, account['tenant_id'], account['dealership_id'])) !== null) throw new HttpError(409, 'WORK_PAUSED');
}

/** A message newer than the one the proposal answers (the buyer's agreement) makes it STALE. True when it did. */
async function staleIfNewer(tx: Db, draft: Row): Promise<boolean> {
  const newest = await newestThreadMessage(tx, draft['account_id'], draft['external_thread_id']);
  if (newest === null || newest === draft['in_reply_to_external_message_id']) return false;
  await tx.query("UPDATE reply_drafts SET state = 'STALE', updated_at = now() WHERE draft_id = $1", [draft['draft_id']]);
  return true;
}

/** The person's confirmation text must name the proposal's whole slot and no other time (409 BOOKING_TEXT_<check>). */
async function checkBookingText(tx: Db, draft: Row, text: string): Promise<void> {
  const d = await tx.one<{ timezone: string | null }>('SELECT timezone FROM dealerships WHERE dealership_id = $1 AND tenant_id = $2', [draft['dealership_id'], draft['tenant_id']]);
  const fields = await loadDealershipFields(tx, { tenantId: draft['tenant_id'], dealershipId: draft['dealership_id'] });
  const failure = bookingTextFailure(text, {
    slot: { start: draft['proposal_slot_start'], end: '', display: String(draft['proposal_slot_display'] ?? ''), slotId: '' },
    timezone: d?.timezone ?? 'America/Chicago',
    hours: fields['hours'] ?? null,
    maxDraftChars: MAX_REPLY_LENGTH,
  });
  if (failure) throw new HttpError(409, `BOOKING_TEXT_${failure}`);
}

/** BOOKING_FAILED with a reason (only from BOOKING or BOOKING_FAILED), keeping the appointment booked under the draft id. */
async function failBooking(cloud: Cloud, staff: StaffPrincipal, draft: Row, reason: string, appointmentId: string | null, extra: Record<string, unknown> = {}): Promise<BookAndSendResult> {
  await cloud.db.tx(async (tx) => {
    const appt = appointmentId ?? ((await tx.one('SELECT appointment_id FROM ghl_appointments WHERE tenant_id = $1 AND request_id = $2', [draft['tenant_id'], draft['draft_id']]))?.['appointment_id'] as string | undefined) ?? null;
    const changed = await tx.query(
      `UPDATE reply_drafts SET state = 'BOOKING_FAILED', reason_code = $2, appointment_id = COALESCE($3, appointment_id), updated_at = now()
       WHERE draft_id = $1 AND state IN ('BOOKING', 'BOOKING_FAILED') RETURNING draft_id`,
      [draft['draft_id'], reason, appt],
    );
    if (changed.length === 0) return;
    await audit(tx, {
      tenantId: draft['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REPLY_BOOKING_FAILED',
      target: draft['draft_id'],
      data: { draft_id: draft['draft_id'], account_id: draft['account_id'], dealership_id: draft['dealership_id'], appointment_id: appt, reason, ...extra },
    });
  });
  return { draft_id: draft['draft_id'], state: 'BOOKING_FAILED', reason };
}

/** The lead's GHL contact id on its dealership's link (what bookAppointment books against), or null. */
async function bookingContactId(db: Db, draft: Row): Promise<string | null> {
  const link = await dealershipLink(db, { tenant_id: draft['tenant_id'], dealership_id: draft['dealership_id'] });
  if (!link) return null;
  const row = await db.one('SELECT ghl_contact_id FROM ghl_lead_sync WHERE lead_id = $1 AND link_id = $2 AND tenant_id = $3', [draft['lead_id'], link.link_id, draft['tenant_id']]);
  return (row?.['ghl_contact_id'] as string | null | undefined) ?? null;
}

/** A CONTACT_CREATE of the lead on its dealership's link that has not finished (waiting, sent, or its answer unknown). */
async function contactCreateUnfinished(db: Db, draft: Row): Promise<boolean> {
  const link = await dealershipLink(db, { tenant_id: draft['tenant_id'], dealership_id: draft['dealership_id'] });
  if (!link) return false;
  const rows = await db.query(
    `SELECT 1 FROM ghl_operations WHERE tenant_id = $1 AND dealership_id = $2 AND link_id = $3 AND kind = 'CONTACT_CREATE'
        AND subject_kind = 'LEAD' AND subject_ref = $4 AND state IN ('PREPARED', 'SENT', 'ACKNOWLEDGED', 'UNKNOWN') LIMIT 1`,
    [draft['tenant_id'], draft['dealership_id'], link.link_id, draft['lead_id']],
  );
  return rows.length > 0;
}

/**
 * The buyer's GHL contact for the booking, the way the assistant makes it in AUTO (#361): reused when the lead has one,
 * else requested (trigger BOOKING) with the phone from the buyer's own message and his name (no facts when a phone is
 * on file), and its CONTACT_CREATE driven within the call. READY when the contact exists afterwards; PENDING when its
 * create has not finished (another press is making it, or GHL hiccupped and the runner tries again): the booking may
 * still follow, so the proposal is not ended for good (review of #487, finding 1); NONE otherwise.
 */
async function ensureBookingContact(cloud: Cloud, actor: LeadSyncActor, runner: GhlRunner, draft: Row): Promise<'READY' | 'PENDING' | 'NONE'> {
  const settled = async () => ((await bookingContactId(cloud.db, draft)) !== null ? 'READY' : (await contactCreateUnfinished(cloud.db, draft)) ? 'PENDING' : 'NONE');
  if ((await bookingContactId(cloud.db, draft)) !== null) return 'READY';
  const ref = { tenantId: draft['tenant_id'] as string, dealershipId: draft['dealership_id'] as string, leadId: draft['lead_id'] as string };
  const view = await getLeadSyncStatus(cloud, actor, { contractVersion: 1, ...ref });
  let contact: Record<string, unknown> | null = null;
  if (!view.contact?.phoneE164 && draft['proposal_contact_message_id']) {
    const m = await cloud.db.one(
      "SELECT message_id, body FROM messages WHERE message_id = $1 AND account_id = $2 AND external_thread_id = $3 AND direction = 'IN'",
      [draft['proposal_contact_message_id'], draft['account_id'], draft['external_thread_id']],
    );
    const phone = m ? phoneIn(String(m['body'] ?? '')).phone : null;
    const name = String(draft['proposal_buyer_name'] ?? view.buyerHandle ?? '').trim();
    if (m && phone) contact = { phoneE164: phone, ...(name ? { displayName: name } : {}), provenance: { kind: 'message', messageId: m['message_id'] } };
  }
  try {
    const sync = await requestLeadSync(cloud, actor, { contractVersion: 1, ...ref, trigger: 'BOOKING', requestId: `draft-contact:${draft['draft_id']}`, ...(contact ? { contact } : {}) });
    if (sync.status === 'QUEUED') {
      const opId = await pendingLeadContactOp(cloud, actor, ref);
      if (opId) await drive(cloud, runner, opId);
    }
  } catch (err) {
    // A refusal of the lead boundary (bad provenance, a lead outside the tenant) is no contact; anything else propagates.
    if (err instanceof HttpError) return settled();
    throw err;
  }
  return settled();
}

/**
 * Book and send (#482 step 4): one press by a signed-in admin of the tenant on a booking proposal. In order: the gates
 * and the person's text (it must name the proposal's whole slot) before any GHL write; a newer message makes it STALE;
 * the slot read again (taken: BOOKING_FAILED, nothing written); the approval recorded (sha256 of the text, who) and
 * BOOKING; the buyer's contact; the booking as the operator under request id = draft id; the event read again by its id;
 * BOOKED; then the approved text queued through the ordinary Send gate (sendDraftInTx). A failure before BOOKED is
 * BOOKING_FAILED with a reason and sends nothing. Pressing again resumes a BOOKING (or unresolved) proposal through the
 * same request id, sends a BOOKED one, and returns a SENT one: it never books twice. The ledger's onConfirmed (CRM
 * note, stage, salesperson text) runs where the booking verifies. Texts never go to an audit entry (ids and sha256).
 */
export async function bookAndSendDraft(
  cloud: Cloud,
  staff: StaffPrincipal,
  input: { draftId: string; text: unknown },
  opts: BookAndSendOptions,
): Promise<BookAndSendResult> {
  assertAdmin(staff);
  const draftId = input.draftId;
  const actor: LeadSyncActor = { type: 'staff', staff };
  const runner = opts.runner ?? new GhlRunner(cloud);
  const at = () => (opts.now ? { now: opts.now() } : {});

  // 1. Who, the gates, the text, a newer message: all before any GHL write.
  type First = { kind: 'done'; result: BookAndSendResult } | { kind: 'approve'; draft: Row; text: string } | { kind: 'book' | 'send'; draft: Row };
  const first: First = await cloud.db.tx(async (tx): Promise<First> => {
    const draft = await lockDraftFor(tx, staff, draftId);
    if (draft['kind'] !== 'REPLY' || draft['proposal_slot_start'] === null) throw new HttpError(409, 'NOT_A_PROPOSAL');
    if (draft['state'] === 'SENT') {
      return { kind: 'done', result: { draft_id: draftId, state: 'SENT', job_id: draft['job_id'], created: false, appointment_id: draft['appointment_id'] ?? null } };
    }
    await bookingGates(tx, draft);
    const state = draft['state'] as string;
    const reason = String(draft['reason_code'] ?? '');
    if (state === 'BOOKED') return { kind: 'send', draft };
    if (state === 'BOOKING' || (state === 'BOOKING_FAILED' && RESUMABLE_BOOKING_FAILURES.has(reason))) return { kind: 'book', draft };
    if (state === 'BOOKING_FAILED') return { kind: 'done', result: { draft_id: draftId, state: 'BOOKING_FAILED', reason } };
    if (state !== 'PENDING') throw new HttpError(409, 'DRAFT_NOT_WAITING');
    const text = replyTextToSend(input.text);
    await checkBookingText(tx, draft, text);
    if (await staleIfNewer(tx, draft)) return { kind: 'done', result: { draft_id: draftId, state: 'STALE' } };
    return { kind: 'approve', draft, text };
  });
  if (first.kind === 'done') return first.result;
  const draft = first.draft;

  if (first.kind === 'approve') {
    // 2. The slot read again (a read only). 3. The approval recorded: BOOKING, or BOOKING_FAILED when the slot is gone.
    const check = await checkSlot(cloud, actor, { tenantId: draft['tenant_id'], dealershipId: draft['dealership_id'], leadId: draft['lead_id'], slotStart: draft['proposal_slot_start'] }, at());
    const slotFailure = !check.ok ? `BOOKING_${check.error.code}` : check.status === 'NOT_AVAILABLE' ? 'BOOKING_SLOT_TAKEN' : null;
    const text = first.text;
    const sha = sha256Hex(text);
    const approved = await cloud.db.tx(async (tx): Promise<'again' | 'stale' | 'ok'> => {
      const d = await lockDraftFor(tx, staff, draftId);
      if (d['state'] !== 'PENDING') return 'again';
      if (await staleIfNewer(tx, d)) return 'stale';
      const edited = d['text'] === null || d['text'] !== text;
      await tx.query(
        `UPDATE reply_drafts SET state = $2, reason_code = $3, approved_text = $4, approved_sha256 = $5, decided_by = $6, decided_at = now(), edited = $7, updated_at = now()
         WHERE draft_id = $1`,
        [draftId, slotFailure ? 'BOOKING_FAILED' : 'BOOKING', slotFailure, text, sha, staff.userId, edited],
      );
      await audit(tx, {
        tenantId: d['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'REPLY_BOOKING_APPROVED',
        target: draftId,
        data: {
          draft_id: draftId,
          account_id: d['account_id'],
          dealership_id: d['dealership_id'],
          lead_id: d['lead_id'],
          slot_start: d['proposal_slot_start'],
          approved_sha256: sha,
          edited,
          outcome: slotFailure ?? 'BOOKING',
        },
      });
      return 'ok';
    });
    // Another press got there first: this one continues from where that one left the draft.
    if (approved === 'again') return bookAndSendDraft(cloud, staff, input, opts);
    if (approved === 'stale') return { draft_id: draftId, state: 'STALE' };
    if (slotFailure) return { draft_id: draftId, state: 'BOOKING_FAILED', reason: slotFailure };
  }

  if (first.kind !== 'send') {
    // 4. The buyer's contact. 5. The booking, as the operator, under request id = draft id (a resume replays it).
    const contact = await ensureBookingContact(cloud, actor, runner, draft);
    // Still being made: the draft stays BOOKING (never made STALE; flagged on the health page after 10 minutes), and the
    // next press resumes it under the same request id.
    if (contact === 'PENDING') return { draft_id: draftId, state: 'BOOKING' };
    if (contact === 'NONE') return failBooking(cloud, staff, draft, 'BOOKING_NO_CONTACT', null);
    const r = await bookAppointment(
      cloud,
      actor,
      {
        tenantId: draft['tenant_id'],
        dealershipId: draft['dealership_id'],
        leadId: draft['lead_id'],
        slotStart: draft['proposal_slot_start'],
        requestId: draftId,
        approvedBy: 'operator',
        approvalRef: `draft:${draftId}`,
        agreementMessageId: draft['proposal_agreement_message_id'],
      },
      { runner, ...at() },
    );
    if (!r.ok) {
      if (r.error.code === 'IN_PROGRESS') return { draft_id: draftId, state: 'BOOKING' };
      return failBooking(cloud, staff, draft, `BOOKING_${r.error.code}`, null, r.error.reason ? { booking_reason: r.error.reason } : {});
    }
    // 6. The event read again by its id, outside any transaction, before anything reaches the buyer.
    await opts.hooks?.afterBooked?.(r.appointmentId);
    const reading = await readBookingIndependently(cloud, r.appointmentId, { calendarId: draft['proposal_calendar_id'] ?? null, slotStart: draft['proposal_slot_start'] });
    if (!reading.match) return failBooking(cloud, staff, draft, 'BOOKING_NOT_VERIFIED', r.appointmentId, { read: reading.reason });
    // 7. BOOKED (only from BOOKING or BOOKING_FAILED: a press that got there first already moved it on).
    await cloud.db.tx(async (tx) => {
      const changed = await tx.query(
        `UPDATE reply_drafts SET state = 'BOOKED', appointment_id = $2, booking_verified_at = now(), reason_code = NULL, updated_at = now()
         WHERE draft_id = $1 AND state IN ('BOOKING', 'BOOKING_FAILED') RETURNING draft_id`,
        [draftId, r.appointmentId],
      );
      if (changed.length === 0) return;
      await audit(tx, {
        tenantId: draft['tenant_id'],
        actorType: 'staff',
        actorId: staff.userId,
        action: 'REPLY_BOOKING_VERIFIED',
        target: draftId,
        data: { draft_id: draftId, account_id: draft['account_id'], dealership_id: draft['dealership_id'], appointment_id: r.appointmentId, ghl_event_id: r.ghlEventId },
      });
    });
  }

  // 8. The approved text (never the one given on a later press) through the ordinary Send gate.
  await opts.hooks?.beforeSend?.();
  const sent = await cloud.db.tx(async (tx) => {
    const d = await tx.one('SELECT approved_text FROM reply_drafts WHERE draft_id = $1', [draftId]);
    return sendDraftInTx(tx, cloud, staff, draftId, (d?.['approved_text'] as string | null) ?? null);
  });
  if (sent.kind !== 'sent') throw new HttpError(409, 'DRAFT_NOT_WAITING');
  const final = await cloud.db.one('SELECT appointment_id FROM reply_drafts WHERE draft_id = $1', [draftId]);
  return { draft_id: draftId, state: 'SENT', job_id: sent.job_id, created: sent.created, appointment_id: (final?.['appointment_id'] as string | null) ?? null };
}

/** Skip: the draft is marked SKIPPED and nothing is created. Admins only; a skipped draft stays skipped. */
export async function skipReplyDraft(cloud: Cloud, staff: StaffPrincipal, draftId: string): Promise<{ draft_id: string; state: 'SKIPPED' }> {
  return cloud.db.tx(async (tx) => {
    const draft = await lockDraftFor(tx, staff, draftId);
    assertAdmin(staff);
    if (draft['state'] === 'SKIPPED') return { draft_id: draftId, state: 'SKIPPED' as const };
    if (!(WAITING_STATES as readonly string[]).includes(draft['state']) && !nothingBooked(draft)) throw new HttpError(409, 'DRAFT_NOT_WAITING');
    await tx.query(`UPDATE reply_drafts SET state = 'SKIPPED', decided_by = $2, decided_at = now(), updated_at = now() WHERE draft_id = $1`, [draftId, staff.userId]);
    await audit(tx, {
      tenantId: draft['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'REPLY_DRAFT_SKIPPED',
      target: draftId,
      data: { draft_id: draftId, account_id: draft['account_id'], dealership_id: draft['dealership_id'] },
    });
    return { draft_id: draftId, state: 'SKIPPED' as const };
  });
}

// ---- what the page shows ----

/** A reason code in words a dealership person understands (no codes on screen). */
export function reasonWords(code: string | null | undefined): string {
  const c = String(code ?? '');
  if (c === 'ASSISTANT_OFF') return 'The reply assistant is switched off.';
  if (c === 'NO_ACTIVE_CONFIG' || c.startsWith('CONFIG_')) return 'The reply assistant has no approved instructions yet.';
  if (c === 'MODEL_TIMEOUT') return 'The reply assistant took too long to answer.';
  if (c === 'MODEL_AI_DAILY_LIMIT') return 'The AI is paused for today: the daily spending limit is reached. Write this reply yourself.';
  if (c === 'MODEL_AI_PRICE_MISSING') return 'The AI is paused: the daily spending limit has no price for this AI model. Write this reply yourself.';
  if (c.startsWith('MODEL_PAUSE_')) return 'The buyer asked something a person should answer.';
  if (c.startsWith('MODEL_')) return 'The reply assistant could not be reached.';
  if (c === 'BOOKING_NOT_IN_REVIEW') return 'The suggested reply tried to book a visit time.';
  if (c === 'PROPOSAL_TIME_NOT_NAMED') return 'The suggested reply did not say the visit\'s day, date and time.';
  if (c === 'BOOKING_SLOT_TAKEN') return 'That visit time is no longer free on the calendar. Nothing was booked or sent.';
  if (c === 'BOOKING_BOOKING_UNKNOWN') return 'We could not tell yet whether the visit was booked; it is being checked. Nothing was sent.';
  if (c === 'BOOKING_NOT_VERIFIED') return 'The visit was not found on the calendar as booked. Nothing was sent.';
  if (c === 'BOOKING_NO_CONTACT') return 'The buyer could not be added to the CRM, so the visit was not booked. Nothing was sent.';
  if (c.startsWith('BOOKING_')) return 'The visit could not be booked. Nothing was sent.';
  if (c === 'LEAD_LOOKUP_FAILED' || c.startsWith('PRINCIPAL_') || c === 'NO_BUYER_MESSAGE') return 'The conversation could not be loaded.';
  if (c === 'RUNTIME_ERROR' || c === '') return 'Something went wrong while writing the reply.';
  return 'The suggested reply did not pass our checks.';
}

export interface ReplyMessage {
  from: 'buyer' | 'dealer';
  body: string;
  at: string | null;
}

export interface ReplyCard {
  draft_id: string;
  account_id: string;
  account_name: string;
  dealership_name: string;
  buyer_first_name: string;
  vehicle_title: string;
  price: string | null;
  state: 'DRAFTING' | 'PENDING' | 'FAILED' | (typeof BOOKING_STATES)[number];
  /** The draft, or '' when there is none (the person writes the reply). */
  text: string;
  /** Why there is no draft, or why the visit was not booked, in plain words (FAILED and BOOKING_FAILED only). */
  reason: string | null;
  can_draft_again: boolean;
  /** #482: a booking proposal (Book and send) and how far its booking got. */
  booking?: ReplyBooking;
  created_at: string;
  /** The whole thread, oldest first; the page shows the last few. */
  messages: ReplyMessage[];
}

/**
 * #482: PROPOSED (waits for Book and send), BOOKING, BOOKED (on the calendar, the reply not queued yet), NOT_BOOKED (final:
 * write, draft again or skip) or CHECKING (not known yet whether it was booked: only Book and send, which checks again).
 */
export interface ReplyBooking {
  stage: 'PROPOSED' | 'BOOKING' | 'BOOKED' | 'NOT_BOOKED' | 'CHECKING';
  /** The visit time as the calendar listed it, in the dealership's time zone. */
  slot: string;
  /** The buyer's own first name when they wrote it, else the Facebook first name. */
  for_name: string;
}

function bookingOfCard(r: Row): ReplyBooking | undefined {
  if (r['proposal_slot_start'] === null || r['proposal_slot_start'] === undefined) return undefined;
  const state = r['state'] as string;
  const stage: ReplyBooking['stage'] =
    state === 'BOOKING' ? 'BOOKING' : state === 'BOOKED' ? 'BOOKED' : state === 'BOOKING_FAILED' ? (nothingBooked(r) ? 'NOT_BOOKED' : 'CHECKING') : 'PROPOSED';
  return { stage, slot: String(r['proposal_slot_display'] ?? ''), for_name: firstName(r['proposal_buyer_name'] ?? r['buyer_handle']) };
}

/** A sold follow-up on the Replies page: can_send is false while the account's reply mode is Off. */
export interface SoldFollowUpCard extends ReplyCard {
  sale_id: string;
  can_send: boolean;
}

/** One group per sold vehicle: its waiting follow-ups, with Send all. Never the buyer's name. */
export interface SoldFollowUpGroup {
  sale_id: string;
  vehicle_title: string;
  sold_at: string;
  cards: SoldFollowUpCard[];
}

export interface SentReply {
  draft_id: string;
  account_name: string;
  buyer_first_name: string;
  vehicle_title: string;
  text: string;
  status: string;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  /** #458: where the approved reply is, from its job; "sent" only when the box confirmed it. */
  progress: ReplyProgress;
  sent_by: string | null;
  decided_at: string;
  /** #482: the visit this reply confirms, booked and checked on the calendar before it was approved; else null. */
  booked_visit: string | null;
}

/**
 * The vehicle a card is about: ours (from inventory). #458: a waiting card is always about one of our listings; an older
 * approved reply (before #458) may still name the salesperson's own listing as Facebook showed it, else "a vehicle".
 */
function vehicleOfCard(r: Row): Pick<ReplyCard, 'vehicle_title' | 'price'> {
  if (r['make']) return { vehicle_title: listingTitle(r), price: r['price_cents'] === null || r['price_cents'] === undefined ? null : usd(Number(r['price_cents'])) };
  const title = typeof r['listed_title'] === 'string' ? r['listed_title'].trim() : '';
  if (title) return { vehicle_title: title, price: Number(r['listed_price_cents']) > 0 ? usd(Number(r['listed_price_cents'])) : null };
  return { vehicle_title: 'a vehicle', price: null };
}

const firstName = (handle: unknown) => String(handle ?? '').trim().split(/\s+/)[0] || 'Buyer';

/** #458: the honest state of one reply, from its draft and its job (never "sent" just because it was approved). */
export type ReplyProgress = 'AWAITING_APPROVAL' | 'APPROVED' | 'QUEUED' | 'SENDING' | 'CONFIRMED_SENT' | 'FAILED' | 'UNRESOLVED' | 'CANCELLED';
export const REPLY_PROGRESS_WORDS: Record<ReplyProgress, { status: string; tone: SentReply['tone'] }> = {
  AWAITING_APPROVAL: { status: 'Awaiting approval', tone: 'neutral' },
  APPROVED: { status: 'Approved: not queued yet', tone: 'neutral' },
  QUEUED: { status: 'Approved: waiting for the box', tone: 'neutral' },
  SENDING: { status: 'Sending', tone: 'neutral' },
  CONFIRMED_SENT: { status: 'Sent: confirmed by the box', tone: 'good' },
  FAILED: { status: 'Not sent', tone: 'bad' },
  UNRESOLVED: { status: 'Not confirmed yet: being checked', tone: 'warn' },
  CANCELLED: { status: 'Not sent: stopped', tone: 'warn' },
};
export function replyProgress(draftState: unknown, jobState: unknown): ReplyProgress {
  if (draftState !== 'SENT') return 'AWAITING_APPROVAL';
  switch (jobState) {
    case null:
    case undefined:
      return 'APPROVED';
    case 'QUEUED':
      return 'QUEUED';
    case 'CLAIMED':
    case 'SENDING':
      return 'SENDING';
    case 'VERIFIED':
      return 'CONFIRMED_SENT';
    case 'UNKNOWN':
      return 'UNRESOLVED';
    case 'CANCELLED':
      return 'CANCELLED';
    default:
      return 'FAILED';
  }
}

/** What the state of a sent reply's job means to a person (REPLY_PROGRESS_WORDS of an approved reply). */
export function jobStatusWords(state: unknown): { status: string; tone: SentReply['tone'] } {
  return REPLY_PROGRESS_WORDS[replyProgress('SENT', state ?? null)];
}

const tenantScope = (staff: StaffPrincipal) => (staff.role === 'platform_admin' ? null : staff.tenantId);

/** The conversations of the given drafts, oldest message first. */
async function threadMessages(db: Db, rows: readonly Row[]): Promise<Row[]> {
  if (rows.length === 0) return [];
  return db.query(
    `SELECT account_id, external_thread_id, direction, body, sent_at, observed_at FROM messages
     WHERE account_id = ANY($1::text[]) AND external_thread_id = ANY($2::text[])
     ORDER BY observed_at, sent_at NULLS LAST, message_id`,
    [[...new Set(rows.map((r) => r['account_id']))], [...new Set(rows.map((r) => r['external_thread_id']))]],
  );
}

function cardOf(r: Row, messages: readonly Row[], stuckBefore: number): ReplyCard {
  const booking = bookingOfCard(r);
  // #482: the approved text while it is booked or checked; an empty box to write in when it was not booked.
  const bookingText = booking && booking.stage !== 'PROPOSED' ? (booking.stage === 'NOT_BOOKED' ? '' : String(r['approved_text'] ?? '')) : null;
  return {
    draft_id: r['draft_id'],
    account_id: r['account_id'],
    account_name: r['account_name'],
    dealership_name: r['dealership_name'],
    buyer_first_name: firstName(r['buyer_handle']),
    ...vehicleOfCard(r),
    state: r['state'],
    text: bookingText ?? (r['state'] === 'PENDING' ? String(r['text'] ?? '') : ''),
    reason: r['state'] === 'FAILED' || r['state'] === 'BOOKING_FAILED' ? reasonWords(r['reason_code']) : null,
    can_draft_again:
      r['state'] === 'FAILED' || (r['state'] === 'DRAFTING' && new Date(r['updated_at']).getTime() < stuckBefore) || (booking?.stage === 'NOT_BOOKED' && r['booking_tried'] !== true),
    ...(booking ? { booking } : {}),
    created_at: iso(r['created_at']),
    messages: messages
      .filter((m) => m['account_id'] === r['account_id'] && m['external_thread_id'] === r['external_thread_id'])
      .map((m) => ({ from: m['direction'] === 'IN' ? ('buyer' as const) : ('dealer' as const), body: String(m['body'] ?? ''), at: messageTime(m) })),
  };
}

/**
 * The waiting drafts (newest first) of accounts in REVIEW, the sold follow-ups waiting (sold-1: grouped by sale, in any
 * reply mode, since they always wait for a person), and the replies sent from the page in the last 24 hours.
 */
export async function listReplyCards(cloud: Cloud, staff: StaffPrincipal): Promise<{ waiting: ReplyCard[]; sold: SoldFollowUpGroup[]; sentToday: SentReply[] }> {
  const scope = tenantScope(staff);
  const rows = await cloud.db.query(
    `SELECT r.*, a.display_name AS account_name, dl.name AS dealership_name, ld.buyer_handle,
            v.year, v.make, v.model, v.trim, v.price_cents, ld.listed_title, ld.listed_price_cents,
            EXISTS (SELECT 1 FROM ghl_appointments g WHERE g.tenant_id = r.tenant_id AND g.request_id = r.draft_id) AS booking_tried
     FROM reply_drafts r
     JOIN accounts a ON a.account_id = r.account_id AND a.reply_mode = 'REVIEW'
     JOIN dealerships dl ON dl.dealership_id = r.dealership_id
     JOIN leads ld ON ld.lead_id = r.lead_id
     LEFT JOIN vehicles v ON v.vehicle_id = ld.vehicle_id
     WHERE r.kind = 'REPLY' AND r.state = ANY($2::text[]) AND ($1::text IS NULL OR r.tenant_id = $1) AND ld.listing_id IS NOT NULL
     ORDER BY r.created_at DESC, r.draft_id DESC LIMIT 100`,
    [scope, [...WAITING_STATES, ...BOOKING_STATES]],
  );
  // The card shows the sold vehicle (v), whatever vehicle the lead was matched to.
  const soldRows = await cloud.db.query(
    `SELECT r.*, a.display_name AS account_name, a.reply_mode, dl.name AS dealership_name, ld.buyer_handle,
            v.year, v.make, v.model, v.trim, v.price_cents, NULL AS listed_title, NULL AS listed_price_cents, s.sold_at
     FROM reply_drafts r
     JOIN vehicle_sales s ON s.sale_id = r.sale_id AND s.undone_at IS NULL
     JOIN vehicles v ON v.vehicle_id = s.vehicle_id
     JOIN accounts a ON a.account_id = r.account_id
     JOIN dealerships dl ON dl.dealership_id = r.dealership_id
     JOIN leads ld ON ld.lead_id = r.lead_id
     WHERE r.kind = 'SOLD_FOLLOW_UP' AND r.state = ANY($2::text[]) AND ($1::text IS NULL OR r.tenant_id = $1)
     ORDER BY s.sold_at DESC, s.sale_id DESC, r.created_at, r.draft_id LIMIT 200`,
    [scope, [...WAITING_STATES]],
  );
  const messages = await threadMessages(cloud.db, [...rows, ...soldRows]);
  const stuckBefore = Date.now() - STUCK_DRAFTING_MINUTES * 60_000;
  const waiting: ReplyCard[] = rows.map((r) => cardOf(r, messages, stuckBefore));
  const sold: SoldFollowUpGroup[] = [];
  for (const r of soldRows) {
    let group = sold.find((g) => g.sale_id === r['sale_id']);
    if (!group) {
      group = { sale_id: r['sale_id'], vehicle_title: listingTitle(r), sold_at: iso(r['sold_at']), cards: [] };
      sold.push(group);
    }
    // A follow-up is rewritten by its template, not the model: Draft again works whatever its state.
    group.cards.push({ ...cardOf(r, messages, stuckBefore), sale_id: r['sale_id'], can_send: r['reply_mode'] !== 'OFF' });
  }
  const sent = await cloud.db.query(
    `SELECT r.draft_id, r.decided_at, a.display_name AS account_name, ld.buyer_handle, v.year, v.make, v.model, v.trim, ld.listed_title,
            j.state AS job_state, j.payload->>'text' AS sent_text, s.email AS sent_by, r.proposal_slot_display, r.booking_verified_at
     FROM reply_drafts r
     JOIN accounts a ON a.account_id = r.account_id
     JOIN leads ld ON ld.lead_id = r.lead_id
     LEFT JOIN vehicles v ON v.vehicle_id = ld.vehicle_id
     LEFT JOIN jobs aj ON aj.job_id = r.job_id
     -- #473: a check that found the approved reply not sent queues a fresh try of the same operation; show where that is.
     LEFT JOIN LATERAL (SELECT nj.state, nj.payload FROM jobs nj
                        WHERE aj.failure_reason = 'NOT_PRESENT_AFTER_RECONCILE' AND nj.operation_id = aj.operation_id AND nj.created_at > aj.created_at
                        ORDER BY nj.created_at DESC, nj.job_id DESC LIMIT 1) fresh ON true
     CROSS JOIN LATERAL (SELECT COALESCE(fresh.state, aj.state) AS state, COALESCE(fresh.payload, aj.payload) AS payload) j
     LEFT JOIN staff_users s ON s.user_id = r.decided_by
     WHERE r.state = 'SENT' AND r.decided_at > now() - interval '24 hours' AND ($1::text IS NULL OR r.tenant_id = $1)
     ORDER BY r.decided_at DESC, r.draft_id DESC LIMIT 100`,
    [scope],
  );
  const sentToday: SentReply[] = sent.map((r) => ({
    draft_id: r['draft_id'],
    account_name: r['account_name'],
    buyer_first_name: firstName(r['buyer_handle']),
    vehicle_title: vehicleOfCard(r).vehicle_title,
    text: String(r['sent_text'] ?? ''),
    ...jobStatusWords(r['job_state']),
    progress: replyProgress('SENT', r['job_state'] ?? null),
    sent_by: r['sent_by'] ?? null,
    decided_at: iso(r['decided_at']),
    booked_visit: r['booking_verified_at'] ? String(r['proposal_slot_display'] ?? '') : null,
  }));
  return { waiting, sold, sentToday };
}

/**
 * The badge on the Replies menu entry: drafts waiting for a person (being written, ready, or without a draft), with
 * the sold follow-ups of standing sales in any reply mode.
 */
export async function countWaitingReplies(db: Db, staff: StaffPrincipal): Promise<number> {
  const row = await db.one(
    `SELECT count(*)::int AS n FROM reply_drafts r JOIN accounts a ON a.account_id = r.account_id
     LEFT JOIN vehicle_sales s ON s.sale_id = r.sale_id
     WHERE r.state = ANY($2::text[]) AND ($1::text IS NULL OR r.tenant_id = $1)
       AND ((r.kind = 'REPLY' AND a.reply_mode = 'REVIEW' AND EXISTS (SELECT 1 FROM leads l WHERE l.lead_id = r.lead_id AND l.listing_id IS NOT NULL))
            OR (r.kind = 'SOLD_FOLLOW_UP' AND s.undone_at IS NULL))`,
    [tenantScope(staff), [...WAITING_STATES, ...BOOKING_STATES]],
  );
  return Number(row?.['n'] ?? 0);
}

// ---- the inbox schedule ----

/** Operation keys of the review schedule's inbox reads. */
export const REVIEW_INBOX_KEY_PREFIX = 'sync_inbox:review:';
export const REVIEW_INBOX_ACTOR_ID = 'reply-review-inbox';
export const DEFAULT_REVIEW_INBOX_INTERVAL_MS = 10 * 60_000;
/**
 * D64: "acc_abc=300,acc_def=600": seconds between timed inbox reads for the named accounts. The floor is 300 seconds:
 * on 2026-12-04 a 30 second timer on a live account, left on for 12 hours, got it "Temporarily Blocked" by Facebook.
 * Fast answers come from the inbox hint below (a read when the open page shows a new message), not from a fast timer.
 */
export const MIN_INBOX_ACCOUNT_SECONDS = 300;
export const REVIEW_INBOX_ACCOUNT_SECONDS_SETTING = 'META_LISTER_INBOX_SCHEDULE_ACCOUNT_SECONDS';
export function parseInboxAccountSeconds(raw: string | undefined): { intervals: Record<string, number> } | { problem: string } {
  const intervals: Record<string, number> = {};
  for (const part of (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^(acc_[0-9a-z]{1,60})=(\d{1,4})$/.exec(part);
    const seconds = m ? Number(m[2]) : NaN;
    if (!m || seconds < MIN_INBOX_ACCOUNT_SECONDS || seconds > 3600) {
      return { problem: `${REVIEW_INBOX_ACCOUNT_SECONDS_SETTING} must look like acc_abc=300,acc_def=600 with ${MIN_INBOX_ACCOUNT_SECONDS} to 3600 seconds` };
    }
    intervals[m[1]!] = seconds * 1000;
  }
  return { intervals };
}
/** Turns the schedule on: META_LISTER_INBOX_SCHEDULE=enabled (absent or anything else: off). */
export const REVIEW_INBOX_SCHEDULE_SETTING = 'META_LISTER_INBOX_SCHEDULE';

export interface ReplyInboxTick {
  due: number;
  scheduledAccounts: string[];
  failed: number;
  /** Database errors only: no buyer text exists in this path. */
  errors: string[];
}

/** Jobs of an account that mean "the box is working this account now". */
const BUSY_STATES = ['CLAIMED', 'SENDING'];

/**
 * One tick: an inbox read (SYNC_INBOX) for each READY account in REVIEW or AUTO whose last read is at least the interval
 * old, inside its posting policy's active hours at the dealership's local time (the default hours without a policy),
 * with its Facebook posting switch on (testmarket accounts need none), its box ACTIVE, online and signed in, no stop or
 * platform pause, no live inbox read and no job of the account CLAIMED or SENDING. Each is re-checked under the
 * account lock. A read sends nothing, so it needs no approval and no unattended policy; it gets no pilot usage row, so
 * claimJob does not hold it while unattended is off. Off unless META_LISTER_INBOX_SCHEDULE=enabled (main.ts).
 */
export async function scheduleReplyInboxSyncs(cloud: Cloud, opts: { now?: Date; intervalMs?: number; accountIntervalMs?: Readonly<Record<string, number>> } = {}): Promise<ReplyInboxTick> {
  const now = opts.now ?? new Date();
  const intervalMs = opts.intervalMs ?? DEFAULT_REVIEW_INBOX_INTERVAL_MS;
  const candidates = await cloud.db.query(
    `SELECT a.account_id, a.tenant_id, a.dealership_id, d.last_heartbeat, dl.timezone, now() AS db_now,
            pp.active_windows, pp.active_from_minute, pp.active_to_minute,
            (SELECT max(o.created_at) FROM business_operations o
              WHERE o.tenant_id = a.tenant_id AND o.account_id = a.account_id AND o.kind = 'SYNC_INBOX') AS last_requested_at
     FROM accounts a
     JOIN dealerships dl ON dl.dealership_id = a.dealership_id AND dl.tenant_id = a.tenant_id
     JOIN devices d ON d.device_id = a.device_id AND d.tenant_id = a.tenant_id AND d.dealership_id = a.dealership_id
     LEFT JOIN pilot_policies pp ON pp.account_id = a.account_id
     WHERE a.reply_mode IN ('REVIEW', 'AUTO') AND a.status = 'READY'
       AND (a.platform = ANY($1::text[]) OR (a.platform = $2 AND ${facebookPostingOnSql('a')}))
       AND d.status = 'ACTIVE' AND d.last_seen_at > now() - make_interval(secs => $3)
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.account_id = a.account_id
                         AND (j.state = ANY($4::text[]) OR (j.kind = 'SYNC_INBOX' AND j.state = ANY($5::text[]))))
       AND NOT ${pausedScopeSql('a')}
     ORDER BY a.account_id LIMIT 2000`,
    [[...OPEN_PLATFORMS], FACEBOOK_PLATFORM, ONLINE_WITHIN_SECONDS, BUSY_STATES, [...LIVE_INBOX_JOB_STATES]],
  );
  const tick: ReplyInboxTick = { due: 0, scheduledAccounts: [], failed: 0, errors: [] };
  for (const row of candidates) {
    const reports = (row['last_heartbeat'] as { accounts?: unknown } | null)?.accounts;
    const report = Array.isArray(reports) ? reports.find((r) => (r as { account_id?: unknown })?.account_id === row['account_id']) : undefined;
    if (isSessionProblem((report as { session_state?: unknown } | undefined)?.session_state)) continue;
    // D61: reading buyers' messages follows no posting window; the windows are for new listings only.
    const dbNow = new Date(row['db_now']).getTime();
    const last = row['last_requested_at'] ? new Date(row['last_requested_at']).getTime() : null;
    const accountId = String(row['account_id']);
    // D64: an account may be read more often than the others (its own interval).
    const every = opts.accountIntervalMs?.[accountId] ?? intervalMs;
    if (last !== null && dbNow - last < every) continue;
    tick.due++;
    try {
      const created = await cloud.db.tx((tx) => requestReviewInboxSync(tx, accountId, new Date(dbNow - every).toISOString()));
      if (created) tick.scheduledAccounts.push(accountId);
    } catch (err) {
      tick.failed++;
      if (tick.errors.length < 3) tick.errors.push(String(err));
    }
  }
  return tick;
}

/** The read itself, under the account lock (FOR NO KEY UPDATE, as the ops-4 scheduler: two ticks take turns). */
async function requestReviewInboxSync(tx: Db, accountId: string, notRequestedSince: string): Promise<boolean> {
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 FOR NO KEY UPDATE', [accountId]);
  if (!account || account['status'] !== 'READY' || !['REVIEW', 'AUTO'].includes(account['reply_mode'])) return false;
  if ((await activePause(tx, account['tenant_id'], account['dealership_id'])) !== null) return false;
  await lockWorkDevice(tx, account['device_id']);
  const busy = await tx.one(
    `SELECT 1 FROM jobs WHERE account_id = $1 AND (state = ANY($2::text[]) OR (kind = 'SYNC_INBOX' AND state = ANY($3::text[]))) LIMIT 1`,
    [accountId, BUSY_STATES, [...LIVE_INBOX_JOB_STATES]],
  );
  if (busy) return false;
  const last = await tx.one(
    `SELECT operation_id, (created_at > $3::timestamptz) AS recent FROM business_operations
     WHERE tenant_id = $1 AND account_id = $2 AND kind = 'SYNC_INBOX' ORDER BY created_at DESC, operation_id DESC LIMIT 1`,
    [account['tenant_id'], accountId, notRequestedSince],
  );
  if (last?.['recent'] === true) return false;
  const result = await requestOperation(
    tx,
    {
      tenantId: account['tenant_id'],
      dealershipId: account['dealership_id'],
      accountId,
      deviceId: account['device_id'],
      kind: 'SYNC_INBOX',
      operationKey: `${REVIEW_INBOX_KEY_PREFIX}${accountId}:${last ? `after:${last['operation_id']}` : 'first'}`,
      targetKey: `inbox:${accountId}`,
      payload: { account: accountTarget(account) },
    },
    { actor: { type: 'system', id: REVIEW_INBOX_ACTOR_ID } },
  );
  return result.created;
}

// ---- the inbox hint (D69): a read when the box's open page shows a new message ----

/** Turns the hint on: META_LISTER_INBOX_HINTS=enabled (absent or "disabled": off, the box's hints are answered OFF). */
export const INBOX_HINTS_SETTING = 'META_LISTER_INBOX_HINTS';
export const INBOX_HINT_KEY_PREFIX = 'sync_inbox:hint:';
export const INBOX_HINT_ACTOR_ID = 'inbox-hint';
/**
 * How often a hint may turn into a read, per account. minGapMs: after any inbox read was asked for. perHour: inbox
 * reads of every kind (timed, by hand, hinted) in the last hour. Facebook's own limit is not known; these keep a
 * busy hour to a quarter of what the 30 second timer did (120 an hour), and a quiet account at the timer's 6 an hour.
 */
export const INBOX_HINT_LIMITS = { minGapMs: 45_000, perHour: 15 } as const;

export interface InboxHintAnswer {
  queued: boolean;
  /** Why not: OFF, NOT_WATCHED (not READY, replies off, posting switch off), PAUSED, READ_PENDING, TOO_SOON, HOURLY_LIMIT. */
  reason?: string;
  /** When asking again makes sense. */
  retry_after_s?: number;
}

/**
 * The box saw the unread count on an account's open Facebook page go up, and asks for an inbox read now. The same
 * conditions as the timed read (READY, replies on, posting switch on, no pause, no read already waiting or running, no
 * job of the account CLAIMED or SENDING), checked under the account lock, plus INBOX_HINT_LIMITS. The read is an
 * ordinary SYNC_INBOX in the job ledger; the hint itself carries no message and is not stored.
 */
export async function requestHintedInboxSync(cloud: Cloud, device: { deviceId: string; tenantId: string }, accountId: string, now: () => Date = () => new Date()): Promise<InboxHintAnswer> {
  return cloud.db.tx(async (tx) => {
    const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1 AND tenant_id = $2 AND device_id = $3 FOR NO KEY UPDATE', [accountId, device.tenantId, device.deviceId]);
    if (!account) throw new HttpError(404, 'NOT_FOUND');
    if (account['status'] !== 'READY' || !['REVIEW', 'AUTO'].includes(account['reply_mode'])) return { queued: false, reason: 'NOT_WATCHED', retry_after_s: 300 };
    const open = await tx.one(
      `SELECT 1 FROM accounts a WHERE a.account_id = $1 AND (a.platform = ANY($2::text[]) OR (a.platform = $3 AND ${facebookPostingOnSql('a')}))`,
      [accountId, [...OPEN_PLATFORMS], FACEBOOK_PLATFORM],
    );
    if (!open) return { queued: false, reason: 'NOT_WATCHED', retry_after_s: 300 };
    if ((await activePause(tx, account['tenant_id'], account['dealership_id'])) !== null) return { queued: false, reason: 'PAUSED', retry_after_s: 300 };
    await lockWorkDevice(tx, account['device_id']);
    const busy = await tx.one(
      `SELECT 1 FROM jobs WHERE account_id = $1 AND (state = ANY($2::text[]) OR (kind = 'SYNC_INBOX' AND state = ANY($3::text[]))) LIMIT 1`,
      [accountId, BUSY_STATES, [...LIVE_INBOX_JOB_STATES]],
    );
    if (busy) return { queued: false, reason: 'READ_PENDING', retry_after_s: 5 };
    const at = now();
    const recent = await tx.one(
      `SELECT count(*)::int AS in_hour, max(created_at) AS last_at,
              (SELECT operation_id FROM business_operations WHERE tenant_id = $1 AND account_id = $2 AND kind = 'SYNC_INBOX'
                ORDER BY created_at DESC, operation_id DESC LIMIT 1) AS last_id
       FROM business_operations WHERE tenant_id = $1 AND account_id = $2 AND kind = 'SYNC_INBOX' AND created_at > $3::timestamptz`,
      [account['tenant_id'], accountId, new Date(at.getTime() - 3_600_000).toISOString()],
    );
    const lastAt = recent?.['last_at'] ? new Date(recent['last_at']).getTime() : null;
    if (lastAt !== null && at.getTime() - lastAt < INBOX_HINT_LIMITS.minGapMs) {
      return { queued: false, reason: 'TOO_SOON', retry_after_s: Math.max(1, Math.ceil((INBOX_HINT_LIMITS.minGapMs - (at.getTime() - lastAt)) / 1000)) };
    }
    if (Number(recent?.['in_hour'] ?? 0) >= INBOX_HINT_LIMITS.perHour) return { queued: false, reason: 'HOURLY_LIMIT', retry_after_s: 300 };
    const result = await requestOperation(
      tx,
      {
        tenantId: account['tenant_id'],
        dealershipId: account['dealership_id'],
        accountId,
        deviceId: account['device_id'],
        kind: 'SYNC_INBOX',
        operationKey: `${INBOX_HINT_KEY_PREFIX}${accountId}:${recent?.['last_id'] ? `after:${recent['last_id']}` : 'first'}`,
        targetKey: `inbox:${accountId}`,
        payload: { account: accountTarget(account) },
      },
      { actor: { type: 'system', id: INBOX_HINT_ACTOR_ID } },
    );
    return result.created ? { queued: true } : { queued: false, reason: 'READ_PENDING', retry_after_s: 5 };
  });
}

export interface ReplyInboxScheduler {
  runOnce(): Promise<ReplyInboxTick | null>;
  close(): Promise<void>;
}

/** Starts the review inbox schedule. tickMs (default 60 s, at most the interval) is how often it looks; 0: no timer. */
export function startReplyInboxScheduler(options: { cloud: Cloud; intervalMs?: number; accountIntervalMs?: Readonly<Record<string, number>>; tickMs?: number; logger?: Logger }): ReplyInboxScheduler {
  const { cloud } = options;
  const logger = options.logger ?? silentLogger;
  const intervalMs = options.intervalMs ?? DEFAULT_REVIEW_INBOX_INTERVAL_MS;
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let pending = false;
  const scheduler: ReplyInboxScheduler = {
    runOnce() {
      const next = chain.then(async () => {
        if (closed) return null;
        const tick = await scheduleReplyInboxSyncs(cloud, { intervalMs, ...(options.accountIntervalMs ? { accountIntervalMs: options.accountIntervalMs } : {}) });
        if (tick.due > 0 || tick.failed > 0) {
          logger.log(tick.failed > 0 ? 'warn' : 'info', 'reply inbox schedule tick', { due: tick.due, scheduled: tick.scheduledAccounts.length, failed: tick.failed, errors: tick.errors });
        }
        return tick;
      });
      chain = next.catch(() => undefined);
      return next;
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      await chain;
    },
  };
  const tickMs = Math.min(options.tickMs ?? 60_000, intervalMs, ...Object.values(options.accountIntervalMs ?? {}));
  if (tickMs > 0) {
    timer = setInterval(() => {
      if (pending || closed) return;
      pending = true;
      scheduler
        .runOnce()
        .catch((err) => logger.log('error', 'reply inbox schedule tick failed', { error: String(err) }))
        .finally(() => {
          pending = false;
        });
    }, tickMs);
    timer.unref();
  }
  return scheduler;
}

// ---- #458: every reply needs a person's approval in REVIEW ----

/**
 * Marks the undecided REPLY drafts of leads that are not tied to one of our listings STALE with reason LEAD_NOT_LINKED
 * (one lead, or every lead when none is given). Nothing is deleted. Returns how many were marked.
 */
export async function retireUnlinkedReplyDrafts(db: Db, leadId?: string): Promise<number> {
  const rows = await db.query(
    `UPDATE reply_drafts r SET state = 'STALE', reason_code = 'LEAD_NOT_LINKED', updated_at = now()
     FROM leads l
     WHERE l.lead_id = r.lead_id AND l.listing_id IS NULL AND r.kind = 'REPLY' AND r.state = ANY($1::text[])
       AND ($2::text IS NULL OR r.lead_id = $2)
     RETURNING r.draft_id`,
    [[...WAITING_STATES], leadId ?? null],
  );
  return rows.length;
}

/**
 * Cancels the account's QUEUED SEND_REPLY jobs no person approved (no Send on a draft, no consumed pilot approval, no
 * by-hand request by staff), in the caller's transaction: operation PENDING -> CANCELLED, job CANCELLED with
 * REPLY_MODE_CHANGED, audited REPLY_CANCELLED_BY_MODE_CHANGE with ids only. A job the box claimed is never touched.
 */
async function cancelUnapprovedQueuedReplies(
  tx: Db,
  account: Row,
  opts: { actorId: string | null; from: string; to: string; operationKey?: string },
): Promise<string[]> {
  const jobs = await tx.query(
    `SELECT j.job_id, j.operation_id FROM jobs j JOIN business_operations o ON o.operation_id = j.operation_id
     WHERE j.account_id = $1 AND j.kind = 'SEND_REPLY' AND j.state = 'QUEUED' AND ($2::text IS NULL OR o.operation_key = $2)
       AND NOT EXISTS (SELECT 1 FROM reply_drafts rd WHERE rd.job_id = j.job_id)
       AND NOT EXISTS (SELECT 1 FROM pilot_approvals pa WHERE pa.used_job_id = j.job_id)
       AND NOT EXISTS (SELECT 1 FROM audit_events ae WHERE ae.action = 'REPLY_REQUESTED' AND ae.actor_type = 'staff' AND ae.data->>'job_id' = j.job_id)
       -- #473: the fresh try of an approved reply a check found not sent carries the person's approval.
       AND NOT ${replyApprovalCarriesOverSql('j')}
     ORDER BY j.created_at, j.job_id FOR UPDATE OF j`,
    [account['account_id'], opts.operationKey ?? null],
  );
  for (const j of jobs) {
    await tx.query("UPDATE business_operations SET state = 'CANCELLED', updated_at = now() WHERE operation_id = $1 AND state = 'PENDING'", [j['operation_id']]);
    await tx.query("UPDATE jobs SET state = 'CANCELLED', failure_reason = 'REPLY_MODE_CHANGED', finished_at = now(), updated_at = now() WHERE job_id = $1", [j['job_id']]);
    await audit(tx, {
      tenantId: account['tenant_id'],
      actorType: opts.actorId ? 'staff' : 'system',
      actorId: opts.actorId ?? 'reply-review',
      action: 'REPLY_CANCELLED_BY_MODE_CHANGE',
      target: j['job_id'],
      data: { account_id: account['account_id'], dealership_id: account['dealership_id'], job_id: j['job_id'], from: opts.from, to: opts.to },
    });
  }
  return jobs.map((j) => j['job_id'] as string);
}
