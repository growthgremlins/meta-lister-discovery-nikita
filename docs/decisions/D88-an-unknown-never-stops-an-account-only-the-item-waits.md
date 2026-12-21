# D88: An UNKNOWN never stops an account; only the item waits, and a run of them starts a check, then an admin card

- **ID:** D88
- **Date:** 2026-12-06
- **Status:** Amended by D94 (every UNKNOWN is checked, not only a run of them)
- **Status in the original record:** owner answer in an interactive session, 2026-12-06
- **Source:** Owner, 2026-12-06, in the session that opened issue #369 (part 1) and #370 (part 2)
- **Supersedes:** #354 / PR #358 AC2 ("a listing UNKNOWN still holds the account's creates")

## Decision

The owner's direction, in summary: an UNKNOWN does not stop the system; after 3 in a row, or more than 10% of a day's results, the AI operator checks by hand while everything keeps running; if it cannot confirm, the admin is asked in the dashboard and Dreidas decides whether to stop.

Then, choosing between a per-account and a per-dealership version: the cheaper one, per account.

What it means:
- An UNKNOWN job or IN_DOUBT operation, of any kind, never holds its account or the system. Only the one thing it is
  about waits: that car's listing (the planner's `WAITING_RECONCILIATION`), or that buyer's chat (`claimJob` hands out
  nothing for a target that has an UNKNOWN job). Nothing is ever blindly retried.
- Unknown watch, per account: when the account's last 3 finished side-effect jobs all ended UNKNOWN, or more than 10%
  of its side-effect jobs that finished in the last 24 hours ended UNKNOWN, Meta Lister starts the read-only check by
  itself (#369 part 1: the scripted VERIFY_OPERATION; #370 part 2: an AI look at the after-action picture). Everything
  keeps running.
- If the check cannot confirm, a card on the dashboard asks the admin to pause the account or keep going. Nothing
  pauses by itself; only the admin's button does.
