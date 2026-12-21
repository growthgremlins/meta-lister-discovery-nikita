# D37: Inbox reads and replies go through our own worker-controlled, signed-in browser session

- **ID:** D37
- **Date:** 2026-11-18
- **Status:** Narrowed by D70 (read and answered through the Messenger pop-up, not the Marketplace inbox page)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D37; added in commit 39d60b9 (2026-11-18).

## Decision

**Inbox reads and replies go through our own worker-controlled, signed-in browser session.** The worker reads the account's Marketplace inbox and sends replies with Playwright on that account's own persistent profile, not through an extension. The original Store extension stays the listing execution path (D35). Account isolation, cloud scheduling (the cloud job ledger is the only scheduler), the durable attempt ledger, read-back and no blind retries stay. The earlier bridge inbox code is audited for reusable contracts and tests only. Order: inbox reading first, then verified reply sending

## Notes and precedence

2026-11-18, owner in conversation (interactive session meta-lister-platform-ed), in summary: inbox approved; the original Store extension stays the listing path (D35); inbox reads and replies go through the existing worker-controlled, signed-in browser session, keeping account isolation, cloud scheduling, the durable attempt ledger, read-back and no blind retry; reuse what fits from the earlier bridge inbox contracts and tests without switching listing back to the bridge or running two schedulers; build and test reading first, then verified sending. Precedence: narrows nothing in D35; it adds the inbox and reply method. The D34 bridge build stays a rollback path for listing only and is not switched back on. A reply whose outcome is not known is UNKNOWN and is settled only by reading the thread; a logged-out, checkpoint or restriction page pauses the account (M10). Every inbox selector and phrase is UNVERIFIED against live Facebook until a supervised live run. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
