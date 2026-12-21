# Documentation index

This discovery copy omits the internal history, handoff and planning folders (00_COMMAND_CENTER, docs/history, docs/superpowers, docs/plans, docs/deepseek-handoff); links to them will not resolve.

Read by layer and stop when you have what you need. Nothing here has to be read in full before a task.

## By layer

| Layer | Read it when | Where |
|---|---|---|
| L0 | Always (Claude loads it by itself) | `AGENTS.md` and `CLAUDE.md` at the repo root |
| L1 | First time in the repo, or a change that crosses subsystems | `docs/ARCHITECTURE.md` |
| L2 | Before changing a subsystem | `docs/subsystems/` (one page per subsystem: cloud, worker, inventory, shared, testmarket, infrastructure, ops, extension, ai-training, devflow) |
| L3 | What is in progress, who is on it | GitHub issues and pull requests; `node scripts/dev/task.mjs status` |
| L4 | Why something is the way it is, or what went wrong before | `docs/decisions/README.md`, `docs/dev/LESSONS.md`, `docs/history/README.md` |

## Current reference

| Topic | Where |
|---|---|
| New developer, first day: setup, the system, what is live, parallel work | `docs/dev/DEVELOPER_START_HERE.md` |
| A fresh clone: tools, Postgres, gh, git hooks | `docs/dev/SETUP.md` |
| The task lifecycle | `CONTRIBUTING.md` |
| What is deployed where, release and rollback | `docs/ops/DEPLOYMENT.md` |
| Other repos, pinned builds, external services, hosts | `docs/DEPENDENCIES.md` |
| CI, and running `test:pg` locally | `docs/ops/CI.md` |
| Every optional cloud setting | `docs/ops/CLOUD_SETTINGS.md` |
| PostgreSQL backups, the restore drill, rolling back with PostgreSQL | `docs/ops/POSTGRES_BACKUPS.md` |
| Environment variable names | `.env.example` |

## Folders: current or historical

Folders stay where they are. "Historical" means kept as a record: do not follow it as an instruction without checking
the code.

| Folder | Status | What is in it |
|---|---|---|
| `docs/subsystems/`, `docs/ARCHITECTURE.md`, `docs/DEPENDENCIES.md` | Current | The L1 and L2 pages |
| `docs/decisions/` | Current | One file per owner decision; supersedes the table in `00_COMMAND_CENTER/` |
| `docs/ops/` | Current, with stale status lines | Runbooks for the cloud, the box, the dashboard features, GHL and CI. Many pages open with "testmarket only" or "NOT RUN" from before D47 (2026-11-22); the code and `docs/ops/DEPLOYMENT.md` win. Records of one past run: `docs/ops/CYCLE2_HEADED_RUNBOOK.md`, `docs/ops/CYCLE2_OPS_HANDOFF.md`, `docs/ops/G10_DAY1_RUNBOOK.md`, `docs/ops/DEMO_RUNBOOK.md`, `docs/ops/PILOT_REHEARSAL.md`, `docs/ops/OWNER_LIVE_TEST.md`, `docs/ops/FOUNDER_B_LIVE_ACCEPTANCE.md`, `docs/ops/AUTONOMOUS_PILOT_ACCEPTANCE.md` |
| `docs/specs/` | Current for built features | Contracts and specs (assistant, reply provider, GHL, Facebook inbox, dealership setup, Sold page). Historical: `docs/specs/CYCLE2_DEEPSEEK_IMPLEMENTATION_PROMPT.md`, `docs/specs/CYCLE2_GRAPHICAL_BROWSER_RUNTIME.md` |
| `docs/dev/` | Mixed | Current: `docs/dev/DEVELOPER_START_HERE.md`, `docs/dev/SETUP.md`, `docs/dev/LESSONS.md`, and the task runner's `docs/dev/SUPERVISOR.md` (how it works) and `docs/dev/SUPERVISOR_OPERATOR.md` (running it). Historical: `docs/dev/AGENT_WORKFLOW.md` (the old staging-branch workflow) |
| `docs/ai-training/` | Current for `ai-training/` | Engineer setup and the 2026-11 acceptance evidence |
| `docs/plans/` | Historical | The browser cycles 1 to 3 integration plan (2026-11-13) |
| `docs/superpowers/` | Historical | The 2026-11-06 execution plans for the first build; status in `docs/superpowers/plans/README.md` |
| `docs/deepseek-handoff/` | Historical | Phase 1 results of the separate browser pipeline (2026-11-09) |
| `docs/history/` | Historical, frozen | Superseded specs and records, for example the 2026-12-03 repo reset spec |
| `docs/HANDOFF_SOURCE.md` | Historical | Where the original owner documents came from |
| `00_COMMAND_CENTER/` | Historical, kept in place | The first weeks' project records. `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md` is the original decision table (D01 to D70; the label D53 is used twice). `00_COMMAND_CENTER/BUILD_LOG.md` and `00_COMMAND_CENTER/PROJECT_STATE.md` are no longer appended to by each session; GitHub issues and PR descriptions replace them |
