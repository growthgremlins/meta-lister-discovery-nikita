# D29: Trainer D's corrections are one shared pool across categories

- **ID:** D29
- **Date:** 2026-11-12
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D29; added in commit 7b977b3 (2026-11-12).
- **History:** First recorded as D25 on 2026-11-12 in aa04d4e on `task/ai-training-mvp`; renumbered to D29 when merged (PR #60, 7b977b3) because D25 was taken.

## Decision

Trainer D's corrections are **one shared pool** across categories; written instructions stay per category

## Notes and precedence

2026-11-12, owner in conversation, in summary: the responses of every category feed one shared pool so the AI can recognize similar conversation variations, while each category keeps its own instructions. Reverses the earlier build's category isolation for examples only (the test asserting it was rewritten, deliberately). Claude's call inside the decision: an example from the category being tested gets a small score bonus, so a financing rewrite cannot crowd out a trade-in answer. Also adds the reserved **Free conversation** category: a whole chat start to finish with no single category steering it, which is how Trainer D reads where the training stands overall
