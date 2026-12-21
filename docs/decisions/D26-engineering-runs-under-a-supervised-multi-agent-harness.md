# D26: Engineering runs under a supervised multi-agent harness on the dev PC

- **ID:** D26
- **Date:** 2026-11-11
- **Status:** Narrowed by D81 (task runner for well-specified work only) and D83 (stopped at the consolidation cut)
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D26; added in commit e64c741 (2026-11-11).

## Decision

Engineering runs under a supervised multi-agent harness on the dev PC: a deterministic supervisor (`.claude/supervisor/`) drives coordinator, builder, reviewer and qa as headless Claude Code sessions on the existing subscription login, with durable state outside the conversation. Opus 5.5 is the default for engineering and review, Sonnet for QA, Haiku only for mechanical checks. Reviewed work assembles on the branch `staging/program`; merges into `dev/m0-lean-slice` and `main` stay owner-only

## Notes and precedence

2026-11-11, owner program brief (Parts I and VII). Answers the billing question of issue #12 for this use: headless `claude -p` runs on the subscription, no API key. No `bypassPermissions`; supervised sessions run without MCP servers
