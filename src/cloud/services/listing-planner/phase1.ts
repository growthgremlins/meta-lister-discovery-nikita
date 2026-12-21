import { HttpError } from '../../../shared/http.js';
import type { Phase1Kind } from '../../../shared/protocol.js';
import type { Cloud } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { FACEBOOK_PLATFORM, facebookPostingOn, rampDay } from '../facebook-posting.js';
import {
  deviceHasPhase1,
  listingPlannerPrincipal,
  localDate,
  pilotRefusalBeforeWork,
  systemRequestJoinGroup,
  systemRequestSaveListing,
  tryPilotWork,
  unattendedPolicyInEffect,
  withSystemPilot,
  type OperationResult,
  type SystemPrincipal,
} from '../jobs.js';
import { BOX_ONLINE_SECONDS, rampLimit, type PolicyKind } from '../pilot-policy.js';
import { notFound, retryOnUniqueRace } from '../util.js';

/*
 * The Phase 1 pass of the listing planner (task pil-phase1-saves-groups-cloud, owner decision D49). During the first
 * days of a Facebook account's warm-up the account saves a few vehicle listings of its city and joins the dealership's
 * Facebook groups (facebook-groups.ts) instead of posting. Each pass, for every Facebook account of the dealership with
 * a pilot policy, oldest first:
 *  - Held, with one plain code and no kind, when its posting switch is off (POSTING_OFF), its policy is not UNATTENDED
 *    (NOT_UNATTENDED), Facebook asks the owner to confirm the identity (IDENTITY_HOLD), it is not signed in
 *    (NOT_READY), its box has not checked in within BOX_ONLINE_SECONDS (BOX_OFFLINE), or its box does not report the
 *    Phase 1 capability (BOX_NOT_CAPABLE: an older worker).
 *  - Skipped silently when today's ramp limits of both kinds are 0 (every day after Phase 1) or the policy allows
 *    neither, and while a Phase 1 job of the account still waits in the queue (no pile-up behind a busy box).
 *  - Held with the kind when there is nothing to do it with: SAVE_LISTING NO_CITY (no active city), JOIN_GROUP
 *    NO_GROUPS (the dealership lists none) or NO_GROUPS_LEFT (the account has tried every active group).
 *  - At most one job is queued per account and pass: a save while today's saves are under the limit, otherwise a join
 *    of the oldest active group the account has not tried (a join row, or any join operation not CANCELLED, counts as
 *    tried: an UNKNOWN join is settled by reconciliation, never asked for again). Every job goes through the
 *    unattended admission (windows, day limits, the shared 30-minute gap); a refusal undoes only that job (tryPilotWork)
 *    and the next pass asks again, which repeats nothing external because nothing was sent.
 * Runs only with META_LISTER_PILOT_UNATTENDED=enabled. Nothing here talks to Facebook. Results are testmarket only.
 */

export const PHASE1_HOLDS = ['POSTING_OFF', 'NOT_UNATTENDED', 'IDENTITY_HOLD', 'NOT_READY', 'BOX_OFFLINE', 'BOX_NOT_CAPABLE'] as const;
export const PHASE1_KIND_HOLDS = ['NO_CITY', 'NO_GROUPS', 'NO_GROUPS_LEFT'] as const;

export interface Phase1Queued {
  account_id: string;
  kind: Phase1Kind;
  job_id: string;
  group_id?: string;
}

export interface Phase1Held {
  account_id: string;
  kind?: Phase1Kind;
  /** One of PHASE1_HOLDS or PHASE1_KIND_HOLDS, or the code of a refusal raised while queuing. */
  reason: string;
}

export interface Phase1Run {
  dealershipId: string;
  queued: Phase1Queued[];
  held: Phase1Held[];
}

/** One Phase 1 pass over the dealership's Facebook accounts (see above). `now` is the clock the limits are counted on. */
export async function planPhase1(cloud: Cloud, dealershipId: string, now: Date = new Date()): Promise<Phase1Run> {
  const run: Phase1Run = { dealershipId, queued: [], held: [] };
  const dealership = await cloud.db.one('SELECT dealership_id, tenant_id, timezone FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  if (!cloud.config.pilotUnattended) return run;
  const system = await withSystemPilot(cloud, listingPlannerPrincipal(dealership['tenant_id'], dealershipId), () => now);
  const accounts = await cloud.db.query(
    `SELECT a.account_id FROM accounts a WHERE a.dealership_id = $1 AND a.platform = $2
        AND EXISTS (SELECT 1 FROM pilot_policies pp WHERE pp.account_id = a.account_id)
      ORDER BY a.created_at, a.account_id`,
    [dealershipId, FACEBOOK_PLATFORM],
  );
  for (const { account_id: accountId } of accounts) {
    try {
      await retryOnUniqueRace(() => cloud.db.tx((tx) => planAccount(tx, system, String(dealership['timezone']), accountId, now, run)));
    } catch (err) {
      // A refusal raised by a change between the checks and the request (a box revoked, a group removed) holds only
      // this account until the next pass; anything else fails the dealership's pass as before.
      if (!(err instanceof HttpError)) throw err;
      run.held.push({ account_id: accountId, reason: err.code });
    }
  }
  return run;
}

async function planAccount(tx: Db, system: SystemPrincipal, tz: string, accountId: string, now: Date, run: Phase1Run): Promise<void> {
  // The accepted pieces of this account are added to `run` only once its transaction commits (retryOnUniqueRace may run it twice).
  const queued: Phase1Queued[] = [];
  const held: Phase1Held[] = [];
  const account = await tx.one('SELECT * FROM accounts WHERE account_id = $1', [accountId]);
  if (!account) return;
  const hold = (reason: string, kind?: Phase1Kind) => held.push({ account_id: accountId, ...(kind ? { kind } : {}), reason });

  const reason = await accountHold(tx, system, account);
  if (reason) {
    hold(reason);
  } else {
    const policy = (await tx.one('SELECT * FROM pilot_policies WHERE account_id = $1', [accountId]))!;
    const allowed = policy['allowed_kinds'] as string[];
    const day = rampDay(new Date(policy['activated_at']), tz, now);
    const limit = (kind: PolicyKind) => (allowed.includes(kind) ? rampLimit(policy['daily_ramp'] as Partial<Record<PolicyKind, number>>[], day, kind) : 0);
    const saves = limit('SAVE_LISTING');
    const joins = limit('JOIN_GROUP');
    const waiting = await tx.one("SELECT 1 AS any FROM jobs WHERE account_id = $1 AND kind IN ('SAVE_LISTING', 'JOIN_GROUP') AND state = 'QUEUED' LIMIT 1", [accountId]);
    if ((saves > 0 || joins > 0) && !waiting) {
      const city = saves > 0 ? await tx.one('SELECT 1 AS any FROM account_cities WHERE account_id = $1 AND active LIMIT 1', [accountId]) : undefined;
      if (saves > 0 && !city) hold('NO_CITY', 'SAVE_LISTING');
      let group: string | null = null;
      if (joins > 0) {
        group = await untriedGroup(tx, account);
        if (group === null) hold((await anyActiveGroup(tx, account)) ? 'NO_GROUPS_LEFT' : 'NO_GROUPS', 'JOIN_GROUP');
      }
      const attempts: { kind: Phase1Kind; groupId?: string; work: () => Promise<OperationResult> }[] = [];
      if (saves > 0 && city) {
        const n = await savesToday(tx, accountId, localDate(now, tz));
        attempts.push({ kind: 'SAVE_LISTING', work: () => systemRequestSaveListing(tx, system, { accountId, n: n + 1 }) });
      }
      if (group !== null) {
        const groupId = group;
        attempts.push({ kind: 'JOIN_GROUP', groupId, work: () => systemRequestJoinGroup(tx, system, { accountId, groupId }) });
      }
      for (const attempt of attempts) {
        // Refused anyway (limit, window, gap): asked read-only first, so nothing is inserted and rolled back each pass.
        if ((await pilotRefusalBeforeWork(tx, system, accountId, attempt.kind)) !== null) continue;
        const outcome = await tryPilotWork(tx, attempt.work);
        if (!('done' in outcome)) continue; // refused (limit, window, gap): nothing stays; the next pass asks again
        if (outcome.done.created) {
          queued.push({ account_id: accountId, kind: attempt.kind, job_id: String(outcome.done.job['job_id']), ...(attempt.groupId ? { group_id: attempt.groupId } : {}) });
        }
        break;
      }
    }
  }
  run.queued.push(...queued);
  run.held.push(...held);
}

/** The first plain hold code that applies to the account, or null when it may get Phase 1 work. */
async function accountHold(tx: Db, system: SystemPrincipal, account: Row): Promise<string | null> {
  if (!(await facebookPostingOn(tx, account['account_id']))) return 'POSTING_OFF';
  if (!(await unattendedPolicyInEffect(tx, system.pilot, account))) return 'NOT_UNATTENDED';
  if (account['status_reason'] === 'FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED') return 'IDENTITY_HOLD';
  if (account['status'] !== 'READY') return 'NOT_READY';
  const box = await tx.one(
    `SELECT 1 AS online FROM devices WHERE device_id = $1 AND status = 'ACTIVE' AND last_seen_at IS NOT NULL
        AND EXTRACT(EPOCH FROM (now() - last_seen_at)) <= $2`,
    [account['device_id'], BOX_ONLINE_SECONDS],
  );
  if (!box) return 'BOX_OFFLINE';
  if (!(await deviceHasPhase1(tx, account['device_id']))) return 'BOX_NOT_CAPABLE';
  return null;
}

/** How many saves the account has been asked for on this local date (any state), from their operation keys. */
async function savesToday(tx: Db, accountId: string, date: string): Promise<number> {
  const row = await tx.one(
    "SELECT count(*)::int AS n FROM business_operations WHERE account_id = $1 AND kind = 'SAVE_LISTING' AND starts_with(operation_key, $2)",
    [accountId, `save_listing:${accountId}:${date}:`],
  );
  return Number(row?.['n'] ?? 0);
}

/** The oldest active group of the account's dealership that the account has not tried, or null. */
async function untriedGroup(tx: Db, account: Row): Promise<string | null> {
  const row = await tx.one(
    `SELECT g.group_id FROM facebook_groups g
      WHERE g.dealership_id = $1 AND g.tenant_id = $2 AND g.active
        AND NOT EXISTS (SELECT 1 FROM account_group_joins j WHERE j.account_id = $3 AND j.group_id = g.group_id)
        AND NOT EXISTS (SELECT 1 FROM business_operations o WHERE o.account_id = $3 AND o.kind = 'JOIN_GROUP'
                         AND o.operation_key = 'join_group:' || $3 || ':' || g.group_id AND o.state <> 'CANCELLED')
      ORDER BY g.added_at, g.group_id LIMIT 1`,
    [account['dealership_id'], account['tenant_id'], account['account_id']],
  );
  return row ? String(row['group_id']) : null;
}

async function anyActiveGroup(tx: Db, account: Row): Promise<boolean> {
  return Boolean(await tx.one('SELECT 1 AS any FROM facebook_groups WHERE dealership_id = $1 AND active LIMIT 1', [account['dealership_id']]));
}
