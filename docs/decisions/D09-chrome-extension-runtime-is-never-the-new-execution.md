# D09: Chrome extension runtime is NEVER the new execution foundation

- **ID:** D09
- **Date:** on record since 2026-11-06 (seed commit f39bc9d)
- **Status:** Narrowed by D34 and D35 (the Facebook pilot may run the extension as an adapter or drive the Store build)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D09; added in commit f39bc9d (2026-11-06).

## Decision

Chrome extension runtime is NEVER the new execution foundation

## Notes and precedence

Portable data/UI functions may be audited/reused. Narrowed for the Facebook pilot by D34 (a restricted bridge build as an adapter; the cloud and worker stay the foundation) and D35 (the G10 operator drives the original Store build through its own UI; the cloud and worker stay the foundation)
