# D42: Ship decisions of 2026-11-20: lean ship, autoposting on 4 accounts, network Both

- **ID:** D42
- **Date:** 2026-11-20
- **Status:** Amended by D47 (no account cap)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D42; added in commit 4b8c1b2 (2026-11-20).

## Decision

**Ship decisions of 2026-11-20: lean ship, autoposting on 4 accounts, network Both.** The owner accepts S3's publish on their own check and declines to confirm identity on their own account (it is removed from the box before shipping, S11); S10 is decided as Both; the target is shipping the box and autoposting on 4 Pilot Dealer accounts; the owner wants no further tests for their own sake; the remaining work is operational. Nothing is promoted to PASS: S4–S8 are NOT RUN, and S3's system read-back is still UNKNOWN

## Notes and precedence

2026-11-20, owner in conversation (interactive session 98), in summary: (a) identity confirmation is skipped because posting works and is checked; Ethernet or Wi-Fi at Founder B's should not change anything; the lean machine is ready to ship and autopost on 4 accounts; (b) overnight, do productive ship-readiness work and git hygiene, not low-value tests on code already trusted; (c) answers to two questions: internet at Founder B's = "Both" (a USB Ethernet adapter, because the G10's built-in RTL8125 port has no working driver on kernel 6.8 (G10_NETWORK.md), and the dealership Wi-Fi added before shipping); ship prep = "Yes, do all three" (1: install the latest worker and one read-only look at the owner's Selling page; 2: move the box onto the tailnet, the owner approving with Tailscale; 3: right before shipping remove the owner's Facebook account from the box and leave four clean profiles, after checking with the owner first). Meaning (stated without promoting anything to PASS): S3 is OWNER ACCEPTED on the owner's own check (the RAV4 is on their Selling page, held by Facebook's identity notice); identity confirmation is declined for the owner's account; S10 is OWNER DECIDED: Both; S4–S8 stay NOT RUN and are neither passed nor waived. Precedence: refines D40 (4 accounts, within D14's 2–4) and the S10 acceptance route; the unattended policy is still activated by the owner per account (D40), only after its acceptance tests. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
