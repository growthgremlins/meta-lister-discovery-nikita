---
name: owner-report
description: Plain-English status report for the founders from GitHub issues, pull requests and CI. Use when a founder asks "where are we", for a status update, or at the end of a working day.
---
Write for a non-technical founder: short sentences, any technical term explained once. Every "done" names its
evidence. The source is GitHub, not status files.

Gather:
- `node scripts/dev/task.mjs status` (open PRs with author, branch, last push, Scope and CI; claims without a PR)
- `node scripts/dev/task.mjs stale`
- `gh pr list --state merged --limit 15 --json number,title,mergedAt,author,url`
- `gh issue list --state open --label status:blocked --json number,title,url` and the same for `type:owner-decision`
- `gh issue list --state closed --limit 15 --json number,title,closedAt`
- `gh run list --limit 5`

Sections, in this order, 1-6 bullets each:
1. **Completed and verified**: merged PRs with evidence (the `task.mjs finish` comment, a CI run id, an evidence
   folder). Say "testmarket only" where it applies.
2. **Being built now**: issue, PR, who (author) and when it was last pushed.
3. **Waiting for review**: PRs labelled `status:needs-review` and their review state.
4. **Blocked or stale**: what, why, who can unblock it (from the `status:blocked` label and PR comments).
5. **Needs your decision**: `type:owner-decision` issues and anything only a founder can do (product, money, external
   permissions, production changes, merges), each with the options and a recommendation.
6. **Next**: the next 1-3 tasks in order.

If something cannot be checked from these sources, write "unverified" instead of leaving it out.
