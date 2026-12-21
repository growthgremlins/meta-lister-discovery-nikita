# D53: Replies to buyers start in review: a person sends, edits or skips each draft

- **ID:** D53
- **Date:** 2026-12-01
- **Status:** Narrowed by D64 (automatic replies for the Pilot Dealer pilot account)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D53; added in commit ff3f65f (2026-12-01).

## Decision

**Replies to buyers start in review: the assistant drafts each reply, a person sends, edits or skips it on the dashboard.** Owner direction, 2026-12-01, in summary: (a) acceptable as long as approving each draft is reliable and easy to reach; (b) everything can be done on the dashboard, which must look intuitive and professional. Meaning: day one is REVIEW mode. Nothing reaches a buyer until a signed-in person presses Send on the dashboard, and there is no command-line step in that flow. A reply mode per account (Off by default, Review each reply, Automatic = the unchanged pil-5a path), set by admins on the Accounts page (also the admin CLI `reply-mode`), every change audited; a Replies page with one card per waiting reply (Send, Skip, Draft again), a waiting count in the menu, buyer text and drafts never in logs or audit data; the inbox read every 10 minutes for REVIEW and AUTO accounts behind `META_LISTER_INBOX_SCHEDULE=enabled`. Reading the inbox marks buyer conversations read in the salesperson's Facebook inbox (observed 2026-11-30); the dashboard says so. Booking from review, SMS and changes to AUTO or the send limits are not part of it.

## Notes and precedence

2026-12-01, owner in the program backlog brief, summarized above. Recorded by dsh-reply-review (`src/cloud/services/reply-drafts.ts`, `src/cloud/dashboard/replies-page.ts`, migration 0036, `docs/ops/REPLY_REVIEW.md`)
