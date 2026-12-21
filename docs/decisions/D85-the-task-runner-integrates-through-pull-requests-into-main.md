# D85: The task runner integrates through pull requests into a protected main

- **ID:** D85
- **Date:** 2026-12-05
- **Status:** Proposed: in effect when a founder merges PR #338. Until then, and after it until a founder starts it,
  the task runner stays stopped (D83).
- **Status in the original record:** the restart conditions of issue #311, filed 2026-12-05 in the owner's session
  during the consolidation
- **Source:** Issue #311 ("Task runner: PR-based integration into a protected main before it restarts"), which applies
  D81 and D83. Built in PR #338.

## Decision

The conditions, as issue #311 states them: "It integrates through pull requests into main with the required checks;
its queue is GitHub issues with the `runner` label (D81); only the owner or a session he is in queues tasks; it never
deploys. Moving it to its own repo comes later (D81)."

How PR #338 meets them. These are engineering choices, not owner decisions:

- One issue, one branch `task/<issue#>-<slug>` from `origin/main`, one pull request into `main` that says
  `Closes #N`. The runner pushes only `task/*` branches. It never merges, pushes `main`, force-pushes, deletes a remote
  branch or deploys. A founder merges, and the runner then marks the task INTEGRATED. A pull request closed without
  merging cancels the task.
- The queue is the open issues labelled `runner`. An issue counts only when a queuer added the label (`queuers` in the
  runner's config). `task add` and `request-plan` are refused.
- The runner claims an issue the same way `task.mjs start` does: an issue comment with a claim marker, and the lowest
  live comment id wins (`CONTRIBUTING.md`). Neither can take an issue the other holds.
- Before it submits a pull request the runner runs typecheck only. CI runs the full suite on the pull request, and
  `main` requires it.

**Owner confirmed, 2026-12-06:** the queuers are both founders (`founder-a-gh` and `founder-b-gh`), the default
in the runner's config. This widens D81's "only the owner, or a session he is in" to Founder B, in line with D76 (Founder B is a
Dreidas admin) and D86 (Founder B may deploy on his own).
