# Program supervisor

> **Scope.** This is the task runner. It takes open GitHub issues labelled `runner` by a login in `queuers` and
> integrates each one through its own pull request into `main`. A founder merges. The runner never merges, deploys,
> pushes to `main` or force-pushes. Decisions: [D81](../decisions/D81-the-task-runner-is-kept-for-well-specified.md)
> (the runner is kept for well-specified tasks) and
> [D85](../decisions/D85-the-task-runner-integrates-through-pull-requests-into-main.md) (it integrates through pull
> requests into `main`; Proposed until PR #338 merges).
> **Status (2026-12-06):** stopped until a founder restarts it with `start`. Its Claude sign-in expires 2026-12-11.
> The Windows task "MetaLister Supervisor" stays disabled.
> Interactive sessions on any computer follow `CONTRIBUTING.md` instead (`node scripts/dev/task.mjs`).
> Founders: start with the operator guide, [SUPERVISOR_OPERATOR.md](SUPERVISOR_OPERATOR.md).

Unattended, restart-safe execution of the harness roles (coordinator, builder, reviewer, qa) as headless Claude Code
sessions. A small deterministic Node 22 program (`.claude/supervisor/`, no npm dependencies) keeps the program's state
in `node:sqlite`, outside any model context, and reuses `.claude/agents`, the guard hooks and the skills as they are.
What the deterministic tests (fake CLI) cover, what ran with real Claude and what is not verified yet are at the end
of this page.

## Facts observed on this PC (Claude Code 2.1.322, Windows 11, 2026-11-11) — design depends on them
1. `claude.exe -p` works on the subscription login (no API key). Binary: `%USERPROFILE%\.local\bin\claude.exe`
   (configurable; spawn it directly, **never with `shell: true`** — cmd.exe mangled a quoted prompt into an empty run).
2. `--output-format stream-json --verbose` writes one JSON object per line. Seen types: `system/hook_started`,
   `system/hook_response`, `system/init` (has `session_id`, `model`, `permissionMode`, `tools[]`, `agents[]`, `cwd`,
   `mcp_servers`), `assistant`, `user`, `rate_limit_event`, `system/task_started`, `system/thinking_tokens`, and
   `result` (has `subtype` e.g. `success`, `is_error`, `num_turns`, `total_cost_usd`, `session_id`, `result` text,
   `structured_output`, `terminal_reason`, `stop_reason`, `permission_denials`, `api_error_status`, `modelUsage`).
3. `rate_limit_event.rate_limit_info` = `{status:"allowed", resetsAt:<unix s>, rateLimitType:"seven_day",
   overageStatus:"rejected", unifiedWindows:{seven_day:{utilization:0.66, resetsAt, status}}}`. Utilization was 0.66.
4. `--json-schema '<schema>'` puts the validated object in `result.structured_output` **only if the session has the
   `StructuredOutput` tool**. An agent whose frontmatter `tools:` allowlist omits it (qa, reviewer today) returns no
   `structured_output`. Fix: add `StructuredOutput` to those allowlists. Also parse a fallback (last fenced ```json
   block in `result`), and validate in the supervisor.
5. `--agent <name>` loads `.claude/agents/<name>.md` from the session's cwd repo (init `agents[]` lists them).
6. `--permission-mode auto` works headless. Do not use `bypassPermissions` / `--dangerously-skip-permissions`.
7. Headless sessions inherit **all** claude.ai MCP connectors (Gmail send, Supabase execute_sql/deploy, Meta Ads,
   GHL, Drive...). `--strict-mcp-config --mcp-config '{"mcpServers":{}}'` removes every MCP tool (init
   `mcp_servers: []`). Mandatory for every supervised session.
8. `--session-id <uuid>` sets the id for a fresh run. `--resume <id>` continues the conversation; the new run's id
   may equal or differ from the old one (both observed) — always re-read `session_id` from the run's `init` line.
9. Hard kill: spawn `detached: true, windowsHide: true, stdio: ['ignore', fd, fd]` (stdout/stderr to a file, not a
   pipe, so the child survives a supervisor crash and a restarted supervisor can read its output);
   `taskkill /PID <pid> /T /F` kills the tree. A killed run has no `result` line. `--resume <id>` after the kill kept
   the conversation and did not redo a completed step.
10. (Seen while testing, 2026-11-11) Windows hands a freed pid to a new process almost at once, so a live pid alone
    does not prove a lock holder or a run is still ours.
11. (Checked 2026-11-11) From a normal terminal, `Get-CimInstance Win32_Process` shows an **empty** `CommandLine` for an
    elevated process (pid 4, lsass) while `CreationDate` stays readable, and `process.kill(pid, 0)` reports such a pid
    alive. So an empty command line means "unknown", and the process start time tells a lock holder from a later
    process that got its pid.
12. (Measured 2026-11-11, issue #47 QA) That `Get-CimInstance` read takes about 2.5 s on this PC. A freed holder pid
    handed to a short-lived process (a git call of a loaded test run) that ends during the read gives no start time;
    the lock checks the pid again after the read and takes over a pid that is gone by then (`holderProcess`).

## How to run
The command list, as `--help` prints it (`lib/cli.mjs`):
```
Usage: node .claude/supervisor/supervisor.mjs <command> [options] [--state-dir <dir>]

  init --config <file|json>        write config.json into the state dir and create program.db
  start [--until-idle] [--tick-ms n]
                                   pin the base branch's harness (.claude/, CLAUDE.md, AGENTS.md, devflow-lib.mjs at
                                   <remote>/<base> as last fetched, else the local <base>) into <state>/pinned/<sha>/
                                   and run that pinned supervisor detached (log: <state>/supervisor.log); exit 3 when
                                   one runs
  run [--once] [--max-ticks n] [--until-idle] [--tick-ms n]
                                   the supervisor loop in the foreground, from this checkout's code (single
                                   instance; exit 3 when another one holds the lock)
  status [--json]                  supervisor, pinned harness, sign-in expiry, pauses, usage, tasks, open runs
  stop [--now]                     graceful: no new launches, wait for running sessions; --now: kill them
                                   (marked interrupted, resumed on the next run)
  health                           exit 0 only when a supervisor is alive with a fresh heartbeat
  unpause                          lift the sign-in pauses (after an owner fixed a sign-in problem); a usage
                                   limit still in force stays and lifts by itself
  queue                            import the queue now: open GitHub issues a founder labelled runner (cfg.queueLabel)
                                   become tasks, edited ones are updated, unlabelled ones cancelled
  task add                         refused: tasks come from GitHub issues (see queue)
  task update <id> --json <patch>  change fields (not the status)
  task show <id>                   the task with its steps and runs
  task list [--json]
  task cancel <id>                 stop and cancel a task that is not integrating
  task unblock <id> --note <text>  return a BLOCKED / ENGINEERING_BLOCKED task to work, with the note as findings
                                   (a CLAIMED_ELSEWHERE one goes back to READY)
  ledger get <key> | ledger set <key> <json>
  events [--tail n] [--json]
```
**Where tasks come from.** Only from open GitHub issues labelled `runner` (`queueLabel`) by a login in `queuers` (D81;
the default is both founders, which the owner confirmed on 2026-12-06, D85).
`task add` and `request-plan` are refused (exit 2). `queue` runs the import at once: a new labelled issue becomes a
task, an edited one updates its task, and a PENDING, READY or CLAIMED_ELSEWHERE task whose issue lost the label or
closed is cancelled. A CANCELLED task whose issue is labelled again is queued again.

**`start`** pins the supervisor and the harness: `git archive` of `.claude/`, `CLAUDE.md`, `AGENTS.md` and
`scripts/dev/devflow-lib.mjs` at `<remote>/<base>` (as last fetched, else the local `<base>`) into
`<state>/pinned/<sha>/` (written once, complete when it has `.pinned.json`), then spawns `node
<pinned>/.claude/supervisor/supervisor.mjs run` detached, stdout/stderr appended to `<state>/supervisor.log`, and waits
until it holds the lock (exit 3 when a supervisor already runs; `--until-idle`, `--tick-ms` are passed on). The
reviewer, qa and coordinator sessions run in that pinned harness. `run` is the same loop in the foreground from the
checkout's own code (`--until-idle`, `--once`, `--max-ticks n`); it pins the base's harness for those sessions at
start. `status` names the pinned sha and whether the supervisor code is pinned too.

**State dir:** `--state-dir`, else `CLAUDE_SUPERVISED_STATE_DIR` (what a supervised session carries), else
`CLAUDE_PROGRAM_STATE_DIR` (an operator's shell), else `<git common dir>/claude-runner/` (per clone, never committed):
`config.json`, `program.db` (the file keeps that name), `supervisor.lock`, `supervisor.log`, `pinned/<sha>/`,
`runs/step-<id>-run-<n>.jsonl`, `tmp/` (the supervisor's own PR and comment bodies). The old
`claude-program/program.db` (the runner's state from before #311) is refused before any write and left untouched.
The private temp root (`tempRoot`) defaults to `<os tmpdir>/claude-program/<first 12 hex of sha256(state dir)>`.

**Config.** Minimal config: `{}`. The repo root comes from the current checkout, and `repo` from
`.github/devflow.json`. Keys and defaults are in `lib/config.mjs`: `base` `main`, `remote` `origin`, `queueLabel`
`runner`, `queuers` `["founder-a-gh","founder-b-gh"]`, `ciPollSeconds` 120, `claimHeartbeatMinutes` 60,
`claimStaleHours` 72, `claimSettleMs` 3000, `github` true, `push` true (task branches only, with explicit refspecs;
never the base or a protected branch), `claudeBin` (an argv array), `ghBin`, `npmInstall`, `integrationChecks` (argv
arrays, spawned without a shell, default `["npm","run","typecheck"]` only: CI runs the full suite on the pull request;
refused at init and on every load when an element mentions push, reset, main, dev/m0-lean-slice or --no-verify as a
word; npm and npx run through `npm-cli.js` next to node.exe on Windows), `tickMs` 5000, `stallMinutes` 30,
`processCleanup` true (process ownership and cleanup, below; false turns it off), `processScanSeconds` 0 (the
ownership scan's minimum interval, below; 0 = every tick), `maxRunsPerStep` 4, `backoffSeconds` [30,120,300], `transientRetrySeconds` [30,120,300] and
`transientCooldownMinutes` [10,20,30] (below), `maxPauseHours` 30, `usageCeiling` 0.92, `maxWriters` 3,
`maxSessions` 6, `budgetUsd` per role, `routing`, `tempRoot`. Refused when the config loads (exit 2): a `staging`
key, `buildLogPath`, `"github": false`, and no `repo` (neither in the config nor in `.github/devflow.json`). The
staging branch, the build log and the coordinator's backlog file are gone.
Task fields (`task update` changes them, not the status): `id` (becomes `task/<id>`), `title`, `kind` (`devflow` may change harness files, below), `brief`,
`acceptance[]`, `verification[]`, `deps[]`, `lanes[]`, `files[]` (globs), `priority` (lower first, default 50),
`allowWeb`, `issue`, `routing`, `maxAttempts` (3).
Exit codes: 0 ok, 1 not found / unhealthy, 2 config or usage (also a command refused in a session), 3 lock refused or
lost, 4 paused for the owner, 86 injected fault.

**Inside a supervised session** (`CLAUDE_SUPERVISED_STEP` set), against the session's own state dir
(`CLAUDE_SUPERVISED_STATE_DIR`, or any state dir when that is unset), the CLI serves the step's role, read from that
step's row in `program.db`, never from `CLAUDE_SUPERVISED_ROLE`. "Own" is the folder, not its spelling: the CLI
compares the two folders' identity in the file system (device and file id), so another case, a link, a `\\?\` path or
a UNC loopback spelling such as `\\localhost\C$\...` (which resolves to itself, so no path compare sees it) is still
the session's own. A CLI run against another state dir (a test the
session runs, with a scratch state dir) is unrestricted. Builder, reviewer and qa steps (and an unknown step) get the read-only
commands: `status`, `health`, `events`, `task show|list`, `ledger get`. A coordinator step also gets `task
update|cancel`, but cannot give a task kind `devflow` or change a devflow task. It cannot add tasks: `task add` and
`request-plan` are refused for everyone (How to run). `init`, `start`, `run`, `stop`, `unpause`, `ledger set` and
`task unblock` are refused with a message saying who may use them; `queue` is not served in a session either.

**Operator commands from a session's process tree, and their caller** (issue #58). Those operator commands are also
refused, whatever the environment says, when the calling process descends from the session of an open run of the
state dir it addresses: the CLI walks its parent chain (Windows: one PowerShell process with one WQL query on
`Win32_Process`, walked by `ParentProcessId`, at most 10 levels within 15 s; Linux: `/proc`; other POSIX: `ps`) and compares the ancestors' pids
with the open runs' pids, counting a match only while that pid's command line still carries the run's launch id (or
cannot be read). The refusal is recorded as `operator_command_refused`. The events of `stop`, `stop --now`, `unpause`,
`init` (`initialized`), `ledger set` (`ledger_set`) and `task unblock` (`task_status`) carry `caller`: pid, parent pid,
the parent chain (pids and names), cwd, argv, the names of any `CLAUDE_SUPERVISED_*`, `CLAUDE_PROGRAM_*` or
`CLAUDECODE` variables, the session ancestor if any and whether the supervisor is an ancestor. A chain that cannot be
read is recorded (`chainError`) and does not refuse. The `events` text listing and the coordinator's triage history
show the caller as its pid chain after the rest of the detail; `events --json` has it in full.

### Starting and restarting the program on this PC
From any terminal (PowerShell, cmd or Git Bash) in the main checkout or any worktree of this clone:
```
git fetch origin                                   # start pins <remote>/<base> as last fetched
node .claude/supervisor/supervisor.mjs status      # running? pinned sha, sign-in expiry, task counts
node .claude/supervisor/supervisor.mjs start       # pins the base branch's harness, runs it detached, returns
node .claude/supervisor/supervisor.mjs stop        # restart: stop (graceful; stop --now kills, runs stay resumable)
node .claude/supervisor/supervisor.mjs start       #          then start again, which pins the current origin/main
```
The default state dir is `<git common dir>/claude-runner` (`.git/claude-runner` here); pass `--state-dir` only for
another one. The output goes to `<state>/supervisor.log`; `events --tail 50` shows what it did. A plain `start` needs no
wrapper, no PATH prefix and no `CLAUDE_CTX_*` variables, also from a process launched through WMI or Explorer: the
supervisor puts Git Bash on PATH itself (below). The old hand-written `launch-supervisor.cmd` is not used; nothing
reads it.

### Environment rules for sessions, checks and npm install (issue #47)
- **Git Bash on PATH (Windows).** When the first `bash.exe` on PATH is missing or under the Windows folder or
  WindowsApps (WSL's, even with Git's `usr\bin` later on PATH: a lookup takes the first), the supervisor puts Git for
  Windows' `usr\bin` and `mingw64\bin` first on the PATH of
  every session, integration check and npm install. The folders come from the install folder of the `git.exe` found on
  PATH (`cmd`, `bin` or `mingw64\bin` of it), never a fixed path; an info event `git_bash_path` names them at start.
  Nothing changes when bash already resolves, when there is no git on PATH, or on Linux and macOS.
- **Nothing that changes how the repo's tests behave.** The child environment is the supervisor's own minus the session
  variables (`CLAUDE_SUPERVISED_*`, `CLAUDE_PROGRAM_*`) and minus the context meter's thresholds (`CLAUDE_CTX_*`, even
  when the operator's shell has them: the repo's context-meter tests expect the defaults), plus the private TEMP and,
  for sessions, the `CLAUDE_SUPERVISED_*` values. Never add a variable there, or to a launcher, that a test reads.
- **The context meter does not stop a supervised session.** The build, rework, continue and recovery prompts say its
  warn, handoff and ceiling notices do not apply: the session auto-compacts and the supervisor recovers it, so it keeps
  working and never stops to write a handoff. A builder that returns `blocked` anyway (not an owner block) is classified
  `context` when its reason or its summary, each read on its own, says so: a context limit, window or ceiling, or out
  of context; the context meter as what stopped it ("Context meter HARD CEILING reached", "stopping per the meter");
  a token count ("152k tokens", as the meter's notices give it) with a stop, a handoff, the ceiling or the handoff
  target; or a handoff because of context. That is a fresh run with the recovery brief, not `ENGINEERING_BLOCKED`.
  "token", "handoff", "context" and the meter alone are ordinary words in this repo (enrollment and session tokens,
  staff handoff, the hooks' handoff and context-meter tests), so they stay a real block, also when the handoff is in
  one field and the word in the other. The builder's reason goes into the `run_classified` event (`blockedReason`)
  and, when `maxRunsPerStep` runs out, into the task's blocked reason (`run budget spent: …; the last session said: …`).
- **Integration failures name the failing lines.** The `integration_failed` event (`failures`) and the rework findings
  carry every line matching `FAIL`, `AssertionError` or `Error`, tsc's `error TS…` lines and the summary lines (vitest's
  `Test Files` / `Tests`, tsc's `Found N errors`), ANSI stripped, in output order (a check that runs vitest twice keeps
  run 1's summary before run 2's FAIL lines), within about 4000 characters. Past the cap, what is kept is chosen first
  from the summary lines, then the FAIL, AssertionError and tsc lines, then the other Error lines, each from the end of
  the output (vitest prints its Failed Tests section and summary last, after what passing tests logged); the first line
  counts what was left out. A 6000-character ANSI-stripped output tail follows.

## Layout
`supervisor.mjs` (CLI entry), `lib/` (`engine` loop and state machine, `db`, `lock`, `stream` parsing and
classification, `git`, `gh`, `proc`, `pin` (the pinned harness, a small tar reader for `git archive`), `config`, `tasks`,
`schema`, `prompts`, `pause` (what holds launches), `cli`, `util`, and these three, new with #311:
- `queue.mjs`: imports the open issues labelled `runner` as tasks and cancels the task of an issue that lost the label.
- `owned.mjs`: tells which processes belong to the runs of this state dir.
- `transient.mjs`: tells a transient GitHub or git failure from a permanent one.

Also `schemas/{builder,reviewer,qa,coordinator}.json` (sent with `--json-schema` and validated
again), `prompts/*.md` (every prompt starts with `SUPERVISED MODE`, also a fresh recovery prompt, whose note follows
that first paragraph; the agent files have a matching section), `drill/live-drill.mjs`.

## State machine (level-triggered: each tick re-reads the database and git)
`PENDING` (dependencies not all `INTEGRATED`; `waiting_on` lists them) → `READY` → `BUILDING` → `REVIEWING` →
`ACCEPTED` → `INTEGRATING` → `SUBMITTED` → `INTEGRATED`; side exits `REWORK_REQUIRED` (→ `BUILDING`), `BLOCKED`
(owner or environment), `ENGINEERING_BLOCKED`, `CLAIMED_ELSEWHERE` and `CANCELLED`. Active states: `BUILDING`,
`REVIEWING`, `REWORK_REQUIRED`, `ACCEPTED`, `INTEGRATING`, `SUBMITTED`. Terminal: `INTEGRATED`, `CANCELLED`. A blocked
dependency leaves only its dependents waiting.
- **Where tasks come from**: the queue pass (`queue.mjs`) imports each open issue labelled `runner` by a login in
  `queuers`: task id `<n>-<slug of title>`, branch `task/<id>`, `PENDING` (`READY` when its dependencies are done). It
  cancels a `PENDING`, `READY` or `CLAIMED_ELSEWHERE` task whose issue closed or lost the label, and queues a
  `CANCELLED` task again when its issue is labelled again.
- **READY → BUILDING**: lanes first (a task waits behind one that holds an overlapping lane: `lane_wait`), then the
  claim (`claimForStart`, see `## Claims and pull requests`), then the worktree: `<repo>/.worktrees/<id>` on
  `task/<id>`, reused when it exists, else made from a local `task/<id>`, else from the remote's `task/<id>` when it
  has one (another clone's work after a takeover, or this clone's own after its local branch went:
  `worktree_from_remote` {task, branch, sha}; the push then fast-forwards and the open PR carries on), else a new
  branch from a freshly fetched `<remote>/<base>` (`base_sha` recorded). A worktree it cannot prepare: `BLOCKED`
  (environment); when the remote could not be asked for a passing network or server reason (`lib/transient.mjs`) the
  block is transient and cools down (below), any other refusal waits for a founder. Then the draft PR,
  opened or reused before the build; until it exists the task stays `READY` and tries again. Then `BUILDING` with one
  builder step. `checkClaim` runs before each builder step: a lost claim is `claim_lost`, and the task becomes
  `CLAIMED_ELSEWHERE`; `recheckClaims` returns it to `READY` when no live claim is left.
- **BUILDING**: on `done` the supervisor checks that the worktree is clean and has commits since the base (for a
  rework, a new commit); otherwise one resume asking to commit. **Harness gate**, before the push and before any review
  (a pushed workflow could run on GitHub): the task's own changes are diffed against the point where HEAD meets
  `<remote>/<base>` (the merge-base; else `base_sha`), so main's commits, also those merged into the branch, are not
  the task's. Edits, additions, deletions and both sides of a rename (names verbatim, matched in any case) under
  `.claude/` (any depth), `.github/workflows/` or a `CLAUDE.md` / `CLAUDE.local.md` block a task whose kind is not
  `devflow`: `BLOCKED` (owner) with the reason `touches harness files; owner review required: <files>`. `task unblock`
  is the owner's review: exactly that set of files and contents (`harness_ok_fp`) passes from then on; a later
  different change blocks again. Then the push of `task/<id>` (never forced) and `reviewed_sha = HEAD`. A builder
  `blocked` result → `BLOCKED` (owner or environment) or `ENGINEERING_BLOCKED`.
- **REVIEWING**: reviewer and qa in parallel on `reviewed_sha`, each in the pinned base harness with the task worktree
  added by `--add-dir`. A moved head discards the verdicts (and passes the gate again). APPROVE + PASS → `ACCEPTED`.
  CHANGES_REQUESTED / FAIL → attempt + 1, `REWORK_REQUIRED` with the combined findings (the rework prompt carries them
  verbatim), or `ENGINEERING_BLOCKED` at `max_attempts`. A BLOCKED verdict with `blockedKind` owner or environment →
  `BLOCKED`; otherwise it counts as a rejection.
- **ACCEPTED → INTEGRATING**: one task at a time, never while a coordinator run is open. A task with no GitHub issue is
  `BLOCKED` (owner): every task reaches main through its own pull request.
- **INTEGRATING**, in the task worktree: a stray `MERGE_HEAD` is aborted; uncommitted changes → `BLOCKED`
  (environment); `checkClaim`; the draft PR is ensured and read first. If it was merged or closed on GitHub meanwhile,
  the task is settled as the poll settles it (below), and nothing is merged, checked, pushed or commented. Otherwise
  the freshly fetched `<remote>/<base>` is merged into the branch (`git merge --no-ff`, once: a restart finds the merge
  on HEAD; `base_merged`). A conflict: the merge is aborted (`merge_conflict`) → `REWORK_REQUIRED`, or
  `ENGINEERING_BLOCKED` after `maxConflictReworks` (default 2). Then the `integrationChecks` (default
  `npm run typecheck`) in the task worktree, each with its own TEMP/TMP. The running check is recorded in
  `meta.check_proc` (pid, start); a supervisor restarted after a crash kills a check left running (tree, `check_killed`),
  but only when the process started when it was recorded, else `check_not_killed`. A failed check (`integration_failed`) →
  `REWORK_REQUIRED` with the `checks-failed` findings. Then the push of `task/<id>` (never forced, transient failures
  retried; a failure → `BLOCKED` environment), the verification comment, `gh pr ready` and the labels (`## Claims and
  pull requests`), and `SUBMITTED` (`submitted`, `submitted_sha`). A GitHub refusal here follows `## GitHub refusals`.
- **SUBMITTED**: the PR is read every `ciPollSeconds` (120). Merged → `INTEGRATED` (`pr_merged`; the worktree is
  removed when clean, else `worktree_kept`) and the claim is released (`merged`). Closed unmerged → `CANCELLED`
  (`pr_closed`), the claim released and the `runner` label taken off the issue so it is not imported again; worktree
  and branch stay. Required checks red → `ci_failed`: the PR goes back to draft with `status:in-progress`, and the task
  to `REWORK_REQUIRED`. Head moved by a fast-forward → followed (`pr_head_moved`). History rewritten, or a dirty or
  missing worktree when the head moved → `ENGINEERING_BLOCKED`; nothing is pushed and a founder decides which history
  to keep.
  Conflicting with the base past the submitted head → back to `ACCEPTED` (`pr_conflicting`), so the integrate phase
  merges the base again; when the base is already in the head (GitHub has not recomputed yet) it waits, one
  `pr_conflicting_stale` per head.
- **Coordinator** steps run in the pinned base harness, one at a time: `triage` when a task becomes `BLOCKED` or
  `ENGINEERING_BLOCKED` (it may `task update` or `task cancel`, never add a task), and `report` (prompt `wrapup.md`)
  when nothing is runnable and the task list changed since the last report. There is no `plan` step, no backlog file
  and no `request-plan`. It changes the queue only through the CLI and has no `Agent` tool; `ownerEscalations` become
  `owner_escalation` events shown by `status`.
- **BLOCKED, ENGINEERING_BLOCKED and the operator**: after triage a founder answers with `task unblock <id> --note
  "..."` or `task cancel <id>`. `task unblock` sets `READY` with `resume_to` = where it was blocked (integration →
  `ACCEPTED`, review → fresh review, failed push → push again), otherwise `REWORK_REQUIRED` with the note as findings
  (`PENDING` when the worktree is gone). A blocked task released its lanes, so it comes back through `READY`, the only
  way into the active states, where the lane check and the claim run again. An `ENGINEERING_BLOCKED` task gets a fresh
  attempt budget. `task cancel` is one transaction with compare-and-set on the status: the task becomes `CANCELLED`,
  its open runs end as `cancelled` and its queued or running steps are cancelled, never requeued (coordinator steps
  about it are left alone); the sessions are killed (tree) after the commit. The engine reads the step and the task
  again inside the transaction that records a launch, and again before it applies a run's outcome or requeues a step,
  so a task cancelled behind its back gets no new, resumed or advanced step; it also kills a session it launched whose
  run reads cancelled. `task unblock` and `task update` write with the same compare-and-set; `task update` refuses an
  `INTEGRATED` or `CANCELLED` task. `CANCELLED` and `INTEGRATED` release the claim (`releaseClaims`).

## Claims and pull requests
The supervisor claims an issue with the same protocol as `task.mjs start` (`scripts/dev/devflow-lib.mjs`), so a person
and the supervisor, or two supervisors, never build the same issue at once. For founders, `SUPERVISOR_OPERATOR.md`
says in plain steps what to do with a runner pull request.
- **Protocol**: a claim is an issue comment carrying `<!-- devflow:claim {...} -->`; a release is a comment carrying
  `<!-- devflow:release {...} -->`. Among live claims the lowest comment id wins. The claimer waits `claimSettleMs`
  (3000) and reads the comments again; a loser posts a release of its own marker and changes nothing else
  (`claim_lost_race`, `CLAIMED_ELSEWHERE`). The winner assigns itself and adds `status:in-progress`. A release removes
  the assignment and `status:in-progress` only when no other live claim is left.
- **The claim at READY** (`claimForStart`): the overlap check runs first and skips the task's own PR; the task waits
  while another open PR closes the same issue or a blocking overlap exists. Its own live claim is reused. A supervisor
  claim with no heartbeat for `claimStaleHours` (72) is superseded: the new marker names it in `supersedes`, and the
  old one then reads dead (`superseded by comment <id>`). Any other live claim makes the task `CLAIMED_ELSEWHERE`;
  `recheckClaims` returns it to `READY` when no live claim is left. A held claim gets a heartbeat every
  `claimHeartbeatMinutes` (60), and `checkClaim` reads it again before each builder step and at integration.
  `CANCELLED` and `INTEGRATED` release it (`releaseClaims`).
- **The draft PR before the build** (`ensureDraftPr`): from `task/<id>` into `<base>`, with `Closes #N`, opened or
  reused before the first builder step (`pr_created` / `pr_reused`). Until it exists the task stays `READY` and tries
  again. The integrate phase ensures it again and reads it before it changes anything.
- **The submit**: after the base merge, the checks and the push, one PR comment `## Verification (task runner)`: the
  head, accepted and base shas, a PASS line per check, then the builder's build-log entry (the pull request is the
  build log). Then `gh pr ready`, `status:needs-review` added, `status:in-progress` removed, and the task is
  `SUBMITTED`.
- **What a founder does**: review the ready PR and merge it on GitHub; the supervisor never merges a PR and never
  pushes to `<base>`. The next poll makes the task `INTEGRATED`. To drop a task, close its PR unmerged: the task becomes
  `CANCELLED`, the `runner` label comes off the issue, and the worktree and branch stay. Red required checks need
  nothing from a founder: the supervisor puts the PR back to draft and reworks it. A conflict with the base after the
  submit sends the task back to `ACCEPTED`, and the integrate phase merges the base again. A blocked task waits for
  `task unblock` or `task cancel` (above).
- **A takeover** of a stale claim continues the old runner's work: the worktree starts from the remote `task/<id>`
  (`worktree_from_remote`), the open PR is reused, and the next push fast-forwards. Nothing is forced.

## Running a session and recovering
Spawned directly (no shell), detached, hidden, stdout+stderr appended to `runs/step-<id>-run-<n>.jsonl`, with
`-p --agent <role> --model <m> --effort <e> --permission-mode auto --strict-mcp-config --mcp-config {"mcpServers":{}}
--output-format stream-json --verbose --json-schema <schema> --max-budget-usd <cap> --disallowedTools "<list>"` and
`--session-id <new uuid> <prompt>` or `--resume <id> <continue prompt>`. The disallowed list is CronCreate CronDelete
CronList RemoteTrigger ScheduleWakeup PushNotification Workflow DesignSync EnterWorktree ExitWorktree, plus WebFetch
WebSearch unless the task has `allowWeb`, plus `Agent` for the coordinator (the supervisor dispatches). Env: the
supervisor's own without any `CLAUDE_SUPERVISED_*` or `CLAUDE_PROGRAM_*` variable, plus
`CLAUDE_SUPERVISED_STATE_DIR/TASK/STEP/ROLE/PURPOSE/ATTEMPT/RUN` and a private `TEMP`/`TMP`/`TMPDIR`
(`<tempRoot>/step-<id>`; integration checks `check-<task>-<i>`, npm install `install-<task>`, also without either
prefix). The run row is written before the spawn.

**Why the temp folders and the variable names (issue #44)**: a session must run the repo's tests exactly as an ordinary
shell would. The default state dir is inside `.git`, where the guard (rightly) refuses writes and recursive deletes, so
a TEMP under it failed every guard test that works in TEMP. `tempRoot` therefore defaults to `<the supervisor's
os.tmpdir()>/claude-program/<12 hex of sha256(state dir)>`, and config validation refuses a `tempRoot` that is relative or
inside any `.git` directory, the repo or the worktrees folder, also when spelled through a link,
a `\\?\` path or a UNC loopback share (the existing folders on its path are compared by identity, as above); the
default is checked at `run`.
Depth matters too on Windows: git without `core.longpaths` cannot write a path over 259 characters, a scratch bare
remote takes no `core.longpaths` from the environment, and the pre-push tests nest 138 characters inside a test run's
TEMP, so that TEMP may have at most 121 characters (a 132-character one failed them with "Filename too long"). `run`
therefore records a `temp_root_too_deep` warning when the root has more than 106 characters (`<root>\step-<id>\<n>`
must fit; a warning, since the default follows the supervisor's own TEMP: set a shorter `tempRoot`), and a check folder
name that would pass 121 (a task id has up to 48 characters) becomes its start plus 8 hex of its hash.
Versions before #44 set `CLAUDE_PROGRAM_STEP` and refused operator commands whenever it was set, so a session running
the tests of a branch cut from that code failed them; sessions now carry only `CLAUDE_SUPERVISED_*`, and the test
helpers that spawn the CLI scrub both prefixes. Working folders: the builder in its task worktree; **the coordinator,
reviewer and qa in the pinned base harness** (`<state>/pinned/<sha>/`: agent definitions, hooks, settings and
CLAUDE.md that the branch under review cannot change); reviewer and qa also get `--add-dir <task worktree>`, and their
prompts say to `cd` into the worktree for every command. A review step whose pinned folder is gone starts fresh in the current one.

**Sign-in expiry**: every result line's `credential_expires_at` (an ISO date or a unix time) goes into
`meta.credential`; `status` and `health` show it. Under 24 h left: one `owner_escalation` per expiry and a `WARNING`
line in `status`. Under 1 h: no new launches (pause `auth_expiring`, which `run --until-idle` ends with exit 4 once no
session runs); a later result with a later expiry lifts it, and so does `unpause` (the owner signed in again).
**Pauses** (`lib/pause.mjs`) each have their own record, so none replaces, shortens or lifts another: `auth`
(`supervisor.owner_pause`, until `unpause`), `auth_expiring` (computed from `meta.credential`) and `usage_limit`
(`paused_until`, lifts by itself; a later limit only moves its end later). Launches wait while any is in force;
`status` prints one `paused:` line each. `unpause` lifts the two owner pauses, never a usage limit still in force.

Each tick: a live run whose file has not grown for `stallMinutes` is killed (tree) as `stalled`; an ended run is
classified from its file:

| Classification | Action |
|---|---|
| `succeeded` (success + schema-valid output; fallback: last fenced json block) | advance the task |
| `bad_output` | resume once asking for the JSON only; twice → step failed |
| `max_turns` | resume ("continue") |
| `budget` (`error_max_budget_usd`) | step failed → `ENGINEERING_BLOCKED` |
| `auth` (401, "login", "invalid api key") | pause everything until `unpause`; owner event |
| `usage_limit` (429, "usage limit", rate limit status not allowed) | pause launches until the limit lifts + 60 s (at most `maxPauseHours`); not counted |
| `overloaded` (529) | backoff, resume; not counted |
| `context` ("prompt is too long", context window) | fresh run with a recovery brief from git (commits, dirty files, findings) |
| `crashed` / `stalled` | resume by session id if the session started, else fresh with the recovery brief |

Backoff 30 s, 2 min, 5 min. More than `maxRunsPerStep` counted runs → step failed → task `ENGINEERING_BLOCKED` with the
classification history; other tasks continue. A usage limit lifts at the `resetsAt` of the latest rate_limit_event whose
status is not allowed, else at a reset time in the error text, else in 30 min. An allowed event's `resetsAt` (the
session-start event, usually the seven-day window) is never used. Pauses are bounded by `maxPauseHours` from the step's
first pause: a limit that lifts later blocks the task (environment, `pause_bound_exceeded` owner event) instead.
Every `rate_limit_event` updates `meta.usage`; launches also wait while utilization ≥ `usageCeiling` until `resetsAt`,
for at most `maxPauseHours`; after that the queued steps fail as environment blocks.
On start (also after a crash) open runs are reconciled: alive and ours (pid alive and its command line carries the
run's session id) → adopted, else classified. A step never gets a second session while a run of it is alive.
Events also flag a model other than the requested one, a permission mode other than `auto`, and any MCP server.

## Process ownership and cleanup (task dev-64)
Sessions start test runs as background shell commands. The shell exits, so the run is no longer in the session's
process tree and a tree kill of the session misses it. The supervisor therefore records what each run started and
kills exactly that when the run ends (`lib/owned.mjs`).

**What is recorded.** `run_procs` in `program.db`: one row per (step, pid, creation time) with the run, parent pid,
whether it is the session itself, a command-line prefix (160 characters, tokens, keys and passwords masked, never the
environment) and when it was first and last seen. A process is recorded only when the supervisor saw it as a
descendant of the run's session while the chain was intact. The session itself counts only when its command line
carries the run's launch id, or it is the supervisor's own child that has not exited, or it is already recorded. The
scan runs at the start of every tick while a run is open (`processScanSeconds` can space it out). Windows uses one
`Win32_Process` query for all runs and walks ParentProcessId, which Windows keeps after the parent dies. Linux reads
`/proc`, other POSIX systems use `ps`. A child must have started no earlier than its parent, and a pid now held by a newer process does not pass that
process's children on. Each record also keeps when it was last seen holding its pid: the start of a table read that
found it alive, or the moment a kill found it alive (on Windows the helper's clock after the process exited and before
its handle is released). A record that has died passes on only children that started before that time, less 100 ms
of clock slack: after it, Windows may have handed the pid to processes nobody saw, whose children carry the same
ParentProcessId. A dead record that was never seen at a known time passes nothing on, and dead records are walked only
on Windows (Linux and the other POSIX systems reparent an orphan at once). The supervisor, its ancestors, its scan
helper (below) and pids 0 to 4 are never recorded, nor is anything below them. One final scan runs at the run's end. A resumed run of the same step keeps the earlier runs' records while the step is open: records belong to
the step, and every scan walks them as roots too.

**The scan helper and its cost (Windows).** A new PowerShell per scan cost 1.6 to 2.6 s on this PC (about 490
processes, measured 2026-11-14), and a scan on every tick made the supervisor's own test file run 876 s, against 447.2 s for its 123 tests
before dev-64 on the same busy PC. So the supervisor keeps one PowerShell helper (`ProcessScanner` in `lib/owned.mjs`). It starts the helper
when its loop starts (after the start checks, while the first tick prepares its launches) and reads one table through
it, which names the helper; at `tickMs` 5000 the helper is ready long before the first run's first scan, one tick
later. A scanner used without that warm-up starts its helper on its first request. The helper reads one request per line on stdin: `scan <id>` answers the table, `kill <id> pid:ms,...` runs the
same identity-checked kill as the one-shot path, and every answer ends with `#END <id> ok` or `#END <id> error <why>`.
The table is read by a small C# class compiled once at the helper's start (`Add-Type`, about 0.4 s); if that compile
fails, the helper answers with the slower PowerShell table, which gives the same lines. Requests are answered one at a
time. Measured on this PC on 2026-11-14 (about 465 processes; other sessions' test suites were running):

| Path | Time per call |
|---|---|
| A new PowerShell per scan (the earlier design, still the CLI's) | 1.6 to 2.6 s (1876 ms in the last run) |
| Helper, first scan (PowerShell start plus the compile) | 1.9 to 2.4 s, once per helper |
| Helper, warm scan from Node | 174 to 198 ms, median 187 ms; 206 to 381 ms, median 265 ms under heavier load |
| Helper, warm scan, one every 5 s (24 scans, CPU load 74 %) | 195 to 614 ms, median 321 ms |
| Helper, kill of one recorded process | 144 to 188 ms (a refused stale identity: about 0.2 s) |

The helper is the supervisor's child. It exits when its stdin closes, which happens when the supervisor closes it at
the end of its loop and also when the supervisor process dies (no other process inherits the supervisor's end of the
pipe). Each helper is named once in a `process_scan_helper` event (pid, creation time, table mode). It is never a
run's process: a table it read leaves it out, and everything below it. The supervisor tests check that on the real
supervisor: after a normal exit, `stop`, `stop --now` and a SIGKILL of the supervisor process, every helper it named
is gone within 15 s, and no helper or supervisor (by pid and creation time) is ever in `run_procs`. A unit test also
kills a scanner's owner process without a close and sees its helper go. Nothing of the helper keeps the supervisor's
event loop alive. A helper that dies or does not answer in time
(30 s for a scan, 60 s to start) is killed and started again on the next request, at most 3 times in 10 minutes;
after that, and for a request it could not answer, that call starts a PowerShell of its own (the earlier path, a
`process_scan_helper_failed` warning once per error), so a scan or kill is never lost. The cleanups at run end run
through the same helper without blocking the tick: the run is claimed at once, and every cleanup in flight finishes
before the tick launches anything. The CLI (`task cancel`, `stop --now`) is a short process of its own and still
starts one PowerShell per read (about 2 s per command). `processCleanup` false in `config.json` turns the scans and the
cleanup off: no helper, no `run_procs`, and the session's tree is still killed on stall, cancel and stop --now as
before.

**The supervisor's own tests.** All 128 run with the defaults, so each of them goes through the scans and through the
cleanup at every run's end. That costs time at the tests' 40 ms tick:
- a supervisor there scans on nearly every tick (0.2 to 0.4 s a scan, so the scans run back to back);
- up to ten supervisors run at once and share the one WMI service;
- each supervisor starts a helper of its own;
- every run end waits for a final scan and the kills.

Measured back to back on the same busy PC, 2026-11-14:

| Pair | Cleanup on | Cleanup off |
|---|---|---|
| With the helper started at the loop's start | 605.29 s | 480.93 s |
| Earlier, before that change | 765.64 s | 587.63 s |

The "off" runs keep cleanup on in the five dev-64 tests. The first pair is +124 s, or 26 %. A run of the file varies
with the PC's load by more than that, so compare only back-to-back pairs. Leaving the command lines out of a table read
changes nothing: a warm read took a median of 166 ms with them and 167 ms without (436 processes). The cost is the WMI
enumeration itself. A cheaper table needs another Windows API for both the scan and the kill's identity check, so that
both keep one time source. That is not part of this change.

**Scan cost inside the loop (`tickMs` 5000).** The drill
`node .claude/supervisor/drill/scan-cost.mjs [--modes off,on] [--hold-sec 120] [--tick-ms 5000] [--dir <empty dir>] [--keep]`
runs the real loop in its own process, as `run --until-idle` does, once with cleanup off and once with the defaults.
Each mode gets a scratch repo with a local bare remote and the fake CLI, so nothing outside the scratch folder is
touched. The builder session runs 120 s and starts a background shell with a grandchild; the reviewer, qa and the
integration follow. The drill times every tick, phase and table read, and records the longest event-loop delay of each
tick period and its own CPU. The tests never run it (it takes about 5 minutes). With cleanup off, two of the
session's processes outlive the loop: the shell's wait and the grandchild (run 4 names them; on Windows the shell
itself ended with the session). The drill then ends them without a kill by command line: it writes the release file
that the wait polls for, and kills the grandchild by the pid in its pid file and its creation time. Command lines only
count what is left. Four runs on this PC, 2026-11-14 (424 to 457 processes; other sessions' test suites were running),
medians of the ticks with an open run, the range over the four runs:

| | Cleanup off | Cleanup on |
|---|---|---|
| Tick | 1.7 to 1.9 ms | 179.3 to 196.1 ms |
| Procs phase (the scan) | 0 ms | 174.6 to 193.9 ms; single scans 154.2 to 713.1 ms |
| Tick period, start to start | 5005.3 to 5010.4 ms | 5185.5 to 5193.6 ms |
| Watch phase of a tick in which a run ended (it waits for the final scan and the kills) | 51 to 90.8 ms | 609.5 to 818.9 ms |
| Longest event-loop delay in a tick period (runs 2 to 4) | 23.1 to 27.6 ms | 24.2 to 26.2 ms |
| CPU of the supervisor process per tick (runs 2 to 4) | 29.1 to 47.4 ms | 31.3 to 50.3 ms |
| Recorded processes | none | 5: 3 killed, 2 gone |
| The session's background processes left after the loop | 2 | 0 |

The scan is 3.4 to 3.7 % of the tick period: a period is 175 to 188 ms longer, and the watch phase of a tick in which a
run ended about 0.6 to 0.8 s longer. The helper started 0.4 to 0.7 s after the loop and 0.4 to 1.6 s before the first
launch, and its first table read (174.7 to 200.4 ms) was no slower than the slowest later read of its run. Most of a
scan's CPU is not the supervisor's: standalone, at one warm scan every 5 s (24 scans, CPU load 74 % on 12 logical
processors), the helper used 79 ms of CPU per scan and the WMI provider host (`WmiPrvSE`) about 380 ms. That host
serves other programs too, so 380 ms is an upper bound. The longest event-loop delay of a whole run was 1848.6, 1860.2
and 1737.5 ms with cleanup on and 314, 343.4 and 2164.3 ms off (runs 2 to 4). In runs 3 and 4 it fell, in both modes,
in the period of the tick that started the integration, whose git commands run synchronously (code from before
dev-64). No synchronous call of dev-64 runs in the loop, and the medians do not differ.

**When cleanup runs.** At every run end: succeeded, failed, bad output, budget, max turns, context, crashed (each
`ended: <classification>`), `stalled` (the stall kill, which is the supervisor's timeout), `cancelled (task
cancel)` (in the CLI, before it returns), `interrupted (stop --now)` (in the CLI, and again by the supervisor). A
step whose run ended with records left, for example after a supervisor crash, is cleaned by the sweep: `found ended
after a supervisor restart` on the supervisor's first tick, `ended without a cleanup` on every later one. It runs once
per run. The session's own tree kill on a stall, a cancel or stop --now (as before dev-64) follows the cleanup and is
skipped when the cleanup already ended the session. `runs.procs_cleaned_at` is claimed first and each record is claimed
in one statement, so the CLI and the supervisor never clean the same thing. A claim older than 10 minutes belongs to a
cleaner that died, and the sweep takes it over. If the process table cannot be read, it is tried again after a
minute. A record is killed only while its pid is alive with the recorded creation time. That is checked in the
table, and again right before the kill (Windows: a process handle is opened first, so the pid cannot change hands
between the check and the kill). Each recorded pid is killed alone, parents first (no `/T`, no process group). After
a round that killed something, one or two new snapshots catch a child started just before its parent's kill. Each
run's cleanup writes one `process_cleanup` event with every record's pid, creation time, command prefix and result:
`killed`, `gone`, `reused` (the pid belongs to another process now: not killed) or `failed: <why>`. A failure,
for example access denied, is a `warn` and nothing else happens.

**Never killed.** Anything not in the run's records: the supervisor and its ancestors, other runs, interactive
Claude sessions, other worktrees' sessions and their test runs, a shared shell. Nothing is matched by name or
command line. A recorded pid whose creation time no longer matches is never killed either.

**Job Object: not used.** Measured 2026-11-14: `Add-Type` compiles its C# helper in 0.35 to 0.53 s for each
PowerShell process, and the job handle needs a resident process to hold it for the whole run. Assigning the job
after spawn leaves a window in which the session can already have started children. Whether the real `claude.exe`
starts children with breakaway is not known. The snapshot works without any of that, so it is the only mechanism.

**Not covered.**
- A process whose whole chain from the session (including the intermediate shell) appeared and exited between two
  scans, or under a session that died before its first scan. Scans are a tick apart (`tickMs`, 5 s) plus the time a
  tick takes, so a shell that lives for less than that can be missed even with a scan on every tick, and a larger
  `processScanSeconds` widens the gap. Linux reparents an orphan at once, so there the intermediate shell must have
  been seen alive. On Windows an orphan is still found through a recorded dead parent, but only when it started at
  least 100 ms before that parent was last seen alive.
- A child started by a recorded process after that process was last seen alive (or less than 100 ms before), when the
  recorded process then died before a scan or a kill saw it again: its pid may have changed hands meanwhile, so the
  child is not taken. That includes a child started within 100 ms before its parent's kill. On Linux and the other
  POSIX systems, nothing below a recorded process that died unseen is taken.
- A process started by a recorded one after that one was killed and the extra snapshots were taken. On Linux, a
  child reparented away during the cleanup.
- A backward jump of the system clock by more than 100 ms after a record was last seen: a process started after that
  sighting could then pass the bound as the dead record's child (the kill still needs that process's own recorded
  pid and creation time).
- On Linux a creation time that two processes read differently (the CLI and the supervisor each read the boot time
  once) fails closed: the record is `reused` and nothing is killed.
- A failed kill is recorded, not retried.
- A helper that failed more than 3 times in 10 minutes: until that window passes, every scan starts a PowerShell
  (1.6 to 2.6 s a tick, the cost this helper removed); the `process_scan_helper_failed` warning shows it.
- The change takes effect only after the supervisor restarts on the new pinned harness. It has not been observed with
  real `claude` sessions yet (tests use `test/fixtures/fake-claude.mjs`).

**Linux detach and the Linux runs (task dev-66).** On POSIX the session's own tree kill (`killTree` in `lib/proc.mjs`)
kills the session's process group (the session is spawned `detached: true`, so it leads a group of its own). A
background job (`cmd &`) of a non-interactive `sh` has no job control and stays in that group, so the tree kill takes
it even after its shell has exited and it was reparented. That is the session's own process, so this is correct, but
it means such a grandchild never needs the step cleanup. Only a process that left the group (its own session, as
`setsid` or a daemon does) outlives the session on Linux, as the orphan of a Windows `start "" /b` shell does (taskkill
`/T` walks ParentProcessId and the shell that was the parent is gone). The tests' grandchild is now that process on
every platform: test/fixtures/fake-claude.mjs (`detach`) starts it from the shell's waiting process with `detached:
true` on POSIX (a session and process group of its own). The tests check it: on Linux it leads its own session and
group and was reparented before the cleanup runs; `test/devflow.process-cleanup.test.ts` kills the session's tree
first and the grandchild is still alive afterwards, then the cleanup reports it `killed` (and the session `gone`). The
first Linux CI run after dev-64 (staging dba9844, run 43670932541, step `Unit and component tests (PGlite)`) failed
only the task-cancel case with `expected 'gone' to be 'killed'`: the old fake's grandchild was a `&` job in the
session's group. A cancel has two cleaners, the CLI and the supervisor's tick; the one that loses the run's claim falls
back to the session's tree kill (`cancelTask`, `Engine.watchRuns`), and on Linux that group kill took the grandchild
before the winner's cleanup reached it (read from the code: the CI log shows only the assertion). Nothing else on
Linux kills a recorded process, and that group is the session's own, so the product code is unchanged; the test did
not exercise the cleanup there. The
step-end, stall and stop --now cases passed in that run by order (their tree kill follows their own cleanup), with
the same false detach, and use the fixed fake now too. Every assertion on the grandchild stays `killed`. The Linux
cases run in CI (ubuntu-24.04, `npm run test:unit`) on the push of task/dev-66-cleanup-linux-cancel; QA records that
run's id.

## Verification policy: where each check runs (owner, 2026-11-19)
Risk-based, so that the shared development PC is not saturated by repeated full suites. The full `npm run test:unit`
takes 28 to 46 minutes on this PC (the supervisor's own integration runs, 2026-11-15 to 2026-11-19); a QA or builder
session's shell limit is 10 minutes, so a full suite inside a session can never finish here.
- **Builder and rework sessions:** `npm run typecheck`, the task's verification commands and the test files for the
  code they changed. A change to browser sessions, Facebook writes, persistent state, device networking, credentials
  or job recovery gets a dedicated failure and recovery test. Never a full suite.
- **Reviewer (owner, 2026-11-20: "if it works it works"):** the verdict is APPROVE unless there is a blocking
  finding. Blocking findings are only: (a) a bug that makes the changed feature not work, or breaks an existing one,
  shown with a concrete scenario; (b) a safety or security problem: a live Facebook action that bypasses the pil-3
  gate or owner approval, a possible duplicate external action (double post, double message, double booking), data
  crossing accounts, dealerships or tenants, credentials, tokens or cookies logged or exposed, data loss; (c) a
  deleted, skipped or weakened test or assertion; (d) typecheck or the task's own tests fail. A change to Facebook
  writes or duplicate prevention without a test showing it does not act twice is a blocking finding. Everything else
  (wording, comments, docs, build-report accuracy, evidence formatting, extra tests for paths outside (b), files
  outside the task's list when nothing breaks, style, and acceptance criteria that ask only for documentation,
  evidence, reports or repeated runs) is minor or a question and never turns an APPROVE into CHANGES_REQUESTED.
- **QA:** PASS when `npm run typecheck`, every verification command and the changed test files pass (plus the test
  files that import a changed source file). A failure that is clearly timing or environment (it passes on one rerun)
  is PASS with a note naming it. Never a full suite. A targeted PASS is reported as targeted: it is not the full
  validation.
- **Integration check:** `integrationChecks` defaults to typecheck only (`lib/config.mjs`). Integrations run one at a
  time; `maxWriters` stays 3. GitHub CI runs the full suite on the pull request, and `main` requires its result.
  **Before any deployment:** the release build and `verify-release` on the exact merged sha. A targeted PASS never
  stands in for these.
- **Test browsers fail closed** (`test/setup/network-isolation.ts`, a vitest setup file): every Chromium that test
  code starts resolves no host name but localhost and uses no remote proxy; a test's own host mapping keeps its rules
  and gets the catch-all appended. `test/harness.network-isolation.test.ts` proves it with real browsers.

## Concurrency, routing, locks
`maxWriters` 3 builder tasks, `maxSessions` 6 sessions. Tasks whose `lanes` intersect or whose `files` globs overlap
(literal prefix) never run between BUILDING and INTEGRATED at the same time; a blocked task releases its lanes.
Routing: builder `claude-opus-5-5`/high (a rework raises effort one level per rework: xhigh, max), reviewer
opus/xhigh, qa `claude-sonnet-5-5`/medium (after two QA failures opus/high), coordinator opus/high; per-task
`routing` overrides. Single instance per state dir: `supervisor.lock` (`openSync 'wx'`, `{pid, token, startedAt}`)
plus a heartbeat in the `supervisor` row (`lockDecision` in `lib/lock.mjs`). A dead pid is taken over
(`lock_takeover`), and so is a live pid whose process started after the lock was written (a reused pid). The holder
process itself is refused whatever its command line says: as running with a fresh heartbeat (< 60 s), as possibly hung
with a stale one (hint: `stop --now`). When the start time cannot be read, a fresh heartbeat refuses; a stale one is
taken over only when the command line is readable and is not a supervisor's. Every tick and every integration side
effect first checks that the `supervisor` row still carries this instance's token. If it does not (`lock_lost`), the
instance exits 3 and touches nothing more. The guard's writer lock (`claude-writer.json`) left by a session the
supervisor launched is freed once that session has ended; a lock held by another live session is never freed: the
step waits (`writer_lock_foreign`).

**Two supervisors.** Two supervisors with separate state dirs (two clones, or two computers) coordinate only through
the issue claims (Claims and pull requests, above). Process cleanup is scoped to one state dir: a process is ours only
by (pid, creation time) recorded in that state dir's `run_procs`, seen as a descendant of a session whose command line
carries that run's `launch_id` (a fresh uuid per run; `lib/owned.mjs`). One supervisor cannot kill or adopt
another's sessions.

**Verified (fake GitHub)**: `test/devflow.supervisor.test.ts`, describe `runner claims (#311)`, tests `two clones: ...`.
- Two supervisors, and a supervisor against `task.mjs start`, race for one issue: exactly one wins, in each order
  (forced with `DEVFLOW_FAKE_GH_CLAIM_DELAY_MS`). The loser leaves no claim, assignment, label, worktree, branch or PR.
- A supervisor killed mid-build and restarted keeps its own claim: no second claim, one PR.
- A second clone takes over a stale claim with `supersedes`, starts its worktree from the remote `task/<id>`
  (`worktree_from_remote`), reuses the old PR and submits with a fast-forward push: one PR, never forced, `main`
  unchanged. A remote that cannot be asked at that step cools the task down; a 403 blocks it for a founder at once.
- A founder merge: the owner `INTEGRATED`, the other clone `CANCELLED` without claiming.
- A founder close unmerged: the owner `CANCELLED` with the `runner` label taken off, the other clone `CANCELLED`, the
  remote branch never rewritten.
- A code audit of the process scan found no way for one state dir to see another's processes.

## GitHub refusals
`lib/transient.mjs` sorts a failed push, fetch or `gh` call. GitHub 5xx, timeouts, dropped connections, DNS failures,
HTTP 408 and 429, and a `[remote rejected]` whose reason is a server error are transient. Everything else (sign-in,
permissions, non-fast-forward, a protected branch, a hook refusal, text it does not recognise) is permanent, and a
permanent sign wins. A transient failure is retried after `transientRetrySeconds`, then cooled down (below). A
permanent one blocks the task for a founder (`github_error`, `BLOCKED` environment), except in `retryGithub` and
`commentPr`, which report a permanent refusal once and do not block. A non-fast-forward push is permanent: the runner
never forces, so a founder resolves it.

## Transient GitHub and network failures (issue #62)
`lib/transient.mjs` reads a failed push's, fetch's or `gh` call's output. HTTP 5xx, Internal Server Error, Bad Gateway,
Service Unavailable, gateway timeouts, timeouts (HTTP 408 too), connection resets/refusals, DNS failures (could not
resolve host, `EAI_AGAIN`, `ENOTFOUND`), RPC failed / early EOF / remote end hung up, and GitHub rate limits (HTTP 429,
too many requests, a 403 that names a rate limit) are **transient**. Everything else is **permanent**: authentication,
any other HTTP 4xx (401, 403, 404, 413 a push too large, 422 ...), permission denied, `[rejected]`, `[remote rejected]`,
non-fast-forward, protected branches, `GH0xx`, hook refusals, repository not found, and output it does not recognise.
A permanent sign wins over a transient one in the same output: `error: RPC failed; HTTP 413 curl 22 ...` followed by
`fatal: the remote end hung up unexpectedly` is a refusal. What a permanent refusal does is under GitHub refusals,
above. One exception: GitHub answers a push during its own 500 with
`! [remote rejected] <sha> -> <branch> (Internal Server Error)` (the dev-20-guard-gaps incident, 2026-11-12). A
`[remote rejected]` line whose reason in parentheses is a 5xx, Internal Server Error, Bad Gateway, Service Unavailable,
a gateway timeout or a timeout is read as that reason, so it is transient. Any other reason (a hook, a protected branch,
`failed to update ref`) stays permanent, and so does the whole output when it has another permanent sign as well.
- **Retries.** A transient failure is retried after `transientRetrySeconds` (30 s, 2 min, 5 min; 4 tries in all) with a
  `transient_retry` event per retry {task, op, attempt, of, inSec, error}. Task pushes (`push:task/<id>:<sha>`) and PR
  calls (`gh:pr:<id>`, `gh:comment:<id>:<sha>`) are not slept on: the wait is kept in `meta netretry:<key>` and the tick
  loop tries again when it is due (phase `github` for PR calls). A review comment whose PR is still waiting waits with
  it.
  Every retry pushes the same sha with the same explicit refspec, checked against the ledger and the remote sha first:
  never a force, never `--no-verify`, and the pre-push hook runs every time. A retry that fails permanently (a 502,
  then a 401 or a protected branch) ends its retries: the `netretry` record is dropped and the refusal is handled as
  a permanent one (GitHub refusals, above); a later round (after `task unblock` or a cool-down) counts its retries
  from 1.
- **Recorded error text.** The error in a `transient_retry` or `github_error` event (500 characters), in a push's block
  reason (2000) and in the quoted ls-remote error (600) keeps GitHub's answer however long
  the remote's path or URL is. git prints the remote twice (`To <remote>` and `error: failed to push some refs to
  '<remote>'`), so a plain tail lost the `remote:` lines. `errorText` (`lib/util.mjs`) keeps GitHub's `remote:` lines
  and the refs' ` ! [...]` lines first, then the other lines, latest first, all in their order. A line that does not
  fit whole is shortened in its middle (`[...]`), and `[... N lines left out]` heads the text when lines were dropped.
- **Cool-downs.** A block caused only by transient failures (retries spent) is `BLOCKED` environment with
  `triage_needed` 0. After `transientCooldownMinutes` (10, 20, 30 min; about an hour) the supervisor releases it as
  `task unblock` would (phase `cooldown`, `task_status` with `caller: supervisor`), with a `transient_cooldown` event
  {task, count, of, inMin, retryAt}. Once the cool-downs are spent, the reason says so, `triage_needed` is 1 and the
  task waits for a person. The count (`meta cooldown:<id>`) is per task. It is cleared by an integration, a person's
  `task unblock` or a permanent block.
- **Caveat.** The text checked includes whatever the local pre-push hook prints. A hook whose own tests fail with, say,
  "connection refused" is read as transient and retried (bounded, same sha) before it blocks.

## Safety rules the supervisor obeys (it is not under the guard hook)
It pushes task branches only, with explicit `<sha>:refs/heads/task/<id>` refspecs: never the base, `main` or a
protected branch, never a force, never `--no-verify`. A non-fast-forward push is a permanent refusal that blocks the
task; the runner never forces. It never merges a pull request and never deploys: a founder merges. Integration checks
are argv arrays without a shell and without the forbidden words in `lib/config.mjs` (push, reset, main, --no-verify).
It merges the base into a task branch only in that task's worktree. It never deletes branches, and removes a task
worktree only after its PR merged and the worktree is clean. No `bypassPermissions`. Every push, PR, PR comment and
claim is checked against the ledger and the real system (remote sha, `gh pr list --head`, comment marker) before it
runs and recorded right after, so a crash between act and record never repeats it. Owner-only actions become
`ownerEscalations`, never actions. Prompts carry only task text, git facts and findings.

## Verified (deterministic tests, no real Claude)
`npx vitest run test/devflow.supervisor.test.ts` (part of `npm run test:unit`): a temp git repo with a local bare
remote, `test/fixtures/fake-claude.mjs`, `fake-gh.mjs` (issues, comments, labels and pull requests) and
`fake-github-remote.mjs` (transient and permanent push refusals). The #311 tests cover the queue import, the claims and
the PR flow; the two-clone results are under Concurrency. The earlier entries (session classification, pauses,
process cleanup, transient retries, the pinned harness, the CLI restrictions, the temp folders, lock decisions) were
written against the old staging flow; their full list is in this file at `e30a18a`. Failpoints:
`CLAUDE_PROGRAM_FAULT=<point>` exits 86 there, `throw:<point>` throws there.

## Live drill (real Claude, disposable repo)
`node .claude/supervisor/drill/live-drill.mjs run [--dir <empty dir>] [--claude <path>]` builds a scratch repo
(this repo's `.claude/` + a tiny Node project) and a bare remote, writes a backlog for the coordinator, runs the
supervisor with sonnet/low routing and injects a review rejection (`drillFaults`), an owner-blocked task, a dependent
task, a hard kill of a builder session and a kill + restart of the supervisor. `... verify [--dir]` checks the database
and git: plan step added the tasks; builder, reviewer and qa ran; rejection → rework → accept; the blocked task did not
stop the others; the dependent started after its dependency integrated; a resume after the kill; lock takeover with
no second session; one merge per task; each push once; main untouched; every session without MCP servers and in
permission mode `auto`; reviewer and qa in the pinned harness; structured output present. Dry run of the drill script
with the fake CLI, from this repo's root in Git Bash (the sessions run in the scratch worktrees, so both paths are
absolute; the drill also resolves a relative path that exists from the current folder):
```
FAKE_CLAUDE_SCENARIO="$(node -p "require('path').resolve('test/fixtures/drill-scenario.json')")" \
node .claude/supervisor/drill/live-drill.mjs run --kill-after-sec 6 \
  --claude-json "$(node -p "JSON.stringify([process.execPath, require('path').resolve('test/fixtures/fake-claude.mjs')])")"
node .claude/supervisor/drill/live-drill.mjs verify
```
16/16 checks passed on 2026-11-11 (the old staging flow) after the round 25b rework (its first rerun failed 10/16: the gate's `git diff`
hit "Filename too long" in the deep scratch folder; every revision range now ends with `--`). **The real drill has not
been run.**

## Not verified yet
- Everything with real sessions: the live drill is the first run. In particular whether `builder.md`'s
  `permissionMode: default` overrides `--permission-mode auto` headless (the supervisor logs
  `permission_mode_mismatch` from the init line and the drill checks it), and whether the guard's project hooks load in
  a headless session of the scratch repo.
- Whether a real session with its cwd in the pinned harness (no git checkout; by default inside the git dir, as the
  state dir is) loads the agents, hooks and settings from there and works in the `--add-dir` worktree as the prompts
  say. The drill checks the cwd from the init line.
- `credential_expires_at` on the result line: its presence and format were not observed; ISO and unix seconds or
  milliseconds are accepted, and without it nothing changes.
- The CLI restriction keys on `CLAUDE_SUPERVISED_STEP` and the identity of the session's state dir folder (on a file
  system that reports no file ids, its resolved path): a session that deliberately strips
  or changes its environment (unsets the step, points `CLAUDE_SUPERVISED_STATE_DIR` elsewhere), or opens `program.db`
  from another folder through a file link, is not stopped by it (the guard hooks and the
  permission mode are the boundary there).
- A check left running by a crashed supervisor: observed here on Windows, the check died with the supervisor
  (libuv puts non-detached children in a kill-on-close job, the likely cause); on POSIX it outlives it, and the
  recorded-pid kill is what stops it. The test plants a live stand-in for that case.
- The exact texts and subtypes of auth, usage-limit, overload, context and budget errors were taken from the spec and
  common CLI messages, not observed; the classifier errs toward `crashed` (resumed, counted).
- A real GitHub run: the claims, the PR flow and the refusals are tested against the fake `gh` only.
- The live drill with real sessions on the PR flow.
- Open follow-ups found by the #311 tests, not fixed yet:
  - An unblock from `READY` with an existing worktree goes to `REWORK_REQUIRED`.
  - A blocked submit resumes without rerunning the integration checks.
  - `retryGithub` and `commentPr` report a permanent refusal once and do not block the task.
- The pid checks read the command line and start time through PowerShell `Get-CimInstance` on Windows (about 1 s,
  used only at adoption, stall kills, `stop --now` and lock decisions), through `/proc` on Linux and `ps` elsewhere
  (macOS untested).
