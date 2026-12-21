# Subsystem: devflow

`.claude/`, `scripts/`, `.github/`. Label: `subsystem:devflow`. Every file here is a shared interface: name it in the
PR's `## Scope` block and coordinate before changing it.

## Purpose

How agents and people work on the repo: Claude Code settings, hooks, agents and skills; the git `pre-push` hook; the
task runner (supervisor); CI; and the helper scripts.

## Entry points and key files

| Path | Role |
|---|---|
| `.claude/settings.json` | Deny rules (push to `main`, `gh pr merge`, force-push of `dev/m0-lean-slice`, `deploy.sh`, `upgrade-cloud.sh`, `npm publish`) and the hooks |
| `.claude/hooks/guard.mjs` | PreToolUse guard ("defence in depth, not a sandbox"). Refuses pushes to `main`, merges (CLI and API), deploys (`deploy.sh`, `seed.sh`, `upgrade-cloud.sh`), releases outside a clean release worktree (D91, #355: `npm run release` and `ops/release/cli.ts` are allowed only in `.worktrees/release-<sha7>`, detached at that commit on `origin/main`, no tracked changes; never for `reviewer`/`qa`), data deletes, history rewrites and hook bypasses (including setting `DEVFLOW_OWNER_CHECKED`, #352); asks a human for `reset --hard`, `branch -D`, force pushes; one writer per worktree (lock in the git dir, stale after 60 min); read-only mode for `reviewer` and `qa` |
| `.claude/hooks/install-git-hooks.mjs`, `.claude/git-hooks/pre-push` | Installs the `pre-push` hook (version 3) into the clone's common git dir. It refuses updating or deleting `main` and deleting or rewriting `dev/m0-lean-slice`, and a `task/*` push that `task.mjs owner-check` says is another founder's (exit 3; fails open on any other result; skipped for `task.mjs`'s own pushes, which set `DEVFLOW_OWNER_CHECKED=1`) |
| `.claude/hooks/context-meter.mjs`, `handoff-draft.mjs` | Context use in the status line (warn 250k, handoff at the 300k ceiling for every agent, ops included, #359; both compact at 300k, `autoCompactWindow`); handoff drafts into `.claude/handoffs/` |
| `.claude/agents/` | `coordinator`, `builder`, `reviewer` (read-only), `qa` (read-only), `ops` |
| `.claude/skills/` | `start-task`, `finish-task`, `review-task`, `task-handoff`, `recover`, `owner-report` |
| `.claude/supervisor/` | The task runner, optional and stopped until a founder starts it: queued from GitHub issues labelled `runner`, headless `claude -p` sessions per role, one pull request per issue into `main` for a founder to merge; state in node:sqlite under `<git common dir>/claude-runner` (`docs/dev/SUPERVISOR.md`; running it: `docs/dev/SUPERVISOR_OPERATOR.md`) |
| `.github/workflows/ci.yml` | "CI": the required check `CI result`, one cheap job (repo checks, typecheck, build, AI Training checks; repo checks only when just Markdown changed) on ready pull requests, never on drafts or pushes (#378, `docs/ops/CI.md`) |
| `.github/workflows/full-tests.yml` | "Full Linux tests": unit, Postgres and e2e suites and the measure smoke, only when the `full-ci` label is added to a pull request or by hand; not required |
| `.github/workflows/vm-rehearsal.yml` | Builds this branch's release and an old one, installs both on a GitHub Linux runner (not on KVM or a box) |
| `.github/pull_request_template.md`, `.github/ISSUE_TEMPLATE/task.yml` | PR and task templates |
| `scripts/dev/task.mjs`, `scripts/dev/devflow-lib.mjs` | The task tool (`doctor`, `start` with `--takeover`, `release` with `--to`, `status`, `overlap`, `checkpoint`, `sync`, `stale`, `recover`, `finish`, `cleanup`, `owner-check`) and its library, which the task runner shares (the claim markers, the issue queue); see `CONTRIBUTING.md` |
| `scripts/staging/` | A throwaway staging stack and drills on the dev PC, testmarket only (`docs/ops/STAGING.md`) |
| `scripts/ghl/`, `scripts/lib/`, `scripts/pilot-*` | Live GHL verification (D32, D33), shared helpers, the early pilot demo, seed, CA and secret-scan tools |

## Tests

```bash
npx vitest run test/devflow     # guard, pre-push hook (real pushes to a temp bare remote), context meter, supervisor
npx vitest run test/devflow.ownership test/devflow.task   # whose work: ownershipOf, status tags, refusals, handover
npx vitest run test/ci.workflow # ci.yml format: pinned action SHAs, step time limits
```

## CI facts

- Owner, 2026-12-07 (#378): Actions must fit inside the 3,000 minutes a month the Team plan includes. `CI result`
  (about 2 to 3 minutes) runs when a PR is opened or marked ready and on new commits while ready; never on a draft, a
  push or `main`. A checkpoint push costs nothing.
- The full Linux tests (about 80 billed minutes: unit ~46, e2e ~25, Postgres ~10) and the VM rehearsal run only when
  `full-ci` is added to a PR (add it again to rerun) or by hand. Only a founder adds it, per PR; an agent asks and
  names the cost. Ask for them for box changes and on a box release commit, not for cloud or dashboard work.
- Integration hygiene (`CONTRIBUTING.md`): the four done states, integrate before new work, combined regression on a
  local scratch branch, production in `main`.
- Full tests: `test:unit`, `test:pg` on a Postgres 18.6 service container pinned by digest, `test:e2e` with umask 0002
  and the privileged and systemd checks on, build and the measure smoke. Evidence is uploaded only on failure, for 7 days.
- No repo secrets: CI needs none.

## Invariants and safety rules

- Agents never push to `main`, merge, force-push, delete remote branches or deploy. A worker release is built and
  checked by Claude only in a clean release worktree, and installed on a box only after a founder's yes for that install
  (D91); cloud upgrades, `deploy.sh`, `seed.sh` and Netlify deploys stay a founder's to run. The guard and the hook are a
  backstop, not permission for anything they miss.
- Do not disable a hook, weaken a guard rule or skip a test to get a change through.
- One writer per worktree.
- Another founder's task is review only (#352, `CONTRIBUTING.md` "Whose work is it"). `ownershipOf` in
  `devflow-lib.mjs` decides: claim winner, then a handover (`release --to`), then `status:in-progress` assignees,
  then the open PR's author. `checkpoint`, `sync` and `finish` refuse a branch that is not yours unless
  `--owner-ok "<the owner's words>"` is passed (posted on the PR); `recover` prints READ-ONLY.
- Only the PR body closes an issue (#430). PRs merge with merge commits, so every branch commit and the PR title (the
  merge commit's body) reach `main`, and GitHub closes an issue named after a closing keyword there. The spec commit
  says `Issue: #N`; `withoutClosingKeywords` in `devflow-lib.mjs` turns `Fixes #7` into `Fixes issue #7` in the
  spec subject, the PR title and a checkpoint summary. A PR that is only part of its issue edits its body.

## Related decisions

D26 (supervised multi-agent harness), D30 (`staging/program` as the old development base; superseded by the
fast-forward of `main`), D81 (the task runner is kept for well-specified work, queued from `runner` issues), D83
(consolidation: protected `main`), D85 (the task runner integrates through pull requests into `main`).

## Known gotchas

- The task runner keeps its state in `<git common dir>/claude-runner`. It never reads the staging-era state dir
  `.git/claude-program`, and it refuses, without writing, a database of the old schema.
- The task runner and `task.mjs start` claim issues with the same issue-comment markers (`devflow-lib.mjs`). A change
  to the marker format must stay readable by both: a running task runner keeps the copy pinned when it started.
- The owner check reads GitHub and fails open: no network, no `gh` login or an older `task.mjs` lets a push through.
  It looks at open PRs only, so a branch whose PR merged or closed has no owner (`recover` stops on those).
  A new `pre-push` version reaches a clone only when `install-git-hooks.mjs` runs again (session start).
- `package.json` has no `prepare` script, so a fresh clone has no `pre-push` hook until
  `node .claude/hooks/install-git-hooks.mjs` runs. The SessionStart hook only warns.
- The task runner pins `.claude/`, `CLAUDE.md`, `AGENTS.md` and `scripts/dev/devflow-lib.mjs` of one `origin/main`
  commit for its sessions.
- The merge check is `CI result` (repo checks, typecheck, build, AI Training; #378). The full Linux suites are not a
  merge check: `full-ci` or by hand (owner, 2026-11-20 and 2026-12-07).
- No `.github/` workflow exists on the original `main` seed commit.
