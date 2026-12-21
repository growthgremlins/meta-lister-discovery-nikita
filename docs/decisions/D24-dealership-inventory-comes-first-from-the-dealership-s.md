# D24: Dealership inventory comes first from the dealership's own public website (website-first extraction)

- **ID:** D24
- **Date:** 2026-11-11
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D24; added in commit e64c741 (2026-11-11).

## Decision

Dealership inventory comes first from the dealership's own public **website** (website-first extraction); vAuto, DMS and other provider feeds come later through the same normalized inventory model, and vAuto is not built now

## Notes and precedence

2026-11-11, owner program brief (dealership website inventory extraction is built first). Narrows O03: the method for the build is chosen; the approved source per dealership and the sync SLA stay open. Every website source records who at the dealership authorized reading its public inventory. Never bypass CAPTCHA, blocked access, authentication or crawl policy; unsupported sites report `UNSUPPORTED_SOURCE`
