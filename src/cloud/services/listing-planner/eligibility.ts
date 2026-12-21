import { formColor, type CarPart } from '../../../shared/vehicle-colors.js';
import { OPEN_PLATFORMS } from '../jobs.js';

/*
 * Eligibility rules of the listing planner, as pure functions over facts the planner reads from the database. Every
 * failed rule is a code, so a held plan always says why it waits. The codes come back in a fixed order: the order the
 * rules are listed here.
 */

/** The VIN shape vehicles.ts accepts: 17 characters, never I, O or Q. */
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;

export const VEHICLE_HOLD_REASONS = [
  'VIN_INVALID',
  'YEAR_MAKE_MODEL_MISSING',
  'PRICE_MISSING',
  'MILEAGE_MISSING',
  'NO_ACTIVE_PHOTO',
  'ONLY_STOCK_PHOTOS',
  'ONLY_SHARED_PHOTOS',
  'COLOR_MISSING',
  'COLOR_NOT_KNOWN',
  'IDENTITY_CONFLICT_OPEN',
  'SOURCE_STALE',
] as const;
export type VehicleHoldReason = (typeof VEHICLE_HOLD_REASONS)[number];

export const ACCOUNT_PROBLEMS = [
  'ACCOUNT_PLATFORM_GATED',
  'ACCOUNT_NOT_READY',
  'DEVICE_REVOKED',
  // D88 (2026-12-06): the planner no longer gives this. An UNKNOWN job or IN_DOUBT operation holds only its own item
  // (planner.ts blockerOf, WAITING_RECONCILIATION; claimJob holds the same target_key). Kept so that hold_reasons
  // stored before D88 still read, and listing-words.ts still maps them, until the next planner run rewrites them.
  'ACCOUNT_IN_DOUBT',
  'ACCOUNT_LISTS_VEHICLE',
  'ACCOUNT_AT_OPEN_LIMIT',
  'ACCOUNT_AT_DAILY_LIMIT',
  'ACCOUNT_WAITING_SPACING',
  'ACCOUNT_CREATES_STOPPED',
] as const;
export type AccountProblem = (typeof ACCOUNT_PROBLEMS)[number];

/** A plan that needs an account and found none names this first, then every account problem seen, in rule order. */
export const NO_ELIGIBLE_ACCOUNT = 'NO_ELIGIBLE_ACCOUNT';

/**
 * An UPDATE or RETIRE plan whose listing has an UNKNOWN job waits with this reason alone and gets no operation: the
 * outcome on the platform is not known, so nothing new may be sent for the listing until it is reconciled.
 */
export const WAITING_RECONCILIATION = 'WAITING_RECONCILIATION';

/**
 * A create plan staff turned down on the plans page. It stays HELD with this reason alone, in either approval mode,
 * until the vehicle changes (its version moves on); then the planner looks at it again.
 */
export const REJECTED_BY_STAFF = 'REJECTED_BY_STAFF';

/**
 * fix-unattended-store-description-sha: a create plan whose vehicle had two creates that never went up at its current
 * version: stopped by the box before anything was sent (FAILED PRECONDITION_FAILED, not after MAYBE_SENT), or not found
 * by the looks afterwards (NOT_PRESENT_AFTER_RECONCILE, D94). It stays HELD with this reason
 * alone until the vehicle changes (a new price, Store text or photo moves its version on); then it is planned again.
 */
export const CREATE_NOT_SENT_TWICE = 'CREATE_NOT_SENT_TWICE';

/**
 * #454: the two unresolved publications. A create plan of a Facebook car whose create may have reached Publish waits
 * with one of these alone and nothing is posted for the car again until it is settled (the planner never releases such
 * a listing, pilot-policy.ts JOB_NEVER_REACHED_PUBLISH_SQL):
 * - CREATE_STOPPED_DURING_PUBLISH: the create FAILED after the box began publishing (after_maybe_sent, a MAYBE_SENT or
 *   ACTION_* event, or a precondition stop after begin-send whose flag an old cloud dropped). Nothing settles it by itself
 *   yet: a person checks the salesperson's Facebook listings.
 * - CREATE_OUTCOME_UNKNOWN: the create is UNKNOWN; the looks (D94, unknown-watch.ts) decide. Shown only when no QUEUED
 *   create plan of the car stands for it (a create asked for outside the planner).
 * The detail names the listing and its last create job.
 */
export const CREATE_STOPPED_DURING_PUBLISH = 'CREATE_STOPPED_DURING_PUBLISH';
export const CREATE_OUTCOME_UNKNOWN = 'CREATE_OUTCOME_UNKNOWN';

/**
 * D92: the dealership posts used cars only (listing_policies.vehicle_condition USED) and the source does not say this one
 * is USED or CERTIFIED. A create plan stays HELD with this reason alone; updates and retirements are not held by it.
 */
export const NOT_A_USED_CAR = 'NOT_A_USED_CAR';
export const heldAsNotUsed = (rule: unknown, condition: unknown): boolean => rule === 'USED' && condition !== 'USED' && condition !== 'CERTIFIED';

/** Why a vehicle is passed over without a plan. A plan it had that was still open is closed. */
export type SkipReason = 'VEHICLE_NOT_IN_STOCK' | 'INVENTORY_NOT_PRESENT' | 'ALREADY_LISTED';

export interface VehicleFacts {
  vin: string | null;
  year: number | null;
  make: string | null;
  model: string | null;
  priceCents: number | null;
  mileage: number | null;
  /**
   * A vehicle without a mileage may be listed anyway: it is NEW (vehicles.condition, as its inventory source showed
   * it) and that source has the rule listNewWithoutMileage on. Left out or false: a missing mileage holds.
   */
  listWithoutMileage?: boolean;
  /** Photos not retired by inventory sync. */
  activePhotos: number;
  /** How many of activePhotos are the maker's stock pictures (STOCK_PHOTO_SQL). Left out: none. */
  stockPhotos?: number;
  /** How many of activePhotos are the dealership's ad, when its policy leaves those out (photoCounts). Left out: none. */
  sharedPhotos?: number;
  /** The website was read for the car's two colors and gives no outside or no inside one (WEBSITE_COLORS_SQL). Left out: no. */
  colorMissing?: boolean;
  /** The names the car's inventory source stored for the two colors, of any kind of source (WEBSITE_COLORS_SQL). Null or left out: not judged. */
  exteriorColor?: string | null;
  interiorColor?: string | null;
  /** An OPEN inventory candidate names this vehicle with an IDENTITY_CONFLICT issue. */
  openIdentityConflict: boolean;
  /** isSourceStale of the vehicle's inventory source; null for a manual vehicle, which has no source. */
  sourceStale: boolean | null;
}

/**
 * On an inventory_vehicle_state row (alias `s`): what the vehicle's newest inventory record says about its two colors, as
 * {missing, exterior, interior}. `missing` (#374): it was read for both and has no outside or no inside one. Facebook keeps
 * Next disabled without both (src/shared/vehicle-colors.ts) and nobody guesses a color, so its create could only stop. The
 * names are judged by vehicleHoldReasons (#417), whatever kind of source stored them (#457: a name was judged for
 * website_json only, so a trim code such as LA27 on another kind of source was planned and stopped on the form). `missing`
 * is said only for a source whose reader takes both colors (only website_json does, joined as `src`): another one may never
 * give an inside color, and the website_structured reader records that with evidence on every car of such a site. A field
 * without evidence was not looked for. Null when the source has no record of the car.
 */
const colorMissing = (field: string) => `(o.normalized->'${field}'->>'provenance' = 'missing' AND o.normalized->'${field}'->'evidence' IS NOT NULL)`;
export const WEBSITE_COLORS_SQL = `(
           SELECT jsonb_build_object('missing', src.kind = 'website_json' AND (${colorMissing('exteriorColor')} OR ${colorMissing('interiorColor')}),
                                     'exterior', o.normalized->'exteriorColor'->>'value', 'interior', o.normalized->'interiorColor'->>'value')
           FROM inventory_observations o
           WHERE o.source_id = s.source_id AND o.source_key = s.source_key
           ORDER BY o.observed_at DESC, o.observation_id DESC LIMIT 1)`;

const blank = (value: string | null) => value === null || value.trim() === '';

/** A name neither the Store nor the box can turn into one of Facebook's colors: that field would stay empty (#417). */
const colorNotKnown = (make: string | null, part: CarPart, name: string | null | undefined) =>
  !blank(name ?? null) && formColor(make ?? '', part, name ?? '') === undefined;

/** What keeps a vehicle from being listed, in rule order; empty when it can be listed. */
export function vehicleHoldReasons(v: VehicleFacts): VehicleHoldReason[] {
  const reasons: VehicleHoldReason[] = [];
  if (v.vin === null || !VIN_RE.test(v.vin)) reasons.push('VIN_INVALID');
  if (v.year === null || v.year <= 0 || blank(v.make) || blank(v.model)) reasons.push('YEAR_MAKE_MODEL_MISSING');
  if (v.priceCents === null || v.priceCents <= 0) reasons.push('PRICE_MISSING');
  if (v.mileage === null ? v.listWithoutMileage !== true : v.mileage < 0) reasons.push('MILEAGE_MISSING');
  if (v.activePhotos < 1) reasons.push('NO_ACTIVE_PHOTO');
  else if ((v.stockPhotos ?? 0) >= v.activePhotos) reasons.push('ONLY_STOCK_PHOTOS');
  else if ((v.stockPhotos ?? 0) + (v.sharedPhotos ?? 0) >= v.activePhotos) reasons.push('ONLY_SHARED_PHOTOS');
  if (v.colorMissing === true) reasons.push('COLOR_MISSING');
  else if (colorNotKnown(v.make, 'exterior', v.exteriorColor) || colorNotKnown(v.make, 'interior', v.interiorColor)) reasons.push('COLOR_NOT_KNOWN');
  if (v.openIdentityConflict) reasons.push('IDENTITY_CONFLICT_OPEN');
  if (v.sourceStale === true) reasons.push('SOURCE_STALE');
  return reasons;
}

export interface AccountFacts {
  platform: string;
  status: string;
  deviceStatus: string;
  deviceRevokedAt: Date | null;
  /** The account already has a listing of this vehicle that is not RETIRED. */
  listsVehicle: boolean;
  /** Listings of the account that are not RETIRED. */
  openListings: number;
  maxOpenListings: number;
  /** Create operations of the account that started in the last 24 hours of the planner clock. */
  createsInWindow: number;
  /** effectiveDailyCap for the account. */
  dailyCap: number;
  /**
   * pil-4d: a Facebook pilot account whose unattended policy is in effect for this vehicle (the setting on, the account
   * listed, its policy UNATTENDED with an acceptance_ref and CREATE_LISTING allowed, the vehicle assigned to it).
   * Absent or false: the gate holds as before. The policy's own limits are checked when the create is asked for.
   */
  pilotOpen?: boolean;
}

/** What keeps an account from taking a new listing of a vehicle, in rule order; empty when it can take one. */
export function accountProblems(a: AccountFacts): AccountProblem[] {
  const problems: AccountProblem[] = [];
  // The external gate: live Marketplace publishing is unverified (O01/O02), so only the controlled test app is open,
  // and a Facebook pilot account only for a vehicle its unattended policy lets through (pil-4d, SIMULATED until D40).
  if (!OPEN_PLATFORMS.has(a.platform) && a.pilotOpen !== true) problems.push('ACCOUNT_PLATFORM_GATED');
  if (a.status !== 'READY') problems.push('ACCOUNT_NOT_READY');
  if (a.deviceStatus === 'REVOKED' || a.deviceRevokedAt !== null) problems.push('DEVICE_REVOKED');
  if (a.listsVehicle) problems.push('ACCOUNT_LISTS_VEHICLE');
  if (a.openListings >= a.maxOpenListings) problems.push('ACCOUNT_AT_OPEN_LIMIT');
  if (a.createsInWindow >= a.dailyCap) problems.push('ACCOUNT_AT_DAILY_LIMIT');
  return problems;
}

/** What the planner knows about the account that holds a listing it wants to update or retire. */
export interface ListingAccountFacts {
  platform: string;
  status: string;
  deviceStatus: string;
  deviceRevokedAt: Date | null;
  /**
   * lst-3: a Facebook pilot account whose unattended policy lets the planner retire (RETIRE_LISTING allowed, the global
   * setting on, the account listed). Absent or false keeps it ACCOUNT_PLATFORM_GATED, as before. Updates never set it.
   */
  pilotOpen?: boolean;
}

/**
 * What keeps the account of a listing from taking an update or a retirement, in rule order; empty when it can. A
 * listing never moves to another account, so these hold the plan instead of choosing elsewhere. Caps and open-listing
 * limits apply to creates only.
 */
export function listingAccountProblems(a: ListingAccountFacts): AccountProblem[] {
  const problems: AccountProblem[] = [];
  if (!OPEN_PLATFORMS.has(a.platform) && a.pilotOpen !== true) problems.push('ACCOUNT_PLATFORM_GATED');
  if (a.status !== 'READY') problems.push('ACCOUNT_NOT_READY');
  if (a.deviceStatus === 'REVOKED' || a.deviceRevokedAt !== null) problems.push('DEVICE_REVOKED');
  return problems;
}

/** The numbers of a listing policy that set an account's daily create cap. */
export interface DailyCapPolicy {
  daily_create_cap_per_account: number;
  ramp_initial_daily_cap: number | null;
  ramp_step: number;
  ramp_step_days: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The account's daily create cap today. Without a ramp it is the policy's cap. With one, an account starts at
 * ramp_initial_daily_cap on the day of its first create and gains ramp_step every ramp_step_days after it, never above
 * the policy's cap. An account that never created (or a clock behind its first create) is on day 0.
 */
export function effectiveDailyCap(policy: DailyCapPolicy, firstCreateAt: Date | null, now: Date): number {
  const cap = policy.daily_create_cap_per_account;
  if (policy.ramp_initial_daily_cap === null) return cap;
  const elapsed = firstCreateAt === null ? 0 : Math.max(0, now.getTime() - firstCreateAt.getTime());
  const steps = Math.floor(elapsed / (policy.ramp_step_days * DAY_MS));
  return Math.min(cap, policy.ramp_initial_daily_cap + policy.ramp_step * steps);
}
