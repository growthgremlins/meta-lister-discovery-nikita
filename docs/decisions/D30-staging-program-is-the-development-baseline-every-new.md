# D30: `staging/program` is the development baseline

- **ID:** D30
- **Date:** 2026-11-12
- **Status:** Superseded by D83 at the cut of 2026-12-05 (`main` fast-forwarded to 96389ea; `staging/program` deleted from GitHub, its work is in `main`)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D30; added in commit 1da2009 (2026-11-12).

## Decision

**`staging/program` is the development baseline.** Every new worktree and feature branch starts from `origin/staging/program`, and pull requests target `staging/program`; the program supervisor integrates into it. `main` stays the release branch (promotion only by an owner-approved pull request). `dev/m0-lean-slice` is a preserved legacy branch: kept, protected by the pre-push hook and the guard, never a base for new work

## Notes and precedence

2026-11-12, owner in conversation after the git consolidation (PR #60), in summary: keep dev/m0-lean-slice as a preserved legacy branch for now, branch all new work from staging/program, and keep main as the release branch. Replaces the "branch from origin/dev/m0-lean-slice" instruction in CLAUDE.md and SESSION_CONTINUITY.md
