# D51: Standing remote sign-in invite: no first-browser claim

- **ID:** D51
- **Date:** 2026-11-30
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D51; added in commit 553d821 (2026-11-30).

## Decision

**Standing remote sign-in invite: no first-browser claim; it opens in any browser and the latest one takes over (amends the sgn-4/sgn-6 invite rule).** Owner direction, 2026-11-30, in summary: remove the first-browser claim. Background: on 2026-11-29 the owner opened an invite himself before forwarding it, and the first-browser binding then refused the real person for good. (a) Whoever holds the invite address can open it in any browser while it is valid (7 days by default, at most 30). Each open from a browser that does not present the current binding gets a new binding secret (only its hash is stored) that replaces the older one; the latest browser to open the invite is the one whose Start and Continue work, and its Continue replaces the earlier session link, closing the older browser's live screen. (b) The owner accepts that trade. What still protects an invite: the 256-bit secret in the address (hash only, never logged), expiry, turn-off by any staff member, a newer invite replacing it, one sign-in at a time, at most 6 starts in 24 hours, the account-state checks, the try limit and Origin check, and the audit log (each new binding audited as REMOTE_SIGN_IN_INVITE_OPENED with rebind: true, no secret). (c) Unchanged: one-time session links that staff make directly (sgn-2, `#<secret>`) keep their first-browser binding; unknown, expired, turned-off, replaced and used-up invites get the single refusal; no migration. Owner consent does not prove Meta's authorization; O01/O02 stay EXTERNALLY_DEPENDENT; results TESTMARKET / SIMULATED. (D50 is taken by the open distributed-inventory spec, PR #245.)

## Notes and precedence

2026-11-30, owner in the meta-lister-platform session, summarized above. Built by sgn-8-invite-any-browser (`src/cloud/services/sign-in-invites.ts`, `docs/ops/REMOTE_SIGN_IN.md`)
