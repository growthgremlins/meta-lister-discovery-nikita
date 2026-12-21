# Meta Lister Platform (the project's own README)

> In this discovery copy the candidate-facing README is the repository root `README.md`; this is the project's own
> README, kept as it was apart from the line about `00_COMMAND_CENTER/`, which is not included here.

Built by Dreidas. Meta Lister lists a car dealership's vehicles on Facebook Marketplace from each salesperson's own
account, reads the buyers' messages and answers them (an AI assistant drafts; a person reviews, or replies go out
automatically), aiming to book a visit. A central cloud coordinates every dealership; a small Linux mini PC (the
"box") at each dealership runs one VM with one persistent browser profile per salesperson, plus an agent that reads the
dealership's website inventory. Staff set up dealerships and handle exceptions from the dashboard.

Since D47 (2026-11-22) the pilot runs on real Facebook accounts. How the parts fit: `docs/ARCHITECTURE.md`.

## Repo map

| Path | What |
|---|---|
| `src/cloud/` | Cloud server: device API, staff API, dashboard, job ledger, inventory sync, assistant, GHL, migrations |
| `src/worker/` | Box worker: executor, SQLite attempt journal, browser profiles, marketplace adapters, remote sign-in, live view |
| `src/inventory-agent/` | Website inventory reader on the box |
| `src/shared/` | The versioned cloud-box contract, signing, ids, log redaction |
| `src/testmarket/` | A marketplace we own, for tests |
| `src/infrastructure/` | Linux runtime pieces: Xvfb displays, profile locks |
| `src/ops/` | The box's profile-anchor service |
| `ops/` | Release, deploy, install, backup, restore and network scripts |
| `test/` | Vitest suites; fixtures include the vendored extension builds (`test/fixtures/extensions/`) |
| `ai-training/` | Trainer D's AI training dashboard: a separate package, never imported by `src/` |
| `scripts/` | Developer and pilot helper scripts |
| `.claude/`, `.github/` | Claude Code hooks, agents and skills; CI workflows and templates |
| `docs/` | Documentation, indexed in `docs/README.md` |

## Setup

Node.js `>=22.13 <23` (`package.json` `engines`; CI uses 22.17.1; there is no `.nvmrc`).

```bash
npm ci
npm run typecheck
npm run test:unit
node scripts/dev/task.mjs doctor
```

`npm run test:unit` runs every test file except the end-to-end ones and takes tens of minutes. Operating-system notes,
Chromium for the end-to-end tests, Postgres for `npm run test:pg`, gh and the git hook: `docs/dev/SETUP.md`.

## First verification

```bash
npm run typecheck                                              # exits 0 with no output after the command line
npx vitest run test/testmarket.test.ts test/shared.crypto.test.ts   # a minute or less; ends with "Test Files  2 passed"
node scripts/dev/task.mjs doctor                               # checks your tools, gh login and git hook
```

Then read `docs/ARCHITECTURE.md` and the page for the subsystem you will change in `docs/subsystems/`.

## Working here

- `docs/dev/DEVELOPER_START_HERE.md`: start here if you are new (setup, how the system works, what is live, how two
  developers work in parallel, the onboarding prompt for Claude).
- `AGENTS.md`: the rules every agent and developer follows (truth hierarchy, safety, exclusions).
- `CLAUDE.md`: Claude Code specifics and where to look.
- `CONTRIBUTING.md`: the task lifecycle (GitHub issue, branch, draft PR, checks, review).
- `docs/README.md`: every document, current or historical.

Protocol and configuration names use the product prefix: the `x-meta-lister-protocol` header, `META_LISTER_*`
environment variables (`.env.example`) and the `meta-lister-lease:v1` / `meta-lister-device-auth:v1` signing texts.
