# D49: Phase 1 of the warm-up: the G10 operator saves 2 listings a day and joins groups

- **ID:** D49
- **Date:** 2026-11-23
- **Status:** Narrowed by D90 (2026-12-08: Start warm-up skips the Phase 1 group joins by default)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D49; added in commit ab087d4 (2026-11-22).

## Decision

**Phase 1 of the warm-up: the G10 operator saves 2 listings a day and joins the dealership's groups (amends D48 (a)).** Owner direction, session 98, 2026-11-23, in summary: Phase 1 is done by Dreidas as a best practice, by the automated G10 operator (the AI), not to impersonate a person or evade anything; it is a light amount of engagement, a couple of saves plus joining the groups the cars will later be posted in (a later update); and this scope is the owner's decision, not engineering's. (a) During warm-up Phase 1 (the first 2 days after Start warm-up, D48), the G10 operator (the worker's Facebook adapter, in the account's own browser, profile and display) does exactly two kinds of action for the account: SAVE_LISTING, saving Marketplace vehicle listings near the account's city, 2 a day; and JOIN_GROUP, joining buy-and-sell groups from the dealership's group list that a Dreidas admin or the dealership's admin keeps in the dashboard (the groups the later group-posting update will post cars in), up to 3 a day. Both inside the D48 posting windows, at least 30 minutes apart. (b) The scope is the owner's: saves and group joins only; the operator does not like, comment or message anyone (not requested). A group that asks membership questions or needs anything other than a plain Join is left for a person (shown on the dashboard), never answered by the operator. (c) Unchanged: the pilot gate (Facebook posting switch on, Start warm-up by a Dreidas admin, D47), the attempt ledger (durable attempt, MAYBE_SENT/UNKNOWN reconciliation, no blind retries), account isolation, and stop-on-challenge: any Facebook checkpoint, restriction or identity screen pauses the account as today (M10). The skip-Phase-1 option (D48) skips these too. (d) D48 (a)'s sentence that the system never does Phase 1's actions is superseded for these two kinds; the rest of D48 stands. The owner reports that Meta representatives said this is fine; recorded as the owner's statement (no written Meta document in the repo). O01/O02 stay EXTERNALLY_DEPENDENT.

## Notes and precedence

2026-11-23, owner in session 98, summarized above. Recorded by doc-25. Spec: `docs/specs/DEALERSHIP_SETUP_AND_WARMUP.md`. Build tasks: pil-phase1-saves-groups-cloud, wkr-phase1-saves-groups-operator, dsh-phase1-groups (not built yet)
