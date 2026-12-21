---
name: recover
description: Continue a task in a fresh session, on any computer, from what is on GitHub only. Use at the start of a session that continues earlier work, after an interruption or crash, when taking over a stale task, or when the owner types /recover.
argument-hint: "<issue number | PR number | branch>"
---
Rebuild the task state from GitHub and git, never from memory.

1. `node scripts/dev/task.mjs recover $ARGUMENTS` (no argument: use the issue in the current branch name `task/<n>-...`).
   It fetches, creates or reuses the worktree, fast-forwards it when clean, and prints the PR body (with its Scope
   block), the last commits, the latest `## Handoff` comment on the issue, uncommitted files and the next steps.
   - A merged or closed PR stops it (exit 1, "nothing to continue"): pick other work from `task.mjs status`.
   - `READ-ONLY: <branch> is <login>'s work` means another founder owns it (claim, handover, assignee or PR author).
     Review it and put findings on its PR; do not commit, checkpoint, finish or dispatch a builder there. Pick your
     own work from `task.mjs status` (items tagged `[yours]` or untagged). Exceptions: they hand it over
     (`task.mjs release <issue#> --to <you>`, then `start <issue#> --takeover`), or the owner tells you to, in which
     case pass their words: `checkpoint --owner-ok "<the owner's words>"` (the note goes on the PR).
2. If a command is refused, run the others and say exactly which one was refused; do not conclude git is unavailable.
   Uncommitted files belong to the earlier session: never discard them; ask if their purpose is unclear.
3. Check the PR against reality: the handoff's commit exists in the branch history; the files it lists match
   `git status` and `git diff --stat origin/<base>...HEAD`. Report any mismatch before acting.
4. Taking over someone else's task: only when they handed it over to you (`release --to`), or its PR is stale (no push
   for 72 h, see `node scripts/dev/task.mjs stale`) and after a comment on that PR. Use
   `node scripts/dev/task.mjs start <issue#> --takeover`: it claims, assigns you and notes it on the PR.
5. Reply with: issue, branch, commit, what is verified (with evidence), what is not, blockers and the exact next
   action. If it is safe and unblocked, start it; if it needs a founder, ask for exactly that.
6. If the guard says another session is the writer in that worktree, do not free it yourself: ask a founder to confirm
   the old session is closed and to type `! node .claude/hooks/guard.mjs release-lock "<worktree>"`.
