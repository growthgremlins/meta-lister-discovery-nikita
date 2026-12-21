# D40: 2–3 approved Facebook accounts and a separate unattended pilot policy

- **ID:** D40
- **Date:** 2026-11-18
- **Status:** Amended by D42 (4 accounts) and D47 (no account cap; Start warm-up replaces per-action approval for started accounts)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D40; added in commit 39d60b9 (2026-11-18).

## Decision

**2–3 approved Facebook accounts and a separate unattended pilot policy.** Support for 2–3 explicitly approved Facebook accounts, off by default, each with its own persistent profile and its own monitoring. Exact per-action approvals stay for the first supervised live tests. A separate pilot policy, switched on explicitly per account, allows unattended jobs for authorized accounts and approved inventory, with configurable gradual posting limits, audit history, account pause and a dealership-wide emergency stop. It is never active for real Facebook work before its acceptance tests pass. Per-action approval is not the permanent pilot architecture

## Notes and precedence

2026-11-18, owner in conversation (interactive session meta-lister-platform-ed), in summary: support 2–3 explicitly approved Facebook accounts, off by default, with separate persistent profiles and per-account monitoring; keep exact per-action approvals for the first supervised live tests; build a separate, explicitly activated pilot policy for unattended jobs on authorized accounts and approved inventory, with configurable gradual limits, audit history, account pause and a dealership-wide emergency stop; manual approval of every item is not the permanent architecture; no unattended real Facebook work before its acceptance tests pass. Precedence: widens pil-3 (one pilot account, one single-use owner approval per operation) to 2–3 accounts; the pil-3 approval rule still applies to every account until its unattended policy is activated. Implements D02 (unattended routine work) and D11 (progressive onboarding, no invented safe quotas: the limits are configurable, not promised safe) for the pilot; within D14's 2–4 early accounts. With the new settings absent, behaviour is today's pil-3 single pilot account. A session problem pauses the account (M10); the policy never adds an action that could worsen it. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
