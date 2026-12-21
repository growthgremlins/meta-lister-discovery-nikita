# D39: Private connectivity and remote maintenance over Tailscale (amended by D45)

- **ID:** D39
- **Date:** 2026-11-18
- **Status:** Amended by D45 (/admin may be public under D45's conditions)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D39; added in commit 39d60b9 (2026-11-18).

## Decision

**Private connectivity and remote maintenance over Tailscale (amended by D45).** Each dealership G10 and cloudhost connect over Tailscale, with remote maintenance (ssh, diagnostics, upgrade, rollback) over that private network. No exit node and no subnet routes: nothing routes Facebook traffic through cloudhost, and Facebook stays on the dealership's own internet. Each mini PC has its own revocable network and device identity. `/admin` and the full cloud API never become public through the remote-sign-in Funnel; only `/remote-sign-in/` may be public (amended by D45: `/admin` may be public on a separate listener, under D45's conditions; the rest of D39 stands). Shipping waits for a check from an entirely different network

## Notes and precedence

2026-11-18, owner in conversation (interactive session meta-lister-platform-ed), in summary: off-site networking approved: Tailscale private connectivity between the dealership G10 and Cloudhost plus remote maintenance, no exit node and no Facebook traffic through Cloudhost; /admin and the full cloud API must never become public through Funnel, verified from an entirely different network before shipping; each mini-PC has its own revocable identity; and the remote sign-in link is tested from the dealership's network, since the private cloud connection alone does not prove a salesperson can open the enrollment viewer. Precedence: resolves roadmap decision 14 (remote maintenance) for the pilot: an outbound private tunnel, not on-site only; ssh is reached over the tailnet, never from the public internet. Gates S4, S5, S7 and S8 in `PILOT_MILESTONES.md`. Real Tailscale admin, Funnel and host changes are steps for session 98 with the owner's approval. Not authorized: proxy or IP rotation of any kind. Owner consent does not prove Meta's authorization: O01/O02 stay EXTERNALLY_DEPENDENT and every live result is reported against that gate
