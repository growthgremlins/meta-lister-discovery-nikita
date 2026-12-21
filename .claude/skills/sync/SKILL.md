---
name: sync
description: Bring the latest base branch into the current task branch by merging (never rebasing). Use when the base has moved, before finishing, or when a PR shows conflicts.
---
1. `node scripts/dev/task.mjs checkpoint` first if anything is uncommitted.
2. `node scripts/dev/task.mjs sync`: fetches and merges `origin/<base>` into the branch.
3. On conflicts it lists the files and stops. Resolve each one keeping both sides' intent, `git add` it, then
   `git commit`; or `git merge --abort` and ask. Never rebase and never force-push a pushed branch.
4. Then `node scripts/dev/task.mjs checkpoint "merge origin/<base>"` and rerun the targeted tests.
5. A conflict in a shared interface or a migration number: comment on the other PR; for migrations the later PR
   takes the next free number.
