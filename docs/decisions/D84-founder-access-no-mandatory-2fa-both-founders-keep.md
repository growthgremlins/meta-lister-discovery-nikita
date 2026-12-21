# D84: Founder access: no mandatory 2FA; both founders keep full admin and bypass

- **ID:** D84
- **Date:** 2026-12-04
- **Status:** Current
- **Status in the original record:** recorded from session notes, 2026-12-04
- **Source:** Recorded from session notes, 2026-12-04 (memory note `dashboard-redesign-and-repo-reset`, entry "2026-12-04 late").

## Decision

Owner, 2026-12-04 (late), same brief as D83: no mandatory 2FA. Founder B and the owner stay full org admins with unrestricted bypass of branch protection. Protection exists to stop accidental AI changes, not to restrict the founders. ChatGPT keeps its access to all 8 repos. Claude's flags at the time, not owner decisions: an AI working under a founder's login inherits that bypass, so the guard hook is what actually protects main; the org has a third admin (an ops account), and whether bypass is meant for the founders only was asked, not answered.
