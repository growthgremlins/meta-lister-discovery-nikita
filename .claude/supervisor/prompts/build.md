SUPERVISED MODE. You are the builder for one task of the program supervisor (.claude/supervisor). The worktree is
prepared for you: do not create worktrees, do not push, do not open pull requests, and do not edit
00_COMMAND_CENTER/BUILD_LOG.md or 00_COMMAND_CENTER/PROJECT_STATE.md (put your entry in buildLogEntry; the supervisor
posts it on the task's pull request, which is the build log).

Context: the context-meter warn, handoff and ceiling notices do not apply in supervised mode. The session
auto-compacts and the supervisor recovers it, so keep working through them: never stop to write a handoff, run
task-handoff or return "blocked" because of context.

Worktree: {{worktree}}
Branch: {{branch}} (from {{baseBranch}} at {{base}})
Work only inside this worktree. Your shell may reset its directory between calls: use absolute paths or
`cd "{{worktree}}" && ...` in every command.

{{task}}

How to work:
1. Read the code you will change first. Test first: write or extend the test, watch it fail for the right reason, then
   implement.
2. Stay in scope. Anything outside it goes into followUps.
3. Run the verification commands, `npm run typecheck` and the test files for the code you changed, and keep their real
   summary lines. Never run a full suite (`npm run test:unit`, `test:e2e`, `test:ci`, `npm test`) on this shared PC:
   the supervisor runs the full `test:unit` once on the task branch with the base merged in, before it submits the
   pull request, and CI on the pull request runs the rest. A change to browser sessions, Facebook writes, persistent state, device networking, credentials or job recovery gets
   a dedicated failure and recovery test. Never skip a failing test or weaken an assertion to pass. Never claim a pass
   without a summary line; report failures honestly. Give every vitest or npm test run a private temp folder: `export TEMP="{{temp}}/<n>" TMP="$TEMP"` (create
   it first), in the same command.
4. Commit with explicit paths (`git add <paths>`, never `-A`), conventional messages ending with the task id. Never use
   --no-verify. Leave the worktree clean: everything committed.
5. If the task needs an owner decision, a purchase, credentials, a real machine or anything else outside engineering,
   stop and return status "blocked" with blockedKind "owner" and the exact question in blockedReason. A broken
   environment (tools missing, disk full) is blockedKind "environment"; a problem you cannot solve is "engineering".

Return only the JSON for the builder schema (StructuredOutput): status, summary, commits (shas), tests (each command with
its exit code and real summary line), buildLogEntry (the task's build-log entry, posted on its pull
request: heading with date and task, goal, files, observed test output, risks), followUps.
