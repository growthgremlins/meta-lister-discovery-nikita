# D58: A new listing that was never sent is not a post

- **ID:** D58
- **Date:** 2026-12-03
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D58; added in commit 0158457 (2026-12-03).

## Decision

**A new listing that was never sent is not a post: it uses up no daily number, hourly cap or spacing.** Owner direction, 2026-12-03, in summary: a create that never posted does not count, and this does not bend the warm-up rule. Context: the Pilot Dealer account's first unattended create was stopped by the box before anything reached Facebook, and the limits would have held the account until the next day. Meaning: a create that ended FAILED having provably sent nothing counts toward no limit; one that may have reached the platform still counts. Engineering guard added by the session, not the owner's words: at most 3 such stopped creates per account per day and 10 minutes between a stop and the next try, so a repeating fault cannot open the platform every minute.

## Notes and precedence

Narrows how D48's limits count; the limits themselves are unchanged. Task fix-not-sent-create-not-counted.
