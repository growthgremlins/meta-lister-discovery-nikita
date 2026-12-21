---
name: finish-task
description: Definition of done for a task branch - test-first work, safe checkpoints, merging the base in, the checks, and marking the draft PR ready for review. Use while implementing and when a task is ready for review.
argument-hint: "[issue number]"
---
Implementing and finishing the task on its branch (`task/<n>-<slug>`, in its worktree). Lifecycle: `CONTRIBUTING.md`.

**While implementing**
- Test first: write or extend the test, watch it fail for the right reason, then make it pass.
- Stay inside the Scope block. Something outside it becomes a new issue (`type:follow-up`), not extra changes. If the
  scope must grow, edit the PR's Scope block and say why in a PR comment.
- Push a checkpoint every 10-15 minutes: `node scripts/dev/task.mjs checkpoint "<what changed>"`.
- Record on the PR, as comments, every blocker (and add `status:blocked`), scope change and new dependency.
- Before touching a shared interface (`src/shared/**`, migrations, `package.json`, `.github/**`, `.claude/**`,
  `ops/release/**`): `node scripts/dev/task.mjs overlap`; name it in `interfaces:` and comment on any other PR that
  touches it.

**Done means, in order**
1. `node scripts/dev/task.mjs checkpoint` (nothing uncommitted), then `node scripts/dev/task.mjs finish`. It merges
   `origin/<base>` into the branch (never a rebase, never a force-push), runs the overlap check, `check-repo`,
   typecheck and the targeted tests, posts the real results on the PR, marks it ready and adds `status:needs-review`.
   On a conflict or a failing check it stops and the PR stays a draft: fix, checkpoint, run `finish` again.
2. Run any verification command in the issue that `finish` does not cover, and paste its real summary line in a PR
   comment. A change to browser sessions, Facebook writes, persistent state, device networking, credentials or job
   recovery needs a dedicated failure and recovery test. Never claim a pass without its output.
3. Ask for review with the `review-task` skill. Merging is never part of this skill: a founder merges.

Do not edit `00_COMMAND_CENTER/BUILD_LOG.md` or `PROJECT_STATE.md`: status lives in the issue and the PR.
