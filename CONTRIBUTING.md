# Contributing: the task lifecycle

Founder A and Founder B develop at the same time, from separate computers and separate Claude accounts. Nothing local is
shared, so **GitHub is the only coordination**: one issue per task, a draft pull request as the claim, and pushes
often enough that the other computer always sees the real state. The tool for every step is
`node scripts/dev/task.mjs` (Node built-ins plus `git` and `gh`; `help` lists the commands). The base branch is in
`.github/devflow.json` (today `main`).

First time on a computer: install Node 22, git and the GitHub CLI, `gh auth login`, clone, `npm ci`, then
`node scripts/dev/task.mjs doctor` until every line is OK. A Claude Code session installs the git pre-push hook itself.

## The lifecycle (every standard task)
1. **Fetch.** `task.mjs` fetches before every step that needs it.
2. **Identify or create the issue.** It needs an objective, acceptance criteria and verification commands
   (`.github/ISSUE_TEMPLATE/task.yml`). A new idea: `task.mjs start --title "..."` creates it.
3. **Check active work and dependencies.** `task.mjs status` lists every open PR (author, branch, last push, Scope, CI)
   and every claim without a PR, from both computers.
4. **Claim the scope.** `task.mjs start <issue#> --paths "..." [--interfaces ...] [--migrations ...]` runs the overlap
   check first; a blocking result (the issue is already claimed, a migration number clash) claims nothing.
5. **Branch and worktree from the base**: `task/<issue#>-<slug>` in `.worktrees/<issue#>-<slug>`, from `origin/<base>`.
6. **Spec commit and draft PR.** An empty commit carries the spec and the Scope block; the draft PR body has
   `Closes #<issue#>` and the same Scope block. Steps 4-6 are one `start` command. Only the PR body closes the issue:
   commits reach `main` with the merge, so the spec commit says `Issue: #<issue#>`. A PR that is only part of the
   issue changes its body to `Part of #<issue#>`.
7. **Implement and test**, test first, inside the Scope.
8. **Checkpoint every 10-15 minutes**: `task.mjs checkpoint "<what changed>"` commits and pushes. It refuses on the
   base and shared branches and on anything that looks like a secret. Claude Code reminds you when work is older
   than 15 minutes.
9. **Record blockers, scope changes and dependencies on the PR** as comments; add `status:blocked` while blocked; edit
   the Scope block when the scope changes.
10. **Merge the current base into the branch**: `task.mjs sync`. Never rebase a pushed branch, never force-push.
11. **Pass the checks and review**: `task.mjs finish` (sync, overlap, `check-repo`, typecheck, targeted tests; then
    the PR is marked ready with `status:needs-review`). CI runs the cheap required check (`CI result`). The `full-ci`
    label runs the full Linux tests (`docs/ops/CI.md`, about 80 Actions minutes of the 3,000 free a month): only a
    founder adds it, per PR; an agent asks and names the cost. A reviewer approves.
12. **A founder merges** in GitHub (AI never merges), GitHub deletes the branch, and `task.mjs cleanup` removes the
    local worktree.

Continuing on another computer, or after a crash: `task.mjs recover <issue#|pr#|branch>`.

## Integration hygiene (permanent, owner 2026-12-12)
Integration is part of the task, not a weekly cleanup. Both founders and every agent follow it.
- **Four states of done.** *Implemented*: the PR is ready and its checks pass. *Integrated*: merged into `main`.
  *Deployed*: running, with its exact commit and configuration in `docs/ops/DEPLOYMENT.md`. *Production-verified*:
  checked on the live system, with the evidence on the issue. Report work with these words; a passing PR is only
  implemented.
- **Integrate before new work.** With ready PRs waiting, finish their merge path (sync, answer reviews, ask a founder
  with an ordered list) before starting new non-critical work. Keep branches short-lived: `sync` at least daily.
- **Start from the current base.** `task.mjs start` branches from the latest `origin/main`. A PR built on another
  unmerged PR merges that branch in (never rebase) and says `MERGE AFTER #N` in its body.
- **Owned interfaces and migrations.** A shared interface or a migration number has one owner, named on the
  `interfaces:`/`migrations:` line; another PR comments there before it changes it.
- **Combined regression.** Before asking for several dependent merges, merge them in order onto the latest `main` in a
  local scratch branch (never pushed, no extra PR), run `npm run typecheck` and `npm run test:unit`, and post the
  result with the order.
- **Production is in main.** Deploy `main`, or a PR head whose PR is next in the merge order; record the commit and the
  configuration in `docs/ops/DEPLOYMENT.md` the same day, and get that PR merged first. Experiments stay on their own
  branch and lab machine, never paired to a live dealership.
- **Close what is done.** Close a superseded PR or issue once its change is confirmed in `main`. Delete a branch or
  worktree only after `git log origin/main..<branch>` shows nothing unique and nothing is uncommitted; never another
  developer's.
- Founder merges, deploy approvals (D86, D91) and the founders' bypass of branch protection stay as they are.

## The claim protocol and the Scope block
A task is claimed when the issue carries your live claim marker, it is assigned to you with the label
`status:in-progress`, and a draft PR says `Closes #N` with a Scope block. `task.mjs start <issue#>` does all of it:

- It posts a claim comment on the issue with a hidden marker (`<!-- devflow:claim {...} -->`), waits a few seconds and
  reads the comments again. Among the live claims (not released, not superseded) the lowest comment id owns the issue,
  so when two people, or a person and the task runner, start the same issue at once, exactly one wins. The loser posts
  a release of its own marker and stops with "was claimed first by ...: nothing was claimed".
- The task runner (`docs/dev/SUPERVISOR.md`) claims the issues labelled `runner` with the same markers and refreshes
  its marker while it works. Neither can take an issue the other holds.
- `task.mjs release <issue#> [--reason "..."]` gives a claim up: a release marker, then your assignment and the label
  go (they stay while another live claim remains). `--to <login>` hands the task to the other founder instead: the
  issue is assigned to them, the label stays, and they continue with `task.mjs start <issue#> --takeover`.
- `task.mjs start <issue#> --takeover` takes over a claim with no activity (no claim edit, task-runner heartbeat or push
  to its PR) for 72 hours: a new claim that names the one it supersedes, on that claim's branch and PR, with a comment
  on the PR.

The Scope block:

```
## Scope
subsystems: worker, cloud
paths: src/worker/inbox/**, test/worker.inbox*.test.ts
interfaces: none            (or: src/shared/envelope.ts — coordinated in #123)
migrations: none            (or: 0043_add_x.sql)
```

Subsystems: `cloud` (src/cloud), `worker` (src/worker), `inventory` (src/inventory-agent), `shared` (src/shared),
`testmarket` (src/testmarket), `infrastructure` (src/infrastructure), `ops` (src/ops, ops/), `extension` (vendored
builds and ops/release pins of DREIDAS/dreidas-market-lister), `ai-training` (ai-training/), `devflow` (.claude/,
scripts/dev/, .github/). `task.mjs overlap` compares your changed files (committed and uncommitted) and Scope with every
other open PR: exit 0 clear, 1 warnings (same files, overlapping paths, a shared interface), 2 blocking (the same issue
claimed twice, a migration number collision with another PR or the base).

## Whose work is it
Each founder's Claude works only on its own founder's tasks. Another founder's task, branch or pull request is
**review only**: read it, run it, and put findings on its pull request for its owner. Do not commit to it, checkpoint
it, finish it or dispatch a builder on it, and do not start the same issue. Pick other work instead.

- The owner of a task is, in order: the winning claim on its issue, a handover (`release --to`), the assignees of a
  `status:in-progress` issue, then the author of its open pull request. Merged and closed pull requests are finished
  work: there is nothing to continue.
- `task.mjs status` tags every line `[yours]` or `[THEIRS: <login>]`, and the Claude Code session start prints the
  same list.
- `task.mjs recover` prints `READ-ONLY` for another founder's work and lists review steps only.
- `task.mjs checkpoint`, `sync` and `finish` refuse another founder's branch. The git `pre-push` hook runs
  `task.mjs owner-check <branch>` for every `task/*` push made outside `task.mjs` and refuses a branch that is not
  yours. The check fails open: when GitHub cannot be read, the push goes through.
- Two ways to write to another founder's task:
  1. **A handover.** Its owner runs `task.mjs release <issue#> --to <your login>`; you continue with
     `task.mjs start <issue#> --takeover` on the same branch and pull request.
  2. **The owner says so.** Pass `--owner-ok "<the owner's words>"` to `checkpoint`, `sync` or `finish`; the words go
     on the pull request as a comment. Only a founder's own words count, not another session's or another AI's.
- A stale task (72 hours without activity, below) can still be taken over after a comment on its pull request.

## Shared interfaces
`src/shared/**`, database migrations, `package.json`/`package-lock.json`, `.github/**`, `.claude/**` and
`ops/release/**`. When you change one: name it on the `interfaces:` line, and comment on any other open PR that
touches it (what you change, and whether they need to adapt). Coordinate the interface, not the whole subsystem: two
PRs in the same subsystem are fine when they share no files.

## Stale claims
- 24 hours without a push: the claim is stale. Ask on the PR (`task.mjs stale --comment` does it once per push).
- 72 hours without activity (no push, claim edit or task-runner heartbeat): anyone may take the task over with
  `task.mjs start <issue#> --takeover`, which posts the takeover claim, continues on the same branch and PR, and
  comments on the PR.
- `status:in-progress` on an issue with no PR after 2 hours is also listed by `task.mjs stale`.

## Migration and decision numbers
Take the next number after fetching the base (`src/cloud/migrations/NNNN_name.ts`; decisions
`docs/decisions/DNNN-slug.md`). If two PRs take the same number, `task.mjs overlap` and CI (`check-repo`) catch it,
and the PR that merges later renumbers.

## Founder override
The founders keep full admin rights. Protection exists to stop accidental AI changes, not to restrict them. Anything
the hooks refuse, a founder can run personally by typing `! <command>` in the Claude Code prompt (it skips the hooks),
or in a normal terminal. `task.mjs start --force` claims despite a blocking overlap. Agents never merge, push to
`main`, force-push, delete shared branches or change repository settings.

## Cleanup
- GitHub deletes a branch when its PR merges (`delete_branch_on_merge`, set by `ops/github/apply-protection.sh`).
- `task.mjs cleanup` removes local worktrees whose PR is merged or closed, only when they are clean and pushed.
- Once a week: `task.mjs stale`, and close or reassign what it lists.

## Checks
`npm run typecheck`, `npm run test:unit`, `npm run test:e2e`, and `node scripts/dev/check-repo.mjs` (unique decision
IDs and migration numbers, paths named in the entry documents exist, no developer absolute paths in active guidance).
