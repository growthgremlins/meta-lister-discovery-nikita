# D31: Build the reusable multi-dealership GHL integration now (backend, verified booking, minimal dashboard), through the supervised harness

- **ID:** D31
- **Date:** 2026-11-12
- **Status:** Narrowed by D66 (real buyers allowed at the Pilot Dealer pilot location)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D31; added in commit d8c0325 (2026-11-13).

## Decision

Build the reusable multi-dealership GHL integration now (backend, verified booking, minimal dashboard), through the supervised harness. Pilot location: Pilot Toyota of Fairview (New), id `locExamplePilot00001`, in the owner's existing agency; no new agency or sub-accounts. PIT auth for the pilot, polling only. ENGAGED is a provisional trigger. Stays disabled for real Marketplace traffic until the live workflow and AI policy are approved

## Notes and precedence

2026-11-12, owner in conversation. Supersedes D25's GHL exclusion for this work; D12 stands. Built in tasks ghl-0 to ghl-5; status in `docs/ops/GHL_PILOT.md`
