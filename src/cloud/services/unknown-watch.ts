/**
 * The unknown watch (#369, D88, D94). An UNKNOWN never stops an account: only its own item waits while Meta Lister finds
 * out by itself whether it happened (the dashboard says "Checking"). unknown-settle.ts holds the rule for a yes or a no;
 * this file asks the box for the looks it needs and opens a card for staff when the box cannot look or the looks give no
 * answer. Until D94 a look started only when 3 in a row or more than 10% of an account's day ended UNKNOWN.
 */
import { HttpError } from '../../shared/http.js';
import { newId } from '../../shared/ids.js';
import type { Cloud, StaffPrincipal } from '../context.js';
import type { Db, Row } from '../db/db.js';
import { pauseAccount } from './accounts.js';
import { systemRequestReconcile, UNKNOWN_WATCH_ACTOR_ID, unknownWatchPrincipal, withSystemPilot } from './jobs.js';
import { PILOT_PLATFORM } from './pilot-gate.js';
import { LOOKS_FOR_A_NO, settleAfterMinutes, settleUnknownJob, type SettledUnknown } from './unknown-settle.js';
import { assertTenantAccess, audit, notFound } from './util.js';

/*
 * The admin cards (migration 0050_unknown_watch_cards). One card per UNKNOWN job, ever. The watch opens it, and closes it
 * once the job is settled (KEPT_GOING by the watch). A dealership admin closes it with "Keep going" (KEPT_GOING: the
 * looks go on) or "Pause this account" (PAUSED: the existing account pause, pauseAccount, and every open card of that
 * account closes). Nothing pauses by itself (AC7).
 */
export type UnknownWatchCardReason = 'CANNOT_CHECK' | 'CHECK_CANNOT_RUN' | 'CHECK_NOT_CONFIRMED';
/** The status_reason an account paused from a card carries (accounts.status NEEDS_ATTENTION). */
export const UNKNOWN_WATCH_PAUSE_REASON = 'UNKNOWN_WATCH';

/** Opens the job's card unless it already has one (open or closed). The system opens it; audited once. */
export async function openUnknownWatchCard(
  db: Db,
  job: Row,
  reason: UnknownWatchCardReason,
  verifyJobId: string | null = null,
): Promise<{ card: Row; created: boolean }> {
  const inserted = await db.one(
    `INSERT INTO unknown_watch_cards (card_id, tenant_id, dealership_id, device_id, account_id, job_id, job_kind, reason, verify_job_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT ON CONSTRAINT unknown_watch_cards_one_per_job DO NOTHING RETURNING *`,
    [newId('uwc'), job['tenant_id'], job['dealership_id'], job['device_id'], job['account_id'], job['job_id'], job['kind'], reason, verifyJobId],
  );
  if (!inserted) return { card: (await db.one('SELECT * FROM unknown_watch_cards WHERE job_id = $1', [job['job_id']]))!, created: false };
  await audit(db, {
    tenantId: job['tenant_id'],
    actorType: 'system',
    actorId: 'unknown-watch',
    action: 'UNKNOWN_WATCH_CARD_OPENED',
    target: inserted['card_id'],
    data: { account_id: job['account_id'], job_id: job['job_id'], job_kind: job['kind'], reason, verify_job_id: verifyJobId },
  });
  return { card: inserted, created: true };
}

/** The dealership's open cards, oldest first, with the salesperson's name (and the buyer's, for a reply). Tenant-checked. */
export async function listUnknownWatchCards(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<Row[]> {
  const dealership = await cloud.db.one('SELECT tenant_id FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound();
  assertTenantAccess(staff, dealership['tenant_id']);
  return cloud.db.query(
    `SELECT c.*, a.display_name AS account_name, j.payload AS job_payload, j.updated_at AS job_updated_at, l.buyer_handle
     FROM unknown_watch_cards c JOIN accounts a ON a.account_id = c.account_id JOIN jobs j ON j.job_id = c.job_id
     LEFT JOIN leads l ON l.tenant_id = c.tenant_id AND l.lead_id = j.payload->>'lead_id'
     WHERE c.tenant_id = $1 AND c.dealership_id = $2 AND c.state = 'OPEN' ORDER BY c.created_at, c.card_id`,
    [dealership['tenant_id'], dealershipId],
  );
}

/** Locks an open card the staff member may act on: 404 outside their tenant, 409 when it is already closed. */
async function lockOpenCard(tx: Db, staff: StaffPrincipal, cardId: string): Promise<Row> {
  const card = await tx.one('SELECT * FROM unknown_watch_cards WHERE card_id = $1 FOR UPDATE', [cardId]);
  if (!card) throw notFound();
  assertTenantAccess(staff, card['tenant_id']);
  if (card['state'] !== 'OPEN') throw new HttpError(409, 'CARD_NOT_OPEN');
  return card;
}

/** "Keep going": closes the card. The watch goes on looking; the account is not touched. */
export async function keepGoingUnknownWatchCard(cloud: Cloud, staff: StaffPrincipal, cardId: string): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const card = await lockOpenCard(tx, staff, cardId);
    const closed = (await tx.one(
      "UPDATE unknown_watch_cards SET state = 'KEPT_GOING', resolved_at = now(), resolved_by = $2 WHERE card_id = $1 RETURNING *",
      [cardId, staff.userId],
    ))!;
    await audit(tx, {
      tenantId: card['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'UNKNOWN_WATCH_KEPT_GOING',
      target: cardId,
      data: { account_id: card['account_id'], job_id: card['job_id'], reason: card['reason'] },
    });
    return closed;
  });
}

/** "Pause this account": the existing account pause, then every open card of the account closes as PAUSED. */
export async function pauseAccountFromUnknownWatchCard(cloud: Cloud, staff: StaffPrincipal, cardId: string): Promise<{ card: Row; closed: string[] }> {
  return cloud.db.tx(async (tx) => {
    const card = await lockOpenCard(tx, staff, cardId);
    await pauseAccount(tx, card['account_id'], UNKNOWN_WATCH_PAUSE_REASON);
    const closed = await tx.query<{ card_id: string }>(
      `UPDATE unknown_watch_cards SET state = 'PAUSED', resolved_at = now(), resolved_by = $3
       WHERE tenant_id = $1 AND account_id = $2 AND state = 'OPEN' RETURNING card_id`,
      [card['tenant_id'], card['account_id'], staff.userId],
    );
    await audit(tx, {
      tenantId: card['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'UNKNOWN_WATCH_ACCOUNT_PAUSED',
      target: card['account_id'],
      data: { card_id: cardId, closed_cards: closed.map((c) => c.card_id), reason: UNKNOWN_WATCH_PAUSE_REASON },
    });
    return { card: (await tx.one('SELECT * FROM unknown_watch_cards WHERE card_id = $1', [cardId]))!, closed: closed.map((c) => c.card_id) };
  });
}

/*
 * The sweep (server.ts runs it every unknownWatchIntervalMs). For every UNKNOWN side-effect job:
 * 1. settled from the records when they already say yes or no (settleUnknownJob);
 * 2. otherwise one look at a time (VERIFY_OPERATION, read only): at once, after SECOND_LOOK_MINUTES and after
 *    settleAfterMinutes, then every LATER_LOOK_HOURS until there is an answer;
 * 3. a card when the box cannot look: CANNOT_CHECK (a Facebook UPDATE_LISTING: nothing reads it back) or CHECK_CANNOT_RUN
 *    (409: the platform is gated, the account is not READY, the work is paused; asked again on every tick), and
 *    CHECK_NOT_CONFIRMED when LOOKS_FOR_A_NO looks finished without an answer.
 * A removed account gets neither looks nor cards. Nothing here pauses anything (AC7).
 */
export type UnknownWatchSweep = {
  settled: Array<{ jobId: string } & SettledUnknown>;
  checks: string[];
  cards: Array<{ jobId: string; reason: UnknownWatchCardReason }>;
  errors: Array<{ jobId: string; error: string }>;
};

export const SECOND_LOOK_MINUTES = 15;
export const LATER_LOOK_HOURS = 6;
/** Never two looks closer together than this, however late the first ones ran. */
const LOOK_GAP_MINUTES = 10;

/** When the next look at a job is due, after `looks` finished ones (the last at `lastLookAt`). */
function nextLookAt(kind: string, endedAt: Date, looks: number, lastLookAt: Date | null): Date {
  const plus = (from: Date, minutes: number) => from.getTime() + minutes * 60_000;
  if (lastLookAt === null) return endedAt;
  if (looks >= LOOKS_FOR_A_NO) return new Date(plus(lastLookAt, LATER_LOOK_HOURS * 60));
  return new Date(Math.max(plus(endedAt, looks === 1 ? SECOND_LOOK_MINUTES : settleAfterMinutes(kind)), plus(lastLookAt, LOOK_GAP_MINUTES)));
}

export async function runUnknownWatch(cloud: Cloud, now: Date = new Date()): Promise<UnknownWatchSweep> {
  const sweep: UnknownWatchSweep = { settled: [], checks: [], cards: [], errors: [] };
  const open = async (job: Row, reason: UnknownWatchCardReason, verifyJobId: string | null = null) => {
    if ((await openUnknownWatchCard(cloud.db, job, reason, verifyJobId)).created) sweep.cards.push({ jobId: job['job_id'], reason });
  };
  const unknown = await cloud.db.query(
    `SELECT j.*, a.platform AS account_platform, a.removed_at AS account_removed_at,
            EXISTS (SELECT 1 FROM jobs v WHERE v.kind = 'VERIFY_OPERATION' AND v.state IN ('QUEUED', 'CLAIMED', 'SENDING') AND v.payload->>'target_job_id' = j.job_id) AS look_open,
            l.looks, l.last_look_at, l.last_look_job_id
     FROM jobs j JOIN accounts a ON a.account_id = j.account_id
     CROSS JOIN LATERAL (
       SELECT count(*)::int AS looks, max(COALESCE(v.finished_at, v.updated_at)) AS last_look_at,
              (array_agg(v.job_id ORDER BY COALESCE(v.finished_at, v.updated_at) DESC, v.job_id DESC))[1] AS last_look_job_id
       FROM jobs v WHERE v.kind = 'VERIFY_OPERATION' AND v.state IN ('VERIFIED', 'FAILED', 'UNKNOWN') AND v.payload->>'target_job_id' = j.job_id
     ) l
     WHERE j.state = 'UNKNOWN' AND j.has_side_effect AND j.kind <> 'VERIFY_OPERATION'
     ORDER BY j.account_id, j.updated_at, j.job_id`,
  );
  for (const job of unknown) {
    const jobId: string = job['job_id'];
    try {
      const settled = await settleUnknownJob(cloud, jobId);
      if (settled) {
        sweep.settled.push({ jobId, ...settled });
        continue;
      }
      if (job['account_removed_at'] !== null) continue;
      if (job['kind'] === 'UPDATE_LISTING' && job['account_platform'] === PILOT_PLATFORM) {
        await open(job, 'CANNOT_CHECK');
        continue;
      }
      if (job['look_open'] === true) continue;
      const looks: number = job['looks'];
      if (looks >= LOOKS_FOR_A_NO) await open(job, 'CHECK_NOT_CONFIRMED', job['last_look_job_id']);
      const lastLookAt = job['last_look_at'] ? new Date(job['last_look_at']) : null;
      if (now < nextLookAt(job['kind'], new Date(job['finished_at'] ?? job['updated_at']), looks, lastLookAt)) continue;
      const system = await withSystemPilot(cloud, unknownWatchPrincipal(job['tenant_id'], job['dealership_id']), () => now);
      const check = await systemRequestReconcile(cloud, system, jobId);
      if (check.created && check.job) sweep.checks.push(check.job['job_id']);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'JOB_NOT_UNKNOWN') continue; // settled meanwhile
      const failed = (e: unknown) => void sweep.errors.push({ jobId, error: String(e) });
      if (err instanceof HttpError && err.status === 409) await open(job, 'CHECK_CANNOT_RUN').catch(failed);
      else failed(err);
    }
  }
  // A card asks about a job that is not settled; once it is (here, by a look, by an inbox read), there is nothing to ask.
  await cloud.db.query(
    `UPDATE unknown_watch_cards c SET state = 'KEPT_GOING', resolved_at = now(), resolved_by = $1
     WHERE c.state = 'OPEN' AND EXISTS (SELECT 1 FROM jobs j WHERE j.job_id = c.job_id AND j.state <> 'UNKNOWN')`,
    [UNKNOWN_WATCH_ACTOR_ID],
  );
  return sweep;
}
