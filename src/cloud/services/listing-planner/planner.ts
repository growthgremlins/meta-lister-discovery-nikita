import { canonicalJson } from '../../../shared/crypto.js';
import { HttpError } from '../../../shared/http.js';
import { newId } from '../../../shared/ids.js';
import type { Cloud } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { isFirstImportRunning, isRecordFreshForCreate, isSourceStale } from '../../inventory/sync/freshness.js';
import {
  listingPlannerPrincipal,
  OPEN_PLATFORMS,
  pilotRefusalBeforeWork,
  systemRequestListingCreate,
  systemRequestListingRetire,
  systemRequestListingUpdate,
  tryPilotWork,
  unattendedPolicyInEffect,
  withSystemPilot,
  type SystemPrincipal,
} from '../jobs.js';
import { PILOT_PLATFORM } from '../pilot-gate.js';
import { activePause, type PauseScope } from '../controls.js';
import { audit, notFound, retryOnUniqueRace } from '../util.js';
import { mayListWithoutMileage } from '../vehicles.js';
import { chooseAccounts, type AssignmentStrategy, type Candidate } from './assign.js';
import {
  ACCOUNT_PROBLEMS,
  accountProblems,
  CREATE_NOT_SENT_TWICE,
  CREATE_OUTCOME_UNKNOWN,
  CREATE_STOPPED_DURING_PUBLISH,
  effectiveDailyCap,
  heldAsNotUsed,
  listingAccountProblems,
  NO_ELIGIBLE_ACCOUNT,
  NOT_A_USED_CAR,
  REJECTED_BY_STAFF,
  vehicleHoldReasons,
  WAITING_RECONCILIATION,
  WEBSITE_COLORS_SQL,
  type AccountProblem,
  type DailyCapPolicy,
  type SkipReason,
  type VehicleHoldReason,
} from './eligibility.js';
import { NO_PHOTOS, photoCounts, type PhotoCounts } from '../stock-photos.js';
import { DEFAULT_LISTING_POLICY, ensurePolicy, type VehicleOrder } from './policy.js';
import { JOB_NEVER_REACHED_PUBLISH_SQL } from '../pilot-policy.js';
import { MAX_RETIRE_TRIES } from '../unknown-settle.js';

/** The hold reason a pilot policy refusal shows: its daily ramp, its spacing (hourly cap, minimum gap) or the gate. */
function pilotHold(code: string): AccountProblem {
  if (code === 'PILOT_DAILY_LIMIT') return 'ACCOUNT_AT_DAILY_LIMIT';
  if (code === 'PILOT_HOURLY_LIMIT' || code === 'PILOT_MIN_GAP') return 'ACCOUNT_WAITING_SPACING';
  if (code === 'PILOT_NOT_SENT_LIMIT') return 'ACCOUNT_CREATES_STOPPED';
  return 'ACCOUNT_PLATFORM_GATED';
}

/*
 * The listing planner: for one dealership, turn the state of its vehicles into listing work. It asks for
 * CREATE_LISTING, UPDATE_LISTING and RETIRE_LISTING operations through the same request cores staff use, as the system
 * principal (actor_type 'system', actor 'listing-planner'), and is safe to run again at any time.
 *
 * What it never does: claim a job or mark one SENDING or VERIFIED, mark a listing LIVE, move a listing to another
 * account, or change a job that is CLAIMED, SENDING or UNKNOWN. The only jobs it changes are QUEUED ones (locked first,
 * so a claim cannot take them at the same time), which it cancels when a newer vehicle version, a retirement or a sale
 * made them pointless; their operation is CANCELLED with them. A QUEUED job was never sent, so cancelling it has no
 * external effect. A listing with a CLAIMED, SENDING or UNKNOWN job, or an IN_DOUBT operation, waits: nothing new is
 * requested for it until that job finishes or is reconciled.
 *
 * A run:
 *  1. Settles QUEUED plans whose operation finished (DONE, FAILED or CANCELLED): the plan takes that state, and a
 *     FAILED plan records its job's failure_reason. A failed operation is never requested again.
 *  2. Walks the dealership's vehicles oldest first, one transaction each. The dealership's policy row is locked first in
 *     each, so two runs for one dealership take turns and never decide on the same counts. For each open listing of
 *     the vehicle:
 *     - the vehicle is SOLD or GONE from its feed: a LIVE listing gets a RETIRE plan, a PENDING_CREATE listing has its
 *       QUEUED create cancelled (and is closed once nothing of it is in flight), a RETIRING listing is left alone;
 *     - a LIVE listing behind its vehicle's version gets an UPDATE plan for that version, after cancelling QUEUED
 *       updates for older versions (their plans are SUPERSEDED);
 *     - a RETIRE plan is HELD as SOURCE_STALE while the vehicle's source is stale or its last finished sync run FAILED
 *       or was PARTIAL; an update is not about whether the car is still there and goes ahead;
 *     - either is HELD with the problems of the listing's own account (a listing never moves), and as
 *       WAITING_RECONCILIATION, without an operation, while the listing has an UNKNOWN job.
 *     - fix-unattended-store-description-sha: a PENDING_CREATE listing of a Facebook (pilot platform) account whose
 *       create the box stopped before sending (its operation FAILED, the latest create job FAILED PRECONDITION_FAILED,
 *       not after MAYBE_SENT, no MAYBE_SENT event, nothing in flight, no external id), or whose create the looks after it
 *       did not find (NOT_PRESENT_AFTER_RECONCILE, D94), never existed outside: it is closed (RETIRED, audited LISTING_CLOSED
 *       CREATE_NOT_SENT), so the vehicle's create below may open a new listing with a new operation. The account's
 *       limits decide when (one a day on the D47 ramp counts the stopped create). Only one open listing per account
 *       and vehicle can exist (listings_one_open_per_account_vehicle), so a second listing is never possible. A failed
 *       operation itself is still never requested again. Any other failure, and any testmarket listing, keeps the listing
 *       as it is (its plan FAILED, the car not created again).
 *     Then the vehicle's create plan: it is
 *     - skipped when the vehicle is not in stock, no longer present in its inventory source, or already has the
 *       listings its policy asks for; a waiting plan it had is closed (CANCELLED, or SUPERSEDED when it got listed);
 *     - HELD, with the vehicle's problems, when it is not complete or its source is unhealthy (as above). One
 *       exception, for creates only: during a source's first import (it never finished a run, and one is RUNNING with a
 *       fresh heartbeat) the vehicles already committed are planned; if that run dies they are held again;
 *     - HELD as REJECTED_BY_STAFF, unchanged, while staff rejected it and the vehicle has not changed since;
 *     - HELD as CREATE_NOT_SENT_TWICE while two of its Facebook creates at the vehicle's current version never went up
 *       (see the release above);
 *     - QUEUED on the accounts the policy's strategy picks, or HELD with NO_ELIGIBLE_ACCOUNT and every account's
 *       problems when there are not enough. A create that is not queued yet goes to whichever account is eligible.
 *       In APPROVE mode (listing_policies.approval_mode) a create that could be queued is PROPOSED instead and waits
 *       for staff; approval.ts queues it by running this same step for the approved plan. Updates and retirements
 *       never wait for approval.
 *
 * A plan is only rewritten when what it says changes, so a run that finds nothing new writes nothing. Plan timestamps
 * and the daily-cap window come from the clock passed in (`now`).
 *
 * Testmarket only: accounts on any other platform are held as ACCOUNT_PLATFORM_GATED, and the system request path
 * refuses them as well (jobs.ts, OPEN_PLATFORMS). The Facebook pilot exceptions go through the unattended pilot policy
 * of pil-4a: a create of an assigned vehicle (pil-4d) and, lst-3, the retirement of a published listing whose vehicle
 * is sold or gone (RETIRE_LISTING in the policy's allowed kinds). Without the policy nothing is planned for Facebook.
 *
 * pil-4f: with META_LISTER_PILOT_AUTO_ASSIGN=enabled (and META_LISTER_PILOT_UNATTENDED=enabled) a vehicle with no ACTIVE
 * pilot assignment in its dealership may go to one pilot account that is eligible exactly as an assigned one would be.
 * The planner then assigns it (assigned_by 'listing-planner', never allow_duplicate, audited PILOT_ASSIGNED_AUTO) in the
 * savepoint of that create, so a policy refusal undoes the assignment with the create and the next eligible account by
 * the strategy is tried. The unique index pilot_assignments_one_active decides a race: the loser assigns and creates
 * nothing, and the next run sees the winner. An ACTIVE assignment, by hand or auto, is never moved by the planner.
 */

/** A listing whose wanted update or retirement waits for a job that is in flight or whose outcome is unknown. */
export interface WaitingListing {
  listingId: string;
  jobId: string;
  state: string;
}

export interface PlanRun {
  dealershipId: string;
  /** Vehicles the run looked at (none while paused). */
  vehicles: number;
  /** Plans queued in this run, in the order their operations were requested. */
  queued: string[];
  /** Every create plan that waits for staff approval (PROPOSED) after this run, in vehicle order. */
  proposed: string[];
  /** Every plan that is HELD after this run, whether or not this run changed it, in vehicle order. */
  held: string[];
  /** Vehicles passed over without a create plan, and why. */
  skipped: { vehicleId: string; reason: SkipReason }[];
  /** QUEUED plans closed in this run from their operation's outcome. */
  settled: string[];
  /** Plans closed in this run for another reason: their vehicle was skipped, or their work was superseded or cancelled. */
  closed: string[];
  /** QUEUED jobs this run cancelled. */
  cancelledJobs: string[];
  /** Listings that need an update or retirement but wait for a CLAIMED, SENDING or UNKNOWN job. */
  waiting: WaitingListing[];
  /** Set when the run planned nothing because the dealership or the platform is paused (controls.ts, ops-3). */
  paused?: PauseScope;
}

export interface VehicleOutcome {
  queued: string[];
  proposed: string[];
  held: string[];
  skipped: SkipReason | null;
  closed: string[];
  cancelledJobs: string[];
  waiting: WaitingListing[];
}

type Intent = 'CREATE' | 'UPDATE' | 'RETIRE';

/** What a plan is about: the vehicle's create (no account until queued), or one listing's update or retirement. */
interface PlanTarget {
  intent: Intent;
  accountId: string | null;
  listingId: string | null;
  /** The vehicle version an UPDATE is for; null otherwise. */
  vehicleVersion: number | null;
}

const CREATE_TARGET: PlanTarget = { intent: 'CREATE', accountId: null, listingId: null, vehicleVersion: null };

/**
 * The order the planner walks a dealership's vehicles (alias `v`), which is the order they get posting slots, by the
 * policy's vehicle_order: the newest model year first (#382) or the lowest price first (D92), then the oldest import,
 * then the id.
 */
const VEHICLE_WALK_ORDER: Readonly<Record<VehicleOrder, string>> = {
  NEWEST_YEAR: 'v.year DESC, v.created_at, v.vehicle_id',
  LOWEST_PRICE: 'v.price_cents, v.created_at, v.vehicle_id',
};
export async function vehicleWalkOrder(db: Db, dealershipId: string): Promise<string> {
  const policy = await db.one<{ vehicle_order: VehicleOrder }>('SELECT vehicle_order FROM listing_policies WHERE dealership_id = $1', [dealershipId]);
  return VEHICLE_WALK_ORDER[policy?.vehicle_order ?? DEFAULT_LISTING_POLICY.vehicle_order];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WAITING_STATES = new Set(['PROPOSED', 'HELD']);
/** Job states that may still have, or may have had, an effect nobody has confirmed. */
const LIVE_JOB_STATES = new Set(['QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN']);

const plannerAudit = (tx: Db, system: SystemPrincipal, action: string, target: string, data: unknown) =>
  audit(tx, { tenantId: system.tenantId, actorType: 'system', actorId: system.actorId, action, target, data });

/** Plans listings for one dealership. Idempotent: a second run with nothing changed queues, writes and audits nothing. */
export async function planListings(cloud: Cloud, dealershipId: string, now: Date = new Date()): Promise<PlanRun> {
  const dealership = await cloud.db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  // pil-4d: with META_LISTER_PILOT_UNATTENDED=enabled the planner carries the unattended pilot, counted on its clock.
  const system = await withSystemPilot(cloud, listingPlannerPrincipal(dealership['tenant_id'], dealershipId), () => now);
  const run: PlanRun = { dealershipId, vehicles: 0, queued: [], proposed: [], held: [], skipped: [], settled: [], closed: [], cancelledJobs: [], waiting: [] };

  run.settled = await cloud.db.tx((tx) => settlePlans(tx, system, now));

  // A pause (ops-3) stops planning: no plan is opened, queued, held, closed or cancelled, so nothing piles up to be
  // replayed on resume. Settling above only records outcomes of work already done. After resume the next run decides
  // from the current state, with the daily caps, as if the pause had never been.
  const paused = await activePause(cloud.db, dealership['tenant_id'], dealershipId);
  if (paused) {
    run.paused = paused;
    return run;
  }

  // #382, D92: the walk decides which vehicles get the caps' slots (and so the order the box claims their jobs).
  // approveAllPlans approves in the same order (vehicleWalkOrder).
  const order = await vehicleWalkOrder(cloud.db, dealershipId);
  const vehicles = await cloud.db.query<{ vehicle_id: string }>(`SELECT v.vehicle_id FROM vehicles v WHERE v.dealership_id = $1 ORDER BY ${order}`, [dealershipId]);
  run.vehicles = vehicles.length;
  const settled = await readSettledPass(cloud.db, system, dealershipId, now);
  for (const { vehicle_id: vehicleId } of vehicles) {
    // PGlite runs each query on the event loop: a pass over hundreds of vehicles lets timers and requests in between.
    await yieldToEventLoop();
    // A vehicle whose plan already says what this run would write is not planned again (see readSettledPass). A unique
    // race (a staff request or another run opening the same listing or plan) retries the vehicle once; the second
    // attempt sees the winner's rows.
    const outcome =
      (settled && (await settled.outcome(vehicleId))) ??
      (await retryOnUniqueRace(() => cloud.db.tx((tx) => planVehicle(tx, system, dealership, vehicleId, now))));
    // Work queued or cancelled changes the accounts' counts: the next settled check reads them again.
    if (settled && (outcome.queued.length > 0 || outcome.cancelledJobs.length > 0)) settled.stale();
    run.queued.push(...outcome.queued);
    run.proposed.push(...outcome.proposed);
    run.held.push(...outcome.held);
    if (outcome.skipped) run.skipped.push({ vehicleId, reason: outcome.skipped });
    run.closed.push(...outcome.closed);
    run.cancelledJobs.push(...outcome.cancelledJobs);
    run.waiting.push(...outcome.waiting);
  }
  return run;
}

/**
 * A QUEUED plan follows its operation once that is DONE, FAILED or CANCELLED; a FAILED one records why its last job
 * failed. Jobs and listings are left alone.
 */
async function settlePlans(tx: Db, system: SystemPrincipal, now: Date): Promise<string[]> {
  const finished = await tx.query(
    `SELECT p.plan_id, p.vehicle_id, p.operation_id, o.state AS operation_state,
            (SELECT j.failure_reason FROM jobs j WHERE j.operation_id = p.operation_id ORDER BY j.created_at DESC, j.job_id DESC LIMIT 1) AS failure_reason
     FROM listing_plans p JOIN business_operations o ON o.operation_id = p.operation_id
     WHERE p.dealership_id = $1 AND p.state = 'QUEUED' AND o.state IN ('DONE', 'FAILED', 'CANCELLED')
     ORDER BY p.created_at, p.plan_id
     FOR UPDATE OF p`,
    [system.dealershipId],
  );
  for (const plan of finished) {
    const failureReason: string | null = plan['operation_state'] === 'FAILED' ? (plan['failure_reason'] ?? null) : null;
    await tx.query(
      `UPDATE listing_plans SET state = $2, finished_at = $3, updated_at = $3,
         detail = CASE WHEN $4::text IS NULL THEN detail ELSE detail || jsonb_build_object('failure_reason', $4::text) END
       WHERE plan_id = $1`,
      [plan['plan_id'], plan['operation_state'], now, failureReason],
    );
    await plannerAudit(tx, system, 'PLAN_SETTLED', plan['plan_id'], {
      vehicle_id: plan['vehicle_id'],
      operation_id: plan['operation_id'],
      state: plan['operation_state'],
      ...(failureReason !== null ? { failure_reason: failureReason } : {}),
    });
  }
  return finished.map((p) => p['plan_id']);
}

/** Options of one vehicle's planning step. */
export interface PlanVehicleOptions {
  /** A PROPOSED create plan staff approved: in APPROVE mode it is queued like any create in AUTO mode. */
  approvedPlanId?: string;
}

/**
 * Plans one vehicle in the caller's transaction: its updates and retirements, then its create plan. planListings runs
 * it for every vehicle; approval.ts runs it for the vehicle of an approved plan, so an approval passes every guard a
 * planner run does.
 */
export async function planVehicle(
  tx: Db,
  system: SystemPrincipal,
  dealership: Row,
  vehicleId: string,
  now: Date,
  opts: PlanVehicleOptions = {},
): Promise<VehicleOutcome> {
  const outcome: VehicleOutcome = { queued: [], proposed: [], held: [], skipped: null, closed: [], cancelledJobs: [], waiting: [] };
  const policy = await ensurePolicy(tx, dealership);
  const vehicle = (await tx.one('SELECT * FROM vehicles WHERE vehicle_id = $1', [vehicleId]))!;
  // Create plans still waiting for work: PROPOSED or HELD. QUEUED plans are in flight and only settle from their
  // operation (or close with the job this run cancels).
  const waiting = await tx.query(
    "SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent = 'CREATE' AND state IN ('PROPOSED', 'HELD') ORDER BY created_at, plan_id FOR UPDATE",
    [vehicleId],
  );

  // Lock the dealership's accounts and their computers in the documented order (account, then device, FOR KEY SHARE),
  // so a disable, move or revoke waits for this transaction instead of changing the facts under it. Listings and their
  // QUEUED jobs come after.
  await tx.query('SELECT account_id FROM accounts WHERE dealership_id = $1 ORDER BY account_id FOR KEY SHARE', [system.dealershipId]);
  await tx.query('SELECT device_id FROM devices WHERE device_id IN (SELECT device_id FROM accounts WHERE dealership_id = $1) ORDER BY device_id FOR KEY SHARE', [
    system.dealershipId,
  ]);

  // The vehicle's inventory source, with the state of its latest finished run: a FAILED or PARTIAL last run makes the
  // feed unhealthy even before it is stale by age.
  const inventory = await tx.one(inventorySql('s.vehicle_id = $1'), [vehicleId]);
  const sourceUnhealthy = sourceUnhealthyOf(inventory ?? null, now);
  const createSourceUnhealthy = createSourceUnhealthyOf(inventory ?? null, now);

  // What is wrong with the vehicle's own facts, read once and only when a plan needs it.
  let content: VehicleHoldReason[] | null = null;
  const contentReasons = async (): Promise<VehicleHoldReason[]> => {
    if (content) return content;
    const photos = (await photoCounts(tx, system.dealershipId, policy['leave_out_shared_photos'], vehicleId)).get(vehicleId) ?? NO_PHOTOS;
    const conflict = await tx.one(
      `SELECT 1 AS one FROM inventory_candidates
       WHERE vehicle_id = $1 AND state = 'OPEN' AND issues @> '[{"code": "IDENTITY_CONFLICT"}]'::jsonb LIMIT 1`,
      [vehicleId],
    );
    content = contentReasonsOf(vehicle, inventory ?? null, photos, conflict !== undefined);
    return content;
  };

  await planListingChanges({ tx, system, vehicle, inventory: inventory ?? null, sourceUnhealthy, contentReasons, outcome, now });

  const skip = async (reason: SkipReason, state: 'CANCELLED' | 'SUPERSEDED') => {
    outcome.skipped = reason;
    outcome.closed.push(...(await closePlans(tx, system, waiting, state, reason, now)));
    return outcome;
  };

  if (vehicle['status'] !== 'IN_STOCK') return skip('VEHICLE_NOT_IN_STOCK', 'CANCELLED');
  if (inventory && inventory['inventory_state'] !== 'PRESENT') return skip('INVENTORY_NOT_PRESENT', 'CANCELLED');
  const listed = (await tx.one<{ n: number }>("SELECT count(*)::int AS n FROM listings WHERE vehicle_id = $1 AND status <> 'RETIRED'", [vehicleId]))!.n;
  const need = policy['listings_per_vehicle'] - listed;
  // The plan that is waiting for an account. Only one can exist (listing_plans_one_open counts it as the account '').
  let unassigned: Row | null = waiting.find((p) => p['account_id'] === null) ?? null;
  if (need <= 0) {
    // #454: a listing whose create may be on Facebook (never released above) holds the car and says which case it is,
    // unless a QUEUED create plan of the car already stands for that work.
    const unresolved = await unresolvedPublication(tx, system, vehicleId);
    if (unresolved) {
      outcome.held.push(await holdPlan(tx, system, vehicle, unassigned, CREATE_TARGET, [unresolved.reason], { listing_id: unresolved.listingId, job_id: unresolved.jobId }, now));
      return outcome;
    }
    return skip('ALREADY_LISTED', 'SUPERSEDED');
  }

  // Staff rejected this create and the vehicle has not changed since: it stays as it is, in either approval mode.
  if (
    unassigned &&
    unassigned['state'] === 'HELD' &&
    (unassigned['hold_reasons'] as string[]).includes(REJECTED_BY_STAFF) &&
    unassigned['detail']?.['rejected_vehicle_version'] === vehicle['version']
  ) {
    outcome.held.push(unassigned['plan_id']);
    return outcome;
  }

  if (heldAsNotUsed(policy['vehicle_condition'], vehicle['condition'])) {
    outcome.held.push(await holdPlan(tx, system, vehicle, unassigned, CREATE_TARGET, [NOT_A_USED_CAR], {}, now));
    return outcome;
  }

  const vehicleReasons: string[] = [...(await contentReasons()), ...(createSourceUnhealthy === true ? ['SOURCE_STALE'] : [])];
  if (vehicleReasons.length > 0) {
    outcome.held.push(await holdPlan(tx, system, vehicle, unassigned, CREATE_TARGET, vehicleReasons, {}, now));
    return outcome;
  }

  // Never went up twice at this version (stopped by the box before sending, or not found afterwards): something about the car (its Store text, say) needs a
  // person; trying again every day would only fail again. Planned again once the vehicle changes.
  const stopped = await stoppedCreates(tx, system, vehicle);
  if (stopped.length >= 2) {
    outcome.held.push(await holdPlan(tx, system, vehicle, unassigned, CREATE_TARGET, [CREATE_NOT_SENT_TWICE], { vehicle_version: vehicle['version'], stopped_job_ids: stopped }, now));
    return outcome;
  }

  const strategy: AssignmentStrategy = policy['assignment_strategy'];
  const facts = await accountFacts(tx, policy, vehicleId, now, system);
  const chosen = chooseAccounts(
    facts.map((f) => f.candidate),
    { strategy, need, cursor: policy['round_robin_cursor'], pinnedAccountId: policy['pinned_account_id'] },
  );

  // APPROVE mode: a create that could go now waits for staff, unless this is the plan they approved. One with no
  // eligible account is held below as usual, so staff only see what could actually be queued.
  const approved = unassigned !== null && unassigned['state'] === 'PROPOSED' && unassigned['plan_id'] === opts.approvedPlanId;
  if (policy['approval_mode'] === 'APPROVE' && chosen.length > 0 && !approved) {
    outcome.proposed.push(await proposePlan(tx, system, vehicle, unassigned, now));
    return outcome;
  }

  // A Facebook pilot account's create goes through its unattended policy (pil-4d). A refusal of the policy (its daily
  // ramp, active hours, a stop) undoes only that create and holds the plan, so the run goes on with the next vehicle.
  // pil-4f: an account that would get the vehicle by auto-assignment is assigned in the same savepoint. When the policy
  // refuses it, the strategy picks again from the accounts not tried yet; at most one auto-assignment per vehicle.
  const queued: string[] = [];
  const refused = new Map<string, AccountProblem>();
  const tried = new Set<string>();
  let autoAssigned = false;
  let turn = chosen;
  while (turn.length > 0) {
    let autoRefused = false;
    for (const accountId of turn) {
      tried.add(accountId);
      const fact = facts.find((f) => f.candidate.accountId === accountId);
      const auto = fact?.auto === true;
      if (auto && autoAssigned) continue; // one account per vehicle; the facts read after queuing explain it
      // A refusal the policy would give anyway is read first, without building the create behind a savepoint (and
      // rolling back its rows on every pass: fix-cloud-freeze-planner-bloat).
      const before = fact?.pilot === true ? await pilotRefusalBeforeWork(tx, system, accountId, 'CREATE_LISTING') : null;
      if (before !== null) {
        refused.set(accountId, pilotHold(before));
        if (auto) autoRefused = true;
        continue;
      }
      const create = auto
        ? async () => {
            await autoAssign(tx, system, accountId, vehicleId, strategy);
            return systemRequestListingCreate(tx, system, { accountId, vehicleId });
          }
        : () => systemRequestListingCreate(tx, system, { accountId, vehicleId });
      const attempt = fact?.pilot === true ? await tryPilotWork(tx, create) : { done: await create() };
      if (!('done' in attempt)) {
        refused.set(accountId, pilotHold(attempt.refused));
        if (auto) autoRefused = true;
        continue;
      }
      if (auto) autoAssigned = true;
      const request = attempt.done;
      queued.push(accountId);
      const planId = await queuePlan(
        tx,
        system,
        vehicle,
        unassigned,
        { intent: 'CREATE', accountId, listingId: request.listing['listing_id'] },
        request,
        { strategy, job_id: request.job['job_id'] },
        now,
      );
      unassigned = null; // converted: a plan still short of accounts is a new one
      outcome.queued.push(planId);
    }
    // Only a refused auto candidate passes the vehicle on: everything else decides exactly as before pil-4f.
    turn =
      autoRefused && !autoAssigned && queued.length < need
        ? chooseAccounts(
            facts.map((f) => (tried.has(f.candidate.accountId) ? { ...f.candidate, eligible: false } : f.candidate)),
            { strategy, need: need - queued.length, cursor: policy['round_robin_cursor'], pinnedAccountId: policy['pinned_account_id'] },
          )
        : [];
  }
  if (strategy === 'ROUND_ROBIN' && queued.length > 0) {
    // The turn order is bookkeeping, not a policy change: updated_at stays the time staff last changed the policy.
    await tx.query('UPDATE listing_policies SET round_robin_cursor = $2 WHERE dealership_id = $1', [system.dealershipId, queued[queued.length - 1]]);
  }

  if (queued.length < need) {
    // Explain the shortfall with the facts as they are now, after this run's queuing, so the next run reads the same
    // explanation and leaves the plan alone. A pilot account its policy refused shows that refusal.
    const after = queued.length > 0 ? await accountFacts(tx, policy, vehicleId, now, system) : facts;
    const { reasons, detail } = shortfall(after, refused);
    outcome.held.push(await holdPlan(tx, system, vehicle, unassigned, CREATE_TARGET, reasons, detail, now));
  }
  return outcome;
}

/** Lets timers, requests and the heartbeat run between vehicles (fix-cloud-freeze-planner-bloat). */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * The vehicles' inventory rows (their source and the state of its latest finished run, and of a running one), for the
 * vehicles the condition picks. Shared by the per-vehicle read and the settled pass so both judge the same facts.
 */
const inventorySql = (where: string): string =>
  `SELECT s.vehicle_id, s.state AS inventory_state, src.source_id, src.last_success_at, src.last_error_code, src.refresh_interval_minutes, src.sync_rules,
          (SELECT r.state FROM inventory_sync_runs r
           WHERE r.source_id = src.source_id AND r.state IN ('SUCCEEDED', 'PARTIAL', 'FAILED')
           ORDER BY r.finished_at DESC NULLS LAST, r.started_at DESC, r.run_id DESC LIMIT 1) AS last_run_state,
          (SELECT r.heartbeat_at FROM inventory_sync_runs r
           WHERE r.source_id = src.source_id AND r.state = 'RUNNING'
           ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1) AS running_heartbeat_at,
          ${WEBSITE_COLORS_SQL} AS website_colors,
          s.source_key, s.last_seen_at,
          (SELECT o.normalized->'availability'->>'value' FROM inventory_observations o
           WHERE o.run_id = s.last_seen_run_id AND o.source_key = s.source_key) AS last_seen_availability
   FROM inventory_vehicle_state s JOIN inventory_sources src ON src.source_id = s.source_id
   WHERE ${where}`;

/** The source is stale, or its last finished run FAILED or was PARTIAL. Null for a vehicle without a source. */
function sourceUnhealthyOf(inventory: Row | null, now: Date): boolean | null {
  return inventory ? isSourceStale(inventory, now) || (inventory['last_run_state'] !== null && inventory['last_run_state'] !== 'SUCCEEDED') : null;
}

/**
 * Creates only: during a source's first import (no finished run yet, and a run RUNNING with a fresh heartbeat) the
 * vehicles the run has already committed may be planned, so a dealership does not wait hours of photo downloads for its
 * first listing. Each vehicle still has to pass every check of its own. A retirement keeps the stricter rule: a car is
 * only taken down on a source whose last run succeeded.
 * #444: likewise a car whose own page a run read within the freshness window, not shown sold (isRecordFreshForCreate),
 * though that run was cut short (live 2026-12-11: a bot challenge at page 603 of ~675 held all 590 cars it had read).
 */
function createSourceUnhealthyOf(inventory: Row | null, now: Date): boolean | null {
  const unhealthy = sourceUnhealthyOf(inventory, now);
  if (unhealthy !== true || !inventory) return unhealthy;
  if (isFirstImportRunning(inventory, inventory['last_run_state'], inventory['running_heartbeat_at'], now)) return false;
  return !isRecordFreshForCreate(inventory, now);
}

/** Problems with the vehicle's own facts that hold its create and not an update of a listing that is up. */
const CREATE_ONLY_REASONS: ReadonlySet<VehicleHoldReason> = new Set(['ONLY_STOCK_PHOTOS', 'ONLY_SHARED_PHOTOS', 'COLOR_MISSING', 'COLOR_NOT_KNOWN']);

/** What is wrong with the vehicle's own facts. */
function contentReasonsOf(vehicle: Row, inventory: Row | null, photos: PhotoCounts, openIdentityConflict: boolean): VehicleHoldReason[] {
  return vehicleHoldReasons({
    vin: vehicle['vin'],
    year: vehicle['year'],
    make: vehicle['make'],
    model: vehicle['model'],
    priceCents: vehicle['price_cents'],
    mileage: vehicle['mileage'] ?? null,
    // A new vehicle the website lists without a mileage: held unless its source's rule says to list it.
    listWithoutMileage: mayListWithoutMileage(vehicle, inventory?.['sync_rules']),
    activePhotos: photos.active,
    stockPhotos: photos.stock,
    sharedPhotos: photos.shared,
    colorMissing: inventory?.['website_colors']?.missing === true,
    exteriorColor: inventory?.['website_colors']?.exterior ?? null,
    interiorColor: inventory?.['website_colors']?.interior ?? null,
    openIdentityConflict,
    sourceStale: null,
  });
}

/** The hold of a create short of accounts: NO_ELIGIBLE_ACCOUNT and every account's problems (a policy refusal shown). */
function shortfall(facts: AccountFactsRow[], refused: Map<string, AccountProblem>): { reasons: string[]; detail: Record<string, unknown> } {
  const accounts: Record<string, AccountProblem[]> = {};
  const seen = new Set<AccountProblem>();
  for (const f of facts) {
    const problem = refused.get(f.candidate.accountId);
    const problems = problem ? ACCOUNT_PROBLEMS.filter((p) => p === problem || f.problems.includes(p)) : f.problems;
    accounts[f.candidate.accountId] = problems;
    for (const p of problems) seen.add(p);
  }
  return { reasons: [NO_ELIGIBLE_ACCOUNT, ...ACCOUNT_PROBLEMS.filter((p) => seen.has(p))], detail: { accounts } };
}

/** The plan is already HELD with exactly these reasons and detail (and, for an update, this vehicle version). */
function holdUnchanged(plan: Row, target: PlanTarget, reasons: string[], detail: Record<string, unknown>): boolean {
  return (
    plan['state'] === 'HELD' &&
    canonicalJson(plan['hold_reasons']) === canonicalJson(reasons) &&
    canonicalJson(plan['detail']) === canonicalJson(detail) &&
    (target.intent === 'CREATE' || (plan['vehicle_version'] ?? null) === target.vehicleVersion)
  );
}

/** The settled check of one pass: see readSettledPass. */
interface SettledPass {
  /** The vehicle's outcome when its plan already says what planVehicle would write; null when it must be planned. */
  outcome(vehicleId: string): Promise<VehicleOutcome | null>;
  /** Work was queued or cancelled: the account counts and the policy's turn are read again before the next check. */
  stale(): void;
}

/**
 * fix-cloud-freeze-planner-bloat: most passes find nothing new. On the live pilot (624 vehicles, one Facebook account at
 * its daily limit) each pass planned every vehicle in its own transaction, about a dozen locking reads each, and held
 * PGlite's event loop for seconds. This reads, once per pass and set-based, what planVehicle would read for a vehicle
 * with no open listing, and recognises the vehicles whose outcome is already written:
 *  - skipped (not in stock, not present in its source, already listed) with no waiting create plan to close;
 *  - one waiting create plan, HELD and unassigned, whose hold is exactly what planVehicle would hold it with: rejected
 *    by staff at this version, the vehicle's content or source, stopped twice, or no eligible account where every
 *    account the strategy picks is a pilot account its unattended policy refuses (pilotRefusalBeforeWork).
 * Anything else (an open listing, an update or retirement plan, a plan to open, change, propose or queue, an account
 * that might take the create) goes through planVehicle as before. The check never writes. It reads without the
 * policy's lock, so a change committed during the pass is planned by the next pass; planVehicle, which writes, keeps
 * every lock. Null when the dealership has no policy yet (planVehicle opens it).
 */
async function readSettledPass(db: Db, system: SystemPrincipal, dealershipId: string, now: Date): Promise<SettledPass | null> {
  const readPolicy = () => db.one('SELECT * FROM listing_policies WHERE dealership_id = $1', [dealershipId]);
  let policy = await readPolicy();
  if (!policy) return null;
  const vehicles = await db.query(
    `SELECT v.*,
            EXISTS (SELECT 1 FROM inventory_candidates c
                    WHERE c.vehicle_id = v.vehicle_id AND c.state = 'OPEN' AND c.issues @> '[{"code": "IDENTITY_CONFLICT"}]'::jsonb) AS settled_identity_conflict,
            (EXISTS (SELECT 1 FROM listings l WHERE l.vehicle_id = v.vehicle_id AND l.status <> 'RETIRED')
             OR EXISTS (SELECT 1 FROM listing_plans p WHERE p.vehicle_id = v.vehicle_id AND p.intent IN ('UPDATE', 'RETIRE')
                          AND p.state IN ('PROPOSED', 'HELD', 'QUEUED'))) AS settled_has_listing_work
     FROM vehicles v WHERE v.dealership_id = $1`,
    [dealershipId],
  );
  const byId = new Map(vehicles.map((v) => [v['vehicle_id'] as string, v]));
  const photos = await photoCounts(db, dealershipId, policy['leave_out_shared_photos']);
  const inventory = new Map(
    (await db.query(inventorySql('s.vehicle_id IN (SELECT vehicle_id FROM vehicles WHERE dealership_id = $1)'), [dealershipId])).map((r) => [r['vehicle_id'] as string, r]),
  );
  const waiting = new Map<string, Row[]>();
  for (const plan of await db.query(
    "SELECT * FROM listing_plans WHERE dealership_id = $1 AND intent = 'CREATE' AND state IN ('PROPOSED', 'HELD') ORDER BY created_at, plan_id",
    [dealershipId],
  )) {
    const list = waiting.get(plan['vehicle_id']) ?? [];
    list.push(plan);
    waiting.set(plan['vehicle_id'], list);
  }
  // stoppedCreates for every vehicle of the dealership at its current version.
  const stopped = new Map<string, string[]>();
  for (const row of await db.query(
    `SELECT v.vehicle_id, j.job_id FROM jobs j
     JOIN listings l ON j.target_key = 'listing:' || l.listing_id
     JOIN vehicles v ON v.vehicle_id = l.vehicle_id
     WHERE v.dealership_id = $2 AND j.tenant_id = $1 AND j.kind = 'CREATE_LISTING' AND ${NEVER_WENT_UP_SQL}
       AND (j.payload->'listing'->>'vehicle_version')::int = v.version
       AND EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = j.account_id AND a.platform = $3)
     ORDER BY j.created_at, j.job_id`,
    [system.tenantId, dealershipId, PILOT_PLATFORM],
  )) {
    const list = stopped.get(row['vehicle_id']) ?? [];
    list.push(row['job_id']);
    stopped.set(row['vehicle_id'], list);
  }
  // The account facts are read for the vehicles that may need them, again after work was queued or cancelled.
  const candidates = vehicles.filter((v) => !v['settled_has_listing_work']).map((v) => v['vehicle_id'] as string);
  let facts: Map<string, AccountFactsRow[]> | null = null;
  const checked = new Set<string>();
  const factsOf = async (vehicleId: string): Promise<AccountFactsRow[]> => {
    if (!facts) {
      policy = (await readPolicy()) ?? policy;
      facts = await accountFactsOf(db, policy!, candidates.filter((id) => id === vehicleId || !checked.has(id)), now, system);
    }
    return facts.get(vehicleId) ?? [];
  };

  const settled = (held: string[], skipped: SkipReason | null): VehicleOutcome => ({ queued: [], proposed: [], held, skipped, closed: [], cancelledJobs: [], waiting: [] });

  return {
    stale() {
      facts = null;
    },
    async outcome(vehicleId) {
      const vehicle = byId.get(vehicleId);
      if (!vehicle || vehicle['settled_has_listing_work']) return null;
      checked.add(vehicleId);
      const plans = waiting.get(vehicleId) ?? [];
      const source = inventory.get(vehicleId) ?? null;
      const need: number = policy!['listings_per_vehicle'];
      if (vehicle['status'] !== 'IN_STOCK') return plans.length === 0 ? settled([], 'VEHICLE_NOT_IN_STOCK') : null;
      if (source && source['inventory_state'] !== 'PRESENT') return plans.length === 0 ? settled([], 'INVENTORY_NOT_PRESENT') : null;
      if (need <= 0) return plans.length === 0 ? settled([], 'ALREADY_LISTED') : null;
      const plan = plans.length === 1 && plans[0]!['state'] === 'HELD' && plans[0]!['account_id'] === null ? plans[0]! : null;
      if (!plan) return null;
      const planId: string = plan['plan_id'];
      const hold = (reasons: string[], detail: Record<string, unknown>) => (holdUnchanged(plan, CREATE_TARGET, reasons, detail) ? settled([planId], null) : null);

      if ((plan['hold_reasons'] as string[]).includes(REJECTED_BY_STAFF) && plan['detail']?.['rejected_vehicle_version'] === vehicle['version']) {
        return settled([planId], null);
      }
      if (heldAsNotUsed(policy!['vehicle_condition'], vehicle['condition'])) return hold([NOT_A_USED_CAR], {});
      const content = contentReasonsOf(
        vehicle,
        source,
        photos.get(vehicleId) ?? NO_PHOTOS,
        vehicle['settled_identity_conflict'] === true,
      );
      const vehicleReasons: string[] = [...content, ...(createSourceUnhealthyOf(source, now) === true ? ['SOURCE_STALE'] : [])];
      if (vehicleReasons.length > 0) return hold(vehicleReasons, {});
      const stoppedJobs = stopped.get(vehicleId) ?? [];
      if (stoppedJobs.length >= 2) return hold([CREATE_NOT_SENT_TWICE], { vehicle_version: vehicle['version'], stopped_job_ids: stoppedJobs });

      // planVehicle's account loop, without its writes: every account the strategy picks must be refused by its policy.
      const accountFacts = await factsOf(vehicleId);
      const strategy: AssignmentStrategy = policy!['assignment_strategy'];
      const choose = (candidates: Candidate[]) =>
        chooseAccounts(candidates, { strategy, need, cursor: policy!['round_robin_cursor'], pinnedAccountId: policy!['pinned_account_id'] });
      let turn = choose(accountFacts.map((f) => f.candidate));
      if (policy!['approval_mode'] === 'APPROVE' && turn.length > 0) return null;
      const refused = new Map<string, AccountProblem>();
      const tried = new Set<string>();
      while (turn.length > 0) {
        let autoRefused = false;
        for (const accountId of turn) {
          tried.add(accountId);
          const fact = accountFacts.find((f) => f.candidate.accountId === accountId);
          if (fact?.pilot !== true) return null; // this account would take the create
          const refusal = await pilotRefusalBeforeWork(db, system, accountId, 'CREATE_LISTING');
          if (refusal === null) return null; // its policy might let the create through
          refused.set(accountId, pilotHold(refusal));
          if (fact.auto) autoRefused = true;
        }
        turn = autoRefused ? choose(accountFacts.map((f) => (tried.has(f.candidate.accountId) ? { ...f.candidate, eligible: false } : f.candidate))) : [];
      }
      const { reasons, detail } = shortfall(accountFacts, refused);
      return hold(reasons, detail);
    },
  };
}

/**
 * SQL condition on a CREATE_LISTING jobs row `j`: its listing never went up, so the listing may be released and the car
 * tried again under the account's limits and the two-per-version brake. #454: either it never reached Publish (the one
 * shared test, pilot-policy.ts JOB_NEVER_REACHED_PUBLISH_SQL: any not-sent stop before MAYBE_SENT, the lease reaper of a
 * CLAIMED job), or the looks after it did not find it (NOT_PRESENT_AFTER_RECONCILE, D94, unknown-settle.ts).
 */
const NEVER_WENT_UP_SQL = `(${JOB_NEVER_REACHED_PUBLISH_SQL} OR (j.state = 'FAILED' AND j.failure_reason = 'NOT_PRESENT_AFTER_RECONCILE'))`;
/** A ticket cancelled while QUEUED (planner or staff): it was never handed out for the attempt it would have been. */
const CANCELLED_UNSENT_SQL = `(j.state = 'CANCELLED' AND NOT EXISTS (SELECT 1 FROM job_events e WHERE e.job_id = j.job_id AND e.event_type IN ('MAYBE_SENT', 'ACTION_CONFIRMED', 'ACTION_NOT_CONFIRMED')))`;

/**
 * The CREATE_LISTING jobs of this vehicle's listings on Facebook accounts (the pilot platform, the only ones released)
 * that never went up at the vehicle's current version, oldest first.
 */
async function stoppedCreates(tx: Db, system: SystemPrincipal, vehicle: Row): Promise<string[]> {
  const rows = await tx.query(
    `SELECT j.job_id FROM jobs j
     WHERE j.tenant_id = $1 AND j.kind = 'CREATE_LISTING' AND ${NEVER_WENT_UP_SQL}
       AND j.target_key IN (SELECT 'listing:' || l.listing_id FROM listings l WHERE l.vehicle_id = $2)
       AND (j.payload->'listing'->>'vehicle_version')::int = $3
       AND EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = j.account_id AND a.platform = $4)
     ORDER BY j.created_at, j.job_id`,
    [system.tenantId, vehicle['vehicle_id'], vehicle['version'], PILOT_PLATFORM],
  );
  return rows.map((r) => r['job_id'] as string);
}

/**
 * #454: the first of this vehicle's open Facebook listings (no external id yet) whose create may have reached Publish,
 * and which of the two unresolved cases it is: UNKNOWN (CREATE_OUTCOME_UNKNOWN), or PENDING_CREATE with nothing in
 * flight and a FAILED create ticket that did not provably stop before Publish (CREATE_STOPPED_DURING_PUBLISH). Null when
 * there is none, or when a QUEUED create plan of the vehicle already stands for it (the planner's own UNKNOWN create).
 */
async function unresolvedPublication(tx: Db, system: SystemPrincipal, vehicleId: string): Promise<{ reason: string; listingId: string; jobId: string } | null> {
  const row = await tx.one(
    `SELECT l.listing_id, l.status, c.job_id,
            EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id = $1 AND j.target_key = 'listing:' || l.listing_id AND j.state IN ('QUEUED', 'CLAIMED', 'SENDING', 'UNKNOWN')) AS in_flight,
            EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id = $1 AND j.target_key = 'listing:' || l.listing_id AND j.kind = 'CREATE_LISTING'
                      AND j.state = 'FAILED' AND NOT ${NEVER_WENT_UP_SQL}) AS stopped_during_publish
     FROM listings l
     JOIN accounts a ON a.account_id = l.account_id AND a.platform = $3
     CROSS JOIN LATERAL (SELECT j.job_id FROM jobs j WHERE j.tenant_id = $1 AND j.target_key = 'listing:' || l.listing_id AND j.kind = 'CREATE_LISTING'
                         ORDER BY j.created_at DESC, j.job_id DESC LIMIT 1) c
     WHERE l.vehicle_id = $2 AND l.status IN ('PENDING_CREATE', 'UNKNOWN') AND l.external_listing_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM listing_plans p WHERE p.vehicle_id = l.vehicle_id AND p.intent = 'CREATE' AND p.state = 'QUEUED')
     ORDER BY l.created_at, l.listing_id`,
    [system.tenantId, vehicleId, PILOT_PLATFORM],
  );
  if (!row) return null;
  const at = { listingId: row['listing_id'] as string, jobId: row['job_id'] as string };
  if (row['status'] === 'UNKNOWN') return { reason: CREATE_OUTCOME_UNKNOWN, ...at };
  return row['in_flight'] !== true && row['stopped_during_publish'] === true ? { reason: CREATE_STOPPED_DURING_PUBLISH, ...at } : null;
}

interface ListingPass {
  tx: Db;
  system: SystemPrincipal;
  vehicle: Row;
  inventory: Row | null;
  sourceUnhealthy: boolean | null;
  contentReasons: () => Promise<VehicleHoldReason[]>;
  outcome: VehicleOutcome;
  now: Date;
}

/** The update and retire plans of the vehicle's open listings. Runs before the create plan, in the same transaction. */
async function planListingChanges(pass: ListingPass): Promise<void> {
  const { tx, system, vehicle, outcome, now } = pass;
  const listings = await tx.query("SELECT * FROM listings WHERE vehicle_id = $1 AND status <> 'RETIRED' ORDER BY created_at, listing_id FOR UPDATE", [
    vehicle['vehicle_id'],
  ]);
  const plans = await tx.query(
    "SELECT * FROM listing_plans WHERE vehicle_id = $1 AND intent IN ('UPDATE', 'RETIRE') AND state IN ('PROPOSED', 'HELD', 'QUEUED') ORDER BY created_at, plan_id FOR UPDATE",
    [vehicle['vehicle_id']],
  );

  // A waiting plan whose listing closed has nothing left to do.
  const open = new Set(listings.map((l) => l['listing_id']));
  const orphans = plans.filter((p) => WAITING_STATES.has(p['state']) && !open.has(p['listing_id']));
  outcome.closed.push(...(await closePlans(tx, system, orphans, 'SUPERSEDED', 'LISTING_RETIRED', now)));
  const live = plans.filter((p) => !orphans.includes(p));

  for (const listing of listings) await planListing(pass, listing, live);
}

interface Blocker {
  job: Row;
  /** The outcome is unknown (an UNKNOWN job or an IN_DOUBT operation), not just in flight. */
  reconciling: boolean;
}

/** The job a listing waits for before anything new may be requested for it, if any. */
function blockerOf(jobs: Row[], operations: Row[]): Blocker | null {
  const unknown = jobs.find((j) => j['state'] === 'UNKNOWN');
  if (unknown) return { job: unknown, reconciling: true };
  for (const operation of operations.filter((o) => o['state'] === 'IN_DOUBT')) {
    const latest = jobs.filter((j) => j['operation_id'] === operation['operation_id']).at(-1);
    if (latest) return { job: latest, reconciling: true };
  }
  const inFlight = jobs.find((j) => j['state'] === 'SENDING') ?? jobs.find((j) => j['state'] === 'CLAIMED');
  return inFlight ? { job: inFlight, reconciling: false } : null;
}

type Want = { intent: 'UPDATE' } | { intent: 'RETIRE'; because: string } | { intent: 'CANCEL_CREATE'; because: string };

/**
 * fix-unattended-store-description-sha: closes a Facebook account's PENDING_CREATE listing whose create the box stopped
 * before sending (see the planner's description), so the vehicle's create may try again on a new listing when the
 * account's limits allow. The Store-UI operator's stops are often fixed by a release or by the Store itself (the live
 * STORE_DESCRIPTION_SHA_MISSING, a slow Fill); a testmarket precondition is not, and keeps its tested behaviour. The
 * code is not required: the cloud before this fix stored a null result. A create that three looks did not find is closed
 * the same way (D94). Anything less certain (in flight, unknown, after MAYBE_SENT, another failure) leaves it as it is.
 */
async function releaseStoppedCreate(pass: ListingPass, listing: Row, jobs: Row[], operations: Row[]): Promise<void> {
  const { tx, system, vehicle } = pass;
  const listingId: string = listing['listing_id'];
  if (listing['external_listing_id'] !== null && listing['external_listing_id'] !== undefined) return;
  if (blockerOf(jobs, operations) || jobs.some((j) => LIVE_JOB_STATES.has(j['state']))) return;
  const operation = operations.find((o) => o['operation_key'] === `create_listing:${listingId}`);
  if (operation?.['state'] !== 'FAILED') return;
  const last = jobs.filter((j) => j['kind'] === 'CREATE_LISTING').at(-1);
  if (!last || last['operation_id'] !== operation['operation_id']) return;
  if (!(await tx.one(`SELECT 1 AS one FROM jobs j WHERE j.job_id = $1 AND ${NEVER_WENT_UP_SQL}`, [last['job_id']]))) return;
  // #454: every create ticket of the listing, not only the last: one that may have reached Publish keeps it.
  const doubtful = await tx.one(
    `SELECT 1 AS one FROM jobs j WHERE j.tenant_id = $1 AND j.target_key = $2 AND j.kind = 'CREATE_LISTING' AND NOT (${NEVER_WENT_UP_SQL} OR ${CANCELLED_UNSENT_SQL}) LIMIT 1`,
    [system.tenantId, `listing:${listingId}`],
  );
  if (doubtful) return;
  const closed = await tx.query(
    `UPDATE listings SET status = 'RETIRED', updated_at = now()
     WHERE listing_id = $1 AND status = 'PENDING_CREATE' AND external_listing_id IS NULL
       AND EXISTS (SELECT 1 FROM accounts a WHERE a.account_id = listings.account_id AND a.platform = $2)
     RETURNING listing_id`,
    [listingId, PILOT_PLATFORM],
  );
  if (closed.length === 0) return;
  await plannerAudit(tx, system, 'LISTING_CLOSED', listingId, {
    vehicle_id: vehicle['vehicle_id'],
    because: 'CREATE_NOT_SENT',
    job_id: last['job_id'],
    ...(typeof last['result']?.['code'] === 'string' ? { code: last['result']['code'] } : {}),
  });
}

async function planListing(pass: ListingPass, listing: Row, plans: Row[]): Promise<void> {
  const { tx, system, vehicle, outcome, now } = pass;
  const listingId: string = listing['listing_id'];
  const accountId: string = listing['account_id'];
  const status: string = listing['status'];
  const version: number = vehicle['version'];
  const targetKey = `listing:${listingId}`;

  // Lock the listing's QUEUED jobs before reading them: a claim skips locked jobs, so none of them can start while
  // this transaction decides whether to cancel it.
  await tx.query("SELECT job_id FROM jobs WHERE tenant_id = $1 AND target_key = $2 AND state = 'QUEUED' ORDER BY job_id FOR UPDATE", [
    system.tenantId,
    targetKey,
  ]);
  const jobs = await tx.query('SELECT * FROM jobs WHERE tenant_id = $1 AND target_key = $2 ORDER BY created_at, job_id', [system.tenantId, targetKey]);
  const operations = await tx.query('SELECT * FROM business_operations WHERE tenant_id = $1 AND target_key = $2 ORDER BY created_at, operation_id', [
    system.tenantId,
    targetKey,
  ]);

  // inv-in-transit-status: a car the website shows on its way from the factory is not for sale here yet. A create that
  // never went out is cancelled; a listing that is already LIVE (or UNKNOWN) is left alone, neither retired nor updated,
  // and the vehicles page flags it for staff. Gone from the feed still retires it.
  const inTransit = vehicle['status'] === 'IN_TRANSIT';
  const retireBecause =
    pass.inventory?.['inventory_state'] === 'GONE' ? 'VEHICLE_GONE' : vehicle['status'] !== 'IN_STOCK' && !inTransit ? 'VEHICLE_SOLD' : null;
  let want: Want | null = null;
  if (retireBecause) {
    if (status === 'LIVE' || status === 'UNKNOWN') want = { intent: 'RETIRE', because: retireBecause };
    else if (status === 'PENDING_CREATE') want = { intent: 'CANCEL_CREATE', because: retireBecause };
  } else if (inTransit) {
    if (status === 'PENDING_CREATE') want = { intent: 'CANCEL_CREATE', because: 'VEHICLE_IN_TRANSIT' };
  } else if (status === 'LIVE') {
    if ((listing['verified_vehicle_version'] ?? 0) < version) want = { intent: 'UPDATE' };
  } else if (status === 'UNKNOWN') {
    // The create's outcome is unknown; if it went out, it carried the version its payload names.
    const create = jobs.filter((j) => j['kind'] === 'CREATE_LISTING').at(-1);
    if (create && (create['payload']?.listing?.vehicle_version ?? 0) < version) want = { intent: 'UPDATE' };
  }

  const waitingPlan = (intent: Intent) => plans.find((p) => p['intent'] === intent && p['listing_id'] === listingId && WAITING_STATES.has(p['state'])) ?? null;
  // listing_plans_one_open allows one open plan per vehicle, intent and account.
  const queuedPlan = (intent: Intent) => plans.find((p) => p['intent'] === intent && p['account_id'] === accountId && p['state'] === 'QUEUED') ?? null;
  const close = async (closing: Row[], state: 'CANCELLED' | 'SUPERSEDED', because: string) => {
    outcome.closed.push(...(await closePlans(tx, system, closing, state, because, now)));
    // Forget the closed ones. A create plan closed here was never in this list (it holds updates and retirements only).
    for (const p of closing) {
      const at = plans.indexOf(p);
      if (at >= 0) plans.splice(at, 1);
    }
  };
  const cancelJobs = async (kind: string, reason: string, which: (job: Row) => boolean, planState: 'CANCELLED' | 'SUPERSEDED', planBecause: string) => {
    for (const job of jobs.filter((j) => j['kind'] === kind && j['state'] === 'QUEUED' && which(j))) {
      if (!(await cancelQueuedJob(tx, system, job, listingId, reason))) continue;
      job['state'] = 'CANCELLED';
      outcome.cancelledJobs.push(job['job_id']);
      const following = await tx.query("SELECT * FROM listing_plans WHERE operation_id = $1 AND state = 'QUEUED' ORDER BY created_at, plan_id FOR UPDATE", [
        job['operation_id'],
      ]);
      await close(
        following.map((p) => plans.find((q) => q['plan_id'] === p['plan_id']) ?? p),
        planState,
        planBecause,
      );
    }
  };

  // Waiting plans for work this listing no longer needs.
  const staleUpdate = want?.intent === 'UPDATE' ? null : waitingPlan('UPDATE');
  if (staleUpdate) await close([staleUpdate], 'SUPERSEDED', retireBecause || status === 'RETIRING' ? 'LISTING_RETIRING' : inTransit ? 'VEHICLE_IN_TRANSIT' : 'LISTING_UP_TO_DATE');
  const staleRetire = want?.intent === 'RETIRE' ? null : waitingPlan('RETIRE');
  if (staleRetire) {
    if (status === 'RETIRING') await close([staleRetire], 'SUPERSEDED', 'LISTING_RETIRING');
    else await close([staleRetire], 'CANCELLED', 'RETIRE_NOT_NEEDED');
  }
  if (!want) {
    if (status === 'PENDING_CREATE') await releaseStoppedCreate(pass, listing, jobs, operations);
    return;
  }

  const blocker = blockerOf(jobs, operations);
  if (blocker) {
    // In flight or unknown: wait. Nothing is cancelled, duplicated or requested for this listing.
    outcome.waiting.push({ listingId, jobId: blocker.job['job_id'], state: blocker.job['state'] });
    if (want.intent !== 'CANCEL_CREATE') {
      const pending = waitingPlan(want.intent);
      if (blocker.reconciling && !queuedPlan(want.intent)) {
        const target = listingTarget(want.intent, accountId, listingId, version);
        outcome.held.push(await holdPlan(tx, system, vehicle, pending, target, [WAITING_RECONCILIATION], { waiting_for_job_id: blocker.job['job_id'] }, now));
      } else if (pending?.['state'] === 'HELD') {
        outcome.held.push(pending['plan_id']);
      }
    }
    return;
  }
  if (status === 'UNKNOWN') return; // nothing can be asked of a listing whose create is unknown and not being resolved

  if (want.intent === 'CANCEL_CREATE') {
    // The car is gone, sold or back in transit before its listing went out: the never-sent create is cancelled, and the listing closes
    // once none of its work can still have an effect. Safe while the feed is unhealthy: it sends nothing.
    await cancelJobs('CREATE_LISTING', want.because, () => true, 'CANCELLED', want.because);
    if (!jobs.some((j) => LIVE_JOB_STATES.has(j['state']))) {
      await tx.query("UPDATE listings SET status = 'RETIRED', updated_at = now() WHERE listing_id = $1 AND status = 'PENDING_CREATE'", [listingId]);
      await plannerAudit(tx, system, 'LISTING_CLOSED', listingId, { vehicle_id: vehicle['vehicle_id'], because: want.because });
    }
    return;
  }

  const target = listingTarget(want.intent, accountId, listingId, version);
  if (want.intent === 'RETIRE') {
    const retire = operations.find((o) => o['operation_key'] === `retire_listing:${listingId}`);
    if (retire?.['state'] === 'DONE') return;
    // D94: the looks show that the last try did not happen: asked for again below, under the same gate, up to the limit.
    const tries = retire ? jobs.filter((j) => j['operation_id'] === retire['operation_id']) : [];
    const again = retire?.['state'] === 'FAILED' && tries.at(-1)?.['failure_reason'] === 'NOT_PRESENT_AFTER_RECONCILE' && tries.length < MAX_RETIRE_TRIES;
    const reopen = again ? { reopenFailed: true } : {};
    if (retire?.['state'] === 'FAILED' && !again) {
      const pending = waitingPlan('RETIRE');
      if (pending) await close([pending], 'CANCELLED', 'OPERATION_FAILED');
      return;
    }
    if (queuedPlan('RETIRE')) return;
    const facts = await listingAccountFacts(tx, accountId);
    // lst-3: a Facebook pilot listing is retired only through the account's unattended policy for RETIRE_LISTING (the
    // same gate as a create); without it the plan stays ACCOUNT_PLATFORM_GATED and only a staff retire with a pil-3
    // owner approval makes the job (the plan then steps aside, LISTING_RETIRING).
    const pilotRetire = facts.platform === PILOT_PLATFORM && (await unattendedPolicyInEffect(tx, system.pilot, { platform: facts.platform, account_id: accountId }, 'RETIRE_LISTING'));
    const reasons: string[] = [...(pass.sourceUnhealthy === true ? ['SOURCE_STALE'] : []), ...listingAccountProblems({ ...facts, pilotOpen: pilotRetire })];
    if (reasons.length > 0) {
      outcome.held.push(await holdPlan(tx, system, vehicle, waitingPlan('RETIRE'), target, reasons, {}, now));
      return;
    }
    // A retirement makes any update still in the queue pointless.
    const cancelUpdates = () => cancelJobs('UPDATE_LISTING', 'LISTING_RETIRING', () => true, 'SUPERSEDED', 'LISTING_RETIRING');
    let request: Awaited<ReturnType<typeof systemRequestListingRetire>>;
    if (pilotRetire) {
      // A refusal of the policy (its daily ramp, active hours, a pause) undoes only this retire and holds the plan;
      // queued updates are left alone until the retire is really asked for.
      const attempt = await tryPilotWork(tx, () => systemRequestListingRetire(tx, system, listingId, reopen));
      if (!('done' in attempt)) {
        const held = pilotHold(attempt.refused);
        outcome.held.push(await holdPlan(tx, system, vehicle, waitingPlan('RETIRE'), target, [held], {}, now));
        return;
      }
      request = attempt.done;
      await cancelUpdates();
    } else {
      await cancelUpdates();
      request = await systemRequestListingRetire(tx, system, listingId, reopen);
    }
    outcome.queued.push(await queuePlan(tx, system, vehicle, waitingPlan('RETIRE'), target, request, { job_id: request.job['job_id'] }, now));
    return;
  }

  // UPDATE: only the latest version is worth sending, so QUEUED updates for older versions go.
  await cancelJobs('UPDATE_LISTING', 'SUPERSEDED', (j) => (j['payload']?.listing?.vehicle_version ?? 0) < version, 'SUPERSEDED', 'NEWER_VEHICLE_VERSION');
  const update = operations.find((o) => o['operation_key'] === `update_listing:${listingId}:v${version}`);
  if (update?.['state'] === 'DONE') return;
  if (update?.['state'] === 'FAILED') {
    // Failed for a final reason: never requested again for this version. A newer version gets a new operation.
    const pending = waitingPlan('UPDATE');
    if (pending) await close([pending], 'CANCELLED', 'OPERATION_FAILED');
    return;
  }
  if (queuedPlan('UPDATE')) return;
  // Pictures that are not of the car and its colors hold only a create: a listing already up still gets its new price.
  const content = (await pass.contentReasons()).filter((r) => !CREATE_ONLY_REASONS.has(r));
  const reasons: string[] = [...content, ...listingAccountProblems(await listingAccountFacts(tx, accountId))];
  if (reasons.length > 0) {
    outcome.held.push(await holdPlan(tx, system, vehicle, waitingPlan('UPDATE'), target, reasons, {}, now));
    return;
  }
  const request = await systemRequestListingUpdate(tx, system, listingId);
  outcome.queued.push(await queuePlan(tx, system, vehicle, waitingPlan('UPDATE'), target, request, { job_id: request.job['job_id'] }, now));
}

/** The plan target of one listing's update or retirement: always on the listing's own account. */
const listingTarget = (intent: 'UPDATE' | 'RETIRE', accountId: string, listingId: string, version: number): PlanTarget & { accountId: string; listingId: string } => ({
  intent,
  accountId,
  listingId,
  vehicleVersion: intent === 'UPDATE' ? version : null,
});

/**
 * Cancels a job that is still QUEUED (the caller locked it), and its operation while that is PENDING. A job that left
 * QUEUED meanwhile is not touched. Returns whether it was cancelled.
 */
async function cancelQueuedJob(tx: Db, system: SystemPrincipal, job: Row, listingId: string, reason: string): Promise<boolean> {
  const cancelled = await tx.query(
    `UPDATE jobs SET state = 'CANCELLED', failure_reason = $2, lease_expires_at = NULL, finished_at = now(), updated_at = now()
     WHERE job_id = $1 AND state = 'QUEUED' RETURNING job_id`,
    [job['job_id'], reason],
  );
  if (cancelled.length === 0) return false;
  await tx.query("UPDATE business_operations SET state = 'CANCELLED', updated_at = now() WHERE operation_id = $1 AND state = 'PENDING'", [job['operation_id']]);
  await plannerAudit(tx, system, 'JOB_CANCELLED', job['job_id'], { operation_id: job['operation_id'], listing_id: listingId, kind: job['kind'], reason });
  return true;
}

/** What may keep the account of a listing from taking its update or retirement. */
async function listingAccountFacts(tx: Db, accountId: string) {
  const r = (await tx.one(
    `SELECT a.platform, a.status, d.status AS device_status, d.revoked_at AS device_revoked_at
     FROM accounts a JOIN devices d ON d.device_id = a.device_id
     WHERE a.account_id = $1`,
    [accountId],
  ))!;
  return {
    platform: r['platform'],
    status: r['status'],
    deviceStatus: r['device_status'],
    deviceRevokedAt: r['device_revoked_at'] ?? null,
  };
}

interface AccountFactsRow {
  candidate: Candidate;
  problems: AccountProblem[];
  /** A Facebook pilot account let in by its unattended policy (pil-4d): its create goes through that policy. */
  pilot: boolean;
  /** pil-4f: a pilot account that may take the vehicle only by auto-assignment (nobody assigned the vehicle yet). */
  auto: boolean;
}

/**
 * pil-4f: assigns the vehicle to the pilot account as the system principal, in the caller's savepoint, and audits it.
 * When another assignment of the vehicle won (pilot_assignments_one_active, or the pair index), nothing is written and
 * the create is refused as VEHICLE_NOT_ASSIGNED, so tryPilotWork undoes the savepoint and the next run decides again.
 */
async function autoAssign(tx: Db, system: SystemPrincipal, accountId: string, vehicleId: string, strategy: AssignmentStrategy): Promise<void> {
  const row = await tx.one(
    `INSERT INTO pilot_assignments (assignment_id, tenant_id, dealership_id, vehicle_id, account_id, status, allow_duplicate, note, assigned_by)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', false, NULL, $6)
     ON CONFLICT DO NOTHING
     RETURNING assignment_id`,
    [newId('pas'), system.tenantId, system.dealershipId, vehicleId, accountId, system.actorId],
  );
  if (!row) throw new HttpError(409, 'VEHICLE_NOT_ASSIGNED');
  await plannerAudit(tx, system, 'PILOT_ASSIGNED_AUTO', row['assignment_id'], { account_id: accountId, vehicle_id: vehicleId, strategy });
}

/**
 * The accounts the vehicle may go to, oldest first, with what keeps each from taking it. PINNED looks at the pinned
 * account only. A create counts against the daily cap from when it started: the planner clock at which its plan was
 * queued, or the operation's creation time for a staff request. Creates of a CANCELLED operation never ran and do not
 * count; a FAILED one may have been attempted and does.
 */
async function accountFacts(tx: Db, policy: Row, vehicleId: string, now: Date, system: SystemPrincipal): Promise<AccountFactsRow[]> {
  return (await accountFactsOf(tx, policy, [vehicleId], now, system)).get(vehicleId) ?? [];
}

/**
 * The account facts of each of these vehicles, in one query (fix-cloud-freeze-planner-bloat): the account-level counts
 * are computed once, the vehicle-level ones (its listing, its assignment) per vehicle.
 */
async function accountFactsOf(db: Db, policy: Row, vehicleIds: string[], now: Date, system: SystemPrincipal): Promise<Map<string, AccountFactsRow[]>> {
  // pil-4d: the pilot accounts the planner may use, only while it carries the unattended pilot (the setting on).
  const pilotIds = system.pilot?.unattended === true ? [...system.pilot.accountIds] : [];
  // pil-4f: with auto-assignment on, a vehicle with no ACTIVE assignment in the dealership is open to every pilot account
  // that is otherwise eligible; the planner assigns it to the one it chooses.
  const autoAssignOn = system.pilot?.unattended === true && system.pilot.autoAssign === true;
  const rows = await db.query(
    `WITH creates AS (
       SELECT o.account_id,
              COALESCE((SELECT min(p.queued_at) FROM listing_plans p WHERE p.operation_id = o.operation_id), o.created_at) AS started_at
       FROM business_operations o
       WHERE o.dealership_id = $1 AND o.kind = 'CREATE_LISTING' AND o.state <> 'CANCELLED'
         -- Owner decision 2026-12-03: a create that was never sent is not a post and uses up no limit.
         AND NOT (o.state = 'FAILED' AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.operation_id = o.operation_id AND NOT ${JOB_NEVER_REACHED_PUBLISH_SQL}))
     ),
     acct AS MATERIALIZED (
       SELECT a.account_id, a.created_at, a.platform, a.status, d.status AS device_status, d.revoked_at AS device_revoked_at,
              (SELECT count(*)::int FROM listings l WHERE l.account_id = a.account_id AND l.status <> 'RETIRED') AS open_listings,
              (SELECT count(*)::int FROM creates c WHERE c.account_id = a.account_id AND c.started_at >= $3) AS creates_in_window,
              (SELECT min(c.started_at) FROM creates c WHERE c.account_id = a.account_id) AS first_create_at,
              (a.platform = $5 AND a.account_id = ANY($4::text[])
               AND EXISTS (SELECT 1 FROM pilot_policies pp WHERE pp.account_id = a.account_id AND pp.mode = 'UNATTENDED'
                             AND btrim(coalesce(pp.acceptance_ref, '')) <> '' AND 'CREATE_LISTING' = ANY(pp.allowed_kinds))) AS pilot_policy_open
       FROM accounts a JOIN devices d ON d.device_id = a.device_id
       WHERE a.dealership_id = $1
     )
     SELECT v.vehicle_id, acct.*,
            EXISTS (SELECT 1 FROM listings l WHERE l.account_id = acct.account_id AND l.vehicle_id = v.vehicle_id AND l.status <> 'RETIRED') AS lists_vehicle,
            (acct.pilot_policy_open
             AND (EXISTS (SELECT 1 FROM pilot_assignments pa WHERE pa.account_id = acct.account_id AND pa.vehicle_id = v.vehicle_id AND pa.status = 'ACTIVE')
                  OR ($6::boolean AND NOT EXISTS (SELECT 1 FROM pilot_assignments pa WHERE pa.dealership_id = $1 AND pa.vehicle_id = v.vehicle_id AND pa.status = 'ACTIVE'))))
              AS pilot_open,
            EXISTS (SELECT 1 FROM pilot_assignments pa WHERE pa.account_id = acct.account_id AND pa.vehicle_id = v.vehicle_id AND pa.status = 'ACTIVE') AS pilot_assigned
     FROM unnest($2::text[]) AS v(vehicle_id) CROSS JOIN acct
     ORDER BY acct.created_at, acct.account_id`,
    [policy['dealership_id'], vehicleIds, new Date(now.getTime() - DAY_MS), pilotIds, PILOT_PLATFORM, autoAssignOn],
  );
  const pool = policy['assignment_strategy'] === 'PINNED' ? rows.filter((r) => r['account_id'] === policy['pinned_account_id']) : rows;
  const capPolicy: DailyCapPolicy = {
    daily_create_cap_per_account: policy['daily_create_cap_per_account'],
    ramp_initial_daily_cap: policy['ramp_initial_daily_cap'] ?? null,
    ramp_step: policy['ramp_step'],
    ramp_step_days: policy['ramp_step_days'],
  };
  const byVehicle = new Map<string, AccountFactsRow[]>(vehicleIds.map((id) => [id, []]));
  for (const r of pool) {
    const problems = accountProblems({
      platform: r['platform'],
      status: r['status'],
      deviceStatus: r['device_status'],
      deviceRevokedAt: r['device_revoked_at'] ?? null,
      listsVehicle: r['lists_vehicle'] === true,
      openListings: r['open_listings'],
      maxOpenListings: policy['max_open_listings_per_account'],
      createsInWindow: r['creates_in_window'],
      dailyCap: effectiveDailyCap(capPolicy, r['first_create_at'] ? new Date(r['first_create_at']) : null, now),
      pilotOpen: r['pilot_open'] === true,
    });
    const pilot = r['pilot_open'] === true && !OPEN_PLATFORMS.has(r['platform']);
    byVehicle.get(r['vehicle_id'])?.push({
      candidate: { accountId: r['account_id'], eligible: problems.length === 0, openListings: r['open_listings'], createsInWindow: r['creates_in_window'] },
      problems,
      pilot,
      auto: pilot && r['pilot_assigned'] !== true,
    });
  }
  return byVehicle;
}

/**
 * Holds a plan with these reasons: the given waiting plan, or a new one for the target. Writes (and audits) only when
 * something changed. An UPDATE plan also records the vehicle version it waits to send.
 */
async function holdPlan(
  tx: Db,
  system: SystemPrincipal,
  vehicle: Row,
  plan: Row | null,
  target: PlanTarget,
  reasons: string[],
  detail: Record<string, unknown>,
  now: Date,
): Promise<string> {
  const create = target.intent === 'CREATE';
  if (plan && holdUnchanged(plan, target, reasons, detail)) return plan['plan_id'];
  let planId: string;
  if (plan) {
    planId = plan['plan_id'];
    if (create) {
      await tx.query("UPDATE listing_plans SET state = 'HELD', hold_reasons = $2::jsonb, detail = $3::jsonb, updated_at = $4 WHERE plan_id = $1", [
        planId,
        JSON.stringify(reasons),
        JSON.stringify(detail),
        now,
      ]);
    } else {
      await tx.query(
        "UPDATE listing_plans SET state = 'HELD', hold_reasons = $2::jsonb, detail = $3::jsonb, vehicle_version = $5, updated_at = $4 WHERE plan_id = $1",
        [planId, JSON.stringify(reasons), JSON.stringify(detail), now, target.vehicleVersion],
      );
    }
  } else {
    planId = newId('lpl');
    await tx.query(
      `INSERT INTO listing_plans (plan_id, tenant_id, dealership_id, vehicle_id, account_id, listing_id, intent, state, hold_reasons, vehicle_version,
         detail, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'HELD', $8::jsonb, $9, $10::jsonb, $11, $11)`,
      [
        planId,
        vehicle['tenant_id'],
        vehicle['dealership_id'],
        vehicle['vehicle_id'],
        target.accountId,
        target.listingId,
        target.intent,
        JSON.stringify(reasons),
        target.vehicleVersion,
        JSON.stringify(detail),
        now,
      ],
    );
  }
  await plannerAudit(
    tx,
    system,
    'PLAN_HELD',
    planId,
    create
      ? { vehicle_id: vehicle['vehicle_id'], hold_reasons: reasons }
      : { vehicle_id: vehicle['vehicle_id'], intent: target.intent, listing_id: target.listingId, hold_reasons: reasons },
  );
  return planId;
}

/** Marks the vehicle's create plan as waiting for staff approval, or opens one. Writes (and audits) only on change. */
async function proposePlan(tx: Db, system: SystemPrincipal, vehicle: Row, plan: Row | null, now: Date): Promise<string> {
  if (plan && plan['state'] === 'PROPOSED' && canonicalJson(plan['hold_reasons']) === '[]' && canonicalJson(plan['detail']) === '{}') {
    return plan['plan_id'];
  }
  let planId: string;
  if (plan) {
    planId = plan['plan_id'];
    await tx.query("UPDATE listing_plans SET state = 'PROPOSED', hold_reasons = '[]'::jsonb, detail = '{}'::jsonb, updated_at = $2 WHERE plan_id = $1", [
      planId,
      now,
    ]);
  } else {
    planId = newId('lpl');
    await tx.query(
      `INSERT INTO listing_plans (plan_id, tenant_id, dealership_id, vehicle_id, intent, state, hold_reasons, detail, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'CREATE', 'PROPOSED', '[]'::jsonb, '{}'::jsonb, $5, $5)`,
      [planId, vehicle['tenant_id'], vehicle['dealership_id'], vehicle['vehicle_id'], now],
    );
  }
  await plannerAudit(tx, system, 'PLAN_PROPOSED', planId, { vehicle_id: vehicle['vehicle_id'] });
  return planId;
}

/** Records requested work on the given waiting plan, or on a new plan for the target when there is none. */
async function queuePlan(
  tx: Db,
  system: SystemPrincipal,
  vehicle: Row,
  plan: Row | null,
  target: { intent: Intent; accountId: string; listingId: string },
  request: { operation: Row; job: Row },
  detail: Record<string, unknown>,
  now: Date,
): Promise<string> {
  const { operation, job } = request;
  const values = [target.accountId, target.listingId, operation['operation_id'], vehicle['version'], JSON.stringify(detail), now];
  let planId: string;
  if (plan) {
    planId = plan['plan_id'];
    await tx.query(
      `UPDATE listing_plans SET state = 'QUEUED', account_id = $2, listing_id = $3, operation_id = $4, vehicle_version = $5,
         hold_reasons = '[]'::jsonb, detail = $6::jsonb, queued_at = $7, updated_at = $7
       WHERE plan_id = $1`,
      [planId, ...values],
    );
  } else {
    planId = newId('lpl');
    await tx.query(
      `INSERT INTO listing_plans (plan_id, tenant_id, dealership_id, vehicle_id, intent, state, account_id, listing_id, operation_id, vehicle_version,
         detail, queued_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'QUEUED', $6, $7, $8, $9, $10::jsonb, $11, $11, $11)`,
      [planId, vehicle['tenant_id'], vehicle['dealership_id'], vehicle['vehicle_id'], target.intent, ...values],
    );
  }
  const base = {
    vehicle_id: vehicle['vehicle_id'],
    account_id: target.accountId,
    listing_id: target.listingId,
    operation_id: operation['operation_id'],
    job_id: job['job_id'],
  };
  await plannerAudit(tx, system, 'PLAN_QUEUED', planId, target.intent === 'CREATE' ? { ...base, strategy: detail['strategy'] } : { ...base, intent: target.intent });
  return planId;
}

/** Closes plans. They keep the reasons they last had and record why they closed. */
async function closePlans(tx: Db, system: SystemPrincipal, plans: Row[], state: 'CANCELLED' | 'SUPERSEDED', because: string, now: Date): Promise<string[]> {
  for (const plan of plans) {
    await tx.query("UPDATE listing_plans SET state = $2, finished_at = $3, updated_at = $3, detail = detail || jsonb_build_object('closed_because', $4::text) WHERE plan_id = $1", [
      plan['plan_id'],
      state,
      now,
      because,
    ]);
    await plannerAudit(tx, system, state === 'CANCELLED' ? 'PLAN_CANCELLED' : 'PLAN_SUPERSEDED', plan['plan_id'], { vehicle_id: plan['vehicle_id'], because });
  }
  return plans.map((p) => p['plan_id']);
}
