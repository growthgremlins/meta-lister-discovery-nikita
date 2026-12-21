# D15: One small physical black box shipped preconfigured

- **ID:** D15
- **Date:** on record since 2026-11-06 (seed commit f39bc9d)
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D15; added in commit f39bc9d (2026-11-06).

## Decision

One small physical black box shipped preconfigured; plug in power + Ethernet

## Notes and precedence

Automated factory provisioning deferred from lean first device. **Observed 2026-11-07:** the pilot G10 runs on Wi-Fi (owner, 2026-11-06: no cable where it sits). Its Realtek RTL8125 2.5 GbE port has **no driver** in Ubuntu 24.04's kernel 6.8, so plug-in Ethernet does not work on this box yet (not built; needed before a dealership install)
