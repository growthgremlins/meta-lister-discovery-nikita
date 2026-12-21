/**
 * Staff "Don't send" for one queued reply (issue #380): an audited cancel of a QUEUED SEND_REPLY job and its operation.
 *
 * A QUEUED job was never handed to the box, so cancelling it provably sent nothing. Only QUEUED -> CANCELLED: a job the
 * box has (CLAIMED, SENDING), one whose outcome is not known (UNKNOWN, settled only by a read) and a finished one
 * (VERIFIED, FAILED, CANCELLED) are refused with 409 and nothing changes. The cancelled operation counts as none for
 * the inbox reply rule (inbox.ts, pilotModelCandidate and the runtime path), and requestOperation reopens a CANCELLED
 * operation, so the next inbox read can ask for a fresh reply to the same buyer message. Limits, the pilot gate, the
 * usage already counted and UNKNOWN handling are not touched.
 */
import { HttpError } from '../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Row } from '../db/db.js';
import { cancelWaitingChecks } from './jobs.js';
import { assertTenantAccess, audit, notFound } from './util.js';

/** jobs.failure_reason of a reply staff stopped (dashboard words: FAILURE_WORDS). */
export const REPLY_CANCEL_REASON = 'CANCELLED_BY_STAFF';
/** The audit action of one cancel; its target is the job (shown in the job page's history). */
export const REPLY_CANCEL_AUDIT_ACTION = 'REPLY_CANCELLED_BY_STAFF';

export async function cancelQueuedReply(cloud: Cloud, staff: StaffPrincipal, jobId: string): Promise<{ job: Row; operation: Row }> {
  return cloud.db.tx(async (tx) => {
    // The job's row lock first, as the planner's cancel and revokeDevice do. claimJob takes a QUEUED job FOR UPDATE SKIP
    // LOCKED, so a claim either committed before this lock (the job reads CLAIMED here and is refused) or skips the job
    // until this commits (it is CANCELLED by then). The operation is locked after the job, the order completeJob uses.
    const job = await tx.one('SELECT * FROM jobs WHERE job_id = $1 FOR UPDATE', [jobId]);
    if (!job) throw notFound('NO_SUCH_JOB');
    assertTenantAccess(staff, job['tenant_id']);
    if (job['kind'] !== 'SEND_REPLY') throw new HttpError(409, 'JOB_NOT_A_REPLY');
    if (job['state'] !== 'QUEUED') throw new HttpError(409, 'JOB_NOT_QUEUED');
    const operation = await tx.one(
      "UPDATE business_operations SET state = 'CANCELLED', updated_at = now() WHERE operation_id = $1 AND state = 'PENDING' RETURNING *",
      [job['operation_id']],
    );
    // A QUEUED ticket's operation is PENDING. Anything else is refused, and the transaction rolls back unchanged.
    if (!operation) throw new HttpError(409, 'OPERATION_NOT_PENDING');
    const cancelled = (await tx.one(
      `UPDATE jobs SET state = 'CANCELLED', failure_reason = $2, lease_expires_at = NULL, finished_at = now(), updated_at = now()
       WHERE job_id = $1 RETURNING *`,
      [jobId, REPLY_CANCEL_REASON],
    ))!;
    // Ids only: the reply text stays out of the audit log, as for every pilot reply entry.
    await audit(tx, {
      tenantId: job['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: REPLY_CANCEL_AUDIT_ACTION,
      target: jobId,
      data: {
        job_id: jobId,
        operation_id: job['operation_id'],
        lead_id: job['payload']?.['lead_id'] ?? null,
        account_id: job['account_id'],
        dealership_id: job['dealership_id'],
        previous_state: 'QUEUED',
      },
    });
    return { job: cancelled, operation };
  });
}

/** jobs.failure_reason of an UNKNOWN reply staff closed as not sent (#374, the owner's option A, 2026-12-08). */
export const REPLY_NOT_SENT_REASON = 'NOT_SENT_PER_STAFF';
/** The audit action of one "It wasn't sent"; its target is the job. */
export const REPLY_NOT_SENT_AUDIT_ACTION = 'REPLY_MARKED_NOT_SENT_BY_STAFF';
/** jobs.failure_reason of a check of that reply that was still waiting and is no longer needed. */
export const CHECK_NOT_NEEDED_REASON = 'TARGET_SETTLED_BY_STAFF';

/**
 * Staff "It wasn't sent" for one reply whose outcome is UNKNOWN (#374, owner option A, 2026-12-08). On Facebook the
 * automatic check can never prove a reply absent (VERIFY_OPERATION's absence is not definitive there), so an UNKNOWN
 * reply stayed IN_DOUBT for good and the buyer's message was never answered. Staff settle it with evidence:
 * - only a SEND_REPLY job in UNKNOWN whose operation is IN_DOUBT, and no check of it running on the box;
 * - at least one inbox read of the account was asked for after the reply ended UNKNOWN and finished VERIFIED;
 * - no message from us in that chat was stored after the reply was requested (a read that saw our reply stores it).
 * Anything else is a 409 and nothing changes. On success the job is FAILED (NOT_SENT_PER_STAFF), the operation CANCELLED
 * (the inbox reply rule then counts it as none and requestOperation reopens it, as after "Don't send"), a waiting check
 * of it is cancelled and its open unknown-watch card closed. One audit row, ids only.
 */
export async function markReplyNotSent(cloud: Cloud, staff: StaffPrincipal, jobId: string): Promise<{ job: Row; operation: Row; cancelled_checks: string[] }> {
  return cloud.db.tx(async (tx) => {
    const job = await tx.one('SELECT * FROM jobs WHERE job_id = $1 FOR UPDATE', [jobId]);
    if (!job) throw notFound('NO_SUCH_JOB');
    assertTenantAccess(staff, job['tenant_id']);
    if (job['kind'] !== 'SEND_REPLY') throw new HttpError(409, 'JOB_NOT_A_REPLY');
    if (job['state'] !== 'UNKNOWN') throw new HttpError(409, 'REPLY_NOT_UNKNOWN');
    const running = await tx.one(
      "SELECT 1 FROM jobs WHERE kind = 'VERIFY_OPERATION' AND state IN ('CLAIMED', 'SENDING', 'UNKNOWN') AND payload->>'target_job_id' = $1 LIMIT 1",
      [jobId],
    );
    if (running) throw new HttpError(409, 'CHECK_RUNNING');
    const leadId = job['payload']?.['lead_id'];
    const lead = typeof leadId === 'string' ? await tx.one('SELECT account_id, external_thread_id FROM leads WHERE lead_id = $1 AND tenant_id = $2', [leadId, job['tenant_id']]) : undefined;
    if (!lead) throw new HttpError(409, 'REPLY_HAS_NO_CHAT');
    // A read asked for after the reply ended UNKNOWN: it was claimed after the reply's attempt, so it saw the chat after.
    const read = await tx.one(
      "SELECT 1 FROM jobs WHERE account_id = $1 AND kind = 'SYNC_INBOX' AND state = 'VERIFIED' AND created_at > $2 LIMIT 1",
      [job['account_id'], job['updated_at']],
    );
    if (!read) throw new HttpError(409, 'NO_INBOX_CHECK_SINCE');
    const ours = await tx.one(
      "SELECT 1 FROM messages WHERE account_id = $1 AND external_thread_id = $2 AND direction = 'OUT' AND observed_at > $3 LIMIT 1",
      [lead['account_id'], lead['external_thread_id'], job['created_at']],
    );
    if (ours) throw new HttpError(409, 'REPLY_SEEN_IN_CHAT');
    const operation = await tx.one(
      "UPDATE business_operations SET state = 'CANCELLED', updated_at = now() WHERE operation_id = $1 AND state = 'IN_DOUBT' RETURNING *",
      [job['operation_id']],
    );
    if (!operation) throw new HttpError(409, 'OPERATION_NOT_IN_DOUBT');
    const closed = (await tx.one(
      `UPDATE jobs SET state = 'FAILED', failure_reason = $2, lease_expires_at = NULL, finished_at = now(), updated_at = now()
       WHERE job_id = $1 RETURNING *`,
      [jobId, REPLY_NOT_SENT_REASON],
    ))!;
    // A check still waiting for the box would only read the chat again; resolveReconciliation ignores a settled target.
    const checks = await cancelWaitingChecks(tx, jobId, CHECK_NOT_NEEDED_REASON);
    await tx.query(
      "UPDATE unknown_watch_cards SET state = 'KEPT_GOING', resolved_at = now(), resolved_by = $2 WHERE job_id = $1 AND state = 'OPEN'",
      [jobId, staff.userId],
    );
    await audit(tx, {
      tenantId: job['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: REPLY_NOT_SENT_AUDIT_ACTION,
      target: jobId,
      data: {
        job_id: jobId,
        operation_id: job['operation_id'],
        lead_id: leadId,
        account_id: job['account_id'],
        dealership_id: job['dealership_id'],
        previous_state: 'UNKNOWN',
        cancelled_checks: checks,
      },
    });
    return { job: closed, operation, cancelled_checks: checks };
  });
}
