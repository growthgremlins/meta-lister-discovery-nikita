# D63: When the price on the dealer's vehicle page differs from our inventory price, the dealer page wins

- **ID:** D63
- **Date:** 2026-12-03
- **Status:** Current (not built yet on 2026-12-04)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D63; added in commit 5debdbb (2026-12-03).

## Decision

**When the price on the dealer's vehicle page differs from our inventory price, the dealer page wins: our inventory price is updated and the car is still posted.** Owner direction, 2026-12-03, about a create that stops at the form check on Price, in summary: update our inventory price and still post. NOT BUILT YET (2026-12-04). Intended build: the box reports the price the form showed with its Price-only refusal; the cloud takes it as the vehicle's price until the source price itself changes; the planner then queues the create again with that price, so the form check and the read-back keep comparing against one price.

## Notes and precedence

2026-12-03, owner in the box-2 live-run session, summarized above. Seen once: 2025 GMC Sierra 2500 HD [stock no.], inventory $58,081, vehicle page $57,856
