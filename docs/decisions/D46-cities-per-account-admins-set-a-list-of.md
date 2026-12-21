# D46: Cities per account

- **ID:** D46
- **Date:** 2026-11-21
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D46; added in commit 5ceaf2e (2026-11-20).

## Decision

**Cities per account.** Admins set a list of allowed cities per salesperson account in the dashboard. Each new listing of that account uses the next city in rotation. The worker types it into Facebook's Location field and stops before Publish if the form shows another city. The city is part of the payload the owner approves. One listing per vehicle per account is unchanged (no posting one car in several cities from one account); limits unchanged. Facebook's live Location field is UNVERIFIED until the first approved live post with a city

## Notes and precedence

2026-11-21, owner in session 98, in summary: staff see each person's headed browser in the dashboard whether it is active or not, reach the dashboard through a proper link not tied to the owner's IP, get more control through it, and choose which cities each person's accounts post to. Owner answers the same day (multiple choice): access = "Public web address" (not the private Tailscale link); who may watch and take control of the live browsers = "Admins only"; cities = "List per person, rotate"; send to the coordinator = yes. Recorded by doc-15. Tasks: cty-1, cty-2
