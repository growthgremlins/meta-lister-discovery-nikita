# Subsystem: ai-training

`ai-training/`. Label: `subsystem:ai-training`.

## Purpose

Trainer D's local AI Training Dashboard plus a Claude Code "Coach" workspace, for testing and refining the sales-reply
instructions per category against made-up vehicles. Training only: no production messaging, Facebook, GHL or live
inbox. Approved instructions reach production only through a reviewed export and import (D38).

## Entry points and key files

| Path | Role |
|---|---|
| `ai-training/package.json` | Its own package (`dreidas-ai-training`, Node `>=22.13`), its own lock file; one dependency, `@anthropic-ai/sdk` |
| `ai-training/app/cli.mjs` | The `./training` command |
| `ai-training/app/server.mjs` | The dashboard on 127.0.0.1 (default port 4477) |
| `ai-training/app/lib/` | Training home, model providers (anthropic, openai, claude-cli, none), the node:sqlite store, guidance, patterns, documents |
| `ai-training/CLAUDE.md`, `ai-training/START_HERE.md` | The Coach persona and Trainer D's start page; not the engineering rules |
| `ai-training/setup/` and the `*.command` launchers | Mac setup and launchers |
| `scripts/ai-import-training-export.mjs` | Imports a training export into a DRAFT assistant config in the cloud; never activates it (`docs/ops/AI_TRAINING_IMPORT.md`) |
| `docs/ai-training/ENGINEER_SETUP.md` | Engineer guide |

## Tests

```bash
cd ai-training && npm ci && npm test     # node:test, about 6 seconds, no network or key
cd ai-training && npm run typecheck      # needs the root npm ci first
npx vitest run test/ai-import            # the import script, from the repo root
```

These tests are not part of the root `vitest` run; CI runs them as separate steps.

## Invariants and safety rules

- Nothing under `src/` imports the training application (D28, D38). `ai-training/test/isolation.test.mjs` enforces it,
  and checks that `app/` imports only Node built-ins, the SDK and its own files.
- The dashboard listens on 127.0.0.1 only, needs its own cookie, and refuses foreign Host headers and cross-site
  origins.
- Training data and keys live outside the repo, in the training home (macOS Keychain or a 0600 file).
- The import script loads nothing from `src/` or the training app. Activating an imported config is a separate step
  that needs a named approver.

## Related decisions

D28 (training model `gpt-6.1-terra`), D29 (one shared pool of corrections), D38 (ownership split: Trainer D owns the
behaviour, engineering the runtime), D52 (one global assistant with per-dealership fields).

## Known gotchas

- A dashboard left running from an older checkout serves stale code: `./training dashboard --stop`.
- Data is per computer and per person; nothing syncs.
- `docs/ops/AI_TRAINING_IMPORT.md` (2026-11-19) says no real export has been imported and that the reply path does not
  read the assistant configuration. The second part is stale: `src/cloud/assistant/runtime/conversation.ts` and
  `src/cloud/services/inbox.ts` now resolve the ACTIVE configuration (`src/cloud/assistant/config/resolve.ts`).
- Its `engines` (`>=22.13`) differs from the root's (`>=22.13 <23`).
