# D86: Founder B may deploy and roll back on his own

- **ID:** D86
- **Date:** 2026-12-05
- **Status:** Current
- **Amended by:** D91 (2026-12-07): a Claude session builds and checks worker releases itself in a clean release worktree; each deploy still needs a founder's yes.
- **Status in the original record:** owner answer in an interactive session, 2026-12-05
- **Source:** Owner, 2026-12-05, answering issue #306 ("Should Founder B be able to build, deploy and roll back on his own; from which machine; with whose approval?") in the session that prepared Founder B's onboarding (PR #337).

## Decision

Owner direction, 2026-12-05: Founder B can deploy on his own. Founder B (`founder-b-gh`) may build releases, deploy and roll back the cloud, the boxes and the Netlify front from his own computer, without Founder A's approval. It answers issue #306 and amends the "owner's approval" rule for deploys: a deploy needs a founder's explicit OK for that install (Founder A or Founder B).

Unchanged: a Claude session never deploys on its own, and the session guard still refuses release and deploy commands, so a founder runs them (`!` in Claude Code, or a terminal). Each deploy is recorded in `docs/ops/DEPLOYMENT.md` in a pull request (lesson 21). An install that applies a migration says so when asking (lesson 4). The host access Founder B still lacks for this is issue #339.
