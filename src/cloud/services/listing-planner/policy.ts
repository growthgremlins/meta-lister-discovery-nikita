import { z } from 'zod';
import { HttpError } from '../../../shared/http.js';
import type { Cloud, StaffPrincipal } from '../../context.js';
import type { Db, Row } from '../../db/db.js';
import { assertTenantAccess, audit, notFound, parseOr400 } from '../util.js';
import type { AssignmentStrategy } from './assign.js';

/*
 * The listing policy of a dealership: how the planner assigns accounts and how much work one account may take. One
 * row per dealership in listing_policies, created on first use.
 *
 * The defaults are conservative placeholders, not measured safe quotas. D11 (USER_CONFIRMED): "Progressive workload
 * onboarding for every account; no invented universal safe quotas", configurable after measurements. Nothing here is
 * validated against any platform's limits; change the numbers per dealership as measurements come in.
 */

export interface ListingPolicyValues {
  assignment_strategy: AssignmentStrategy;
  pinned_account_id: string | null;
  /** How many accounts should list each vehicle. */
  listings_per_vehicle: number;
  /** Listings an account may hold that are not RETIRED. */
  max_open_listings_per_account: number;
  /** Creates an account may start in a rolling 24 hours, once its ramp is over. */
  daily_create_cap_per_account: number;
  /** A new account's daily cap on the day of its first create; null turns the ramp off. */
  ramp_initial_daily_cap: number | null;
  /** How much the ramped cap grows per step. */
  ramp_step: number;
  /** Days per ramp step. */
  ramp_step_days: number;
  /**
   * AUTO: the planner queues a new create by itself. APPROVE: a new create that could go waits as PROPOSED until staff
   * approve it. Updates and retirements of listings that are out never wait (migration 0014_listing_approval).
   */
  approval_mode: ApprovalMode;
  /** Which cars get a new listing: ANY, or USED (used and certified only), migration 0051_listing_policy_vehicles. */
  vehicle_condition: VehicleConditionRule;
  /** Which car gets the next posting slot: the newest model year, or the lowest price. */
  vehicle_order: VehicleOrder;
  /** The cover background of a new listing whose car has no background setting of its own: NONE or a Store scene. */
  default_background: DefaultBackground;
  /** A picture several cars share (the dealership's ad) is left out of a new listing. */
  leave_out_shared_photos: boolean;
}

export const APPROVAL_MODES = ['AUTO', 'APPROVE'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];
export const VEHICLE_CONDITION_RULES = ['ANY', 'USED'] as const;
export type VehicleConditionRule = (typeof VEHICLE_CONDITION_RULES)[number];
export const VEHICLE_ORDERS = ['NEWEST_YEAR', 'LOWEST_PRICE'] as const;
export type VehicleOrder = (typeof VEHICLE_ORDERS)[number];
export const DEFAULT_BACKGROUNDS = ['NONE', 'curb'] as const;
export type DefaultBackground = (typeof DEFAULT_BACKGROUNDS)[number];

/** The column defaults of listing_policies (migrations 0012_listing_plans, 0014_listing_approval and 0051_listing_policy_vehicles); a test keeps the two equal. */
export const DEFAULT_LISTING_POLICY: Readonly<ListingPolicyValues> = Object.freeze({
  assignment_strategy: 'LEAST_LOADED',
  pinned_account_id: null,
  listings_per_vehicle: 1,
  max_open_listings_per_account: 10,
  daily_create_cap_per_account: 2,
  ramp_initial_daily_cap: 1,
  ramp_step: 1,
  ramp_step_days: 7,
  approval_mode: 'AUTO',
  vehicle_condition: 'ANY',
  vehicle_order: 'NEWEST_YEAR',
  default_background: 'NONE',
  leave_out_shared_photos: false,
});

const policyPatch = z
  .object({
    assignmentStrategy: z.enum(['LEAST_LOADED', 'ROUND_ROBIN', 'PINNED']),
    pinnedAccountId: z.string().min(1).nullable(),
    listingsPerVehicle: z.number().int().min(1).max(10),
    maxOpenListingsPerAccount: z.number().int().min(0).max(1000),
    dailyCreateCapPerAccount: z.number().int().min(0).max(100),
    rampInitialDailyCap: z.number().int().min(0).max(100).nullable(),
    rampStep: z.number().int().min(0).max(100),
    rampStepDays: z.number().int().min(1).max(365),
    approvalMode: z.enum(APPROVAL_MODES),
    vehicleCondition: z.enum(VEHICLE_CONDITION_RULES),
    vehicleOrder: z.enum(VEHICLE_ORDERS),
    defaultBackground: z.enum(DEFAULT_BACKGROUNDS),
    leaveOutSharedPhotos: z.boolean(),
  })
  .partial()
  .strict();

async function loadDealership(db: Db, dealershipId: string): Promise<Row> {
  const dealership = await db.one('SELECT * FROM dealerships WHERE dealership_id = $1', [dealershipId]);
  if (!dealership) throw notFound('NO_SUCH_DEALERSHIP');
  return dealership;
}

/** The stored policy, or the defaults for a dealership that has none yet. */
export async function getListingPolicy(cloud: Cloud, staff: StaffPrincipal, dealershipId: string): Promise<Row> {
  const dealership = await loadDealership(cloud.db, dealershipId);
  assertTenantAccess(staff, dealership['tenant_id']);
  const stored = await cloud.db.one('SELECT * FROM listing_policies WHERE dealership_id = $1', [dealershipId]);
  return stored ?? { ...DEFAULT_LISTING_POLICY, dealership_id: dealershipId, tenant_id: dealership['tenant_id'], round_robin_cursor: null };
}

/** Changes some of the policy's numbers or its strategy; the rest stay as they were. */
export async function setListingPolicy(cloud: Cloud, staff: StaffPrincipal, dealershipId: string, raw: unknown): Promise<Row> {
  return cloud.db.tx(async (tx) => {
    const dealership = await loadDealership(tx, dealershipId);
    assertTenantAccess(staff, dealership['tenant_id']);
    const patch = parseOr400(policyPatch, raw);
    const current = await ensurePolicy(tx, dealership);
    const next: ListingPolicyValues = {
      assignment_strategy: patch.assignmentStrategy ?? current['assignment_strategy'],
      pinned_account_id: patch.pinnedAccountId !== undefined ? patch.pinnedAccountId : current['pinned_account_id'],
      listings_per_vehicle: patch.listingsPerVehicle ?? current['listings_per_vehicle'],
      max_open_listings_per_account: patch.maxOpenListingsPerAccount ?? current['max_open_listings_per_account'],
      daily_create_cap_per_account: patch.dailyCreateCapPerAccount ?? current['daily_create_cap_per_account'],
      ramp_initial_daily_cap: patch.rampInitialDailyCap !== undefined ? patch.rampInitialDailyCap : current['ramp_initial_daily_cap'],
      ramp_step: patch.rampStep ?? current['ramp_step'],
      ramp_step_days: patch.rampStepDays ?? current['ramp_step_days'],
      approval_mode: patch.approvalMode ?? current['approval_mode'],
      vehicle_condition: patch.vehicleCondition ?? current['vehicle_condition'],
      vehicle_order: patch.vehicleOrder ?? current['vehicle_order'],
      default_background: patch.defaultBackground ?? current['default_background'],
      leave_out_shared_photos: patch.leaveOutSharedPhotos ?? current['leave_out_shared_photos'],
    };
    if (next.assignment_strategy === 'PINNED' && next.pinned_account_id === null) throw new HttpError(400, 'PINNED_ACCOUNT_REQUIRED');
    if (next.pinned_account_id !== null) {
      const pinned = await tx.one('SELECT account_id FROM accounts WHERE account_id = $1 AND dealership_id = $2', [next.pinned_account_id, dealershipId]);
      if (!pinned) throw notFound('NO_SUCH_ACCOUNT');
    }
    const row = (await tx.one(
      `UPDATE listing_policies SET assignment_strategy = $2, pinned_account_id = $3, listings_per_vehicle = $4,
         max_open_listings_per_account = $5, daily_create_cap_per_account = $6, ramp_initial_daily_cap = $7, ramp_step = $8,
         ramp_step_days = $9, approval_mode = $10, vehicle_condition = $11, vehicle_order = $12, default_background = $13, leave_out_shared_photos = $14, updated_at = now()
       WHERE dealership_id = $1 RETURNING *`,
      [
        dealershipId,
        next.assignment_strategy,
        next.pinned_account_id,
        next.listings_per_vehicle,
        next.max_open_listings_per_account,
        next.daily_create_cap_per_account,
        next.ramp_initial_daily_cap,
        next.ramp_step,
        next.ramp_step_days,
        next.approval_mode,
        next.vehicle_condition,
        next.vehicle_order,
        next.default_background,
        next.leave_out_shared_photos,
      ],
    ))!;
    await audit(tx, {
      tenantId: dealership['tenant_id'],
      actorType: 'staff',
      actorId: staff.userId,
      action: 'LISTING_POLICY_UPDATED',
      target: dealershipId,
      data: { changed: patch },
    });
    return row;
  });
}

/**
 * The dealership's policy row, created with the defaults if it has none, locked FOR UPDATE. The lock is what keeps two
 * planner runs (or a run and a policy change) for one dealership from deciding on the same counts at once.
 */
export async function ensurePolicy(tx: Db, dealership: Row): Promise<Row> {
  await tx.query('INSERT INTO listing_policies (dealership_id, tenant_id) VALUES ($1, $2) ON CONFLICT (dealership_id) DO NOTHING', [
    dealership['dealership_id'],
    dealership['tenant_id'],
  ]);
  return (await tx.one('SELECT * FROM listing_policies WHERE dealership_id = $1 FOR UPDATE', [dealership['dealership_id']]))!;
}
