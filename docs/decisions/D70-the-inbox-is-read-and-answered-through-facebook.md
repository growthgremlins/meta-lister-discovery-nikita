# D70: The inbox is read and answered through Facebook's Messenger pop-up, not the Marketplace inbox page

- **ID:** D70
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** OWNER-CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D70; added in commit fb3c0ee (2026-12-04).

## Decision

**The inbox is read and answered through Facebook's Messenger pop-up, not the Marketplace inbox page.** Owner direction, 2026-12-04, in summary: stop using the page and use only the pop-up; for the structure probe, use of Founder B's account and the install were approved. Why: the page reader loads `/marketplace/inbox/` once per conversation it opens and again per reply, and Facebook blocked the pilot account from that page twice on 2026-12-04. As built (branch `task/inbox-popup`): worker setting `META_LISTER_INBOX_VIA=popup` (the service file's default; `page` goes back). The list is the Messenger panel's Marketplace row and the list it opens inside the panel; no page is loaded except Facebook's home page once when the tab is elsewhere. A thread keeps its id (listing + buyer), so leads do not change. SEEN LIVE 2026-12-05 by the probe: the button, the panel, the Marketplace row, the list's rows. UNVERIFIED: that a click on a row opens the chat box the page opens, and the box's Close button; the first live read is a supervised one. Not for getting around a block: an account Facebook has blocked stays paused (D69).
