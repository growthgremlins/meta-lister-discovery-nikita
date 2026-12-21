# D66: Connect the calendar for the Pilot Dealer pilot; real Marketplace buyers may go into GHL

- **ID:** D66
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D66; added in commit 151d092 (2026-12-03).

## Decision

**Connect the calendar for the Pilot Dealer pilot; real Marketplace buyers may go into GHL.** Owner direction, 2026-12-04, after being told that real booking needs the GHL calendar connected and "your OK for real buyers to go into GoHighLevel" (the earlier approval, D33, covered synthetic records only), in summary: make a calendar connection; real buyers are approved to go into GHL. This replaces, for the Pilot Dealer pilot location only, the parts of D31 and D33 that kept real buyers out. As built: the assistant writes a real buyer to GHL (contact, stage, booking) only with `META_LISTER_ASSISTANT_REAL_CUSTOMER_WRITES=enabled` and `META_LISTER_GHL_PILOT_LEADS=enabled`, and only for a READY Facebook account whose posting switch is on. Every other wall stays. Note, plainly: the link is stored with the code's labels `sandbox` and `TESTMARKET` because those are the only ones under which the code writes; the location is the dedicated pilot location "Pilot Toyota of Fairview (New)", and the buyers are real. The owner did not name a calendar: the existing one, "Dreidas Test Drive (TEST)", is used until the owner supplies a salesperson's calendar.

## Notes and precedence

2026-12-04, owner in the box-2 live-run session, summarized above
