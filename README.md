# Meta Lister: discovery repository

This is a private copy of Dreidas's Meta Lister codebase, made so that engineers can evaluate the real product on their
own machine. It contains the working source, tests, tooling, infrastructure scripts and documentation. Secrets,
personal data and access to production have been removed or replaced (details: [DISCOVERY_NOTES.md](DISCOVERY_NOTES.md)).

> **The assignment: [ENGINEERING_REVIEW.md](ENGINEERING_REVIEW.md).** Read it first. It says what we are asking you to
> look at and what to hand back.

Nothing in this repository can reach our production systems. The local environment below runs entirely on your machine,
against an owned stand-in for Facebook Marketplace and a synthetic dealership website.

## What Dreidas does

Meta Lister is an organic Facebook Marketplace acquisition system for car dealerships:

- **Listing.** Each salesperson's own Facebook account lists the dealership's vehicles. The listings come from the
  dealership's website inventory, under warm-up limits per account.
- **Replying.** The system reads the buyers' messages and answers them, aiming for a booked visit. An AI assistant
  drafts the reply; depending on the account, a person approves it first, or it goes out automatically.
- **Dashboard.** Staff do the authorized onboarding (box setup, salesperson sign-in) and handle exceptions from a web
  dashboard. Routine posting and replying need no staff.

Three parts run it:

- **The box.** A small Linux mini PC at each dealership runs one VM with one persistent, isolated Chromium profile per
  salesperson. It does the browser work through the salesperson's own signed-in browser; there is no Facebook API for
  listings or the inbox.
- **The cloud.** It coordinates every dealership: jobs, schedules, inventory, conversations, the AI assistant, GoHighLevel
  (CRM) and the dashboard.
- **The inventory agent.** It runs on the box and reads the dealership's website.

A pilot runs at one dealership on real Facebook accounts. The table further down shows what has run there and what has
not.

## Architecture

```mermaid
flowchart LR
  subgraph CLOUDHOST["Cloud host (Docker)"]
    CLOUD["Cloud: src/cloud<br/>device API, staff API, dashboard,<br/>job ledger, scheduler, inventory,<br/>assistant, GHL; PostgreSQL (PGlite today)"]
    TM["Testmarket: src/testmarket<br/>(owned Marketplace stand-in)"]
  end
  subgraph BOX["Box at a dealership (mini PC, KVM)"]
    subgraph VM["One Linux VM"]
      W["Worker: src/worker<br/>executor + SQLite attempt journal"]
      P["One Chromium profile per salesperson<br/>+ pinned extension build"]
      INV["Inventory agent<br/>src/inventory-agent"]
    end
  end
  STAFF["Staff browser"] -->|"HTTPS /admin"| CLOUD
  W -->|"HTTPS + WebSocket, outbound only,<br/>versioned job envelope + signed lease"| CLOUD
  INV -->|"HTTPS, outbound only"| CLOUD
  W --> P --> FB["facebook.com"]
  INV --> SITE["Dealership website"]
  CLOUD --> GHL["GoHighLevel"]
  CLOUD --> AI["OpenAI / Anthropic"]
```

How the parts talk to each other:

- **Box to cloud.**
  - The box always dials out to the cloud, over HTTPS and a WebSocket; the cloud never connects in to a box.
  - Every job travels in a versioned envelope (`src/shared/protocol.ts`). It carries an execution lease that the cloud
    signs and the worker verifies (`src/shared/signing.ts`).
  - The box proves it holds its own device key when it asks for a token.
- **A job's life.**
  - The cloud owns the jobs ledger, which is deduplicated through business operations.
  - The worker leases a job, then writes a durable attempt record to its SQLite journal before it acts.
  - An outcome the worker cannot confirm is recorded as `UNKNOWN`. It is reconciled later, not retried blindly.
- **Testmarket.** It is part of this codebase. It is a marketplace we own, used for every end-to-end test and for the
  local environment below.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), and one page per subsystem in [docs/subsystems/](docs/subsystems/).

## Stack

| Area | What |
|---|---|
| Language and runtime | TypeScript on Node.js 22 (`>=22.13 <23`), run with `tsx` |
| Cloud | Node HTTP server and WebSocket (`ws`), `zod` validation, server-rendered dashboard (`src/cloud/dashboard/`) |
| Database | PostgreSQL schema with 50+ migrations (`src/cloud/migrations/`). It runs on embedded PGlite in development, in tests and on today's pilot cloud. A real-PostgreSQL test target exists (`npm run test:pg`) |
| Box worker | Playwright-driven Chromium with persistent profiles, a SQLite attempt journal, marketplace adapters (`src/worker/adapters/`), remote sign-in and live view |
| Browser extension | Two pinned, vendored builds (`test/fixtures/extensions/`), driven by the worker as a marketplace adapter |
| Box OS and infrastructure | Linux and KVM VMs, systemd units, Xvfb displays, profile locks (`src/infrastructure/`, `ops/`) |
| Tests | Vitest: about 300 test files covering units, integration on PGlite, end-to-end with real browsers, and Postgres |
| Development workflow | Agent-driven (Claude Code, Codex): rules in `AGENTS.md` and `CLAUDE.md`, hooks, skills and subagents in `.claude/`, task tooling in `scripts/dev/` |

## Repository structure

| Path | What |
|---|---|
| `src/cloud/` | Cloud server: device API, staff API, dashboard, job ledger, dispatch and schedules, inventory sync, AI assistant, GHL, migrations |
| `src/worker/` | Box worker: executor, attempt journal, browser profiles, marketplace adapters (testmarket, Facebook), remote sign-in, live view |
| `src/inventory-agent/` | Website inventory reader on the box |
| `src/shared/` | The versioned cloud-box protocol, signing, ids, log redaction |
| `src/testmarket/` | The owned Marketplace stand-in |
| `src/infrastructure/`, `src/ops/` | Linux runtime pieces: displays, profile locks, the profile-anchor service |
| `ops/` | Release, install, deploy, backup, restore, network and host scripts. Hosts and credentials are replaced by placeholders |
| `test/` | The Vitest suites. Fixtures include fake Facebook pages, the vendored extension builds and a dealer website |
| `ai-training/` | A separate package: the AI-reply training dashboard |
| `scripts/` | Developer, staging and pilot helper scripts. `scripts/staging/` is the local full stack; `scripts/discovery/` is what `npm run discovery` adds on top |
| `.claude/`, `.github/`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` | The development workflow: agent rules, hooks, skills, CI workflows, templates |
| `docs/` | Architecture, subsystem pages, owner decisions (`docs/decisions/`), operations runbooks and records (`docs/ops/`), developer guides (`docs/dev/`). Index: [docs/README.md](docs/README.md) |

The project's own README, as its developers use it, is [docs/PROJECT_README.md](docs/PROJECT_README.md).

## Run it locally

### Prerequisites

- **Linux or macOS.** It was verified here on Linux (x86-64). The profile-lock code is built for Linux, so macOS may
  need adjustments. Windows was not tried.
- **Node.js 22.13 or later, below 23** (CI uses 22.17.1).
- **About 2 GB of free memory, and outbound access to the npm registry and the Playwright download host.**
- **No accounts or keys.** You need no credentials, purchases, Facebook account or contact with us.

### Start

```bash
npm ci
npx playwright install chromium
npm run discovery
```

`npm run discovery` takes about 12 minutes, most of it reading the synthetic website at one page a second. It
does all of this on your machine, for real:

1. Starts the cloud and dashboard on a disposable embedded database, the box worker with headless Chromium, the
   testmarket and a synthetic dealership website (240 vehicles). Everything listens on `127.0.0.1` only.
2. Pairs the box with a one-time code, adds four salespeople and signs each one in through the dashboard's remote
   sign-in screen, on testmarket.
3. Reads the website inventory, runs the real listing planner and posts the first listings on testmarket through each
   salesperson's browser profile.
4. Has synthetic buyers message those listings, and reads each inbox. Two salespeople are in review mode: each new
   buyer message waits on the Replies page for a person. For the other two, the cloud has the box send its fixed first
   reply (`replyText` in `src/cloud/services/inbox.ts`) from the salesperson's browser.
5. Runs a recovery drill. It kills the worker, restarts the cloud on the same data, then cuts off a post mid-send so
   the job becomes `UNKNOWN`, and reconciles it.
6. Has testmarket ask one salesperson for a security check and sign the browser out. A post sent to that account
   is refused before anything is sent: the attempt fails, the account is marked as needing a person, and the post waits
   until the account is signed in again. Then a second dealership website, one that does not answer, gets an inventory
   sync that fails. Last, the stack's fault proxy cuts every inbox page load for one salesperson: the read is handed
   out again a few times and then fails, and the next read after the fault is cleared succeeds.
7. Adds about 30 days of **synthetic history** so every page has content. All of it is labelled synthetic in the data
   (details below).

At the end it prints the dashboard address, the sign-in e-mail and a random password made for this run (also saved in
`<tmp>/dreidas-discovery/stack.json`). It keeps running until you press **Ctrl-C**, which stops every process it
started. Each run starts from a clean database.

`npm run discovery -- --quick` skips steps 4 to 6. `npm run discovery -- --help` lists the options.

### What you can look at

| | Where |
|---|---|
| Dashboard | The printed `http://127.0.0.1:<port>/admin/login`. Sign in with the printed e-mail and password |
| Browsers and live view | Dashboard → Browsers shows a live picture of each salesperson's real (headless) Chromium; **Live** opens the full view. **Take control** is granted and recorded in the audit log, but the worker passes input only to `https` pages on facebook.com (`isControlOrigin` in `src/worker/live-view.ts`). On testmarket the picture goes blank and input waits. The control path is tested in `test/cloud.take-control.test.ts` and `test/worker.live-view*.test.ts` |
| Testmarket | The printed testmarket address: the listings the worker posted, and the buyers' threads |
| Synthetic website | The printed `*.test` address. Your own browser cannot resolve it; only the cloud's fetcher can |
| Logs | `<tmp>/dreidas-discovery/logs/`: the cloud, worker, testmarket and supervisor logs of this run |
| Database | `<tmp>/dreidas-discovery/`: the disposable PGlite data folder |

### The data you will see

- **Real rows from this run, on testmarket.** One dealership ("Ridgeline Motors (synthetic demo)"), four salespeople (`casey.demo`,
  `jordan.demo`, `riley.demo`, `morgan.demo`), the paired device and the website's 240 vehicles. Also the listings the
  worker posted and the buyer messages it read, the challenged account, and the jobs of the recovery drill.
- **Synthetic history** (`scripts/discovery/seed.ts`). It covers about 30 days of:
  - listings (live, sold, failed and uncertain);
  - price updates;
  - inbox reads;
  - buyer conversations;
  - reply drafts (sent, awaiting approval, skipped);
  - AI model-call accounting;
  - inventory sync runs (some partial or failed);
  - device health samples;
  - resolved alerts;
  - appointments (booked, completed, cancelled in GHL, slot taken, failed, unknown) under a paused synthetic
    GoHighLevel link that has no account and no credential.

  Every synthetic row is marked: payloads carry `"synthetic_history": true`, buyers are named "Synthetic Buyer N", and
  operation keys start with `synthetic:`. The product treats the seeded rows as its own: within a minute of the seed,
  its uncertain-post watch checks the two seeded uncertain posts on testmarket, finds them absent and posts them again
  (real jobs, on the Jobs page).
- **Not configured here, so not shown working.** AI-drafted replies need a model API key. Two accounts are in
  review mode, so new buyer messages get a draft that is stored as failed with reason `ASSISTANT_OFF`; no model call is
  made. Staff can still write the reply on the Replies page and press Send, and the box sends it on testmarket.
  GoHighLevel (contacts, appointment booking) is not configured either: the appointments shown are synthetic rows, and
  nothing books them. Both are covered by the test suite against fakes; see below.

### Checks and tests

| Command | What it runs | Notes |
|---|---|---|
| `npm run typecheck` | `tsc --noEmit` | The project's merge check |
| `npm run test:unit` | Every test file except `test/e2e.*`, on PGlite | Takes tens of minutes. One area: `npx vitest run test/<file>` |
| `npm run test:e2e` | End-to-end tests with real browsers and child processes | Needs the Playwright Chromium above. The headed-browser files run only with `META_LISTER_HEADED_TESTS=1` (or `CI=true` on Linux), and then need Xvfb and a normal user with passwordless `sudo` |
| `npm run test:pg` | The cloud tests on a real PostgreSQL | Needs `TEST_DATABASE_URL` pointing at a throwaway database |
| `node --import tsx scripts/staging/staging.ts --help` | The local full stack and its scripted drills, without the discovery data | [docs/ops/STAGING.md](docs/ops/STAGING.md) |
| `npm run testmarket` | Testmarket alone | [docs/subsystems/testmarket.md](docs/subsystems/testmarket.md) |

Run the tests as a normal user, and without `HTTPS_PROXY` set: the test browsers pick up a proxy and then cannot reach
the local fakes, and a few lock tests behave differently as root. The results we got in this copy, and the known
environment-dependent failures, are in [DISCOVERY_NOTES.md](DISCOVERY_NOTES.md#verification).

### Operational evidence

[evidence/](evidence/) contains records of the flows above, exported from a run of this environment on testmarket.
They cover publish success, failure and uncertain outcomes, inbox reads, buyer messages and drafts, a browser
challenge, worker and cloud restarts and recovery, and inventory runs. Each file states where it came from. The records
of the live pilot are in the operations documents, chiefly [docs/ops/DEPLOYMENT.md](docs/ops/DEPLOYMENT.md), with
names and hosts replaced.

## What runs where: production, built, planned

The repository's own records of the live pilot are the source for this table: [docs/ops/DEPLOYMENT.md](docs/ops/DEPLOYMENT.md),
the decision files in [docs/decisions/](docs/decisions/) and the subsystem pages. **Demonstrated in production** means
those records show it running at the pilot dealership on real accounts. It does not mean it is proven at scale.

| Capability | Status | Where the record is |
|---|---|---|
| Website inventory reading by the box's inventory agent | Demonstrated in production | `docs/ops/DEPLOYMENT.md`, `docs/subsystems/inventory.md` |
| Listing planner and per-account warm-up limits | Demonstrated in production | `docs/ops/DEPLOYMENT.md` |
| Posting new listings through the pinned Store UI extension build | Demonstrated in production | `docs/ops/DEPLOYMENT.md`, `docs/decisions/D94-*` |
| Reconciling `UNKNOWN` outcomes (a check, then a yes or a no) | Demonstrated in production for the sweep. Repeated checks are fixtures only | `docs/ops/DEPLOYMENT.md`, `docs/ops/OPERATOR_GUIDE.md` |
| Reading the inbox through the Messenger pop-up | Demonstrated in production | `docs/ops/DEPLOYMENT.md` |
| AI reply drafts in review mode, automatic replies in auto mode | Demonstrated in production. No record found of a reviewed draft being approved and sent | `docs/ops/DEPLOYMENT.md`, `docs/dev/LESSONS.md` |
| Box pairing and worker install | Demonstrated in production | `docs/ops/DEPLOYMENT.md`, `docs/ops/PILOT_DEALER_PILOT.md` |
| Remote sign-in: the standing invite | Demonstrated in production (one use) | `docs/ops/REMOTE_SIGN_IN.md` |
| Live view and take control | Demonstrated in production (indirect record) | `docs/subsystems/worker.md`, `docs/ops/LIVE_VIEW.md` |
| AI fallback for page controls (operator assist), photo duplicate check | Demonstrated in production | `docs/ops/STORE_UI.md`, `docs/ops/OPERATOR_ASSIST.md` |
| Staff dashboard behind a public front | Demonstrated in production. The second factor (TOTP) is built but optional | `docs/ops/PUBLIC_DASHBOARD.md` |
| GHL contact and opportunity sync | Built. Exercised against the live GHL API with a synthetic contact only | `docs/ops/GHL_PILOT.md` |
| GHL appointment booking from a buyer conversation | Built, not validated live | `docs/ops/GHL_PILOT.md` |
| Remote sign-in: the one-time link | Built, tested on testmarket and simulations only | `docs/ops/REMOTE_SIGN_IN.md` |
| Taking down sold listings on Facebook | Built, not run live (switched off on the pilot) | `docs/ops/SOLD_VEHICLE_CONTAINMENT.md` |
| Changing a live listing's price on Facebook | Works on testmarket. Not built for the Store UI operator | `src/worker/adapters/store_ui_facebook.ts` |
| Bridge extension build (the alternative adapter) | Built, kept as the rollback path, not used to publish | `docs/decisions/D34-*`, `docs/ops/PILOT_DEALER_PILOT.md` |
| Alert notifications by webhook | Built. Alerts show on the dashboard; the webhook is not switched on | `docs/ops/OPERATOR_GUIDE.md` |
| Group joins and saving listings | Built, not validated live (group joins skipped by default) | `docs/decisions/D90-*`, `docs/ops/FACEBOOK_SIGN_IN.md` |
| Worker rollback on a real host | Built, never run on a real host | `docs/ops/DEPLOYMENT.md` |
| More than one customer dealership | Built into the data model (every row is scoped). One customer dealership is live | `docs/ops/DEPLOYMENT.md` |
| Real PostgreSQL in production | Planned: the cutover runbook exists and has not been run | `docs/ops/POSTGRES_CUTOVER.md` |

Some older runbooks still describe earlier stages (for example "testmarket only"). Where documents disagree, the newer
dated record applies.

## What is not in this repository

These are listed in full, with reasons, in [DISCOVERY_NOTES.md](DISCOVERY_NOTES.md):

- production credentials, keys and real hosts;
- browser profiles, cookies and sessions;
- customer, buyer and salesperson data;
- the project's early historical records and internal planning documents;
- the companion repositories.

The repository has its own fresh Git history. Its first commit is a snapshot of the source repository, taken on
2026-12-15.
