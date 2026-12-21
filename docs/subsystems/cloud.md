# Subsystem: cloud

`src/cloud/`. Label: `subsystem:cloud`.

## Purpose

The central control plane. It holds tenants, dealerships, boxes, salesperson accounts, vehicles, listings, leads and
messages, and a job ledger the boxes pull work from. It serves the device API, the staff JSON API, the server-rendered
staff dashboard and the optional public pages (`/remote-sign-in/`, `/sold/`), and runs the background loops (inventory
sync, listing planner, inbox schedules, alerts, GHL, photo checks, database maintenance).

## Entry points and key files

| Path | Role |
|---|---|
| `src/cloud/main.ts` | Process entry. Validates every setting before the database opens (exit 2), takes the PGlite lock, migrates, loads the signing key, starts the server and loops. Its top comment lists the settings |
| `src/cloud/server.ts` | `startCloudServer()`: routes in order `/healthz`, device, device inventory, admin, alerts, remote sign-in, enrollment, dashboard; WebSocket upgrades; lease reaper |
| `src/cloud/public-listener.ts` | Optional second listener behind Tailscale Funnel; lets only `/admin/*`, `/remote-sign-in/*`, `/sold/*` through |
| `src/cloud/context.ts` | Config defaults (lease times, token lifetimes, pairing code 900 s) and roles: `platform_admin`, `tenant_admin`, `operator` |
| `src/cloud/api/device-api.ts` | `/v1/device/*`: pair, challenge and token, heartbeat, claim, begin-send, events, complete, inbox, inbox hint, operator assist, photos. Needs the `x-meta-lister-protocol` header |
| `src/cloud/api/admin-api.ts` | `/v1/admin/*` staff JSON API (bearer token); mounts the inventory, GHL, onboarding, assistant-fields and assistant-config APIs |
| `src/cloud/api/enrollment-ws.ts`, `src/cloud/api/live-view-ws.ts` | Remote sign-in relay; live view and take control (D44, D68) |
| `src/cloud/dashboard/` | One `*-page.ts` per page, server-rendered HTML; `routes.ts`, `kit.ts` (session check, CSRF on every POST), `layout.ts` |
| `src/cloud/services/jobs.ts`, `leases.ts`, `controls.ts` | Job ledger and reaper, signed execution leases, pause and resume |
| `src/cloud/services/listing-planner/` | Plans creates, updates, retirements; warm-up Phase 1 (`phase1.ts`, D49) |
| `src/cloud/services/inbox.ts`, `reply-drafts.ts` | Message ingest (deduplicated), reply modes Off / Review each reply / Automatic (D53), per-account timers (D64), inbox hints (D69) |
| `src/cloud/services/facebook-posting.ts`, `pilot-gate.ts`, `pilot-policy.ts` | Posting switch per account (D47), per-payload approvals, unattended policy, windows and ramp (D48) |
| `src/cloud/inventory/` | Safe fetcher, extractors, normalizer, sync engine and scheduler (D24) |
| `src/cloud/assistant/` | AI replies: versioned per-dealership config (D38, D52), Anthropic and OpenAI adapters over plain `fetch` (`runtime/adapters.ts`) |
| `src/cloud/ghl/` | GoHighLevel CRM sync: `client.ts` (only HTTP client), `ledger.ts`, `runner.ts` (only sender), `crypto.ts` (token encryption), `routes.ts` (salesperson routes, #362); `after-booking.ts` (the salesperson SMS, the late buyer confirmation and the needs-action list after a verified booking, issue #363) and `staff-contacts.ts` (Dreidas Staff contacts, the gateway's SMS checks) |
| `src/cloud/services/alerts.ts`, `health.ts` | Webhook alerts from a read-only health rollup |
| `src/cloud/services/inbox-health.ts` | #502: account-level messaging health, read from the jobs ledger on each health read. `INBOX_READS_FAILING` (critical): the last `inboxFailedReadsInARow` (3) finished inbox reads all FAILED or UNKNOWN; clears on the next VERIFIED read. `INBOX_NOT_READ` (critical): no VERIFIED read for over `inboxReadMaxAgeSeconds` (45 min), only for an account the review inbox schedule reads (READY, replies REVIEW or AUTO, testmarket or Facebook posting on, not paused) whose box is online and signed in; a read asked for in the last 15 min holds it back. Thresholds in `health.ts` `DEFAULT_HEALTH_THRESHOLDS` (no env overrides, like the rest of that file). Shown on System health, Overview (one card per account), Problems ("Inboxes not being read"), Alerts (one per account, linked to `/admin/browsers/<account>`) and the 24-hour count on Accounts. Words: `inboxReadProblemWords` in `dashboard/words.ts`. Test: `test/cloud.inbox-health.test.ts` |
| `src/cloud/services/readiness.ts`, `loop-passes.ts` | The cloud's own readiness report (#453), platform admin only: `GET /v1/admin/readiness` and the "Cloud readiness" section of `/admin/health` (`dashboard/health-page.ts`). Database round trip, last poll per active box, oldest QUEUED and CLAIMED job per kind, the listing planner's and inventory scheduler's last pass (`loop-passes.ts`, in memory: the server watches the loops it starts, each loop calls `began`/`ended` around a pass), and the last backup from `CLOUD_BACKUP_STATUS_FILE` |
| `src/cloud/services/reply-training.ts`, `training-redaction.ts`, `reply-latency.ts`, `api/reply-training-api.ts` | #471, platform admin only: the redacted reply training export (`GET /v1/admin/reply-training/export`, JSONL; the Training data form on `/admin/health`) and the reply latency figures per account and day (`GET /v1/admin/reply-latencies`; Reply wait times on `/admin/health`; one line on the Replies page). Retention: `META_LISTER_TRAINING_RETENTION_DAYS`, off by default |
| `src/cloud/assistant/runtime/scenarios.ts`, `scripts/ai-reply-bench.ts`, `scripts/reply-bench/scenarios.v1.json` | #538, the reply bench: tests any assistant instructions, a DRAFT included, without a real buyer. The scenario pack (`meta-lister.reply-scenarios.v1`) holds written buyer conversations on one made-up car, each with its source (a decision, an issue or BUILT_IN), the situation (available or sold, two free times or none), the pass rules and one example reply that passes and one that fails. `runScenarios` makes one model call per scenario through `runReplays` (the production prompt, provider and `checkDraft`), adds `OFFERS_TIMES` (D93, D95) and refuses before the first call when the run needs more than `maxCalls`. No database, calendar, booking or send. The script: `--list`, `--write-sheet` (writes `docs/ai-training/REPLY_SCENARIOS.md`, the review sheet; a test keeps it equal to the pack) or a real run with `--key-file` (outside every git checkout), `--api`, `--model`, `--config`, `--price <model>=<input>/<output>` (dollars per million tokens) and the required caps `--max-calls` and `--max-usd`; `--plan` prints the call count and the worst-case cost and calls no model (`planScenarioRun`). A real run is a paid model run: a cost figure, a cap and the owner's yes first. The cloud's daily spending cap (#489) does not see the bench: every call goes through the run's budget instead (next row). The pass rules are sales behaviour and stay PROPOSED until Trainer D signs them off (D38). Tests: `test/cloud.reply-bench.test.ts`, on a fake model |
| `src/cloud/assistant/runtime/buyers.ts`, `run-budget.ts`, `scripts/ai-reply-bench-buyers.ts`, `scripts/reply-bench/buyers.v1.json`, `scripts/reply-bench/cli.ts` | #539, simulated buyers: a model plays a buyer persona over several turns against any assistant instructions, a DRAFT included. The pack (`meta-lister.reply-buyers.v1`) holds the personas (each with a written first message, a goal, a behaviour and a stop condition; written from the kinds of message leads send, never a real buyer's text) and the judge's rubric (each rule from a decision). `runBuyers` alternates the assistant (through `runReplays`: the production prompt, provider and `checkDraft`) and the buyer model on the made-up car until a time is agreed (the runtime's own `agreesTo` test), the assistant hands off, the buyer leaves or the turn limit. A buyer who named an offered time that was not counted as agreed and then left is `TIME_NAMED_NOT_AGREED`, apart from `DROPPED_OFF` (#548): the report says whether the reply carried no `bookSlotStart` or `agreesTo` said no, and lists it under the conversations to read first. It does not prove that the live turn would not hold the time, because that turn also leaves out an unrelated question and can take a time the model did not mark. Every reply gets the draft checks plus `TIMES_OFFERED_AGAIN`: visit times are listed once, again only when the buyer says they want to come, never after "not now" (D93, D95; the buyer model labels its own message). An optional judge model grades each conversation against the rubric: a model's opinion, labelled so, which never changes a pass and only orders "the conversations to read first". The judge gets the assistant's own instructions and facts, cut out of the assistant's prompt, and the result of the draft checks (#548). `run-budget.ts` is the hard cap of a bench run: every call is refused once the call cap is reached or its worst case (prompt bytes, the answer's token cap, the price given) would pass the dollar cap; reported usage is counted after, the worst case when none is reported; a model without a price is refused; the run then stops for good. `planBuyerRun` gives the most calls and the worst-case cost before any call (`--plan`, no key needed). The output is labelled SIMULATED BUYERS, MADE-UP DATA and is never evidence of a live reply. The personas and the rubric stay PROPOSED until Trainer D signs them off (D38); the review sheet is `docs/ai-training/REPLY_BUYERS.md` (`--write-sheet`; a test keeps it equal to the pack). Tests: `test/cloud.reply-bench-buyers.test.ts`, on a fake model |
| `src/cloud/services/operator-assist.ts`, `photo-duplicates.ts` | Vision-model fallback for the box operator (D60); duplicate-photo check (D67) |
| `src/cloud/db/db.ts`, `migrate.ts`, `maintenance.ts` | Postgres pool or file PGlite; the migration list; hourly VACUUM on PGlite |
| `src/cloud/migrations/` | One `NNNN_name.ts` per migration |

## Tests

```bash
npx vitest run test/cloud.            # the 138 cloud files, on in-memory PGlite
npm run test:pg                       # the same files on real Postgres (TEST_DATABASE_URL)
npx vitest run test/cloud.reply-review test/cloud.jobs
```

Helper: `test/helpers/cloud.ts` (`openTestDb()`). Also `test/ghl.*`, `test/pilot.cloud-*`, and the full-stack
`test/e2e.*`. `test/cloud.pg-concurrency.test.ts` runs only on real Postgres; `test/cloud.upgrade-compat.test.ts`
upgrades from release 6f6b6ea.

## Invariants and safety rules

- Every business row carries `tenant_id` and `dealership_id` (migration 0001). Authorization lives in the service
  layer (`assertTenantAccess` in `services/util.ts`); there is no row-level security.
- A business operation (`operation_key`) happens at most once; a job is only a transport ticket. An external effect
  needs an acknowledged begin-send. A silent SENDING job becomes UNKNOWN, is never handed out again, and is settled only
  by what the box read. Only attempts that sent nothing, or that the looks did not find, are retried, under a limit.
- Every UNKNOWN gets a yes or a no (D94). `services/unknown-settle.ts` is the rule (`decideUnknown`, pure) and the write;
  `services/unknown-watch.ts` sweeps every minute, asks for the spaced read-only looks (VERIFY_OPERATION) and opens a card
  when the box cannot find out. The dashboard calls the state "Checking". Tests: `test/cloud.unknown-settle.test.ts`,
  `test/cloud.unknown-watch.test.ts`.
- An UNKNOWN job or IN_DOUBT operation never holds its account (D88, #369). Only its own item waits: the planner holds
  that listing as `WAITING_RECONCILIATION` (`blockerOf`), and `claimJob` hands out nothing for a `target_key` that has
  an UNKNOWN job (a reply's chat, #344). The planner no longer gives `ACCOUNT_IN_DOUBT`; the code stays in
  `ACCOUNT_PROBLEMS` only so stored `hold_reasons` and `listing-words.ts` still read it.
- The planner never claims jobs and never touches CLAIMED, SENDING or UNKNOWN jobs.
- The color hold (`eligibility.ts` `WEBSITE_COLORS_SQL`) judges the two color names of the car's newest inventory record
  for every kind of source (`COLOR_NOT_KNOWN`, #417, #457). A missing color holds (`COLOR_MISSING`) for `website_json`
  only: the `website_structured` reader records a missing inside color with evidence on every car of a site that gives
  none. The cloud's name is not always the Store's: for a DealerInspire site the Store reads its own search record
  (`styles.interior_color`), the cloud the car page's schema.org `vehicleInteriorColor` (#457).
- Only `platform_admin` switches Facebook posting; every change is audited.
- In Review mode nothing reaches a buyer until a person presses Send. Draft text is never logged.
- Every reply needs a person's approval (#458). Owner decision 2026-12-12: OFF blocks every automatic reply; automatic
  replies only in AUTO. The unattended admission refuses a SEND_REPLY unless the account is in AUTO
  (`unattendedChecks`, `PILOT_KIND_NOT_ALLOWED`, mode read `FOR SHARE`), and `claimJob` holds an unattended SEND_REPLY
  whose account is not in AUTO (`unattendedHeldSql`). That hold also covers a SEND_REPLY with no pilot approval of its
  own whose operation had a job let through unattended: the fresh job `resolveReconciliation` queues when a check finds
  an UNKNOWN automatic reply definitely absent has no `pilot_usage` row. Approved sends (Replies page, sold follow-ups,
  staff by hand) use a staff pilot approval, not that admission, so the unattended policy's SEND_REPLY is not needed for
  them. Leaving AUTO cancels the account's QUEUED replies no person approved in the same transaction
  (`REPLY_MODE_CHANGED`, audit `REPLY_CANCELLED_BY_MODE_CHANGE`, both in plain words on the job pages); claimed, sending
  and UNKNOWN ones are left to the box and the reconcile. Send of the draft for a message whose automatic reply was
  stopped reopens that CANCELLED operation with the approved text. Health `PILOT_JOBS_HELD` names a reply held outside
  AUTO by its mode (approval or off), not the unattended setting. Only a
  conversation tied to one of our listings (`leads.listing_id`, #441) is drafted, shown, counted or sent from the Replies
  page: an unlinked lead gets no draft, no model call and no card, Send and Draft again answer 409 `LEAD_NOT_LINKED`,
  and an older waiting draft is marked STALE `LEAD_NOT_LINKED` (never deleted) at cloud start and on the next read
  (`retireUnlinkedReplyDrafts`). A Facebook salesperson added on the dashboard or through `POST /v1/admin/accounts`
  starts in REVIEW (`newAccountReplyMode`); testmarket stays OFF; no migration changes an existing account. The page
  says "Approved" after Send and "Sent" only when the box confirmed it (`replyProgress`). Tests:
  `test/cloud.reply-approval-gate.test.ts`.
- Reply training export (#471, owner decision 2026-12-12): one tenant per export (optionally one dealership), the platform
  admin only, refused without a tenant (400 `TENANT_REQUIRED`); every join repeats the tenant. Only decided drafts (SENT,
  SKIPPED, STALE) of conversations tied to one of our listings. Every text goes through `redactTrainingText` (names,
  phones, emails, links, long digit runs, street addresses; the vehicle stays); thread and message ids are hashed with a
  salt made per export. Built in memory and sent; never written to disk. Each export writes `REPLY_TRAINING_EXPORTED`
  (who, tenant, dealership, row count; never text). Retention is off until the owner picks a period; with one, a daily
  sweep drops decided drafts' `text` (rows stay) and the export reads nothing older. Latency figures come from existing
  timestamps only: detection to draft is near zero today because the draft row is written in the ingest transaction (the
  model call's end is not stored). Tests: `test/cloud.training-redaction.test.ts`, `test/cloud.reply-training.test.ts`,
  `test/cloud.reply-latency.test.ts`.
- GHL: the HTTP call never runs inside a database transaction; UNKNOWN is never re-sent; payloads hold no buyer phone
  or email; tokens are never logged.
- GHL salesperson routing (#362): `ghl_salesperson_routes` (migration 0048, one row per link and account; it replaced
  `details.calendars_by_account`) names each account's salesperson, GHL calendar, GHL user, appointment length and
  booking-text phone with consent. Read it with `salespersonRouteFor(db, { linkId, accountId })` (enabled routes only).
  A real-buyer (pilot) lead books only on its account's enabled route with a GHL user: otherwise `NOT_CONFIGURED`
  (`NO_SALESPERSON_ROUTE` or `ROUTE_HAS_NO_GHL_USER`) and one `GHL_CONFIG_MISSING` item per account, never the link
  calendar. Testmarket and synthetic leads keep the link calendar (a testmarket lead uses a route when one exists). E-22
  sends `assignedUserId`; a read-back with another user is DIVERGED. `verifyLink` checks each enabled route (calendar
  exists and is active, user in the location via E-28 and on the calendar, calendar timezone) and opens
  `GHL_ROUTE_INVALID` per account. Real-buyer contacts get the tags `Dreidas Marketplace` and
  `Marketplace - <salesperson>` (never `ml-testmarket`), `source` and names on create only, one attribution note per
  lead, and appointments titled `Test drive: <vehicle> · <salesperson> · ML-xxxxxx`; every value comes from system
  rows. Routes are set on the dealership's GHL page (Salespeople and calendars) or `/v1/admin/ghl/links/:linkId/salesperson-routes`.
- GHL conversations are walled except E-26 (`POST /conversations/messages`, type SMS) and E-27 (`GET
  /conversations/messages/{id}`), used only by `SALESPERSON_NOTIFY` (issue #363): one text per appointment (key
  `notify:<appointment_id>`), only to a recorded Dreidas Staff contact, never to a lead's contact, only through a
  sandbox TESTMARKET link. The text and the phones are never stored. A failed text is a critical `GHL_NOTIFY_FAILED`
  and never changes the appointment. Details: `docs/ops/GHL_PILOT.md` (section 1, "After a verified booking").
- Secrets are read from files (signing key, GHL key, model keys, webhook address, reply-provider token) and never
  logged. A settings error names the setting, never the value.
- Migrations are append-only: an applied id is never renumbered or edited.
- AI booking order (#361, D65): the reply offers two calendar times; when the buyer agrees to one and no phone is on
  file, nothing is booked or written to GHL and nothing is paused: the slot and the agreeing message are held on the lead
  (`leads.booking_hold_*`, migration 0047; `assistant/runtime/booking-hold.ts`) and the reply asks for the full name and
  cell number. The turn that brings the phone (with the buyer's own name, read by the model as `buyerName` and kept only
  when a buyer message holds it; else after one more ask the thread's Facebook display name) sends the contact with the
  name, drives the contact create within the turn (`requestContactSync` with `complete`, as `bookAppointment` drives its
  own operation), reads the held slot again, books it under `ai-book:<agreement message id>` and confirms that exact time.
  A phone given with the agreement books in that turn. The model often leaves `bookSlotStart` out, so the runtime also
  takes the agreed time from the buyer's message and the reply (#406; `docs/specs/AI_RUNTIME.md`). With a phone in, a
  reply that takes a time nothing booked pauses the chat. A held time no longer listed is dropped and two other times
  offered; an invalid phone is asked for once more, a second one pauses (`BOOKING_PHONE_INVALID`). A booking that fails
  or ends UNKNOWN pauses with `BOOKING_<code>`; nothing confirms it, and the hold stays. A held time missing from the
  free times because our own `ai-book:<agreement message id>` row fills it is not "gone": the ledger's replay answers
  (BOOKED and verified: the reply confirms that exact time and the hold clears; still UNKNOWN: the turn pauses again).
  A lead paused only for `BOOKING_NEEDS_CONTACT_INFO` (the old order) still takes a contact sync.
- A buyer who asks to be called (#408 item 12): the assistant's turn writes one `ASSISTANT_CALL_REQUESTED` audit event
  (`assistant/runtime/call-request.ts`, English and Spanish wordings, before the model call, in AUTO and REVIEW), and
  `listNeedsAction` lists it on the Leads page under "Needs action" with the car and whether a number is in the chat
  (never the number) until a person presses **Mark as called** (`ASSISTANT_CALL_REQUEST_DONE`). The chat is not paused.
  It is a dashboard item only: no webhook alert, email or text. No turn runs for replies OFF, a paused chat or a lead
  not tied to one of our listings, so a request there is not listed. Test: `test/cloud.ai-runtime-call-request.test.ts`.

## Book and send (REVIEW)

D98, #482. A REVIEW account books a visit only when a person approves both the time and the exact reply. Service:
`bookAndSendDraft` in `services/reply-drafts.ts`; tests: `test/cloud.reply-booking-review.test.ts`.

- **The switch.** `accounts.review_booking` (migration 0055), **off by default**, per account. An admin sets it on the
  Accounts page (shown only for a REVIEW account; `POST /admin/accounts/:accountId/review-booking`, `setReviewBooking`),
  audited `ACCOUNT_REVIEW_BOOKING_SET`. Off, REVIEW is as before: no calendar read, and a draft that names a time is
  refused `BOOKING_NOT_IN_REVIEW`.
- **The proposal.** On, the draft turn (`conversation.ts`, `reviewBooking`) reads the calendar and may offer real free
  times. When the buyer agrees to one and a phone is known (on file, or written by the buyer in the thread), the draft
  becomes a proposal: `reply_drafts.proposal_*` (slot, calendar, agreeing message, phone message, buyer name). Its text
  must name the slot's weekday, date and time (`PROPOSAL_TIME_NOT_NAMED` otherwise). No phone yet: an ordinary reply
  that says the time back and asks only for the name or cell number still missing (prompt rules 5 and 8). Nothing is
  held, captured or written to GHL while drafting.
- **States.** A proposal waits as PENDING, then BOOKING (approved, booking under way), BOOKED (verified on the calendar,
  reply not queued yet), SENT. BOOKING_FAILED keeps a reason: final ones (`nothingBooked`, for example
  `BOOKING_SLOT_TAKEN`, `BOOKING_NO_CONTACT`) let a person write the reply, skip it or draft again; unresolved ones
  (`RESUMABLE_BOOKING_FAILURES`: `BOOKING_BOOKING_UNKNOWN`, `BOOKING_IN_PROGRESS`, `BOOKING_NOT_VERIFIED`) take only
  Book and send, which resumes under the same request id. A newer buyer message, leaving REVIEW or the switch turned
  off makes a waiting or finally failed proposal STALE; BOOKING, BOOKED and an unresolved failure never go STALE (an
  appointment may stand under the draft id).
- **The order of one press.** (1) Admin only; the gates (REVIEW, switch on, lead tied to one of our listings #441,
  Facebook posting open, no work pause); the person's text must name the whole slot and no other time
  (`BOOKING_TEXT_<check>`, `bookingTextFailure`); a newer message makes it STALE. All before any GHL write. (2) The slot
  is read again (taken: `BOOKING_SLOT_TAKEN`, nothing written). (3) The approval is recorded (text, sha256, who,
  edited) and the draft is BOOKING (`REPLY_BOOKING_APPROVED`). (4) The buyer's GHL contact is reused or created: the
  first CRM write. (5) `bookAppointment` with `approvedBy: 'operator'`, request id = draft id (a second press replays it,
  never books twice). (6) The appointment is read again by its id; calendar, start and contact must match
  (`BOOKING_NOT_VERIFIED` otherwise). (7) BOOKED (`REPLY_BOOKING_VERIFIED`); the ledger's `afterVerifiedBooking` writes
  the CRM note and stage and texts the salesperson. (8) The approved text goes through the ordinary Send gate
  (`sendDraftInTx`): SENT. Any failure before BOOKED is BOOKING_FAILED and sends nothing. A BOOKED draft whose send did
  not happen is sent by the next press without booking again; an UNKNOWN send is reconciled like any reply.
- **What the person sees** (Replies page, `bookingCard`): "Book <slot> for <name> and send this reply" with the
  editable reply, **Book and send** and **Skip**; then "Booking <slot> for <name>" (Check again), "Booked <slot> for
  <name>: send the reply" (Send the reply), "Checking the booking of <slot> for <name>" (Check again), or "Not booked:
  <slot> for <name>" with the reason in plain words, a hand-written Send, Skip and, when no booking was tried, Draft
  again. A plain Send of a proposal is refused (`BOOK_AND_SEND_ONLY`). Health `REPLY_BOOKING` ("Book and send needs a
  look"): a final failure within the failure window (24 hours) is a warning; BOOKING, BOOKED or an unresolved failure
  older than 10 minutes is critical.

## Related decisions

D02, D11, D12, D24, D31, D33, D38, D40, D43–D49, D51–D53, D56, D57, D60–D62, D64, D66, D67, D69, D98 (grep
`src/cloud` for each).

## Known gotchas

- Migrations are listed by hand in `src/cloud/db/migrate.ts`; numbers have gaps (highest 0051, #374's used-cars-only posting rules). Two branches adding
  the next number collide: check `origin/main` before you pick one.
- PGlite allows one process per data folder (`cloud.pid`, exit 4); `maintenance.lock` stops or blocks the cloud
  (exit 3). On PGlite every query runs on the cloud's event loop, so a slow query freezes everything
  (`event-loop-watchdog.ts` logs stalls over 5 s).
- PGlite and Postgres differ (`count(*)` as text, `Buffer` vs `Uint8Array`, a real pool): see `docs/ops/CI.md`.
  Inside `cloud.db.tx(...)` always use the `tx` handle.
- Remote sign-in links, live views and box-fetch requests live in memory: one cloud process per database.
- The sign-in relay remembers the worker's last screen message (#493). While it is hidden, the relay passes no picture
  and tells each new viewer, and both viewer pages show `SIGNED_IN_SCREEN` in place of the picture. It never changes
  the sign-in's state: only the check's LOGGED_IN completes it.
- Model settings are read lazily on the first inbox ingest, not at start; a bad value falls back to the template reply.
- Daily AI spending cap (#489, `assistant/runtime/spend.ts`, migration 0056). `META_LISTER_MODEL_DAILY_CAP_USD` (USD per
  UTC day, whole cloud) and `META_LISTER_MODEL_PRICES` (`model=input/output` USD per million tokens), parsed in
  `main.ts` (a bad value stops the start). Unset cap: nothing counted, behaviour as before. Every model request passes
  `meterModelCall`: reply drafts through `meteredAdapter` (`conversationRuntimeFor` wraps every runtime while a cap is
  set), `operator-assist.ts` and `photo-duplicates.ts`; `test/cloud.ai-spend.test.ts` fails if another file calls a
  model API. Before a call its worst case (input as UTF-8 bytes plus 50,000 tokens a picture; the output cap with
  OpenAI's reasoning headroom) is reserved by one conditional UPDATE of the day's `model_spend_days` row; past the cap
  the call is refused with no request (`AI_DAILY_LIMIT`; a model without a price: `AI_PRICE_MISSING`). After it,
  `model_calls` settles to the reported usage, keeps the worst case when the usage is unknown, or releases it when
  nothing was sent. Every attempt (a retry, Draft again, the box asking again) reserves on its own. The spend is in the
  database, so a restart neither resets nor loses it. Replies show "The AI is paused for today..." on the Replies page
  (`reasonWords`); an automatic reply pauses the conversation as for any model failure; operator assist answers 429; the
  photo check waits for the next UTC day. `/admin/health` shows one line, platform admin only (`aiSpendHealth`).
- The readiness report (#453) never throws for the platform admin: each check has its own 3 s limit and catch, and a
  failed check is `degraded` with a plain summary and no error text. `off` (a loop this cloud does not run, no backup
  status file) is not a problem. Loop passes are in memory, so every start begins with "no pass yet"; the inventory
  scheduler is watched only with a periodic interval. Test: `test/cloud.readiness.test.ts`; the page:
  `test/cloud.dashboard-health.test.ts`.
- `docs/ops/CLOUD_SETTINGS.md` misses some settings (operator assist, model runtime, photo check, real-customer
  writes); `.env.example` lists every name.
- Several comments still say "testmarket only" from before D47.
- #458 gates the Facebook (pilot) automatic replies. A testmarket account still gets the inbox's template or model
  reply in OFF when its `auto_reply` is on: that path in `services/inbox.ts` passes no unattended policy.
