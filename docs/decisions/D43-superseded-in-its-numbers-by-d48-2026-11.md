# D43: Pilot warm-up: phase one only, 2 listings per account per day, for the first 3 days

- **ID:** D43
- **Date:** 2026-11-20
- **Status:** Superseded by D48
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D43; added in commit b9a33a0 (2026-11-20).

## Decision

**SUPERSEDED IN ITS NUMBERS BY D48 (2026-11-23). Pilot warm-up: phase one only, 2 listings per account per day, for the first 3 days.** (1) Each pilot account's unattended policy starts with phase one only: a ramp of 2 CREATE_LISTING per day (`daily_ramp` `[{"CREATE_LISTING":2},{"CREATE_LISTING":2},{"CREATE_LISTING":2}]`; the policy holds the last entry for later days, so it stays at 2), 0 replies per hour, and the documented default active hours 09:00 to 18:00 dealership time. (2) The step to 4 per day is NOT configured: it needs a new owner decision after the first 3 days (raising a limit restarts the ramp at day 1, audited LIMITS_WIDENED, `docs/ops/PILOT_FACEBOOK_GATE.md`). (3) Nothing else changes: approvals, the one-car-at-a-time rule per account, UNKNOWN handling, the identity-hold pause and the stops

## Notes and precedence

2026-11-20, owner in conversation (interactive session 98), in summary: install it and follow the offered warm-up, with phase one lasting only 3 days. The warm-up session 98 had offered: 2 listings (CREATE_LISTING) per account per day for the first 3 days, then 4. Precedence: sets the ramp numbers per account that D40 left configurable; refines D42 (autoposting on 4 accounts). The unattended policy is still switched on per account by the owner (D40). Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT Numbers superseded by D48: the ramp, windows, hourly cap and spacing now follow the owner's Best Practices sheet; the "step to 4 needs a new owner decision" in (2) is answered by D48's ramp
