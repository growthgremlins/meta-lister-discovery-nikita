import { STATUS_REASON_WORDS } from './words.js';

/*
 * Plain words for the listing, exception, account, device and policy pages (task dsh-2-listing-exception-pages).
 * Codes stay in the database and in small print next to the words, so support can still search for them. Callers
 * escape the result. A test keeps the planner, ops-1 account and diagnostics maps complete.
 */

export const PLAN_STATES = ['PROPOSED', 'HELD', 'QUEUED', 'DONE', 'CANCELLED', 'FAILED', 'SUPERSEDED'] as const;
export const PLAN_INTENTS = ['CREATE', 'UPDATE', 'RETIRE'] as const;

export const PLAN_STATE_WORDS: Readonly<Record<string, string>> = {
  PROPOSED: 'Waiting for approval',
  HELD: 'Waiting (held)',
  QUEUED: 'Sent to the box',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
  FAILED: 'Stopped',
  SUPERSEDED: 'Replaced by a newer plan',
};

export const PLAN_INTENT_WORDS: Readonly<Record<string, string>> = {
  CREATE: 'Publish',
  UPDATE: 'Update details',
  RETIRE: 'Take down',
};

/** Why a plan is held (listing_plans.hold_reasons): the codes of src/cloud/services/listing-planner/eligibility.ts. */
export const HOLD_REASON_WORDS: Readonly<Record<string, string>> = {
  VIN_INVALID: 'The VIN is missing or not a valid 17-character VIN.',
  YEAR_MAKE_MODEL_MISSING: 'Year, make or model is missing.',
  PRICE_MISSING: 'The price is missing.',
  MILEAGE_MISSING: 'The mileage is missing.',
  NO_ACTIVE_PHOTO: 'The vehicle has no photo.',
  ONLY_STOCK_PHOTOS: "The website only shows the maker's stock pictures. It is listed once the dealership's own photos are on the website.",
  ONLY_SHARED_PHOTOS: "The website only shows the dealership's ad picture, not this car. It is listed once the car's own photos are on the website.",
  COLOR_MISSING: 'The website gives no outside color or no inside color, and Facebook does not take a car without both. It is listed once the website has them.',
  COLOR_NOT_KNOWN: "The website's name for the outside or inside color does not say which color it is, so Facebook's form cannot be filled in. It is listed once the website's name has a plain color in it, such as Electric Storm Blue.",
  NOT_A_USED_CAR: 'This dealership posts used cars only (Listing policy), and this is a new car or its condition is not known.',
  IDENTITY_CONFLICT_OPEN: 'A data issue says this may be a different car. Resolve it on the Data issues page.',
  SOURCE_STALE: 'The inventory source has not been read successfully for a while.',
  NO_ELIGIBLE_ACCOUNT: 'No account can take it right now.',
  ACCOUNT_PLATFORM_GATED: 'The account is not on testmarket, and the Facebook pilot gate is not open for this work (pilot list, assigned vehicle or unattended policy).',
  ACCOUNT_NOT_READY: 'The account needs its salesperson.',
  DEVICE_REVOKED: 'The box of the account was turned off.',
  ACCOUNT_IN_DOUBT: 'Meta Lister is checking whether an earlier job on this account happened.',
  ACCOUNT_LISTS_VEHICLE: 'The account already lists this vehicle.',
  ACCOUNT_AT_OPEN_LIMIT: 'The account holds as many listings as the policy allows.',
  ACCOUNT_AT_DAILY_LIMIT: 'The account has reached its daily limit of new listings.',
  ACCOUNT_WAITING_SPACING: 'The account waits for the spacing between new listings (hourly limit or minimum gap).',
  ACCOUNT_CREATES_STOPPED: 'The box stopped several new listings on this account today before anything was sent. See Problems for the reason.',
  WAITING_RECONCILIATION: 'Meta Lister is checking whether the last change to this listing happened.',
  REJECTED_BY_STAFF: 'Rejected by staff. It is planned again when the vehicle changes.',
  CREATE_NOT_SENT_TWICE:
    'This car was tried twice and did not go up (open the failed jobs on the Problems page to see why). It is planned again when the vehicle changes.',
  // #454: the two unresolved publications (eligibility.ts).
  CREATE_STOPPED_DURING_PUBLISH:
    "The box stopped this car's post after it had started publishing, so it may be on Facebook. It is not posted again by itself: someone needs to check the salesperson's Marketplace listings.",
  CREATE_OUTCOME_UNKNOWN: 'Meta Lister does not know yet whether this car went up on Facebook and keeps checking. It is not posted again until that is known.',
};

/** The approval mode of a dealership's listing policy (migration 0014_listing_approval). */
export const APPROVAL_MODE_WORDS: Readonly<Record<string, string>> = {
  AUTO: 'Publish new vehicles by itself',
  APPROVE: 'Staff approve each new vehicle first',
};

/** Which cars a dealership posts, and in which order (listing_policies.vehicle_condition and vehicle_order, D92). */
export const VEHICLE_CONDITION_WORDS: Readonly<Record<string, string>> = {
  ANY: 'New and used cars',
  USED: 'Used cars only (certified included)',
};
export const VEHICLE_ORDER_WORDS: Readonly<Record<string, string>> = {
  NEWEST_YEAR: 'Newest model year first',
  LOWEST_PRICE: 'Lowest price first',
};
/** The cover background of a car without a background setting of its own (listing_policies.default_background). */
export const DEFAULT_BACKGROUND_WORDS: Readonly<Record<string, string>> = {
  NONE: 'No background',
  curb: 'Street',
};
/** listing_policies.leave_out_shared_photos, as the form names its two values. */
export const SHARED_PHOTOS_WORDS: Readonly<Record<string, string>> = {
  KEEP: 'Keep',
  LEAVE_OUT: 'Leave out',
};

/** Why an approval was refused, besides the hold reasons above (src/cloud/services/listing-planner/approval.ts). */
export const PLAN_REFUSAL_WORDS: Readonly<Record<string, string>> = {
  VEHICLE_NOT_IN_STOCK: 'The vehicle is no longer in stock. Nothing was sent.',
  INVENTORY_NOT_PRESENT: 'The vehicle is no longer in its inventory feed. Nothing was sent.',
  ALREADY_LISTED: 'The vehicle already has the listings its policy asks for. Nothing was sent.',
  NOT_PROPOSED: 'This plan no longer waits for approval. Reload the page to see what changed.',
  ...HOLD_REASON_WORDS,
};

/** Account status reasons set by onboarding and revocation (ops-1: src/cloud/services/onboarding.ts, devices.ts). */
export const OPS_STATUS_REASON_WORDS: Readonly<Record<string, string>> = {
  DEVICE_REVOKED: 'Its box was turned off (revoked). Move the account to a new box.',
  MOVED_TO_NEW_DEVICE: 'Moved to a new box. The salesperson needs to sign in there once.',
  REENABLED: 'Turned back on. Sign in again or mark it ready once you know it is fine.',
  DISABLED_BY_STAFF: 'Turned off by staff.',
  // D69: a job found Facebook's block or "going too fast" page. Nothing runs for the account until staff marks it ready.
  FACEBOOK_ACCOUNT_RESTRICTED: 'Facebook has blocked or slowed this account for now. Nothing runs for it. When Facebook lets the salesperson use Marketplace again, mark the account ready.',
};

/** Every account status reason the dashboard knows. */
export const ACCOUNT_REASON_WORDS: Readonly<Record<string, string>> = { ...STATUS_REASON_WORDS, ...OPS_STATUS_REASON_WORDS };

/** Why the oldest waiting job of an account has not been picked up (WaitReason in src/cloud/services/diagnostics.ts). */
export const WAIT_REASON_WORDS: Readonly<Record<string, string>> = {
  DEVICE_REVOKED: 'Its box was turned off (revoked).',
  DEVICE_OFFLINE: 'Its box is offline.',
  ACCOUNT_NOT_READY: 'The account needs its salesperson.',
  ACCOUNT_BUSY: 'The account is busy with another job.',
  TARGET_UNKNOWN: 'Meta Lister is checking whether an earlier job for the same thing happened.',
  READY_TO_CLAIM: 'Ready: the box picks it up at its next check.',
};

export const STRATEGY_WORDS: Readonly<Record<string, string>> = {
  LEAST_LOADED: 'The account with the fewest listings',
  ROUND_ROBIN: 'Each account in turn',
  PINNED: 'Always one account',
};

/** What to do next, per kind of exception row. */
export const NEXT_STEP = {
  UNKNOWN_JOB: 'Nothing: Meta Lister keeps looking. Do not redo it by hand.',
  FAILED_JOB: 'Read the reason. Nothing was sent; fix the cause, then the planner or staff can try again.',
  HELD_PLAN: 'Fix the reason shown. The planner tries again by itself.',
  ACCOUNT_NEEDS_ATTENTION: 'Ask the salesperson to sign in ("Sign in this account").',
  ACCOUNT_DISABLED: 'Turned off on purpose. Turn it back on only when the salesperson is ready.',
  DEVICE_NEVER: 'Finish setting up the box: it has never connected.',
  DEVICE_OFFLINE: 'Check that the box is powered on and has internet.',
  DEVICE_REVOKED: 'Move its accounts to a new box. A revoked box cannot come back.',
  SOURCE_FAILING: 'Open the source and read why the last read failed.',
  SOURCE_STALE: 'Open the source and start a read, or check its settings.',
  CANDIDATE_OPEN: 'Open Data issues and resolve or ignore it.',
} as const;

/** Revoking a box and changing a listing policy are for admins; an operator sees this instead. */
export const ADMIN_ONLY = 'Only an admin can do this. Ask an admin of your dealership group.';
export const ALREADY_REVOKED = 'This box is already turned off (revoked). A revoked box cannot be turned back on.';
export const CONFIRM_REVOKE = 'Tick "Yes, turn this box off" to confirm.';
