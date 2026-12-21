---
name: checkpoint
description: Commit and push a safe checkpoint of the current task branch. Use every 10-15 minutes of active work, before a risky step, before a handoff, or when the checkpoint nudge appears.
argument-hint: "[what changed]"
---
1. Finish the edit in progress so the tree is in a sensible state (it need not pass tests).
2. In the task's worktree: `node scripts/dev/task.mjs checkpoint "$ARGUMENTS"`. It commits everything as
   `wip(#N): checkpoint — <summary>` and pushes the task branch.
3. It refuses on `main`, the base and the shared branches, and when a file or line looks like a secret (`.env*`,
   keys, `*.pem`, tokens): move the secret out of the repo; never commit it. A false alarm is a founder's call.
4. If the push fails, the commit is still safe locally: report the error, do not force-push.
