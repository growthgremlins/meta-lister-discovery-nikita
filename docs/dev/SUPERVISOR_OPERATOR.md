# Task runner: operator guide

For a founder who runs the task runner. How it works inside: [SUPERVISOR.md](SUPERVISOR.md).

## What it is for

The task runner does well-specified work that tests can check, and nothing else
([D81](../decisions/D81-the-task-runner-is-kept-for-well-specified.md)). It works through pull requests into `main`
([D85](../decisions/D85-the-task-runner-integrates-through-pull-requests-into-main.md)).

It runs on Founder A's computer as headless Claude sessions: a coordinator, a builder, a reviewer and qa. Its state lives
in `<git common dir>/claude-runner`, outside any model context.

It never merges, deploys, pushes to `main` or force-pushes. A founder merges (`AGENTS.md`).

## Give it a task

1. Write the GitHub issue with the task form: objective, acceptance criteria, verification commands.
2. Add the `runner` label yourself. Only a login in the config's `queuers` list counts (default: Founder A and Founder B,
   `founder-a-gh` and `founder-b-gh`). A label added by anyone else is ignored.
3. The runner imports the issue on its next pass. To import at once: `queue` (commands below).

Removing the `runner` label cancels a task that has not started building.

## What it does with a task

1. Posts a claim comment on the issue, assigns itself and adds `status:in-progress`.
2. Opens a draft PR from `task/<n>-<slug>` with `Closes #N`.
3. Builds, reviews and runs the checks (typecheck by default; CI runs the rest on the PR).
4. Marks the PR ready, adds `status:needs-review`, and waits for you.

If someone else claimed the issue first (a person with `task.mjs start`, or a runner on another clone), the task waits
as CLAIMED_ELSEWHERE. It goes back to READY when that claim is released.

## What you do

- **Accept it:** review and merge the PR in GitHub. The task becomes INTEGRATED and the claim is released.
- **Drop it:** close the PR without merging. The task becomes CANCELLED, the claim is released, and the runner takes
  the `runner` label off the issue so it is not imported again. Add the label back to queue it again.
- **Red CI:** a failing CI run on the PR sends it back to draft, and the runner reworks it.

## Commands

Run them from the repo: `node .claude/supervisor/supervisor.mjs <command>`.

| Command | What it does |
|---|---|
| `status` | the runner, its sign-in expiry, pauses, tasks and open sessions |
| `events --tail 50` | the last 50 things that happened |
| `task list` | every task |
| `task show <id>` | one task with its steps and sessions |
| `health` | exit 0 only when a runner is alive with a fresh heartbeat |
| `queue` | import labelled issues now |
| `start` | start it in the background. It pins `.claude/`, `CLAUDE.md`, `AGENTS.md` and `scripts/dev/devflow-lib.mjs` from `origin/main` |
| `stop` | stop gracefully: no new sessions, wait for the running ones |
| `stop --now` | stop and kill running sessions; they resume on the next run |
| `unpause` | lift a sign-in pause after you fixed the sign-in problem |
| `task unblock <id> --note "<what to do>"` | send a blocked task back to work with your note |
| `task cancel <id>` | cancel a task |

## Today's state

- The runner is stopped until a founder restarts it with `start`.
- Its Claude sign-in expires on 2026-12-11. After you sign in again, run `unpause`.
- The Windows task "MetaLister Supervisor" stays disabled.

## A blocked task

`task show <id>` says why, in `blocked_kind` and `blocked_reason`. Then either:

- answer it: `task unblock <id> --note "<what to do>"`, or
- drop it: `task cancel <id>`.

A runner that takes over another runner's stale claim (no heartbeat for 72 hours) carries on from the old branch on
GitHub and keeps the same pull request, so nothing needs doing. If GitHub could not be reached at that moment, the
task waits a few minutes and tries again by itself. If GitHub refused the runner (a sign-in or permission problem),
the task blocks for you: fix the runner's GitHub sign-in, then `task unblock <id>`.
