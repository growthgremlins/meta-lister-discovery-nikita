# D97: Dependabot alerts go on now; secret scanning and push protection wait for their price

- **ID:** D97
- **Date:** 2026-12-10
- **Status:** Current
- **Status in the original record:** owner answer in an interactive session, 2026-12-10
- **Source:** Owner (Founder B), 2026-12-10, answering the owner-decision digest in a Claude session on Founder B's computer
- **Answers:** #309 (secret scanning, push protection and Dependabot are off; 2026-12-04 audit, section G)

## Decision

The owner's answer, as recorded in that session (a summary, not a verbatim quote):

(a) Turn on GitHub Dependabot alerts for `DREIDAS/meta-lister-platform` now. They are free.
(b) Secret scanning and push protection (GitHub Secret Protection) are not decided. First check what they cost for this
private repository, then ask the owner again.
(c) A founder turns the setting on (repository Settings, Code security, Dependabot alerts). Agents do not change
repository settings; the repo's guard hook refuses that command in an agent session.

## Notes and precedence

On 2026-12-10, before this was recorded, a read of the repository's vulnerability-alerts setting through the GitHub API
answered `404 Not Found`: Dependabot alerts were still off. Turning on alerts does not turn on Dependabot security
updates (pull requests that bump a vulnerable package); that is a separate setting and not part of this decision. Until
secret scanning is decided, evidence and ops folders are still checked for tokens by hand, and `task.mjs checkpoint`
keeps refusing files and lines that look like secrets.
