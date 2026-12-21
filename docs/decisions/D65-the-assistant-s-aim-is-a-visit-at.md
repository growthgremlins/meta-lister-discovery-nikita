# D65: The assistant's aim is a visit at a set time, not a phone number

- **ID:** D65
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D65; added in commit 4cf5e42 (2026-12-03).

## Decision

**The assistant's aim is a visit at a set time, not a phone number; it suggests times and does not leave it open-ended.** Owner direction, 2026-12-04, after the live assistant asked a test buyer for a phone number, in summary: the bot is too focused on getting a phone number; its focus is booking the buyer onto the calendar, and booking within service hours does not mean leaving it open-ended: it suggests times. As built: until a time is agreed every reply offers two listed times; a phone number is asked for only after a time is agreed (or when the buyer asks to be called). With a calendar connected the times are its free times and an agreed one is booked. **With no calendar connected (the Pilot Dealer pilot cloud today) the times come from the dealership's hours on file, nothing is booked, the reply never says it is, and the agreement is put on record (`ASSISTANT_VISIT_AGREED`).** Booking onto a calendar still needs the calendar connection, an owner step.

## Notes and precedence

2026-12-04, owner in the box-2 live-run session, summarized above
