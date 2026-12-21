---
name: review-task
description: Independent review and QA of a pull request by the read-only reviewer and qa subagents, with the verdict posted on the pull request. Use after finish-task, or when asked to review a PR.
argument-hint: "<PR number or branch>"
---
Review `$ARGUMENTS` with fresh, read-only eyes. The reviewer sees the code and the issue, not your reasoning.

1. Get the PR: `gh pr view $ARGUMENTS --json number,state,author,headRefName,baseRefName,body,files,comments`. A
   `MERGED` or `CLOSED` PR is finished: say so and stop; a follow-up gets its own issue. Its Scope block and the issue
   (`Closes #N`) give the acceptance criteria. Get a local copy with `node scripts/dev/task.mjs recover <PR number>`
   (it prints the worktree path, and `READ-ONLY` when the work is another founder's).
2. Dispatch in parallel, each given only the issue number, branch, base, worktree path and the acceptance criteria
   copied from the issue:
   - `reviewer`: correctness against the acceptance criteria, safety and security rules, regressions, scope (files
     outside the Scope block), shared interfaces not named in `interfaces:`.
   - `qa`: the issue's verification commands, typecheck and the targeted tests in that worktree, with real output.
   Do not tell them what you suspect, and do not also run the checks yourself.
3. Post the combined result: `gh pr comment <n> --body-file <file>`. Verdict `APPROVE`, `CHANGES REQUESTED`
   (blocking findings with file:line and a failure scenario) or `BLOCKED` (missing evidence or a founder decision).
4. Blocking findings on your own PR go back to a builder on the same branch (`status:needs-review` comes off until
   `finish` passes again); review again after the fix. On another founder's PR (`task.mjs status` tags it
   `THEIRS`) the PR comment is the whole job: never dispatch a builder, commit or checkpoint there. They fix it, or
   hand it over with `task.mjs release <issue#> --to <you>`, or the owner tells you otherwise (#352).
5. Approval never merges. A founder merges in GitHub; the guard refuses `gh pr merge` for agents.
