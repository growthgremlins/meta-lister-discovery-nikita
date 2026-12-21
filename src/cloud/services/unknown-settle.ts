/**
 * D94 (owner 2026-12-09: "There should be zero unknowns, there are 100% definate ways of telling if something happened or
 * not."): turns an UNKNOWN job into a yes or a no from what the box has already seen. It reads only the cloud's records:
 * the job's own result and the finished looks at it (VERIFY_OPERATION jobs, the sweep's or staff's).
 *
 * Yes, for a post: whether it happened is the only question; a difference in its text is a note on a confirmed post.
 * - PUBLISHED_ID_SEEN: the box read the listing's id on the account's own pages after Publish. That is proof it went up,
 *   so such a post is never a no: the looks match cards by car and price, and miss one whose price was changed by hand.
 *   Another id seen in its place, or an id another post has, is neither a yes nor a no: staff get a card.
 * - NEW_LISTING_AFTER_PUBLISH: Publish left no id, but a look found the one listing with this car's year, make, model and
 *   price. The box checks that there is none right before it posts (a create's precheck), so it is this post, unless it
 *   belongs to another post of the account or a second such post is open too.
 * Every other yes is a look that matched (resolveReconciliation) or an inbox read (settleUnknownRepliesFromRead).
 *
 * No: LOOKS_FOR_A_NO looks in a row read the page and did not find it, the last one at least SETTLE_AFTER_MINUTES after the
 * job ended. One look is not enough: a live reply was "not there" two minutes after sending and there four hours later.
 * What follows a no is capped: a post goes back to the planner (posting hours, the day's number, two tries a vehicle
 * version), a reply to D89 (the same text, three tries, six hours), a take-down to the planner too (the account's policy,
 * MAX_RETIRE_TRIES). Nothing is queued here, so every try passes the gate of its kind. Each new try looks first and does
 * nothing when it is there after all. A removed account cannot be looked at again: its last looks decide.
 */
import { FACEBOOK_BASE_URL } from '../../shared/protocol.js';
import type { Cloud } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { applyVerifiedEffects, cancelWaitingChecks, UNKNOWN_WATCH_ACTOR_ID } from './jobs.js';
import { PILOT_PLATFORM } from './pilot-gate.js';
import { audit } from './util.js';

export interface UnknownLook {
  jobId: string;
  /** Whether the look found it; null when it could not read the page. */
  present: boolean | null;
  externalListingId: string | null;
  finishedAt: Date;
}

export interface UnknownFacts {
  kind: string;
  /** When the job ended UNKNOWN. */
  endedAt: Date;
  /** The job's own result, as the box reported it. */
  result: Record<string, unknown>;
  looks: readonly UnknownLook[];
  /** Another open post of this account with the same year, make, model and price: one listing cannot say whose it is. */
  twinOpen: boolean;
  /** The id the box read after Publish is already another post's on this account. */
  publishedIdTaken: boolean;
  accountRemoved: boolean;
}

export type UnknownVerdict =
  | { happened: true; because: 'PUBLISHED_ID_SEEN' | 'NEW_LISTING_AFTER_PUBLISH'; externalListingId: string; lookJobId: string | null }
  | { happened: false; because: 'LOOKED_AND_NOT_THERE' | 'ACCOUNT_REMOVED'; looks: number };

export const LOOKS_FOR_A_NO = 3;
/** How long after the job ended the last of those looks must be. A buyer is waiting for a reply; a post can wait. */
export const settleAfterMinutes = (kind: string): number => (kind === 'SEND_REPLY' ? 60 : 180);
/** A take-down found not done is asked for again by the planner, this many tickets in all. */
export const MAX_RETIRE_TRIES = 3;

const LISTING_ID = /^\d{5,30}$/;
const listingId = (value: unknown): string | null => (typeof value === 'string' && LISTING_ID.test(value) ? value : null);

/** The rule. Pure: no database, no clock of its own. null: not known yet, look again. */
export function decideUnknown(facts: UnknownFacts): UnknownVerdict | null {
  const looks = facts.looks.filter((l) => l.present !== null).sort((a, b) => a.finishedAt.getTime() - b.finishedAt.getTime());
  if (facts.kind === 'CREATE_LISTING') {
    const published = listingId(facts.result['published_listing_id']);
    const found = looks.filter((l) => l.present && listingId(l.externalListingId) !== null);
    if (published !== null) {
      const own = facts.result['found'] === true ? listingId(facts.result['external_listing_id']) : null;
      const look = own === published ? undefined : found.find((l) => l.externalListingId === published);
      const otherSeen = own !== published && look === undefined && (own !== null || found.length > 0);
      if (facts.publishedIdTaken || otherSeen) return null;
      return { happened: true, because: 'PUBLISHED_ID_SEEN', externalListingId: published, lookJobId: look?.jobId ?? null };
    }
    if (!facts.twinOpen && found.length > 0) {
      const look = found.at(-1)!;
      return { happened: true, because: 'NEW_LISTING_AFTER_PUBLISH', externalListingId: look.externalListingId!, lookJobId: look.jobId };
    }
  }
  let absent = 0;
  while (absent < looks.length && looks[looks.length - 1 - absent]!.present === false) absent++;
  if (absent === 0) return null;
  if (facts.accountRemoved) return { happened: false, because: 'ACCOUNT_REMOVED', looks: absent };
  const waited = looks.at(-1)!.finishedAt.getTime() - facts.endedAt.getTime();
  return absent >= LOOKS_FOR_A_NO && waited >= settleAfterMinutes(facts.kind) * 60_000 ? { happened: false, because: 'LOOKED_AND_NOT_THERE', looks: absent } : null;
}

/** jobs.failure_reason of a look still waiting when its job was settled from the records. */
export const CHECK_TARGET_SETTLED_REASON = 'TARGET_SETTLED';

interface FinishedLook extends UnknownLook {
  result: Record<string, unknown>;
}

async function finishedLooks(tx: Db, job: Row): Promise<FinishedLook[]> {
  const rows = await tx.query(
    `SELECT v.job_id, v.finished_at, v.result,
            EXISTS (SELECT 1 FROM listings o WHERE o.account_id = $2 AND o.external_listing_id = v.result->'target_result'->>'external_listing_id'
                      AND 'listing:' || o.listing_id <> $3) AS of_another_post
     FROM jobs v WHERE v.kind = 'VERIFY_OPERATION' AND v.state = 'VERIFIED' AND v.finished_at IS NOT NULL AND v.payload->>'target_job_id' = $1
     ORDER BY v.finished_at, v.job_id`,
    [job['job_id'], job['account_id'], job['target_key']],
  );
  return rows.map((r) => {
    const result = (r['result'] ?? {}) as Record<string, unknown>;
    const present = typeof result['present'] === 'boolean' ? result['present'] : null;
    return {
      jobId: r['job_id'],
      // The only listing there is another post's: this one is not there.
      present: job['kind'] === 'CREATE_LISTING' && r['of_another_post'] === true ? false : present,
      externalListingId: listingId((result['target_result'] as Record<string, unknown> | undefined)?.['external_listing_id']),
      finishedAt: new Date(r['finished_at']),
      result,
    };
  });
}

/** A second open post of the account that the same listing could be: the same year, make, model and price. */
async function twinOpen(tx: Db, job: Row): Promise<boolean> {
  if (job['kind'] !== 'CREATE_LISTING') return false;
  const twin = await tx.one(
    `SELECT 1 AS one FROM jobs o JOIN jobs j ON j.job_id = $1
     WHERE o.account_id = j.account_id AND o.kind = 'CREATE_LISTING' AND o.job_id <> j.job_id AND o.state IN ('CLAIMED', 'SENDING', 'UNKNOWN')
       AND (o.payload->'listing'->'year', o.payload->'listing'->'make', o.payload->'listing'->'model', o.payload->'listing'->'price_usd')
         IS NOT DISTINCT FROM (j.payload->'listing'->'year', j.payload->'listing'->'make', j.payload->'listing'->'model', j.payload->'listing'->'price_usd')
     LIMIT 1`,
    [job['job_id']],
  );
  return twin !== undefined && twin !== null;
}

async function idTaken(tx: Db, job: Row, id: string | null): Promise<boolean> {
  if (job['kind'] !== 'CREATE_LISTING' || id === null) return false;
  return Boolean(
    await tx.one("SELECT 1 AS one FROM listings WHERE account_id = $1 AND external_listing_id = $2 AND 'listing:' || listing_id <> $3", [job['account_id'], id, job['target_key']]),
  );
}

export type SettledUnknown = { happened: boolean; because: UnknownVerdict['because'] };

/** Settles one UNKNOWN job when its records already say yes or no; null when they do not, or it is not UNKNOWN any more. */
export async function settleUnknownJob(cloud: Cloud, jobId: string): Promise<SettledUnknown | null> {
  return cloud.db.tx(async (tx) => {
    const job = await tx.one(
      `SELECT j.*, a.platform AS account_platform, a.removed_at AS account_removed_at FROM jobs j JOIN accounts a ON a.account_id = j.account_id
       WHERE j.job_id = $1 AND j.state = 'UNKNOWN' FOR UPDATE OF j`,
      [jobId],
    );
    if (!job) return null;
    const own = (job['result'] ?? {}) as Record<string, unknown>;
    const looks = await finishedLooks(tx, job);
    const endedAt = new Date(job['finished_at'] ?? job['updated_at']);
    const verdict = decideUnknown({
      kind: job['kind'],
      endedAt,
      result: own,
      looks,
      twinOpen: await twinOpen(tx, job),
      publishedIdTaken: await idTaken(tx, job, listingId(own['published_listing_id'])),
      accountRemoved: job['account_removed_at'] !== null,
    });
    if (!verdict) return null;
    if (verdict.happened) await settleAsPosted(tx, cloud, job, endedAt, own, verdict, looks);
    // A look is at it right now: its answer comes first.
    else if (await lookRunning(tx, jobId)) return null;
    else await settleAsNotDone(tx, job, endedAt, verdict);
    await cancelWaitingChecks(tx, jobId, CHECK_TARGET_SETTLED_REASON);
    return { happened: verdict.happened, because: verdict.because };
  });
}

const lookRunning = async (tx: Db, jobId: string): Promise<boolean> =>
  Boolean(await tx.one("SELECT 1 AS one FROM jobs WHERE kind = 'VERIFY_OPERATION' AND state = 'CLAIMED' AND payload->>'target_job_id' = $1 LIMIT 1", [jobId]));

const setOperation = (tx: Db, job: Row, state: 'DONE' | 'FAILED') =>
  tx.query('UPDATE business_operations SET state = $2, updated_at = now() WHERE operation_id = $1', [job['operation_id'], state]);

const systemAudit = (tx: Db, job: Row, action: string, data: Record<string, unknown>) =>
  audit(tx, { tenantId: job['tenant_id'], actorType: 'system', actorId: UNKNOWN_WATCH_ACTOR_ID, action, target: job['job_id'], data });

/*
 * Both writers keep the time the job ended, not the time it was settled: a post counts on the day it went up, and D89 sends
 * a reply again only within six hours of that time, so an old one never goes out late.
 */
async function settleAsPosted(
  tx: Db,
  cloud: Cloud,
  job: Row,
  endedAt: Date,
  own: Record<string, unknown>,
  verdict: Extract<UnknownVerdict, { happened: true }>,
  looks: FinishedLook[],
): Promise<void> {
  const look = looks.find((l) => l.jobId === verdict.lookJobId);
  const seen = (look?.result['target_result'] ?? {}) as Record<string, unknown>;
  const url = typeof seen['external_url'] === 'string' ? seen['external_url'] : job['account_platform'] === PILOT_PLATFORM ? `${FACEBOOK_BASE_URL}/marketplace/item/${verdict.externalListingId}/` : null;
  const diffs = own['diffs'] ?? look?.result['diffs'] ?? [];
  const result = {
    ...seen,
    ...own,
    diffs,
    external_listing_id: verdict.externalListingId,
    ...(url === null ? {} : { external_url: url }),
    ...(look ? { reconciled_by: look.jobId } : {}),
  };
  await tx.query(
    `UPDATE jobs SET state = 'VERIFIED', result = $2::jsonb, failure_reason = NULL, lease_expires_at = NULL, finished_at = $3, updated_at = now() WHERE job_id = $1`,
    [job['job_id'], JSON.stringify(result), endedAt],
  );
  await setOperation(tx, job, 'DONE');
  await applyVerifiedEffects(tx, cloud, job, result);
  await systemAudit(tx, job, 'RECONCILED_PRESENT', { because: verdict.because, external_listing_id: verdict.externalListingId, look_job_id: verdict.lookJobId, diffs });
}

async function settleAsNotDone(tx: Db, job: Row, endedAt: Date, verdict: Extract<UnknownVerdict, { happened: false }>): Promise<void> {
  await tx.query(
    `UPDATE jobs SET state = 'FAILED', failure_reason = 'NOT_PRESENT_AFTER_RECONCILE', lease_expires_at = NULL, finished_at = $2, updated_at = now() WHERE job_id = $1`,
    [job['job_id'], endedAt],
  );
  await setOperation(tx, job, 'FAILED');
  // The planner closes this listing (releaseStoppedCreate) and may post the car again on a new one, under its limits.
  if (job['kind'] === 'CREATE_LISTING') {
    await tx.query("UPDATE listings SET status = 'PENDING_CREATE', updated_at = now() WHERE listing_id = $1 AND status = 'UNKNOWN'", [job['payload'].listing.listing_id]);
  }
  // Still up: live again. The planner asks for a sold car's take-down again when the account's policy allows it.
  if (job['kind'] === 'RETIRE_LISTING') {
    await tx.query("UPDATE listings SET status = 'LIVE', updated_at = now() WHERE listing_id = $1 AND status = 'RETIRING'", [job['payload'].listing_id]);
  }
  await systemAudit(tx, job, 'RECONCILED_ABSENT', { because: verdict.because, looks: verdict.looks });
}
