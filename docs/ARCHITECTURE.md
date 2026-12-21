# Architecture (L1)

How the parts of Meta Lister fit together. Each part has its own page in `docs/subsystems/`. What is deployed right
now, at which commit, is in `docs/ops/DEPLOYMENT.md`; other repos and services are in `docs/DEPENDENCIES.md`.

## The picture

```mermaid
flowchart LR
  subgraph Dev["Dev PC (owner)"]
    REL["npm run release<br/>worker tarball + cloud bundle"]
  end
  subgraph GB["cloudhost (Docker)"]
    CLOUD["meta-lister-cloud<br/>src/cloud + PGlite"]
    TM["meta-lister-testmarket<br/>src/testmarket"]
  end
  subgraph BOX["Box at a dealership (G10 mini PC, KVM)"]
    subgraph VM["One Ubuntu VM per dealership"]
      W["worker<br/>src/worker + SQLite journal"]
      P["Chromium profile per salesperson<br/>+ pinned extension build"]
      INV["inventory agent<br/>src/inventory-agent"]
    end
  end
  STAFF["Staff browser"] -->|"/admin (Tailscale Funnel, Netlify forward)"| CLOUD
  W -->|"HTTPS, outbound only, versioned envelope"| CLOUD
  INV -->|"HTTPS, outbound only"| CLOUD
  W --> P --> FB["facebook.com"]
  INV --> SITE["Dealer website"]
  CLOUD --> GHL["GoHighLevel"]
  CLOUD --> AI["OpenAI / Anthropic"]
  REL -.->|"scp / ssh, owner-approved"| CLOUD
  REL -.->|"scp, install-worker.sh"| W
```

## Cloud

`src/cloud/` (`docs/subsystems/cloud.md`). One Node process: the device API (`/v1/device/*`), the staff JSON API
(`/v1/admin/*`), the server-rendered dashboard (`/admin/*`), the public pages `/remote-sign-in/` and `/sold/`, and the
background loops (inventory sync, listing planner, inbox schedules, alerts, GHL runner, database maintenance). It owns
all central state: tenants, dealerships, boxes, accounts, vehicles, listings, leads, messages and the job ledger.

On the pilot it runs as the Docker container `meta-lister-cloud` on cloudhost, the owner's always-on Linux machine
(D20). The image is built on cloudhost from the source at a given commit; there is no registry. The database is
PGlite (embedded Postgres) in the container's data folder; real PostgreSQL is used when `DATABASE_URL` is set and is
tested in CI. Staff outside the tailnet reach the dashboard through a second, public listener behind Tailscale
Funnel (D45, `docs/ops/PUBLIC_DASHBOARD.md`). Backups run on cloudhost every 6 hours (D21).

## Box and worker

A box is a GMKtec G10 mini PC (D17) at the dealership: an Ubuntu host with KVM/libvirt running one Ubuntu 24.04 VM
per dealership (D04). In the VM, systemd runs the worker (`ops/vm/meta-lister-worker.service`), the inventory agent and
the profile-anchor socket. The box is on the private tailnet for maintenance (D39); the worker and the inventory agent
only ever connect out to the cloud.

The worker (`docs/subsystems/worker.md`) keeps one persistent Chromium profile per salesperson account, created only
through the remote sign-in the salesperson completes themselves (D06). In headed mode each account gets its own Xvfb
display (`src/infrastructure/runtime/`, `docs/subsystems/infrastructure.md`). One job runs per account at a time.
Staff can watch an account's screen and take control from the dashboard (D44, D68).

## Command envelope and job lifecycle

The contract is `src/shared/protocol.ts` (`docs/subsystems/shared.md`): header `x-meta-lister-protocol: 1`,
`ENVELOPE_VERSION = 1`. Job kinds: CREATE_LISTING, UPDATE_LISTING, RETIRE_LISTING, SYNC_INBOX, SEND_REPLY,
VERIFY_OPERATION, SAVE_LISTING, JOIN_GROUP.

1. The cloud records a business operation once (`operation_key`) and queues a job for it (QUEUED).
2. The worker claims it (CLAIMED) and receives an envelope with an Ed25519-signed lease; it checks the signature
   against the cloud key pinned at pairing.
3. The worker writes PREPARED to its journal, checks the session, runs a read-only precheck, then asks to begin the
   send. Only after the cloud acknowledges (SENDING) does it write MAYBE_SENT and act.
4. A separate read-only check gives VERIFIED or FAILED. If the worker cannot tell, the outcome is UNKNOWN: the job is
   never handed out again and only a read-only VERIFY_OPERATION settles it. Only attempts that provably sent nothing
   are retried.

## SQLite attempt journal

`src/worker/journal.ts`, on `node:sqlite` with synchronous writes. States PREPARED, MAYBE_SENT, FINAL. After a
restart, PREPARED becomes FAILED_NOT_SENT and MAYBE_SENT becomes UNKNOWN; nothing is replayed. Outcomes are reported
until the cloud acknowledges them.

## Inventory agent

`src/inventory-agent/` (`docs/subsystems/inventory.md`). A separate unit in the box VM with its own key. It loads
dealer website pages in a headed Chromium on request and returns the raw response; the cloud's pipeline
(`src/cloud/inventory/`) obeys robots.txt and does extraction, normalization and sync (D24, D53). Planned vehicles flow
into the listing planner (`src/cloud/services/listing-planner/`).

## Extension builds

The worker drives the Dreidas Market Lister extension inside the salesperson's browser (`docs/subsystems/extension.md`).
Two builds are pinned from `DREIDAS/dreidas-market-lister` in `ops/release/release-blocks.ts` and vendored byte-exact
in `test/fixtures/extensions/`: the bridge build 1.4.3 (D34) and the Store build 1.3.0, driven through its own side
panel by the Store UI operator (D35). A release carries one of them; the worker checks its tree hash, id and version
before launch. The cloud job ledger is the only scheduler.

## Testmarket

`src/testmarket/` (`docs/subsystems/testmarket.md`): a marketplace we own, used by the end-to-end tests and the staging
drill. A testmarket container also runs on cloudhost. Since D47 the pilot posts on live Facebook; testmarket is the
test harness. The Facebook adapters are tested against fake-Facebook pages in `test/fixtures/facebook-fake/`.

## Netlify front

A temporary public address for the dashboard (owner, 2026-12-02): the Netlify site `example-netlify-site` forwards `/admin`
to the cloud's Funnel listener. It does not carry WebSockets, so live view and sign-in links still use the Funnel
address. Its source is `ops/netlify-front/` (see its README).
Deploys are by hand with the Netlify CLI from the owner's PC.

## GHL and AI replies

- **Inbox and replies** (`src/cloud/services/inbox.ts`, `reply-drafts.ts`): the worker reads the inbox through the
  Messenger pop-up (D70) when the cloud asks, prompted by a schedule or by the worker's unread-count watch (D69). Each
  account has a reply mode: Off, Review each reply (a person presses Send on the dashboard) or Automatic (D53, D64).
- **Assistant** (`src/cloud/assistant/`): one global configuration with per-dealership fields (D52), versioned and
  activated through the admin API with a named approver (D38; `src/cloud/assistant/config/`). It calls OpenAI or
  Anthropic over plain `fetch`; the model id comes from the active configuration (D55 chose `gpt-6-luna`). It aims for
  a booked visit at a set time (D65). Keys are read from files.
- **Operator fallback and photo check**: a vision model helps the Store UI operator when a scripted step cannot find
  its control (D60), and checks a vehicle's first two photos for duplicates (D67).
- **GHL** (`src/cloud/ghl/`): GoHighLevel CRM sync over private integration tokens: contacts, opportunities and
  bookings through a ledger with one sender. Real buyers go into GHL only for the Pilot Dealer pilot location (D66).

## Dashboard

`src/cloud/dashboard/`: one server-rendered page per file (overview, setup, dealerships, devices, accounts, browsers,
vehicles, listings, plans, jobs, leads, replies, sources, inventory, pilot, policies, alerts, health, exceptions,
staff, GHL, sold). Roles: `platform_admin`, `tenant_admin`, `operator`. Sign-in limits and optional TOTP (D45), CSRF on
every POST. Everything an operator does belongs here (D47, D53).

## Release flow

1. On the dev PC, from a clean commit: `npm run release` (with `--headed --extension ...` for a box) builds the worker
   tarball and the cloud bundle in `.tmp/release/`, each with a `RELEASE.json` and a `.sha256` file.
2. With the owner's approval: copy the cloud source to cloudhost and run `ops/pilot-linux/upgrade-cloud.sh`. It checks
   that the cloud is idle, takes a verified backup, builds the new image beside the old one and rolls back by itself if
   the new one fails.
3. With the owner's approval: copy the worker tarball to the box VM and run `ops/vm/install-worker.sh`. It switches the
   `current` link and rolls back to `previous` on failure.
4. Record what is live in `docs/ops/DEPLOYMENT.md`.

No host pulls from GitHub. Details: `docs/subsystems/ops.md`, `docs/ops/PILOT_RELEASE.md`, `docs/ops/PILOT_CLOUD.md`.
