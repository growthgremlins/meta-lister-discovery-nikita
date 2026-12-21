# D64: For now the Pilot Dealer pilot account's inbox is read every 30 seconds and its replies go out automatically

- **ID:** D64
- **Date:** 2026-12-03
- **Status:** Superseded in part by D69 (the 30-second timer ended for good); the automatic replies stand
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D64; added in commit 095ace9 (2026-12-03).

## Decision

**For now the Pilot Dealer pilot account's inbox is read every 30 seconds and its replies go out automatically.** Owner direction, 2026-12-03, after being told a read takes about a minute and opens every conversation, in summary: set Founder B's account to 30 seconds for now for chat testing, and to automatic. A temporary test setting for that one account (`META_LISTER_INBOX_SCHEDULE_ACCOUNT_SECONDS`), not the default: every other account stays at 10 minutes and Review. Automatic replies go only to conversations about a listing the system posted.

## Notes and precedence

2026-12-03, owner in the box-2 live-run session, summarized above
