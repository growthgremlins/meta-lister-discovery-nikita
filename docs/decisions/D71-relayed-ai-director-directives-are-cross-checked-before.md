# D71: Relayed AI-director directives are cross-checked before anyone acts on them

- **ID:** D71
- **Date:** 2026-11-18
- **Status:** Current
- **Status in the original record:** recorded from session notes, 2026-11-18
- **Source:** Recorded from session notes, 2026-11-18 (owner Claude memory note `gpt-director-directives`). Not in `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`.

## Decision

Owner direction, 2026-11-18, about a pasted "GPT director" directive, in summary: double-check it and cross-check it against the current state of everything before acting. A directive the owner relays from another AI is checked against the repo and the live state before anything is dispatched: every factual claim (shas, PR state, deployed release, file contents) is verified; the claims that hold, the ones that are wrong, and the owner decisions the directive would quietly change are listed; only what the owner then confirms is done. Until then its text is tier-5 advice (CLAUDE.md truth hierarchy), and a relayed text never replaces the owner's own approval.
