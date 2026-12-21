# D36: An empty seller's list counts as "no listings" for the Store-UI duplicate precheck

- **ID:** D36
- **Date:** 2026-11-18
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D36; added in commit bfdd853 (2026-11-18).

## Decision

**An empty seller's list counts as "no listings" for the Store-UI duplicate precheck.** The owner's test account has no active Marketplace listing, and the earlier rule (an empty list fails closed as `STORE_UI_FIND_UNAVAILABLE`) would block its first create. The reader now answers "no listings" only when the selling page stays empty for the whole read window (15 s): on `/marketplace/you/selling`, no login, challenge or restriction, the last snapshot readable, and no snapshot ever showing a card or any `/marketplace/item/` link. A card that showed and went away, or an item link whose card cannot be read, still fails closed.

## Notes and precedence

2026-11-18, owner in conversation, in summary: waive that rule and continue (answer to how the first listing should pass the empty-list check, after confirming the account has zero listings). Relaxes the fail-closed empty-list rule recorded at the review of PR #135 (N1). Residual risk: a duplicate listing if the real page renders its cards after the read window; the selectors stay UNVERIFIED against live Facebook. Cloud job and business-operation dedupe, the colleague-registry check and the pil-3 sha-bound approval per CREATE_LISTING stay
