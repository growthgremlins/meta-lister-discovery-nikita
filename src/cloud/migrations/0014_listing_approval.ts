// Listing plan approval per dealership (program task lst-2-plan-approval). The owner wants an operator to approve the
// first listing plans of a new dealership before anything is published, then let routine work run by itself (D02).
//
// - listing_policies.approval_mode: AUTO (the planner queues new creates by itself, as before this migration) or
//   APPROVE (a new create plan that could be queued waits as PROPOSED until staff approve it). Updates and
//   retirements of listings that are already out never wait, in either mode. The default AUTO keeps every existing
//   dealership, and every policy row created later without a mode, exactly as it was.
export const sql = /* sql */ `
ALTER TABLE listing_policies ADD COLUMN approval_mode text NOT NULL DEFAULT 'AUTO'
  CONSTRAINT listing_policies_approval_mode CHECK (approval_mode IN ('AUTO', 'APPROVE'));
`;
