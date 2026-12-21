# D62: A post counts as ours when the box clicked Publish and exactly one matching listing then shows

- **ID:** D62
- **Date:** 2026-12-03
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D62; added in commit 2ab0d4d (2026-12-03).

## Decision

**A post counts as ours when the box clicked Publish and exactly one listing with the same year, make, model and price then shows on that account's selling page.** Asked 2026-12-03 in those words, with the risk named (a hand-posted identical truck at the identical price); owner answer: yes. Applies only to a create whose own attempt ended `STORE_PUBLISHED_LISTING_ID_UNAVAILABLE` and whose look-again differs in nothing but `not_identified`; two matching listings stay refused as ambiguous.

## Notes and precedence

2026-12-03, owner in the box-2 live-run session. Code: `publishedOnlyCard` in `src/cloud/services/jobs.ts`
