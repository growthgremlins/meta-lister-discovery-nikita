// The listing planner (program tasks lst-1a-planner-core and lst-1b-change-planning): eligibility rules, account
// assignment, the per-dealership listing policy, planListings itself (creates, updates and retirements), the loop
// that runs it, and staff approval of create plans (lst-2-plan-approval). Testmarket only; see planner.ts for what a run does and never does.
export {
  approveAllPlans,
  approvePlan,
  PlanApprovalRefused,
  planDealershipNow,
  rejectPlan,
  type ApproveAllResult,
  type ApprovedPlan,
} from './approval.js';
export { chooseAccounts, type AssignmentInput, type AssignmentStrategy, type Candidate } from './assign.js';
export {
  ACCOUNT_PROBLEMS,
  accountProblems,
  CREATE_NOT_SENT_TWICE,
  CREATE_OUTCOME_UNKNOWN,
  CREATE_STOPPED_DURING_PUBLISH,
  effectiveDailyCap,
  listingAccountProblems,
  NO_ELIGIBLE_ACCOUNT,
  REJECTED_BY_STAFF,
  VEHICLE_HOLD_REASONS,
  vehicleHoldReasons,
  WAITING_RECONCILIATION,
  type AccountFacts,
  type AccountProblem,
  type DailyCapPolicy,
  type ListingAccountFacts,
  type SkipReason,
  type VehicleFacts,
  type VehicleHoldReason,
} from './eligibility.js';
export { planAllDealerships, startListingPlanner, type ListingPlannerLoop, type PlanAllResult } from './loop.js';
export { PHASE1_HOLDS, PHASE1_KIND_HOLDS, planPhase1, type Phase1Held, type Phase1Queued, type Phase1Run } from './phase1.js';
export { planListings, type PlanRun, type WaitingListing } from './planner.js';
export {
  APPROVAL_MODES,
  DEFAULT_LISTING_POLICY,
  getListingPolicy,
  setListingPolicy,
  type ApprovalMode,
  type ListingPolicyValues,
} from './policy.js';
