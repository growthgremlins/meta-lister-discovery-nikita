# D72: "If it works it works": the merge check is typecheck only; the full suite runs in CI and on the release

- **ID:** D72
- **Date:** 2026-11-20
- **Status:** Narrowed by D83 (protected main with required CI, once CI passes)
- **Status in the original record:** recorded from session notes, 2026-11-20
- **Source:** Recorded from session notes, 2026-11-20 (memory note `risk-based-verification-policy`). Also in `.claude/agents/reviewer.md` and `docs/dev/SUPERVISOR.md` (Reviewer line); BUILD_LOG 2026-11-20 dev-70-review-if-it-works.

## Decision

Owner direction, 2026-11-20 about 01:00Z, in summary: finish now and shorten over-engineered testing, since grading is too tight ("if it works it works"). This replaced the 2026-11-19 rule that the full suite runs at every merge. (a) The integration (merge) check is typecheck only; builders and QA run typecheck, the task's own verification commands and the tests for what changed, never a full suite on the shared PC. (b) The full suite runs in GitHub CI on every push and once on the release build (test:ci and verify-release on the exact sha) before any install. (c) The reviewer blocks only on real bugs, safety problems (Facebook gate bypass, duplicate external actions, cross-account data, leaked credentials, data loss), weakened tests, or a failing typecheck or the task's own tests. Unchanged: never skip a failing test or weaken an assertion; no live Facebook or box action without the owner's OK. The day before (2026-11-19) the owner had approved risk-based verification (high-risk changes need failure and recovery tests and an independent review).
