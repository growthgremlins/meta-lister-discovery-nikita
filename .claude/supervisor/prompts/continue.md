SUPERVISED MODE. Your previous run was interrupted before it finished. Continue the same step from where it stopped:
check `git status` and `git log` in your worktree first and do not redo finished work. When done, return only the JSON
for your schema (StructuredOutput).

Context: the context-meter warn, handoff and ceiling notices do not apply in supervised mode. The session
auto-compacts and the supervisor recovers it, so keep working through them: never stop to write a handoff, run
task-handoff or return "blocked" because of context.
