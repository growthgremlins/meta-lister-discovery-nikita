# D44: Live browser view

- **ID:** D44
- **Date:** 2026-11-21
- **Status:** Amended by D68 (full view of the whole browser window)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D44; added in commit 5ceaf2e (2026-11-20).

## Decision

**Live browser view.** Admins (`platform_admin`, `tenant_admin`) may watch any salesperson account's headed browser in the dashboard, signed in or not, posting or idle. Watch-only never changes the account's state or delays a job. Every view is audited (who, which account, start, end). Frames are never stored or logged. A closed browser is shown as closed and is not opened to show it. Later, "Take control" (admins only) holds that account's work, forwards mouse and keyboard as the sign-in viewer does, and "Give back" resumes it. Facebook checks are done by the account's owner, never automated or bypassed. Settles owner decision 3 in `docs/ops/FACEBOOK_SIGN_IN.md` (live screen on READY accounts)

## Notes and precedence

2026-11-21, owner in session 98, in summary: staff see each person's headed browser in the dashboard whether it is active or not, reach the dashboard through a proper link not tied to the owner's IP, get more control through it, and choose which cities each person's accounts post to. Owner amendment 2026-11-21, session 98, replying to 'set up your authenticator app at /admin/2fa, then I switch the public address on': no 2FA for now, a basic admin login only. Owner answers the same day (multiple choice): access = "Public web address" (not the private Tailscale link); who may watch and take control of the live browsers = "Admins only"; cities = "List per person, rotate"; send to the coordinator = yes. Recorded by doc-15. Tasks: liv-1, liv-2, liv-3
