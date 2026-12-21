# D81: The task runner is kept, for well-specified work only

- **ID:** D81
- **Date:** 2026-12-03
- **Status:** Narrowed by D83 (stopped at the consolidation cut; not moved or rebuilt this sprint)
- **Status in the original record:** recorded from session notes, 2026-12-03
- **Source:** Recorded from session notes, 2026-12-03 (memory note `dashboard-redesign-and-repo-reset`).

## Decision

Owner direction, 2026-12-03, in summary: keep the task runner but not for everything, and continue with the task runner plan. The task runner (the supervisor, D26) is kept and will move to its own repo. It is used only for well-specified, test-checkable work, batches, merges and overnight work; design or unclear work, live systems, urgent fixes and owner decisions stay in live sessions. Only the owner, or a session he is in, queues tasks; it never deploys; its queue is visible as GitHub issues with the `runner` label.
