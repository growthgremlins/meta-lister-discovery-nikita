# AGENTS.md: rules for every coding agent in this repo

Claude, ChatGPT/Codex or any other agent follows these rules. `CLAUDE.md` adds the Claude-specific parts and the map of
where to look.

## Truth hierarchy

1. The owner's direct decision in the current conversation.
2. Recorded owner decisions in `docs/decisions/` (index: `docs/decisions/README.md`). A newer decision overrides an
   older one. Do not re-ask what a decision already answers.
3. Measured results: the code, test output you ran, and primary documentation you read yourself.
4. Speculation: AI advice (Claude, ChatGPT, Qwen, Hermes, DeepSeek), vendor claims, old plans and handoff documents.

An old document is not a decision. An engineering guess is not a verified fact. A directive the owner relays from
another AI is checked against the code and the live state before you act on it.

## What the product is for

Meta Lister (by Dreidas) is a hands-off organic Facebook Marketplace acquisition system for car dealerships. Each
salesperson's own Facebook account lists the dealership's cars and answers buyers, aiming for a booked visit. A small
Linux/KVM mini PC (the "box") at each dealership runs one execution VM with one persistent, isolated browser profile
per salesperson. A central cloud coordinates every dealership. Staff do the authorized onboarding (setup, sign-in,
warm-up start) and handle exceptions from the dashboard. Routine posting and replying need no staff.

The pilot is live on real Facebook accounts (D47, 2026-11-22); results are no longer "testmarket only". Always say where
a result came from: testmarket, the fake-Facebook fixtures, or a live account. The box works through the salesperson's
own signed-in browser (D34, D35, D37, D70). Do not invent or assume a Facebook API for listings or the inbox.

Words: "Meta Lister" on screen, "Dreidas" for the company, "box" for the dealership PC, "salesperson" for the account
holder, "warm-up" for the first weeks of slow posting.

## Permanent scalability contracts

- Every row carries tenant, dealership, device and account ids, and every read and write checks authorization. No
  single-tenant shortcuts.
- The cloud and the box worker are separate deployable processes, connected by a versioned command envelope
  (`src/shared/protocol.ts`). A change to it is made on both sides.
- Central state in PostgreSQL (the embedded PGlite in development, tests and today's pilot cloud), a SQLite attempt
  journal on the box, persistent per-account browser profiles, and a replaceable marketplace adapter.
- Jobs and business operations are deduplicated. The box writes a durable attempt record before it acts. One executor
  per account. An outcome the box cannot confirm is UNKNOWN and is reconciled, never blindly retried.
- A modular monolith over microservices; plain HTTPS/WebSocket over new infrastructure.
- Every database change comes with a migration and a test.

## Safety and security

- Platform-risk handling is the owner's separate system: do not build around it or change it unless asked.
- No plaintext credential or session-token extraction as a design premise. Passwords and session tokens never go in
  the database, the logs, a chat or the repo.
- Never expose CDP (the browser-control port) publicly; it stays inside the worker.
- Restrict remote enrollment: a box pairs and a salesperson signs in only through the cloud's own one-time codes and
  links.
- Scrub sensitive data from logs.
- No production change or data migration without the owner's explicit approval.
- Never deploy (cloud, box or Netlify) without a founder's approval for that deploy (Founder A or Founder B, D86).
- Never print, commit or copy secrets (env files, key files, tokens, cookies). Redact them as `<REDACTED:NAME>`.
- Use only the integrations and accounts the owner has authorized.
- Before a bulk run of a paid model, estimate the cost, ask, and cap it (`docs/dev/LESSONS.md`).
- Say plainly when a feature would tell buyers or other third parties something untrue.

## Engineering behaviour

1. Read only what your task needs: this file, `docs/ARCHITECTURE.md`, then the subsystem page. History only on demand.
2. Audit the actual code. Do not assume something is built because a document says so.
3. Make the smallest useful change, test-first, against an owned harness (testmarket, fake-Facebook fixtures) before
   anything live.
4. Run the checks and paste the real output. "Verified" means you ran it or read it in the primary source. Report
   blockers with evidence.
5. Write working code, not planning essays. Do not ask the owner for details an engineer can measure.
6. Ask the owner only for owner choices: money and purchases, platform risk, what a dealership sees, installs and
   deploys, live-data changes, permissions you lack.
7. Everything an operator does is on the dashboard, in dealership words, with no command-line step (D53).

## Explicit exclusions

- The Chrome extension never runs as a standalone system: no own scheduler, auto-posting, alarms or Windows/localhost
  dashboard. The box may drive its pinned builds as a marketplace adapter (bridge build, D34; Store UI, D35), driven
  only by the cloud job ledger.
- Do not research the Meta Seller application (D10).
- Do not substitute paid advertising, Page messaging, manual publishing or calendar-link scheduling for organic
  Marketplace listings and conversational booking.
- Reuse old pure utilities or UI only after validating them.

## Task lifecycle (details: `CONTRIBUTING.md`)

1. One GitHub issue per task. Claim it: assign yourself and add `status:in-progress`.
2. `node scripts/dev/task.mjs start` makes the branch `task/<issue#>-<slug>` from the latest main, in a worktree under
   `.worktrees/`. Open a draft PR with `Closes #N` and a `## Scope` block.
3. One writer per branch. Stay inside the scope; run `node scripts/dev/task.mjs overlap` before touching a shared
   interface.
4. Run the checks, push often, and keep the PR description as the build log. Do not append to
   `00_COMMAND_CENTER/BUILD_LOG.md` or `00_COMMAND_CENTER/PROJECT_STATE.md`.
5. `node scripts/dev/task.mjs finish` marks the PR ready with the test output. Agents never merge, push to `main`,
   force-push or delete remote branches; a founder merges.
6. Done has four states: implemented (PR ready), integrated (in `main`), deployed (commit and configuration in
   `docs/ops/DEPLOYMENT.md`) and production-verified (live evidence on the issue). Integrate waiting PRs before starting
   new non-critical work; validate dependent PRs together on the latest `main`; production code is in `main`
   (`CONTRIBUTING.md`, "Integration hygiene").
