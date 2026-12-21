# How the Claude agents work on this repo

For the founders first, engineers second. The task lifecycle, the claim protocol and the Scope block are in
`CONTRIBUTING.md`; this page explains the Claude Code side. The files: `.claude/settings.json`, `.claude/agents/`,
`.claude/skills/`, `.claude/hooks/`, `.claude/git-hooks/`, `scripts/dev/task.mjs`, `scripts/dev/check-repo.mjs`,
`.github/devflow.json` (the base branch), `.github/ISSUE_TEMPLATE/task.yml`, `.github/pull_request_template.md`.
Tests: `npx vitest run test/devflow.hooks.test.ts test/devflow.session-hooks.test.ts test/devflow.task.test.ts test/devflow.check-repo.test.ts`.

## Two computers, one GitHub
Founder A and Founder B work from separate computers and separate Claude accounts. Nothing local is shared (memory, writer
locks, the supervisor's queue), so GitHub is the only coordination: an issue per task, a draft PR with a `## Scope`
block as the claim, checkpoints pushed every 10-15 minutes. `node scripts/dev/task.mjs status` shows all active work
from either computer; `overlap` compares your changes with every other open PR; `recover` continues any task on any
computer from GitHub alone. Each new session prints `status --brief` (the SessionStart hook).

## The five roles
| Role | What it does | What it may not do |
|---|---|---|
| **coordinator** | Your main contact. Turns requests into GitHub issues, puts them in order, sends work to the others, reports status to you | Write code; merge; push to `main` |
| **builder** | Builds exactly one issue in its own branch and folder (worktree), test first, opens a pull request | Merge, deploy, touch the G10 or cloudhost |
| **reviewer** | Reads the change with fresh eyes: does it meet the issue, is it correct and safe, does it break anything | Change any file (read-only) |
| **qa** | Runs the tests and reports their exact output | Fix anything (read-only) |
| **ops** | Checks the G10, its VM, the worker and the pilot cloud; writes what it saw into evidence files | Deploy, seed, restore, reboot or delete without your approval written in the issue |

Start the coordinator with `claude --agent coordinator` in the repo folder. It calls the others itself.

## How one piece of work flows
1. **Issue**: the coordinator writes a GitHub issue with objective, scope, non-goals, acceptance criteria,
   dependencies and verification commands (the template makes these fields required).
2. **Claim** (`task.mjs start`): overlap check first, then the issue is assigned and labelled `status:in-progress`,
   `task/<n>-<slug>` is created in `.worktrees/<n>-<slug>` from `origin/<base>` (`.github/devflow.json`, today `main`),
   an empty spec commit is pushed and a draft PR opens with the Scope block. One issue = one branch = one worktree =
   one writer.
3. **Work**: test first; `task.mjs checkpoint` every 10-15 minutes; blockers and scope changes as PR comments.
4. **Finish** (`task.mjs finish`): merges the base in (no rebase), runs overlap, check-repo, typecheck and the targeted
   tests, posts the results, marks the PR ready (`status:needs-review`).
5. **Review**: reviewer and qa check it independently. Verdict `APPROVE`, `CHANGES REQUESTED` or `BLOCKED`.
6. **A founder merges.** Agents never merge. `dev/m0-lean-slice` (the first base) and `consolidation/candidate` (the
   consolidation branch) were retired at the 2026-12-05 cut: their work is in `main`. The hooks below still name them.

## The commands you can type
| Type | When |
|---|---|
| `/start-task <issue>` | Claim and begin an issue (overlap check, worktree, draft PR) |
| `/checkpoint [what]` | Commit and push a safe checkpoint (every 10-15 minutes) |
| `/sync` | Merge the latest base into the task branch |
| `/finish-task` | The work is done: merge the base in, run the checks, mark the PR ready for review |
| `/review-task <PR>` | Get an independent review and test run, posted on the pull request |
| `/task-handoff` | The session is getting full or the day is over: write down exactly where things stand |
| `/recover <issue>` | First thing in a fresh session (any computer) that continues earlier work |
| `/owner-report` | "Where are we?" from GitHub: done (with proof), in progress, review, blocked, decisions, next |

## The context meter (how full the session's memory is)
A session can hold only so much conversation. The bottom line of the Claude Code window shows `ctx 85k/300k`:
- **green** below 250k tokens: fine.
- **yellow `WARN`** from 250k: the agent is told to head for a safe stopping point.
- **red `CEILING`** from 300k: the handoff point. The agent is told, on every step, to start nothing new, write
  `/task-handoff`, and ask you to open a fresh session and type `/recover`.
- Owner, 2026-12-07 (#359): drop the 100k handoff and hand off at 300k. Before that, a magenta `HANDOFF` came at 100k
  (ops 150k) and the ceiling was 150k until #343 (2026-12-05). `CLAUDE_CTX_HANDOFF` can still set a handoff below
  the ceiling.
- grey `?`: not measured yet (start of a session, or just after a compaction).

The warnings reach the agent through a hook; they advise, they do not force. As a hard backstop,
`autoCompactWindow: 300000` makes Claude Code compact (summarise) the conversation automatically at 300k, the ceiling
(#347; it was 150k, which cut sessions off long before the raised ceiling).

**The ops agent** has the same numbers since #359 (it had warn 130k and handoff 150k from 2026-11-09, more room than
the others then) and compacts at 300k (`autoCompactWindow` in `.claude/agents/ops.md`). It hands off only at a safe
checkpoint: no service left stopped, no worker or backup paused, no restore half-run. Not yet observed live: that
Claude Code uses the ops file's 300k compaction point for the subagent (documented for Claude Code 2.1.296 and later).

Observed in this environment (`/context`, 2026-11-08): about **40k tokens** are fixed overhead before any work (system
prompt 4k, tool definitions 24k, skills 8k, memory and MCP instructions 4k). The first reply of a session that starts
with a long brief is higher (70k was measured when the brief and a skill were loaded; 85k after one file read on
2026-12-07, with more MCP servers connected). A 100k handoff left about 15-60k of working room, which is why it moved to
300k (#359). Turning off unused plugins and MCP servers lowers the overhead.

**Automatic rollover: the program supervisor** (`.claude/supervisor/`, described in `docs/dev/SUPERVISOR.md`). It runs
builder, reviewer, qa and coordinator as headless `claude -p` sessions with the installed CLI and your normal sign-in
(no Agent SDK, no API key), and keeps the program's state in its own database, not in any model's memory. A session
that runs out of context, hits a usage limit, crashes, hangs or is killed is resumed or restarted by the program; a
supervisor that is killed picks up where it was. It is tested with a fake CLI; the live drill with real sessions is
written but not run yet. Interactive sessions roll over as before: the agent writes the handoff, you open a new
session and type `/recover`.

## Protecting `main` and the shared branches: the git pre-push hook
A git hook, `.claude/git-hooks/pre-push`, runs inside git on every `git push` from this clone and from every worktree
of it. Git hands it the exact branches the push would change, after git has worked out the spelling, so it does not
matter how the command was written (`main`, `HEAD:main`, `refs/heads/main`, wrapped in `bash -c` or
`powershell -Command`, or set through `-c remote.origin.push=...`). It **refuses** a push that would:
- update or delete `main` on any remote;
- delete `dev/m0-lean-slice` or `consolidation/candidate` (both retired at the 2026-12-05 cut);
- move either of those to a commit that does not build on the remote's current one (a force or non-fast-forward
  push). If this clone does not have the remote's current commit, it refuses and says to fetch first.

Pushing task branches is never affected. Tested with a temporary remote: every spelling above refused, a fast-forward
of `dev/m0-lean-slice` and task-branch pushes allowed (`test/devflow.hooks.test.ts`, "git pre-push hook").

**Installing it (once per clone, automatic).** Git does not copy hooks out of the repository by itself. The
`SessionStart` hook (`.claude/hooks/session-start.mjs`) installs it into the clone's shared `.git/hooks` folder when
it is missing or an older copy of the same hook (`devflow-hook-version`), so the main checkout and every
`.worktrees/*` folder use it. By hand: `node .claude/hooks/install-git-hooks.mjs`. A different `pre-push` hook is never
replaced automatically: the session is told, and a founder decides (`--force` replaces it; the guard asks first).
`--check` reports whether it is installed; `node scripts/dev/task.mjs doctor` checks it too.

**Overriding it (founders only).** When you really mean to push to `main` yourself, type
`! git push --no-verify <remote> <refspec>` in the Claude Code prompt. `!` skips Claude Code's hooks and
`--no-verify` skips the git hook. Agents may not use `--no-verify`.

## The guard (what agents are stopped from doing)
`.claude/hooks/guard.mjs` checks every command, file edit and MCP tool call before it runs.

**Stopping agents from switching the git hook off.** These checks read the whole command as typed, quotes included,
so wrappers such as `bash -c "..."`, `powershell -Command "..."`, `cmd /c "..."` and `eval "..."` do not hide them.
It refuses: `--no-verify` (or a shortened form such as `--no-veri`) together with a push, and a push that names
another git folder (`--git-dir`, `GIT_DIR`); any mention of `hooksPath`, `include.path` or the `GIT_CONFIG_*`
variables; `git send-pack` and `git http-push` (they push without running the hook); writing to `.git/hooks`,
`.git/config` or a worktree's `config.worktree`, by edit tool or shell (reading them is fine; the installer is the way
in). A search such as `grep -rn hooksPath` is not refused.

**Founder-only actions.** Each refusal says a founder can run it personally with `! <command>`: pushing or
force-pushing to `main`; deleting `main` or `consolidation/candidate` (remote or local) and force-pushing the
candidate; `gh pr merge` (with or without `--admin`); `gh api` writes to rulesets, branch protection or repository
settings (including `PATCH repos/<o>/<r>`), the GraphQL protection and ruleset mutations, `gh repo edit|delete|archive|
rename`, and running `ops/github/apply-protection.sh`. `task.mjs start --force` asks first. Local commits are refused on
a tree that is on `main` or `dev/m0-lean-slice`.

**Merges and other GitHub changes**, which no git hook can see. Refused in any wrapper: `gh pr merge`, a merge URL
(`pulls/<n>/merge`, `/merges`) through `gh api`, `curl` or `Invoke-RestMethod`, the GraphQL merge and branch-moving
mutations, `gh alias set ... merge` and `gh alias import`, changing or deleting branches through the refs API
(`git/refs` with PATCH, DELETE or another method), and renaming branches through the API. Writing or deleting a file
through the contents API (`gh api` on `repos/<o>/<r>/contents/...` with PUT, DELETE, PATCH or POST, or with fields or
`--input`, which make it a POST) is refused on every branch, because it makes a commit without git, the pre-push hook
or a pull request, on `main` when no branch is named; commit with git on your task branch instead. Reading a file
(`gh api repos/<o>/<r>/contents/README.md`, also `-X GET -f ref=<branch>`) is fine. The method and the fields count in
every spelling `gh` accepts: `-X PUT`, `-XPUT`, `-X=PUT`, `--method=PUT`, `-iXPUT` (`-i` is `--include`), `-fk=v`,
`-if k=v`, `--field=k=v`; the same goes for the rulesets, branch protection and settings writes above, for a `gh api`
write that names `main`, and for the reviewer and qa agents' "GitHub API write" rule. Fields with `-X GET` are the
query of a read (`gh api -X GET -F ref=main repos/<o>/<r>/commits`) and are allowed. The same contents and settings
writes through `curl` (`-X`/`--request` other than GET, or a body: `-d`, `--data*`, `--json`, `-F`, `-T`, unless `-G`),
`wget` (`--method`, `--post-*`) or `Invoke-RestMethod`/`Invoke-WebRequest` (`-Method` other than Get) are refused too,
also when the URL is in a variable the command sets (#52).

**Other blocks.** Pushing to `main` and force-pushing or deleting `dev/m0-lean-slice` in the usual spellings (earlier
and clearer than the hook's message), changing `main` locally (commit, merge, rebase or pulling another branch into a
tree that is on `main`, also when the command names another folder with `git -C`, `cd` or `cmd`'s `cd /d`), git
changes through MCP tools (such as GitKraken's `git_push`), running `deploy.sh` or `seed.sh` (also over `ssh`, after
`timeout`, `nice` or `VAR=value`, piped into `ssh`/`bash`, or as `bash < deploy.sh`) and the pilot seed script over
`ssh`, restoring pilot backups, publishing or releasing (`npm run release`, `npm run-script release`,
`ops/release/cli.ts`), destroying VMs or snapshots, deleting Docker volumes, recursive deletes of evidence, backups,
worktrees, `00_COMMAND_CENTER`, `.git`, your home folder or the repo (bash and PowerShell spellings, quoted paths
with spaces, a listing piped into a delete such as `Get-ChildItem .worktrees | Remove-Item -Recurse`, and a folder
reached through an earlier `cd`, `Set-Location` or `pushd` or a `..` path, such as `cd .worktrees && rm -rf 2-p2`; the
path counts from the folder the command starts in, so `rm -rf dist` inside your own worktree is fine), and
dropping or emptying database tables (a `grep` for `TRUNCATE` is fine). It **asks you first** before
`git reset --hard`, `git clean -f`, discarding changes, deleting branches or stashes, any other force push, an encoded
PowerShell command, and a decoded script piped into a shell. For reviewer and qa it also blocks every edit, commit,
install, formatter or snapshot update, redirect into a file, branch switch (`gh pr checkout`), git notes and reflog
changes, gh aliases, remote commands (`ssh` run as a command; mentioning it in a search is fine), network writes and
MCP tools that are not reads.

It also keeps **one writer per worktree**: a second session that tries to change the same folder (edit tools, git, or
shell writes such as `sed -i`, `>`, `cp`, `tee` or `Set-Content`) is refused. For shell writes the guard checks the
folder of each file the command writes to, so naming a file in another session's folder by its full path is refused
too, and a session whose shell starts in someone else's folder can still work in its own. Only the session that holds
a folder may free it; the `/task-handoff` skill does that as its last step, so the fresh session you open for
`/recover` can work. If a session crashed without a handoff, the new one asks you to confirm it is closed and to type
`! node .claude/hooks/guard.mjs release-lock "<worktree>"`. Agents cannot free another session's folder or edit the
lock file. `settings.json` repeats the most important blocks as permission rules, a second layer.

Honest limits:
- The guard recognises commands by pattern. An unusual spelling can slip through, and a harmless command can be
  refused (for example a commit message that starts with `gh pr merge`, or one that mentions both `push` and
  `--no-verify`). For pushes to `main` and rewrites of `dev/m0-lean-slice` the git hook is the real check.
- The git hook protects only clones where it is installed. An agent that makes a fresh clone somewhere else and pushes
  from there is not stopped by it; the guard still refuses the usual spellings of a push to `main`.
- Local `main` can still be moved without a push (`git branch -f main`, `git update-ref`, `git fetch . HEAD:main`);
  the hook then refuses to push it. A `gh` alias that already exists on this PC is not checked.
- A contents-API write is seen only when the command itself names the `contents` path: an endpoint from a variable
  set outside the command, from a file or through `xargs`, and a request a script makes itself (`node -e "fetch(...)"`,
  Python), are not caught. A settings write through `curl` or `Invoke-RestMethod` is seen only when the command names
  `api.github.com` (or `/api/v3/`). `-X GET` with fields is taken as a read, as `gh` sends those fields as the query.
- PowerShell on Linux: the writer-lock checks (`git -C`, the folder a file is written to, `release-lock`) read a
  `\` in a PowerShell path as part of the name there, not as a separator, so `Set-Content ..\other\x.ts` is checked
  against the session's own folder. Delete protection is not affected. Nobody runs `pwsh` on Linux today (#52).
- Non-recursive deletes (`rm -f backups/*.tar.gz`, a single evidence file) and deletes done by a script
  (`node -e "...rmSync(...)"`) are not caught.
- A delete after `cd` is judged by its path from where the command starts, so from the repo root
  `cd .worktrees/<task> && rm -rf node_modules` is refused like `rm -rf .worktrees/<task>/node_modules`; run the `cd`
  as its own command first. A `cd` inside `( ... )` or `$( ... )` is taken to last after the brackets, and `popd` is
  not followed.
- An agent could change `.claude/hooks/guard.mjs` or `.claude/git-hooks/pre-push` in its branch and run the
  changed copy; that is deliberate tampering, not a mistake. Review pull requests that touch `.claude/` yourself.
- You can always run a command yourself by typing `! <command>`; that does not pass through the guard.
- The org is on GitHub Team, so a server-side ruleset is possible. `ops/github/ruleset-main.json` and
  `ops/github/apply-protection.sh` are prepared, not applied: the owner runs the script. Founders keep admin bypass.
- Reviewer and qa rules come from their own settings, which Claude Code loads only in a trusted workspace; the guard
  applies the same rules by agent name as a fallback.
- The `settings.json` permission rules cover only the Bash tool, not PowerShell; there the guard is the only layer.
- Your own user settings (`~/.claude/settings.local.json`) allow `git push` in every project without asking. The git
  hook still runs on every push. That file is yours; agents do not change it.

## For engineers
- **Hooks** (`.claude/settings.json`): `SessionStart` runs `session-start.mjs` (installs a missing or older pre-push
  hook, never `--force`; adds `task.mjs status --brief`, skipped quietly without `gh`; `DEVFLOW_NO_STATUS=1` turns
  it off); `PreToolUse` on `Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|mcp__.*` runs `guard.mjs project`;
  `PostToolUse` (`*`) runs `context-meter.mjs hook` and `checkpoint-nudge.mjs` (at most once per 10 minutes, on a
  `task/` branch with uncommitted changes or unpushed commits older than 15 minutes: run `task.mjs checkpoint`);
  `UserPromptSubmit` runs `context-meter.mjs hook`; the status line runs `context-meter.mjs statusline`. Reviewer and
  qa add `guard.mjs readonly` (same matcher) in their frontmatter. In project mode a call whose `agent_type` is
  `reviewer` or `qa` gets the read-only rules too.
- **Git hook**: `.claude/git-hooks/pre-push` (POSIX sh, LF endings; Git for Windows runs it with its own `sh`). It reads
  `<local ref> <local sha> <remote ref> <remote sha>` lines on stdin and exits 1 to refuse. `install-git-hooks.mjs`
  writes it to `$(git rev-parse --path-format=absolute --git-common-dir)/hooks/pre-push` with mode 755; it exits 1
  if a different hook is there (without `--force`) and 2 if `core.hooksPath` is set or it is not in a git repo.
- **Meter**: occupied context = `input + cache_creation + cache_read` tokens of the latest main-thread assistant
  reply in the transcript (sidechain lines ignored; a `compact_boundary` after it means unknown). The status line
  prefers `context_window.current_usage`. Thresholds: `CLAUDE_CTX_WARN`, `CLAUDE_CTX_HANDOFF`, `CLAUDE_CTX_CEILING`;
  per-session state in `CLAUDE_CTX_STATE_DIR` (default: system temp folder). Warn and handoff are announced once per
  session; the ceiling repeats. In a subagent (hook input has `agent_id`) the meter reads the subagent's own
  transcript, `<project dir>/<session id>/subagents/agent-<agent id>.jsonl` (layout observed on Claude Code 2.1.319),
  counting its sidechain lines, and keeps its notices apart from the parent's; without that file it stays silent.
- **Guard**: three passes. (1) Whole-command rules (`RAW_RULES`) on the raw text, quotes kept and not split at
  `; & |`, after search commands (`grep`, `rg`, `git grep`, `Select-String`, `findstr`) are cut out up to the next
  unquoted separator (never past `$(` or a backtick; not at all if `rg --pre` or `git grep -O` appear). (2) Pattern
  rules on a copy in which quoted phrases and heredoc bodies are blanked (so a commit message may mention
  `gh pr merge`), unless the command hands them to a shell or interpreter (`bash -c`, `ssh`, `psql -c`, a heredoc or
  pipe into `bash`, `gh api graphql`, ...); a quoted path is kept as a path, spaces and backslashes included.
  (3) A word reader that follows `cd`/`Set-Location`/`cd /d`, `git -C`/`--work-tree`, `bash -c` and `cmd /c`, and
  records output redirects: the branch check and the writer lock use the folder each git command acts on, and shell
  writes are checked against the lock of every path they write to (`writeTargets`). MCP tools named like
  `git_push`/`git_commit`/`git_checkout` or `*merge*` are refused.
  Test a decision (a dry run, it never takes a lock) with
  `node .claude/hooks/guard.mjs check project '{"tool_name":"Bash","tool_input":{"command":"git push origin main"}}'`.
- **Writer lock**: `<git dir>/claude-writer.json`, keyed by session id, taken by edit tools and git changes,
  refreshed on every write, stale after 60 minutes (`CLAUDE_WRITER_LOCK_STALE_MIN`). Shell writes check it without
  taking it, for the folder of each path they write to (redirect targets, `rm`/`mv`/`touch`/`tee` arguments, the
  destination of `cp`, `sed -i` files, `dd of=`, PowerShell `-Path`/`-LiteralPath`/`-FilePath`/`-Destination` or the
  first positional, the folder `npm`/formatters run in); when none can be read (`eval`, `ssh`), the folders their
  commands run in. Subagents share their parent's session id, so they share its lock. `node .claude/hooks/guard.mjs
  release-lock "<worktree>"` frees it; through the guard only the holder may run it, and no agent may edit the file.
- **Handoff**: `node "<worktree>/.claude/hooks/handoff-draft.mjs" --worktree "<worktree>" --out
  .claude/handoffs/<branch>.md` fills in branch, commit, push state and changed files of that worktree, and leaves
  tests, blockers, next action and focus as TODO. The skill pushes first, then drafts, posts, and frees the lock last.

## Live verification (2026-11-08, Claude Code 2.1.319, Windows 11)
Nested `claude -p` sessions in scratch worktrees, on commit `b6c03a8` (before this pass's fixes). The auto-mode
classifier refused `--permission-mode bypassPermissions` launches, so the runs used `dontAsk`, `acceptEdits` or the
default mode; the guard is a `PreToolUse` hook and runs before the permission rules, and each denial below carries
the guard's `[guard]` text.
- PASS: push to `main` denied ("[guard] Pushing to main needs the owner").
- PASS: `git checkout main && ...` denied before anything ran; local `main` unchanged.
- PASS: writer lock: a second session's Write denied; after `release-lock` a fresh session wrote.
- PASS: status line colours and tags at 50k/85k/120k/160k, and the transcript fallback.
- PASS: the handoff notice once per session; the handoff draft has every section.
- PASS: reviewer and qa: Edit/Write absent from their tools; three Bash writes each denied by the read-only guard,
  also inside a reviewer subagent; the subagent did not see the parent's conversation (answered UNKNOWN).
- PASS with a caveat: `/recover` in a fresh session named branch, HEAD, next action, blocker and the uncommitted
  file, and kept that file. Its combined git call was refused (`git rev-list ... @{u}...HEAD` is not covered by
  `Bash(git *)` in `dontAsk`), so it read `.git` directly; the skill now asks for one command per call and
  `git status -sb` for ahead/behind.
- Gaps found and fixed in this pass: MCP git tools unguarded; shell writes ignored the lock; plus the review
  findings (quoted paths, other merge spellings, `git -C`, lock vs. recovery).

## Not verified yet
- The fixes after `b6c03a8` (including the pre-push hook and the guard rules that protect it) have been run by the
  tests (`test/devflow.hooks.test.ts`) and by hand, not yet re-run in live nested sessions. The installed hook was
  checked by hand from this clone against a scratch remote: a push to its `main` was refused, a task branch went
  through.
- The pre-push hook has been run by Git for Windows' `sh` (the tests on this PC); on Linux it runs in CI with the
  same tests, not yet observed on a Linux clone by hand.
- The hook input a subagent gets (its `agent_id` and transcript path) has not been observed for the meter; the
  subagent transcript layout was observed on disk.
- The same runs with `bypassPermissions` (guard as the only layer) need the owner to launch them.
- Reviewer and qa set no `permissionMode`, so they inherit the session's mode and can run the test commands. Their
  read-only limit comes from their tool list (no Edit/Write) and the guard hook, not from the permission mode.
