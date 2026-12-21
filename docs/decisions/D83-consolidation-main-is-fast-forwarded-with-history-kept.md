# D83: Consolidation: main is fast-forwarded with history kept, and GitHub is the shared record

- **ID:** D83
- **Date:** 2026-12-04
- **Status:** Current (in effect since the cut of 2026-12-05: `main` at 96389ea, protected by the ruleset `main` with the `CI result` check required)
- **Status in the original record:** recorded from session notes, 2026-12-04
- **Source:** Recorded from session notes, 2026-12-04 (memory note `dashboard-redesign-and-repo-reset`, entry "2026-12-04 late").

## Decision

Owner, 2026-12-04 (late), approving the relayed brief "AI-first engineering consolidation": (a) main is fast-forwarded, history preserved, to the approved consolidation candidate; this replaces the owner's 2026-12-03 choice of a fresh-start (orphan) main; (b) GitHub issues and pull requests replace the per-session BUILD_LOG and PROJECT_STATE edits, and context is layered L0 to L4; (c) main is protected with required CI, and merged branches are deleted automatically after they are preserved (archive tags); (d) the task runner is stopped gracefully at the cut and is not moved or rebuilt this sprint; (e) one approval checkpoint comes before main moves or any branch is deleted. Claude's note at the time, not an owner decision: CI has not been green since 2026-11-20, so checks become required only once they pass.
