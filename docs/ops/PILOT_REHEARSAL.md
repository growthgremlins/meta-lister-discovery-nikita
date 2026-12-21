# Pilot rehearsal (TESTMARKET, SIMULATED GHL)

**Labels.** Everything this rehearsal proves is **TESTMARKET** (our own test marketplace, `src/testmarket/`) and
**SIMULATED GHL** (an in-process fake GHL on loopback, `test/tools/fake-ghl.ts`, with sandbox links in write mode
TESTMARKET). It is a **REHEARSAL** on the development machine. It is **not** a G10 run, **not** live Facebook
Marketplace publishing, **not** a live Marketplace inbox and **not** live GHL. Those stay closed until O01/O02 and the
owner's live GHL approval.

## What it is

One continuous run of the pilot flow, start to finish, against the **compiled** programs:

- `npm run build`, then `dist/cloud/main.js`, `dist/worker/main.js` (one per box, each with its own persistent profile
  and journal) and `dist/testmarket/main.js`, each a separate process with a clean environment.
- The pilot settings are switched on through the cloud's environment exactly as an operator sets them:
  `META_LISTER_INVENTORY_SYNC=1` (every 15 s), `META_LISTER_LISTING_PLANNER=1` (every 2 s),
  `META_LISTER_INBOX_SYNC_MINUTES=1`, `META_LISTER_GHL_ENABLED=1` with `META_LISTER_GHL_KEY_FILE` and
  `META_LISTER_GHL_SIMULATOR_URL` pointing at the fake GHL.
- Testmarket sits behind the fault proxy (`test/helpers/fault-proxy.ts`); the dealer website is the fixture
  `test/fixtures/dealer-sites/ridgeline-motors`, served on loopback under the reserved name `www.ridgeline-motors.test`.
- Every operator action goes through the admin HTTP API, the dashboard (session cookie and the page's CSRF token) or the
  admin CLI (`ops/tools/meta-lister-admin.mjs`). The database is opened only after a clean stop, read only, for the
  evidence.

**The one piece that is not dist.** `test/tools/pilot-rehearsal-cloud-entry.mjs` starts `dist/cloud/main.js` with a
module hook that swaps the inventory fetcher for `test/tools/pilot-rehearsal-fetch-wrapper.mjs`: the real compiled
fetcher plus a resolver for the `*.test` name of the fixture website (127.0.0.1) and the loopback permission the
fetcher only grants to tests. The cloud has no setting for a fixture DNS name, on purpose. The summary says so too.

## How to run it

```sh
npx vitest run test/e2e.pilot-rehearsal.test.ts
```

It builds `dist/` first and then runs the whole flow. On a development PC the file takes about 7 minutes: vitest
reported Durations of 424 to 432 s for the complete runs on 2026-11-14 up to cabd0af, the build (5 to 6 s) included; a
run that fails early is shorter. The waits that set the pace are real schedules, not shortcuts: the scheduled
inventory read, the one-minute inbox schedule, the GHL reconcile time after a lost acknowledgement (about 30 s) and
the 70 s watch after the box is revoked. It needs Chromium from Playwright (`npx playwright install chromium`) and
about 1.5 GB free memory. It is part of `npm run test:e2e`. Its time inside CI's 20-minute e2e step on ubuntu-24.04
has **not been measured**: GitHub Actions is stopped by billing, so no CI run of it exists yet.

Nothing in it talks to the real GHL, Facebook, the pilot cloud, the G10 or cloudhost. Every person, contact and
dealership is synthetic; the passwords and tokens are random per run.

## Evidence

Each run writes its evidence to `evidence/runs/<run>/` only. That folder is gitignored and never committed:

- `summary.md`: PASS, FAIL or NOT RUN for every gate with its real counts; the git sha and release-style id; Node,
  protocol and migration versions; the NOT RUN list (G10, cloudhost, LIVE GHL, live Marketplace, the pilot cloud).
- `events.jsonl`: every step with timestamps and ids.
- `db-evidence.json`: counts and ids only (no buyer names, message bodies, contacts or tokens), including the duplicate
  checks: business operation keys, LIVE listings per account and vehicle, leads per thread.
- `oracle-final.json`: testmarket's own final state of the listings.
- `fake-ghl.json`: the fake GHL's applied writes and its answered reads, each by endpoint and location; the number of
  appointment reads by id (E-23) and by time window (E-21); R04's lost acknowledgement with the reads that settled it
  (sequence number, endpoint, status); the injected faults; the appointments and opportunities it holds (ids only).
- `fault-proxy.json`.
- `secret-scan.json`: the scan of every text file in the run folder, the process logs included (the box identities,
  profiles, journals and photo caches are left out by design). It looks for the run's own secrets wherever they
  appear: every password, the testmarket control token, the GHL key and both GHL tokens, every staff session token
  (the admin API logins and the dashboard session cookies, the ones signed in after the cloud restart and tenant B's
  included), the pairing codes and the single-use viewer tickets of both remote sign-ins. It also looks for private
  keys, testmarket session cookies, bearer tokens and password fields. The screenshot browser's own dashboard sign-ins
  stay inside that browser (`test/helpers/dashboard.ts`) and are not on the list.
- The process logs (`cloud-*.log`, `testmarket.log`, `worker-*.log`). They stay in the run folder and are never
  committed, not even by a refresh (below).
- `shots/`: the dashboard's plans, listings, exceptions, accounts and GHL pages at 1280 and 390 px, and the System
  health page (`/admin/health`, obs-1) when the build has it. The run asks for `/admin/health` first: 200 adds
  `health-1280.jpg` and `health-390.jpg`, 404 means the build has no such page and the summary says so; any other
  answer fails the step. This branch's base has no health page, so the committed evidence has no health screenshot;
  session health is read from `diagnose` either way.

**A default run changes no tracked file.** The run reads `git status --porcelain` (tracked files only) and the SHA-256
of every tracked file that differs from HEAD, once before it starts and once after it has written everything. Any
difference fails the run (an error from the test file's last step, `afterAll`), and the summary lists what changed.
`00_COMMAND_CENTER/evidence/pilot-rehearsal-testmarket/` is not touched.

**Refreshing the committed evidence (operator only).** The committed folder
`00_COMMAND_CENTER/evidence/pilot-rehearsal-testmarket/` is replaced only when an operator asks for it explicitly:

```sh
META_LISTER_REHEARSAL_COMMIT_EVIDENCE=1 npx vitest run test/e2e.pilot-rehearsal.test.ts
```

- The setting must be exactly `1`; any other value (`true`, `yes`, `0`, empty) is a default run.
- The refresh happens only when every gate passes and the secret scan of the run folder finds nothing. The evidence
  files (`.md`, `.json`, `.jsonl` and the screenshots) are first copied to a temp folder and scanned again there; only
  a clean copy replaces the committed folder, otherwise it is left exactly as it was and the run fails.
- It never copies the process logs, the box identities, the profiles, the journals or the photo caches.
- With the setting on, the tracked-file check leaves out only that one folder; a change to any other tracked file
  still fails the run. A refresh that was asked for and did not happen fails the run too.
- Start the refresh from the repo root, with no shell, editor or other program open inside that folder. On Windows a
  folder that is some process's current folder, or holds a file a program has open, cannot be removed (`EBUSY`). If the
  replacement fails, the run fails and says so, and the tracked-file check then covers that folder too and lists every
  committed file the failed replacement changed or removed; restore them with
  `git checkout -- 00_COMMAND_CENTER/evidence/pilot-rehearsal-testmarket`, and delete any new file `git status` shows
  in that folder, before trying again.
- The copy is made before the run writes its last two records, so the committed `events.jsonl` ends just before them:
  `evidence.refreshed` and the final `tracked-files.check` are only in the run folder. `summary.md` is written before
  both (it shows the tracked-file check up to that point and says the check runs again), so no copy of it shows the
  final result. Commit the folder only when vitest reports the whole file passed (`Tests 10 passed (10)`); a failed
  final check fails the run after the folder was already replaced, so restore it then.
- The run does not commit anything. The operator reviews the folder and commits it by hand, with its explicit path.

## The gates

A gate runs only when the gates it needs have passed; otherwise it stays NOT RUN and the summary says why.

| Gate | Check | Proves | Does not prove |
|---|---|---|---|
| F01 | Tenant and dealership created (admin CLI) | `setup-dealership` creates both with the timezone; a tenant admin signs in; the APPROVE listing policy is saved through the dashboard form with its CSRF token. | Real dealership onboarding paperwork or authorization. |
| F02 | Website source added (admin API) | A `website_structured` source with its authorization note is stored for the dealership and listed only there. | That a real dealer site allows or tolerates being read. |
| F03 | "Test this website" preview: vehicles found, nothing imported | The dashboard's test button and the API probe find the fixture's car pages (SUPPORTED, `imports: NONE`) and the preview itself creates no vehicle and starts no run (checked in a window where the counts before and after are equal; the scheduler may already have imported the site, see F04, and the summary says so). | Coverage of other dealer website platforms. |
| F04 | First import of the fixture dealer site | The scheduler (no button) reads the site by itself: 4 vehicles created, the sold car not imported. | Real-world site sizes, throttling or blocking. |
| F05 | Listing policy APPROVE (dashboard, CSRF) and the first plan approved | The APPROVE policy saved through the dashboard form in F01 holds: the policy page still shows it, the planner proposes one CREATE plan per vehicle and no CREATE_LISTING job exists until a person approves one. A post without CSRF is refused (403); approving one plan produces exactly one CREATE_LISTING job, which the box completes (VERIFIED). | Live Marketplace publishing. |
| F06 | GHL link (CLI): create, mapping, token from a temp file, verify (SIMULATED GHL) | The CLI creates a sandbox link, maps pipeline, stages, calendar and lead field, stores the token from a file without printing it, write mode TESTMARKET is set by a platform admin, and verify answers SIMULATED OK. | That a real GHL location or token works. |
| F07 | Box paired with a one-time code (dist worker pair) | `worker pair` with a dashboard code gives the box its identity, the worker comes online (ACTIVE, seen) and the same code is refused a second time. | Pairing on the G10, its network or its installer. |
| F08 | Salesperson account added (admin CLI) | `add-account` adds a testmarket account on the box with auto-reply off. | Anything about a real Facebook account. |
| F09 | Remote sign-in through the dashboard screen viewer (testmarket fixture user) | The salesperson signs in by clicks and keys through the dashboard's viewer; the worker keeps the profile; no password or session token leaves the box. | Facebook's sign-in, its challenges or its acceptance of the profile. |
| F10 | Session health READY (account READY, session LOGGED_IN) | `diagnose` shows the account READY and its session LOGGED_IN (the summary notes if the operator `ready` step was needed). | Long-term session survival on a live platform. |
| F11 | Plans approved and published; the testmarket oracle confirms every listing | Approve-all on the dashboard sends the other 3 plans; every vehicle has exactly one ACTIVE testmarket listing and exactly one LIVE cloud listing with that external id. For each vehicle the listing's price and mileage equal the cloud vehicle's, and its photos are compared with the cloud vehicle's photos: every photo the dashboard's vehicle page (`/admin/vehicles/<id>`) shows is fetched through `/admin/photos/<id>` and hashed (SHA-256), and the testmarket listing (oracle `/__control/state`: the listing's photo ids and each photo's SHA-256) must have the same number of photos with the same hashes in the same order. | Live Marketplace publishing or its review; how a live platform resizes or re-encodes photos. |
| F12 | Synthetic buyer inquiry sent on testmarket | A synthetic buyer message arrives on one testmarket listing. | Real buyer traffic. |
| F13 | Scheduled inbox sync (no button) captures it as a lead with attribution | The cloud's one-minute inbox schedule asks the box by itself; the inquiry becomes one lead tied to the tenant, dealership, account, listing and vehicle. The test counts every inbox sync it asks for by hand (admin CLI `sync-inbox` or the admin API, accepted or refused) and requires 0 before the lead. After the clean stop the database confirms it: the account's SYNC_INBOX business operations created up to the lead, split by operation key, are at least 1 scheduled (`sync_inbox:auto:`) and 0 by hand. | A live Marketplace inbox. |
| F14 | Lead to GHL: contact, then opportunity in the mapped pipeline and stage | The lead sync looks the contact up, creates one contact and one opportunity in the mapped pipeline at New Lead (SIMULATED GHL). | Live GHL behaviour, limits or field validation. |
| F15 | Availability in the location timezone | Free slots come back in the dealership timezone (America/Chicago offsets). | Real calendar configuration. |
| F16 | Explicitly approved synthetic booking (admin API, approved by the operator) | A booking with an operator approval reference creates exactly one appointment. | Conversational booking by the buyer; any reply logic. |
| F17 | BOOKED only after the read-back; the booking status shows it | The appointment is read back from GHL before BOOKED; the booking status and GHL status pages show it and the opportunity moves to Appointment Booked. | Live GHL. |
| F18 | Website price change updates the listing | A price change on the website is read, one UPDATE_LISTING job runs and testmarket shows the new price. | Live Marketplace edit behaviour. |
| F19 | Vehicle removed from the website is retired | A car that leaves the website is marked gone after a complete run, one RETIRE_LISTING job runs and the listing is retired. | Live Marketplace removal. |
| R01 | Repeated delivery (inquiry, booking request) and a repeated listing request create no duplicates | The same GHL sync, the same booking request, the same inquiry in the same thread and a repeated operator request for the listing again: no new GHL write, one lead for the thread, no new CREATE job and no new testmarket listing. The listing part is a repeated operator request (`POST /v1/admin/listings` for the same account and vehicle answers `created: false`), not the same CREATE_LISTING envelope redelivered to the worker. | Every possible duplicate path; what the worker does when the same CREATE_LISTING envelope is delivered to it twice (not exercised here). |
| R02 | Cloud killed mid-flow and restarted: continues, nothing corrupted or repeated | The cloud is hard-killed while a CREATE_LISTING job is with the box and restarted on the same data; every listing operation ends with exactly one VERIFIED job. A job left UNKNOWN is settled only by a read (admin CLI `reconcile`): present means VERIFIED; absent means FAILED `NOT_PRESENT_AFTER_RECONCILE` and exactly one new try of the same business operation, never a blind resend. Testmarket has exactly one listing per vehicle. | Postgres crash recovery (the rehearsal runs on PGlite). |
| R03 | Restarted worker keeps its profile (still signed in) and its journal | The worker is stopped and started on the same folder; it is still signed in (no new sign-in) and every journal row survives. | A power cut or disk failure on the G10. |
| R04 | Lost GHL acknowledgement: UNKNOWN, settled by a read, one appointment | GHL applies an appointment and the connection drops before the answer; the cloud reports UNKNOWN and then BOOKED with that appointment's id. The fake GHL's request log must hold a read that settled it, after the lost acknowledgement and before the test's poll first saw BOOKED: an E-21 window read of the location (the calendar given or none) covering the appointment's time, or an E-23 read of the appointment's id, answered 200. No new E-22 create is sent and exactly one appointment exists. | Live GHL failure modes. |
| R05 | Second dealership in another tenant cannot see or change the first one | A second tenant with its own box, account and GHL link sees none of the first one's jobs, leads, listings or vehicles and every attempt on them is refused (403 or 404); nothing of the first changes. | A full security review. |
| R06 | Revoking the account and then the box stops further jobs | After the account is disabled, an inbox sync request is still queued but never handed to the online box (no job runs for a disabled account); revoking the box cancels that queued job (`DEVICE_REVOKED`), refuses every new request (409 `DEVICE_REVOKED`), shows the box REVOKED, and no new job appears for 70 s. | Physical removal or theft of a box. |

## When a gate fails

A failing gate is a finding, not something to work around in the rehearsal. The summary names the gate, the error and
the counts it reached; the logs and `events.jsonl` show the rest. Fix the component in its own task and run the
rehearsal again.

## Incident: a red `test:unit` at this branch's first integration (not the rehearsal)

The supervisor's first integration of this branch (cabd0af into `staging/program` a705a2d, 2026-11-14 12:14 UTC)
failed `npm run test:unit` on 1 of 2060 tests: `test/cloud.ghl-booking.test.ts`, "rebook after the slot and the
reconcile sweep > a 404 for a booked event GHL still lists among its calendar events is not a delete…", with
`GHL_UNAVAILABLE` ("GHL could not be asked right now") from `src/cloud/ghl/credentials.ts` while the test's setup
linked a GHL token.

- `test:unit` never runs the rehearsal (`--exclude "test/e2e.*"`). The one file of this branch it runs,
  `test/tools/pilot-rehearsal-evidence.test.ts`, starts no server and shares nothing with the GHL tests. This branch
  changes no source file and none of the GHL tests or their harness.
- The most likely cause, not proven: the GHL test harness (`test/tools/fake-ghl-crm.ts`) gives every call to the fake
  GHL 300 ms and no retry, and the token check makes five such calls, so one slow loopback answer under the full
  suite's load fails the setup.
- The file alone on cabd0af passed three times in a row: 87 of 87 tests each time (50.75 s, 61.91 s, 65.26 s).
- The GHL tasks own that test; the flake is tracked as `ghl-9-booking-test-flake`. Nothing in this rehearsal works
  around it.
