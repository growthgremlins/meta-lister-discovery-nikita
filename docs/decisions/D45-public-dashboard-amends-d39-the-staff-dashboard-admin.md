# D45: Public dashboard (amends D39)

- **ID:** D45
- **Date:** 2026-11-21
- **Status:** Amended by D99 (the idle timeout is 4 hours on the pilot cloud)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D45; added in commit 5ceaf2e (2026-11-20).

## Decision

**Public dashboard (amends D39).** The staff dashboard (`/admin`) and the remote sign-in page (`/remote-sign-in/`) may be reachable from the public internet. This amends D39's rule that `/admin` never becomes public; the rest of D39 stands: no exit node, no routes, Facebook egress stays local. Conditions, all required before it is switched on: a basic staff login with the 12-character password minimum; wrong-password attempt limits and lockout; a separate public listener that serves only `/admin` and `/remote-sign-in/` (the device API `/v1/device` and the JSON admin API `/v1/admin` stay private on the tailnet); security headers; a shorter idle timeout. Required 2FA is NOT a precondition (amended 2026-11-21, task dsh-public-basic-login): staff may still switch 2FA on for their own login and `META_LISTER_STAFF_2FA=required` still works and is the recommended later hardening step. Switching it on is an owner-approved live step after the code is installed (task acc-1); the standing rule "Funnel OFF outside an approved window" then no longer applies to that one public listener

## Notes and precedence

2026-11-21, owner in session 98, in summary: staff see each person's headed browser in the dashboard whether it is active or not, reach the dashboard through a proper link not tied to the owner's IP, get more control through it, and choose which cities each person's accounts post to. Owner answers the same day (multiple choice): access = "Public web address" (not the private Tailscale link); who may watch and take control of the live browsers = "Admins only"; cities = "List per person, rotate"; send to the coordinator = yes. Recorded by doc-15. Tasks: dsh-1a, dsh-1b, acc-1, dsh-2
