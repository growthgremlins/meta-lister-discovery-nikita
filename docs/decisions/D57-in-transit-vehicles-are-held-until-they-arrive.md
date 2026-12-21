# D57: In-transit vehicles are held until they arrive

- **ID:** D57
- **Date:** 2026-12-02
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D57; added in commit 5e22df2 (2026-12-02).

## Decision

**In-transit vehicles are held until they arrive.** Owner direction, 2026-12-02: the in-transit question in D56 (a) and answer 3 in D56 (b), hold until arrival (chosen over posting the car marked in transit). Meaning: a vehicle the dealership website marks as in transit is imported with its own status, shown on the dashboard, and is not planned or posted until the website shows it arrived. It is never offered as a similar in-stock vehicle in a D56 follow-up. How each website marks a car in transit is read per source and is not verified for any dealership yet. Website reading stays under D24 and the D53 inventory mandate.

## Notes and precedence

2026-12-02, owner present in the interactive session meta-lister-platform box2-live-run, summarized above. Spec: `docs/specs/SOLD_PAGE_AND_FOLLOW_UP.md`. Build task: inv-in-transit-status
