# D61: Messaging runs at any hour; the posting windows are for new listings only

- **ID:** D61
- **Date:** 2026-12-03
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D61; added in commit 61579f7 (2026-12-03).

## Decision

**Messaging runs at any hour; the posting windows are for new listings only.** Owner direction, 2026-12-03, in summary: messaging runs 24/7, not on a schedule, so the chat bot can be tested on Founder B's listing. Reading buyers' messages, drafting, sold follow-ups and automatic replies no longer wait for an account's active hours; the replies-per-hour number, the reply mode (Off, Review, Automatic), every stop and every Facebook gate stay.

## Notes and precedence

2026-12-03, owner in the box-2 live-run session, summarized above. Test: `test/cloud.reply-review.test.ts`
