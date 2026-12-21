# D20: The cloud for the 72-hour test runs on cloudhost in Docker (Option 1b)

- **ID:** D20
- **Date:** 2026-11-07
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D20; added in commit 0a3230d (2026-11-08).

## Decision

The cloud for the 72-hour test runs on **cloudhost**, the owner's always-on Linux machine on the same Wi-Fi as the box, in Docker ("Option 1b", `docs/ops/PILOT_CLOUD.md`)

## Notes and precedence

2026-11-07, roadmap decisions 5 and 6: hosted cloud servers are left for later. Option 1 (the dev PC) stays built; Option 2 (hosted server) is written down only. Still open: a DHCP reservation for cloudhost (`192.168.50.153`), which the box and the pilot certificate use
