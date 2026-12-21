# CLAUDE.md

@AGENTS.md

The rules above apply to every agent. This file adds what is specific to Claude Code.

## Where to look

Read the layer your task needs and stop there.

| Layer | What it answers | Where |
|---|---|---|
| L0 | The rules | `AGENTS.md` (imported above) |
| L1 | The parts and how they connect | `docs/ARCHITECTURE.md` |
| L2 | One subsystem: files, tests, invariants, gotchas | `docs/subsystems/` (cloud, worker, inventory, shared, testmarket, infrastructure, ops, extension, ai-training, devflow) |
| L3 | What is being worked on, by whom | GitHub issues and PRs; `node scripts/dev/task.mjs status`; the skills below |
| L4 | Why, and what went wrong before | `docs/decisions/` (owner decisions), `docs/dev/LESSONS.md` (past failures), `docs/history/` (frozen records) |

New to the repo: `docs/dev/DEVELOPER_START_HERE.md` (setup, the system, what is live, how two developers work in
parallel). Also: `docs/ops/DEPLOYMENT.md` (what is deployed where), `docs/DEPENDENCIES.md` (other repos and services),
`docs/dev/SETUP.md` (a fresh clone), `docs/README.md` (every doc, current or historical).

## Skills and agents

- `/start-task <issue>`: branch, worktree and draft PR for one issue.
- `/finish-task <issue>`: definition of done: tests, real output, push, PR ready.
- `/recover [issue|branch]`: rebuild a task's state from what is committed and pushed, not from memory.
- `/task-handoff`: a structured handoff when the context meter says so or the session ends.
- `/review-task <PR>`: independent read-only review and QA by the `reviewer` and `qa` subagents.
- `/owner-report`: a plain-English status for the owner from GitHub.
- `/checkpoint`: commit and push safe progress to the task branch (every 10–15 minutes of active work).
- `/sync`: merge the latest `main` into the task branch and report conflicts.

Subagents: `builder`, `coordinator`, `ops`, `qa`, `reviewer` (`.claude/agents/`). Give a subagent the subsystem page
and the files it needs, not this whole tree.

The base for new work is `main` (`.github/devflow.json`). Where any older document disagrees, `CONTRIBUTING.md` wins.

## Checks

| Command | What it runs |
|---|---|
| `npm run typecheck` | `tsc --noEmit`; the merge check |
| `npm run test:unit` | every test file except `test/e2e.*`, on PGlite |
| `npm run test:e2e` | `test/e2e.*`: real browsers and child processes |
| `npm run test:pg` | the cloud test files on real Postgres; needs `TEST_DATABASE_URL` (`docs/ops/CI.md`) |
| `npm run test:ci` | typecheck, unit, e2e and build; needs about 1.5 GB free memory |

For one area: `npx vitest run test/<prefix>`, for example `npx vitest run test/cloud.reply-review.test.ts`. Each
subsystem page names its test files.

## Claude Code specifics

- `.claude/settings.json` runs `.claude/hooks/guard.mjs` before tool calls. It refuses pushes to `main`, merges,
  deploys, data deletes and history rewrites. Do not work around a refusal; ask the owner.
- The SessionStart hook installs the git `pre-push` hook when it is missing (`node .claude/hooks/install-git-hooks.mjs`).
- Your memory lives on one computer. Anything another developer's Claude must know goes into the repo:
  `docs/dev/LESSONS.md`, a decision file, or the subsystem page.
- Start sessions in the repo or in a worktree under `.worktrees/`.
