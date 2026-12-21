---
name: task-handoff
description: Prepare a structured handoff so any session on any computer can continue the task from GitHub. Use when the context meter reports the 300k ceiling (the handoff point for every agent), at the end of a working session, or when the owner asks for a handoff.
argument-hint: "[what the next session should focus on]"
---
Hand off the current task. Start no new work. `<worktree>` is the task's worktree as an absolute path; name it in
every command, because your shell may sit elsewhere.

1. **Finish the safe in-flight step.** Let a running test or remote operation finish; never leave a half-applied
   change on a box or VM. Never commit to `main` or a shared branch.
2. Push everything: `node scripts/dev/task.mjs checkpoint "handoff: <one line>"` (run in `<worktree>`).
3. Draft the facts mechanically: `node "<worktree>/.claude/hooks/handoff-draft.mjs" --worktree "<worktree>" --out .claude/handoffs/<branch-with-dashes>.md`.
   It fills in issue, branch, commit, push state and changed files; it never guesses the rest.
4. Fill in, from this session's real output only: **Tests run** (commands and summary lines, or "not run"),
   **Blockers** (evidence, who can clear them), **Exact next action** (one command or edit), **Focus for the next
   session** (`$ARGUMENTS` if given, else "none given").
5. Post it on the issue: `gh issue comment <n> --body-file "<worktree>/.claude/handoffs/<branch-with-dashes>.md"`.
   The heading must stay `## Handoff` (that is how `task.mjs recover` finds it). If a blocker is open, also add
   `status:blocked` to the PR.
6. Free the worktree as the very last change: `node "<worktree>/.claude/hooks/guard.mjs" release-lock "<worktree>"`.
7. Tell the owner in two lines: the handoff link, and "open a fresh session (any computer) and type
   `/recover <issue>`". A subagent puts those two lines in its final report instead.
