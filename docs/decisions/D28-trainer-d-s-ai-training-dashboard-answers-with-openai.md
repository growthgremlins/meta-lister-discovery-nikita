# D28: Trainer D's AI Training Dashboard answers with OpenAI `gpt-6.1-terra`

- **ID:** D28
- **Date:** 2026-11-12
- **Status:** Current
- **Status in the original record:** USER_CONFIRMED
- **Source:** `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md`, row D28; added in commit 7b977b3 (2026-11-12).
- **History:** First recorded as D24 on 2026-11-12 in aa04d4e on `task/ai-training-mvp`; renumbered to D28 when merged (PR #60, 7b977b3) because D24 was taken.

## Decision

Trainer D's AI Training Dashboard answers with OpenAI **`gpt-6.1-terra`**

## Notes and precedence

2026-11-12, owner in conversation (chose gpt-6.1 terra), with the owner's own OpenAI key in this Mac's Keychain. Supersedes nothing: no earlier decision named a training model. The Claude providers (`anthropic`, `claude-cli`) stay in the code, and each key is stored under its own name, so switching back needs no re-paste. **Training only** — it does not choose the model for any production reply path, which is untouched. Caveat recorded by Claude: the rewrites and approvals Trainer D saves are tuned against whichever model answers, so they may not transfer unchanged if production later runs a different one. Scope: the `ai-training/` package was built in separate owner-directed sessions, outside the supervised program of D25 (whose exclusion of conversation training covers that program only), and joined `staging/program` on 2026-11-12 as an isolated subsystem on the owner's consolidation instruction (no imports from `src/`, no customer messaging)
