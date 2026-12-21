# D33: Synthetic test-only CRM writes to the pilot GHL location are authorized under preconditions

- **ID:** D33
- **Date:** 2026-11-13
- **Status:** Narrowed by D66 (real buyers allowed at the Pilot Dealer pilot location)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D33; added in commit d8c0325 (2026-11-13).

## Decision

Synthetic test-only CRM writes to the pilot location are authorized (a synthetic contact, opportunity and test appointment, their verification, and cancelling the test appointment) only when all of these hold first: (1) independent tests and QA for the operation are green; (2) workflows and the test calendar's notification settings are rechecked; (3) the test cannot send SMS, email or other customer communication; (4) only clearly labelled Dreidas synthetic test records; (5) no real customer phone or email; (6) no existing non-test record altered; (7) every write and read-back auditable; (8) only records this test created may be cancelled or cleaned up. **Not authorized:** real Marketplace messaging, real customer sync, changes to dealership workflows, production activation

## Notes and precedence

2026-11-13, owner in conversation. The live run is an operator step with `scripts/ghl/live-verify.ts`; how the tool and the operator check each precondition: `docs/ops/GHL_PILOT.md` §4
