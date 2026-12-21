import { HttpError } from '../../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { activePause } from '../controls.js';
import { listingPlannerPrincipal, withSystemPilot } from '../jobs.js';
import { assertTenantAccess, audit, notFound, retryOnUniqueRace } from '../util.js';
import { REJECTED_BY_STAFF } from './eligibility.js';
import { planListings, planVehicle, vehicleWalkOrder, type PlanRun } from './planner.js';
import { ensurePolicy } from './policy.js';

/*
 * Staff decisions on listing plans (program task lst-2-plan-approval): approve or reject a create plan that waits as
 * PROPOSED, approve all of a dealership's, or run the planner for a dealership now.
 *
 * Approval never writes a plan by itself: it runs the planner's own step for the plan's vehicle, in one transaction,
 * telling it which plan staff approved. Every guard of a planner run applies (vehicle in stock and complete, source
 * healthy, account eligible, caps, testmarket only). When that step does not queue the plan, the transaction is rolled
 * back, so a refused approval changes nothing, and staff get the reason.
 *
 * Every decision is audited with the staff user. No HTTP call happens here; the box picks the queued job up later.
 */

/** Why a plan was not approved: VEHICLE_NOT_IN_STOCK, INVENTORY_NOT_PRESENT or ALREADY_LISTED, hold reasons, or NOT_PROPOSED. */
export class PlanApprovalRefused extends HttpError {
  constructor(
    readonly planId: string,
    readonly reasons: string[],
  ) {
    super(409, 'PLAN_NOT_APPROVED', `plan ${planId} was not approved: ${reasons.join(', ')}`);
  }
}

export interface ApprovedPlan {
  planId: string;
  /** Plans the approval queued: the approved one first. */
  queued: string[];
}

export interface ApproveAllResult {
  dealershipId: string;
  approved: ApprovedPlan[];
  refused: { planId: string; reasons: string[] }[];
}

async function loadDealership(db: Db, dealershipId: string): Promise<Row> {
  const dealership = await db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  return dealership;
}

async function loadPlan(db: Db, staff: StaffPrincipal, planId: string): Promise<Row> {
  const plan = await db.one('SELECT * FROM listing_plans WHERE plan_id = $1', [planId]);
  if (!plan) throw notFound('NO_SUCH_PLAN');
  assertTenantAccess(staff, plan['tenant_id']);
  return plan;
}

const waitsForApproval = (plan: Row) => plan['state'] === 'PROPOSED' && plan['intent'] === 'CREATE';

const staffAudit = (db: Db, staff: StaffPrincipal, tenantId: string, action: string, target: string, data: unknown) =>
  audit(db, { tenantId, actorType: 'staff', actorId: staff.userId, action, target, data });

/** Approves one PROPOSED create plan: queues it through the planner, or refuses with the reason and changes nothing. */
export async function approvePlan(cloud: Cloud, staff: StaffPrincipal, planId: string, now: Date = new Date()): Promise<ApprovedPlan> {
  const plan = await loadPlan(cloud.db, staff, planId);
  try {
    return await retryOnUniqueRace(() =>
      cloud.db.tx(async (tx) => {
        const current = (await tx.one('SELECT * FROM listing_plans WHERE plan_id = $1', [planId]))!;
        if (!waitsForApproval(current)) throw new PlanApprovalRefused(planId, ['NOT_PROPOSED']);
        const dealership = (await tx.one('SELECT * FROM dealerships WHERE dealership_id = $1', [current['dealership_id']]))!;
        // A pause (ops-3) stops the planner, and an approval queues through it, so it waits until resume.
        if ((await activePause(tx, dealership['tenant_id'], dealership['dealership_id'])) !== null) throw new PlanApprovalRefused(planId, ['WORK_PAUSED']);
        // pil-4d: as in a planner run, the unattended pilot (when the setting is on) is counted on this clock.
        const system = await withSystemPilot(cloud, listingPlannerPrincipal(dealership['tenant_id'], dealership['dealership_id']), () => now, tx);
        const outcome = await planVehicle(tx, system, dealership, current['vehicle_id'], now, { approvedPlanId: planId });
        if (!outcome.queued.includes(planId)) {
          // The planner did not queue it. Say why, then roll back whatever the step wrote.
          const after = (await tx.one('SELECT state, hold_reasons FROM listing_plans WHERE plan_id = $1', [planId]))!;
          const reasons: string[] = outcome.skipped
            ? [outcome.skipped]
            : after['state'] === 'HELD' && (after['hold_reasons'] as string[]).length > 0
              ? after['hold_reasons']
              : ['NOT_PROPOSED'];
          throw new PlanApprovalRefused(planId, reasons);
        }
        await staffAudit(tx, staff, current['tenant_id'], 'PLAN_APPROVED', planId, { vehicle_id: current['vehicle_id'], queued: outcome.queued });
        return { planId, queued: outcome.queued };
      }),
    );
  } catch (err) {
    if (err instanceof PlanApprovalRefused) {
      // Outside the rolled-back transaction, so the refusal itself is on record.
      await staffAudit(cloud.db, staff, plan['tenant_id'], 'PLAN_APPROVAL_REFUSED', planId, { vehicle_id: plan['vehicle_id'], reasons: err.reasons });
    }
    throw err;
  }
}

/**
 * Approves every PROPOSED create plan of one dealership in the planner's vehicle order (newest model year first, then
 * oldest import, #382), so the caps' slots go where a planner run in AUTO mode would put them. Each is approved or
 * refused on its own.
 */
export async function approveAllPlans(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, now: Date = new Date()): Promise<ApproveAllResult> {
  const dealership = await loadDealership(cloud.db, dealershipId);
  assertTenantAccess(staff, dealership['tenant_id']);
  const order = await vehicleWalkOrder(cloud.db, dealershipId);
  const plans = await cloud.db.query<{ plan_id: string }>(
    `SELECT p.plan_id FROM listing_plans p JOIN vehicles v ON v.vehicle_id = p.vehicle_id
     WHERE p.dealership_id = $1 AND p.tenant_id = $2 AND p.intent = 'CREATE' AND p.state = 'PROPOSED'
     ORDER BY ${order}, p.created_at, p.plan_id`,
    [dealershipId, dealership['tenant_id']],
  );
  const result: ApproveAllResult = { dealershipId, approved: [], refused: [] };
  for (const { plan_id: planId } of plans) {
    try {
      result.approved.push(await approvePlan(cloud, staff, planId, now));
    } catch (err) {
      if (!(err instanceof PlanApprovalRefused)) throw err;
      result.refused.push({ planId, reasons: err.reasons });
    }
  }
  await staffAudit(cloud.db, staff, dealership['tenant_id'], 'PLANS_APPROVED_ALL', dealershipId, {
    approved: result.approved.length,
    refused: result.refused.length,
  });
  return result;
}

/**
 * Rejects one PROPOSED create plan: it becomes HELD with REJECTED_BY_STAFF and the planner leaves it so until the
 * vehicle changes.
 */
export async function rejectPlan(cloud: Cloud, staff: StaffPrincipal, planId: string, now: Date = new Date()): Promise<Row> {
  const plan = await loadPlan(cloud.db, staff, planId);
  return cloud.db.tx(async (tx) => {
    // The planner's lock order: the dealership's policy row first, then the plan.
    const dealership = (await tx.one('SELECT * FROM dealerships WHERE dealership_id = $1', [plan['dealership_id']]))!;
    await ensurePolicy(tx, dealership);
    const current = (await tx.one('SELECT * FROM listing_plans WHERE plan_id = $1 FOR UPDATE', [planId]))!;
    if (!waitsForApproval(current)) throw new HttpError(409, 'PLAN_NOT_PROPOSED');
    const vehicle = (await tx.one('SELECT version FROM vehicles WHERE vehicle_id = $1', [current['vehicle_id']]))!;
    const row = (await tx.one(
      "UPDATE listing_plans SET state = 'HELD', hold_reasons = $2::jsonb, detail = $3::jsonb, updated_at = $4 WHERE plan_id = $1 RETURNING *",
      [planId, JSON.stringify([REJECTED_BY_STAFF]), JSON.stringify({ rejected_vehicle_version: vehicle['version'] }), now],
    ))!;
    await staffAudit(tx, staff, current['tenant_id'], 'PLAN_REJECTED', planId, { vehicle_id: current['vehicle_id'], vehicle_version: vehicle['version'] });
    return row;
  });
}

/** Runs the planner once for one dealership, now, and records who asked. */
export async function planDealershipNow(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, now: Date = new Date()): Promise<PlanRun> {
  const dealership = await loadDealership(cloud.db, dealershipId);
  assertTenantAccess(staff, dealership['tenant_id']);
  const run = await planListings(cloud, dealershipId, now);
  await staffAudit(cloud.db, staff, dealership['tenant_id'], 'LISTING_PLAN_RUN', dealershipId, {
    queued: run.queued.length,
    proposed: run.proposed.length,
    held: run.held.length,
    skipped: run.skipped.length,
    closed: run.closed.length,
  });
  return run;
}
