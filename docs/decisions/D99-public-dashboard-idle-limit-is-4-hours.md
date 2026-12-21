# D99: The public dashboard signs a staff user out after 4 hours without a click, not 30 minutes

- **ID:** D99
- **Date:** 2026-12-13
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-13
- **Source:** Owner (Founder B), 2026-12-13, in a Claude session on Founder B's computer ("4 hours")
- **Answers:** #497
- **Amends:** D45 (sets the value of its "shorter idle timeout")

## Decision

On the public dashboard listener (the Funnel address `https://cloudhost.example-tailnet.ts.net:10000/admin`, and the
Netlify address that forwards to it), a staff session ends after **4 hours** without a request there:
`META_LISTER_PUBLIC_IDLE_MINUTES=240` on the pilot cloud. Before this it was the default, 30 minutes.

## Why

Staff check the dashboard now and then, with gaps longer than 30 minutes, so they signed in again almost every time
(observed 2026-12-12 and 2026-12-13: signed out after gaps of about 49 and 76 minutes). Four hours covers a break and
gaps between checks.

## Notes and precedence

- D45's condition still holds: 4 hours is shorter than the 12-hour staff session (`staffTokenTtlSeconds`). Nothing
  else in D45 changes (login limits and lockout, the separate public listener, security headers, optional 2FA).
- The cost: a session cookie left in an unattended, unlocked browser stays usable for up to 4 hours instead of 30
  minutes. The cookie stays HttpOnly, Secure and SameSite=Strict.
- A cloud restart still signs every public session out (the last-use times are kept in memory only).
- Applying it is a live configuration change on cloudhost: a founder edits `cloud.env` (or `cloud-run.args`, if the
  setting is recorded there) and runs `apply-cloud-settings.sh` (`docs/ops/PILOT_CLOUD.md`). The live value is
  recorded in `docs/ops/DEPLOYMENT.md`. Applied on the pilot cloud 2026-12-13 17:26Z (`"public_idle_minutes":240`).
