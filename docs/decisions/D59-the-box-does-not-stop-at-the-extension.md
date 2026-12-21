# D59: The box does not stop at the extension's "Check before you publish" colleague warning

- **ID:** D59
- **Date:** 2026-12-03
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D59; added in commit 9796411 (2026-12-03).

## Decision

**The box does not stop at the extension's "Check before you publish" colleague warning.** Owner direction, 2026-12-03, in summary: the warning does not matter; as a rule, the box does not stop at "Check before you publish". Context: two unattended creates on the Pilot Dealer account (a 2026 Tundra and a 2023 Lexus GX 460) were stopped with a filled form because the Store extension reported that a colleague had already posted or filled the vehicle. Meaning: that warning never stops a post; it is recorded on the job as STORE_COLLEAGUE_LISTED. The session also made the registry not answering (STORE_REGISTRY_UNCHECKED) non-blocking, as the same question unanswered: an engineering reading, not the owner's words. Two salespeople of one dealership may therefore list the same vehicle.

## Notes and precedence

Changes the str-era fail-closed rule for these two banner texts only; every other banner rule stands. Task fix-not-sent-create-not-counted (same branch).
