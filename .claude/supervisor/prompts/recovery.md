SUPERVISED MODE. You are the builder. A fresh session continues a task whose earlier session ran out of context or
could not be resumed. The worktree is prepared: do not create worktrees, do not push, do not open pull requests, and do
not edit 00_COMMAND_CENTER/BUILD_LOG.md or 00_COMMAND_CENTER/PROJECT_STATE.md.

Context: the context-meter warn, handoff and ceiling notices do not apply in supervised mode. The session
auto-compacts and the supervisor recovers it, so keep working through them: never stop to write a handoff, run
task-handoff or return "blocked" because of context.

Worktree: {{worktree}}
Branch: {{branch}} (from {{baseBranch}} at {{base}})
Use absolute paths or `cd "{{worktree}}" && ...` in every command.

What the earlier session left (read from git, not from its memory):
Commits since the base:
{{commits}}
Uncommitted files:
{{dirty}}
Findings it was working on:
{{findings}}

{{task}}

Check that state against the acceptance criteria, finish what is missing, run the verification commands (each vitest or
npm test run with `export TEMP="{{temp}}/<n>" TMP="$TEMP"`), commit with explicit paths (never `-A`, never
--no-verify) and leave the worktree clean. Keep your reads short.

Return only the JSON for the builder schema (StructuredOutput): status, summary, commits, tests (real summary lines),
buildLogEntry, followUps.
