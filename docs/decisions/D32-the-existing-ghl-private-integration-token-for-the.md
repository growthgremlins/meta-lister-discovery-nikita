# D32: The existing GHL Private Integration Token for the pilot location and its current permissions are approved as they are

- **ID:** D32
- **Date:** 2026-11-13
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D32; added in commit d8c0325 (2026-11-13).

## Decision

The existing GHL Private Integration Token for the pilot location and its current permissions are approved as they are; scope reduction or rotation is not a prerequisite and is raised again only on a concrete technical failure or a credential exposure. Application-level authorization stays in force

## Notes and precedence

2026-11-13, owner in conversation. The token lives in a file outside the repo and reaches the cloud only through the credential service (admin API or the live tool's read stage), encrypted at rest; never in chat, Git or a ticket
