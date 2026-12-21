---
name: start-task
description: Claim one GitHub issue and start it in its own branch and worktree (overlap check, assign, label, spec commit, draft PR with the Scope block). Use when beginning any task ("start issue 12", "pick up the next task", "new task: ...").
argument-hint: "<issue number> | --title \"...\""
---
Start `$ARGUMENTS`. One issue = one branch = one worktree = one writer. The lifecycle is in `CONTRIBUTING.md`.

1. `node scripts/dev/task.mjs doctor` once per computer; fix any FAIL line first.
2. `node scripts/dev/task.mjs status` to see what is active on every computer. Lines tagged `[THEIRS: <login>]` are
   the other founder's: review only, never start, continue or dispatch them; pick `[yours]` or unowned work unless
   they hand it over (`task.mjs release <n> --to <you>`) or the owner says otherwise (#352). A start warning
   "is assigned to <login>" means the same: ask them first. Read the issue: `gh issue view <n> --comments`.
   It needs an objective, acceptance criteria and verification commands. If they are missing, or a dependency (a
   founder decision, someone at the box, another issue) is unmet, stop and say exactly what is missing.
3. Decide the Scope you expect to touch: subsystems, paths, shared interfaces, migration numbers (take the next
   number after the latest on `origin/<base>`).
4. Claim it: `node scripts/dev/task.mjs start <n> --paths "src/worker/inbox/**,test/worker.inbox*.test.ts" [--interfaces ...] [--migrations 0047_x.ts]`
   (a new task: `--title "..."` instead of `<n>`). It fetches, runs the overlap check first, then assigns you, adds
   `status:in-progress`, creates `task/<n>-<slug>` in `.worktrees/<n>-<slug>` from `origin/<base>`, pushes an empty
   spec commit and opens the draft PR with the Scope block.
   - Exit 2 (blocking: the issue is already claimed, or a migration number clashes): nothing was claimed. Stop and
     report it. Only a founder reruns with `--force`.
   - Warnings (same files, shared interface): comment on the other PR naming the file or interface, then go on.
5. Work only in the new worktree (`cd` there; `npm ci` if `node_modules` is missing). Restate in 3-5 lines: objective,
   acceptance criteria, the first test you will write. Then implement test-first, checkpoint every 10-15 minutes
   (`checkpoint` skill), and finish with the `finish-task` skill.
