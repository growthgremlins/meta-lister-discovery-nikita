# D69: Fast replies come from watching the open page, not from a fast timer

- **ID:** D69
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** OWNER-CONFIRMED (the request); limits are engineering
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D69; added in commit a1e29d4 (2026-12-04).

## Decision

**Fast replies come from watching the open page, not from a fast timer; a Facebook block stops the account.** Owner direction, 2026-12-04, in summary: replies should reach leads instantly; build the instant watcher. As built (branch `task/instant-inbox-watcher`): (1) between jobs the worker looks every 3 seconds at the unread count Facebook itself shows on an account's open page (tab title, Messenger button): one read-only script, no page load, no click, no message text or name read (`src/worker/inbox-watch.ts`); when the count goes up it asks the cloud (`POST /v1/device/inbox-hint`), and the cloud queues one ordinary `SYNC_INBOX` under the timed read's conditions plus limits: 45 seconds after the last read was asked for, at most 15 reads an hour per account. Cloud switch `META_LISTER_INBOX_HINTS=enabled` (default off); worker switch `META_LISTER_INBOX_WATCH=off` (default on, harmless while the cloud is off). (2) A job that ends `FACEBOOK_ACCOUNT_RESTRICTED` puts the account in Needs attention; nothing is handed out for it until staff marks it ready. (3) `META_LISTER_INBOX_SCHEDULE_ACCOUNT_SECONDS` accepts 300 to 3600 seconds only; this ends D64's 30 second timer for good. UNVERIFIED: that Facebook's idle open page shows a new Marketplace message without a reload, and Facebook's real limits; the 45 s / 15 an hour numbers are an engineering choice, not a known safe value. Not a way around a block: a blocked account is paused, not watched.
