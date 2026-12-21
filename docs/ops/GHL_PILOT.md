# GHL pilot: what is built, and how the live synthetic run works

Task ghl-5, 2026-11-13. Owner decisions: D31 (build the integration, pilot location), D32 (the existing token is
approved as it is), D33 (synthetic test-only writes, with eight preconditions). Spec: `docs/specs/GHL_INTEGRATION_SPEC.md`.

Three labels, never mixed:
- **SIMULATED**: our code against the localhost fake GHL (`test/tools/fake-ghl*`). No real GHL host.
- **TESTMARKET**: a testmarket lead (never a real person) through the cloud into a sandbox link on the fake.
- **LIVE GHL**: the real GHL API (`services.leadconnectorhq.com`) on the pilot location.

## 1. Built and proven

| What | SIMULATED | TESTMARKET | LIVE GHL |
|---|---|---|---|
| Client: only `services.leadconnectorhq.com`, or loopback with an explicit simulator URL; rate limiter on GHL's headers | PASS (`test/ghl.client.test.ts`, `test/cloud.ghl-rate-limiter.test.ts`) | n/a | reads PASS on 2026-11-13 (operator session, before this tool) |
| Token stored encrypted (AES-256-GCM, key file), never logged or returned | PASS (`test/cloud.ghl-credentials.test.ts`, `test/ghl.log-redaction.test.ts`) | n/a | PENDING (Stage 1 with this tool) |
| Location, pipeline, stages, calendar and custom field mapping (`verifyLink`) | PASS (`test/cloud.ghl-verify.test.ts`) | PASS | PASS (Stage 1 read, 2026-11-13; see below) |
| Contact and opportunity sync, ledger, UNKNOWN by read only, no blind retries | PASS (`test/cloud.ghl-contacts.test.ts`, `-opportunities`, `-ledger`, `-lead-sync`) | PASS (`test/e2e.ghl-testmarket.test.ts`) | PASS (Stage 2: contact `contactExamplePilot1`, opportunity `oppExamplePilot00001` in New Lead, 3 writes) |
| Free slots, booking with read-back, a repeated request sends nothing, cancel by status | PASS (`test/cloud.ghl-booking.test.ts`) | PASS (`test/e2e.ghl-testmarket.test.ts`) | Stage 3: booked correctly but left UNKNOWN by the read-back defect fixed in ghl-8 (below); resolve by a read, then cleanup |
| Workflow list (E-25, `GET /workflows/`) | PASS against the fake | n/a | answered on 2026-11-13 (Stage 1 read): 0 workflows. Any error still means NOT_CHECKED |
| Opportunity search query names (E-15, v3 camelCase) | PASS (`test/ghl.client.test.ts`, `test/cloud.ghl-opportunities.test.ts`: the fake refuses snake_case with 422, as live GHL does) | n/a | camelCase 200, snake_case 422 on 2026-11-13 (task ghl-7) |
| Synthetic subject ("Dreidas TEST <run id>") and the live tool | PASS (`test/cloud.ghl-synthetic.test.ts`, `test/ghl.live-verify.test.ts`) | n/a | PENDING |
| After a verified booking (issue #363): one salesperson SMS, the late buyer confirmation, the needs-action list | PASS (`test/cloud.ghl-after-booking.test.ts`, `test/ghl.endpoints.test.ts`) | n/a | NOT RUN: no live SMS has been sent; E-26 and E-27 shapes are UNVERIFIED |

**Stage 1 LIVE read, 2026-11-13.** It found everything except E-15: the location, the pipeline and its four stages,
the calendar, the lead-reference field, 30-minute free slots in America/Chicago, 0 workflows through E-25, and
probes OK for E-04, E-05, E-06, E-14, E-19, E-20, E-21 and E-25. The E-15 probe answered 422: our search sent the
2021-07-28 snake_case names (`location_id`, `pipeline_id`, `contact_id`), which v3 refuses ("property location_id
should not exist"). Task ghl-7 fixed this in the opportunity create path and in the probe (v3 `locationId`,
`pipelineId`, `contactId`, `limit`, answered 200 live). The fake GHL now refuses snake_case on E-15 too, and a
refused probe or stage now reports the HTTP status and GHL's message array (`ghl_refusals`), never a token or
customer data. Stage 1 should be run once more to see E-15 OK.

**Stage 2 LIVE PASS.** crm-write created one synthetic contact (`contactExamplePilot1`) and one opportunity
(`oppExamplePilot00001`) in New Lead with 3 GHL writes.

**Stage 3 LIVE finding, 2026-11-14 (task ghl-8).** The booking landed correctly: appointment `apptExamplePilot0001`
on the right calendar, for the synthetic contact, 10:00-10:30 CST on 2026-11-16, `confirmed`, the only event in that
window, no message sent. Our side left it **UNKNOWN**: live E-23 answers `{appointment: {...}, traceId}` (the same for
Version v3 and 2021-04-15) and E-21 `{events: [...], traceId}`, while the parser read the documented `event` wrapper,
which GHL never sends. Every read-back (162 E-23 reads in that run) was classified AMBIGUOUS:UNEXPECTED_SHAPE. Nothing
was sent twice. Task ghl-8 makes every E-23 consumer read `appointment` (status from `appointmentStatus`, never the
misspelled `appoinmentStatus`; offset times; `deleted: true` is gone), bounds the read-back after a create to 5 E-23
reads with backoff (then UNKNOWN for reconciliation and the sweep), and stops the settle loop from reading every 50 ms.
Once ghl-8 lands, `apptExamplePilot0001` is resolved **by a read**: re-run step 4 with the same `--run-id` and
`--slot` (it reads the open booking and never posts again), then step 5 cancels it. Spec claims CA41 and CA42 record
the live shapes; the response shape of E-24 (the cancel) stays UNVERIFIED.

Not built: OAuth, webhooks, conversations with buyers, SMS or email to buyers, opportunity status, deleting in GHL,
creating pipelines, calendars, fields or workflows through the API. The worker and the VM never hold a GHL credential.

### After a verified booking (issue #363), SIMULATED

When an appointment becomes BOOKED after its event was read back (inline, or late after an UNKNOWN), `booking-ops.ts`
calls `afterVerifiedBooking` (`src/cloud/ghl/after-booking.ts`) once, under a savepoint (a failure there never undoes
the booking):

- **The salesperson text.** One `SALESPERSON_NOTIFY` operation per appointment, key `notify:<appointment_id>`
  (migration 0049): a replayed booking, a second reconcile or a restarted cloud finds the same row, so there is never a
  second text. The recipient is the phone on the account's enabled salesperson route (`salespersonRouteFor`, issue
  #362), only with recorded consent; without a route, phone or consent no text is prepared and
  `GHL_NOTIFY_NOT_CONFIGURED` opens. A real-buyer (pilot) lead without a route is refused at booking, so no text. The
  text is built when it is sent and is never stored (the operation holds ids only):

  ```
  NEW MARKETPLACE APPOINTMENT

  Customer: <name>
  Phone: <(555) 123-4567>
  Vehicle: <year make model>
  Appointment: <Tuesday, December 8 at 2:00 PM CST>
  Source: Facebook Marketplace
  Account: <salesperson name>
  ```

  It goes to the salesperson's **Dreidas Staff** contact (created with E-09 tagged `Dreidas Staff`, or matched by phone
  with E-06; recorded in `ghl_staff_contacts`, phone kept only as a sha256; salespeople who share one phone share
  one contact, and each still gets their own text), through the dealership's own link, or the
  link its notify setting names (`setNotifyLink`, table `ghl_notify_settings`). Only sandbox links in TESTMARKET mode
  can send. Outcomes: ACKNOWLEDGED (sent) then CONFIRMED when E-27 reads `delivered`; `failed` or `undelivered`, or
  a refusal, or an unexpected error before sending, is REJECTED with a **critical** `GHL_NOTIFY_FAILED` (the health rollup sends critical items to the alert
  webhook); a timeout is UNKNOWN and is never sent again (there is no message search, so a person settles it). A
  failed text never changes the appointment or the opportunity.
- **The conversations wall.** `endpoints.ts` still refuses every `/conversations` call except exactly two: E-26
  `POST /conversations/messages` (type SMS only) and E-27 `GET /conversations/messages/{id}`. The gateway adds a
  `staff` write subject: it may only create the staff contact (E-09) and send the SMS (E-26), only on a sandbox
  TESTMARKET link; E-26 must name a contact in `ghl_staff_contacts` that is no lead's contact (`LEAD_CONTACT`,
  `NOT_STAFF_CONTACT`, `NOT_SMS` refusals before any I/O); E-27 reads only a message our own text sent.
- **Scopes.** The text needs `conversations/message.write` and `conversations/message.readonly`. `verifyLink`
  reports them under `messaging_scopes`: the read scope by an E-27 read of an id no message has (403 means missing),
  the write scope only from the last text sent through the link (never probed: a probe would send an SMS).
- **The late buyer confirmation.** When the lead was paused for this booking (a `BOOKING_*` pause written after the
  appointment was asked for), the confirmation reply is queued once through the inbox reply queue
  (`queueBookingConfirmation` in `services/inbox.ts`, the same checks as the automatic reply; nothing about sending
  changes) and the pause is lifted. A newer buyer message, a staff answer, a GHL takeover (`STAFF_OWNED`), Review
  mode or an account outside its unattended policy holds it and opens `GHL_LATE_CONFIRMATION_HELD`.
- **Needs action** (Leads page, and on the lead page): leads with a `BOOKING_*` pause, a booked visit the buyer was
  not told about (`BOOKED_REPLY_NOT_QUEUED`), a visit agreed without a calendar (last 3 days), an UNKNOWN booking, a
  FAILED booking while the conversation is paused, a failed, unknown or not-set-up text, or a held late confirmation.
  Each shows the reason in dealership words, the agreed time, the account and a lead link. Buttons: **Resume
  conversation** (`resumeConversation`), **Send the text again** (admins; re-arms a REJECTED text once, refuses a
  delivered, sending or UNKNOWN one), and for an UNKNOWN booking **Check booking again** (a read now), **Not in GHL:
  book it again** and **Give up this booking** (the resolve route's `confirm_absent` and `abandon`). The lead page
  shows the GHL sync, booking and text status.

There is **no mode that sends real Marketplace (facebook_marketplace) leads to GHL**. A production link accepts writes
only in SYNTHETIC_ONLY mode, only for subjects this tool creates, never from a lead.

## 2. The credential

**OWNER DECISION 2026-11-13 (D32): the existing PIT and its permissions are approved.** There is no scope-reduction
step. Rotation comes up again only after a concrete technical failure or an exposure.

- The token lives in a file outside the repo, for example `C:/Users/<user>/.dreidas-secrets/ghl-locExamplePilot00001.env`:
  ```
  # Pilot Toyota of Fairview (New), Private Integration token
  GHL_PIT=<the token>
  GHL_LOCATION_ID=locExamplePilot00001
  ```
  The bare token alone on one line also works. Blank lines and `#` comments are ignored.
- **Never paste it into chat, Git or a ticket.** Never put it on a command line.
- It reaches the cloud in one of two ways. Both probe it against GHL first, store it encrypted and audit the change:
  - the admin API `PUT /v1/admin/ghl/links/<link id>/credential` with the body `{"token": "..."}` (platform or tenant
    admin), or
  - the `read` stage of the live tool, which reads it from the file. This repo has no GHL dashboard page yet.
- The cloud needs `META_LISTER_GHL_ENABLED=1` and `META_LISTER_GHL_KEY_FILE` (32 random bytes in base64). Keep the key
  file outside the repo too. Without both, the cloud makes no GHL request.

## 3. The GHL setup the operator created on 2026-11-13

| Item | Name | Id |
|---|---|---|
| Location | Pilot Toyota of Fairview (New), America/Chicago | `locExamplePilot00001` |
| Pipeline | Dreidas — Marketplace Leads | `pipeExamplePilot0001` |
| Stage New Lead | | `00000000-0000-4000-8000-00000000a001` |
| Stage Engaged | | `00000000-0000-4000-8000-00000000a002` |
| Stage Appointment Booked | | `00000000-0000-4000-8000-00000000a003` |
| Stage Appointment Completed | | `00000000-0000-4000-8000-00000000a004` |
| Contact custom field | Dreidas Lead Reference (`contact.dreidas_lead_reference`) | `fieldExamplePilot001` |
| Calendar | Dreidas Test Drive (TEST): event calendar, no team members, 30-minute slots, Mon–Fri 08:00–17:00 Chicago, notifications to the contact off | `calExamplePilot00001` |

Seen on 2026-11-12 and 2026-11-13: 0 workflows, 0 phone numbers, 0 contacts. Free-slot answers are keyed by date and
carry a `traceId`.

These ids go into the link (`PATCH /v1/admin/ghl/links/<link id>`: `pipeline_id`, the four `stage_*_id` fields,
`calendar_id`, `lead_ref_custom_field_id`). They are never written into `src/`. `verifyLink` suggests a lead-reference
field only when its key is `contact.meta_lister_lead_ref`, so set `lead_ref_custom_field_id` by hand.

## 4. The eight D33 preconditions

| # | Precondition | Checked by the tool | Checked by the operator |
|---|---|---|---|
| 1 | Independent tests and QA for the operation are green | — | the pull request checks and the QA verdict |
| 2 | Workflows and the test calendar's notifications rechecked | reads the workflow list (E-25) and stops if any is not a draft; NOT_CHECKED if it cannot read it | Automation > Workflows in GHL, and the calendar's notification settings, right before each write stage; then `--i-confirm-no-workflows` |
| 3 | No SMS, email or other customer communication | no phone, an `@example.com` address at most, `toNotify: false` on the booking (shown in the report) | the location still has no phone number; calendar notifications off |
| 4 | Only labelled Dreidas synthetic test records | name "Dreidas TEST <run id>", tag `ml-synthetic`, a note "Not a real customer" | — |
| 5 | No real customer phone or email | never sends a phone; refuses an address outside example.com/.net/.org | — |
| 6 | No existing non-test record altered | stops if the subject matches an existing contact (`SYNTHETIC_MATCHES_EXISTING_CONTACT`); writes only records it created | — |
| 7 | Every write and read-back auditable | ledger rows, `GHL_SYNTHETIC_*` audit events, the JSON report | keeps the reports |
| 8 | Only records this test created are cancelled or cleaned up | cleanup cancels only the appointment its own create made for this run id, with its marker; never deletes | — |

## 5. The stages

The tool runs the real cloud services on a **local** cloud data folder (PGlite) while that cloud is **stopped**. It
refuses a folder held by a running cloud (`cloud.pid`) or one with `maintenance.lock`. It does not support
`DATABASE_URL`. It never runs against the pilot cloud on cloudhost. One stage per run; each prints a JSON report
labelled LIVE GHL (or SIMULATED with `--simulator-url`). No token, no customer data. Exit codes: 0 done,
1 failed, 2 bad arguments, 3 refused by a gate.

Common flags (write them once in your shell):
```
COMMON="--data-dir <cloud data folder> --key-file <GHL key file> --pit-file C:/Users/<user>/.dreidas-secrets/ghl-locExamplePilot00001.env --link <link id> --admin-email <platform admin email>"
```

1. **Stage 1, read** (reads only):
   ```
   node --import tsx scripts/ghl/live-verify.ts read $COMMON --report stage1.json
   ```
   Reports: the credential (`STORED`, or `MATCHED_STORED` on later runs), location id, name and timezone, the
   pipeline and the four stages by id and name, the calendar, the lead-reference field, the booking settings, up to ten
   free slots, the workflow list (CHECKED or NOT_CHECKED), a permission probe per read endpoint, and the D33 checklist.
   Pass: `missing` is empty, every stage and the calendar are `found`, every probe is `OK`.
2. **Arm** (our database only, no GHL request):
   ```
   node --import tsx scripts/ghl/live-verify.ts arm $COMMON --confirm-location locExamplePilot00001
   ```
3. **Stage 2, crm-write** (one synthetic contact and one opportunity in New Lead):
   ```
   node --import tsx scripts/ghl/live-verify.ts crm-write $COMMON --i-confirm-no-workflows --confirm-location locExamplePilot00001 --report stage2.json
   ```
   Add `--email dreidas-test-<x>@example.com` only if you want an address on the contact. Keep the printed run id.
4. **Stage 3, booking** (one slot from the Stage 1 list, as printed, with its offset):
   ```
   node --import tsx scripts/ghl/live-verify.ts booking $COMMON --i-confirm-no-workflows --confirm-location locExamplePilot00001 --run-id <run id> --slot 2026-11-16T10:00:00-06:00 --report stage3.json
   ```
   Pass: `appointment.status` is BOOKED and `verified_by_read_back` is true, `to_notify_sent` is `[false]`, and
   `duplicate_request` is `{status: BOOKED, same_appointment: true, ghl_writes_sent: 0}`.
   After an UNKNOWN (exit 1, `BOOKING_UNKNOWN`), run the same command again with the same run id and slot: the open
   booking holds the slot, so it is not listed any more, and its own request id is replayed. That reads GHL only
   (`ghl_writes_sent` is `{}` when it resolves); nothing is posted twice.
5. **Cleanup** (cancels this run's appointment by status, reads it back; the contact and opportunity stay):
   ```
   node --import tsx scripts/ghl/live-verify.ts cleanup $COMMON --i-confirm-no-workflows --confirm-location locExamplePilot00001 --run-id <run id> --report cleanup.json
   ```
6. **Off**: `node --import tsx scripts/ghl/live-verify.ts off $COMMON`.

Gates on crm-write, booking and cleanup, all checked before any GHL request: `--i-confirm-no-workflows`, the typed
location equal to the link's, a link in SYNTHETIC_ONLY mode (a TESTMARKET link is refused as a mix-up), an ACTIVE link,
the PIT file's location, and the stored token equal to the file's. crm-write and booking also stop when GHL lists any
workflow that is not a draft. When the list cannot be read they say NOT_CHECKED and rely on your flag.

### The conversation stage (issue #364)

The whole buyer path through the runtime, on the same local, stopped data folder. Put the buyer's and the salesperson's
cell numbers in two files **outside the repo** (one number per file, like the PIT file); the tool refuses a file inside
the repo and masks both numbers to the last 4 digits in every line and report.

```
node --import tsx scripts/ghl/live-verify.ts conversation $COMMON --run-id <letters-and-dashes>   --i-confirm-no-workflows --confirm-location <location id>   --salesperson-name "<GHL user's name>" --calendar-id <calendar id> --ghl-user-id <GHL user id> [--appointment-minutes 30]   --notify-phone-file <salesperson cell file> --buyer-phone-file <test buyer cell file>   [--vehicle-id <id>] [--wait-seconds 90] [--real-model --model-credential-dir <dir> [--model-api anthropic|openai] [--model-name <model>]]   --report conversation.json
```

- Locally only: the link becomes sandbox / TESTMARKET / ACTIVE (it must be the dealership's newest link), both D66
  switches are on for this process, and the tool seeds a READY Facebook Marketplace account with posting on, its
  salesperson route (consent recorded), a lead "Dreidas TEST <run id>" on one in-stock car and, if none is active, an
  assistant configuration with provider http.
- The scripted model is the default (no model cost). `--real-model` drafts with the given API and the key file
  `model.key` in `--model-credential-dir` (outside the repo); the runtime's checks still guard every reply.
- The report: `turns` (buyer and reply per step), `offered_slots` (each `listed_by_ghl`), `contact` (E-08),
  `opportunity` (E-16, stage name), `appointment` (E-23: calendar, assigned user, status, local time),
  `confirmation` (the reply naming the booked time), `salesperson_notify` (E-27 delivery status), `availability`,
  `replay` (zero writes, same appointment), `drills` (slot taken, link paused, invalid phone: no false confirmation,
  no appointment, no GHL write) and `checks`. A second run with the same run id books nothing new.
- Cleanup: `cleanup $COMMON --run-id <same id> --i-confirm-no-workflows --confirm-location <location id>` cancels the
  run's appointment by status (E-24) and reads it back; the contact and the opportunity stay; the run's local account
  stops posting.

## 6. Switching the integration off

From fastest to widest:
- `off` stage, or `PATCH /v1/admin/ghl/links/<link id>` with `{"write_mode": "OFF"}`: no writes; reads still work.
- `POST /v1/admin/ghl/links/<link id>/pause`, or `/disable`: no GHL work on that link.
- Unset `META_LISTER_GHL_ENABLED` and restart the cloud: no GHL request at all.
- In GHL, deleting the Private Integration revokes the token (an owner step).

## 7. Limitations

- **The test calendar has no assigned salesperson.** "Dreidas Test Drive (TEST)" proves booking mechanics only. A
  dealership pilot needs its own salespeople's calendar, configured and verified separately.
- **Salesperson routing (#362), SIMULATED only.** Each Facebook account has a row in `ghl_salesperson_routes`
  (migration 0048; it moved the old ghl-13 `details.calendars_by_account` entries into the table): the salesperson's
  name, GHL calendar, GHL user, appointment length (default 30 minutes) and the booking-text phone with consent. An admin
  sets it on the dealership's GHL page, section "Salespeople and calendars" (masked phone, consent yes/no, and whether
  real buyers are admitted and why not), or with `GET/PUT /v1/admin/ghl/links/<link id>/salesperson-routes[/<account
  id>]` and `.../disable`, `.../enable` (audited `GHL_SALESPERSON_ROUTE_SET` and `GHL_SALESPERSON_ROUTE_ENABLED`,
  phone masked). A real buyer's lead books only on its account's enabled route with a GHL user, for the route's length;
  without one it is refused `NOT_CONFIGURED` and the GHL page shows one "configuration not finished" item naming the
  account. It never falls back to the link calendar. Testmarket leads keep the link calendar and its length.
  **On deploy:** a pilot account without an enabled route that names a GHL user stops booking real buyers at once (the
  D66 pilot so far booked on the link calendar "Dreidas Test Drive (TEST)"). Set each pilot account's route first.
  "Check the connection" checks each route: the calendar exists and is active, the user is a user of the location and a
  team member of the calendar, and the calendar's timezone (when GHL reports one) is the location's. The users read
  (E-28, `GET /users/`) needs the token scope `users.readonly`; without it the check says "GHL could not be asked".
  UNVERIFIED against live GHL: the E-22 body name `assignedUserId` and its read-back, the E-19 `teamMembers` and
  `timezone` fields, and the E-28 answer shape. The real salespeople's calendar and user ids are the owner's to
  supply: NOT RUN.
- **Attribution (#362), SIMULATED only.** A real buyer's contact gets the tags `meta-lister`, `Dreidas Marketplace`
  and `Marketplace - <salesperson>` (the route's name, else the account's display name); never `ml-testmarket`. On
  create only it gets `source: "Facebook Marketplace"` and the buyer's first and last name; an existing contact is never
  changed except that a second account's buyer adds that account's tag (E-11). Each lead adds its own note (dealership,
  Facebook account name and id, salesperson, Dreidas lead id, conversation, listing ids, vehicle, VIN, marker). The
  appointment is titled `Test drive: <year make model> · <salesperson> · ML-xxxxxx`. Tags are compared without regard
  to case, because whether GHL keeps their case is UNVERIFIED. Testmarket leads keep `meta-lister` and
  `ml-testmarket`, the testmarket note and the old appointment title.
- **Appointment Booked stage (E-18) after a booking** is tested on the fake GHL only (SIMULATED). It was never
  live-tested.
- Booking length: a real buyer's booking lasts its route's appointment length (#362, default 30 minutes). A testmarket
  booking lasts the link's `details.booking.slot_duration_min` (default 60 minutes), whatever the calendar's slot
  length. The pilot calendar has 30-minute slots, and no admin path sets this value yet. The `read`
  report shows it under `booking_settings`. Whether GHL accepts a 60-minute event on this calendar is UNVERIFIED.
- A contact created with neither phone nor email is UNVERIFIED against the live API. E-25 answered the Stage 1 read
  (0 workflows); its answer with a published workflow is UNVERIFIED.
- Query and body names: only E-15 is known to refuse unknown names under v3 (422). For the other endpoints, whether
  live GHL refuses or ignores a name it does not know is UNVERIFIED; the fake ignores unknown names there.
- A cancelled appointment reads back as `cancelled` (it still exists; nothing is deleted).

## 8. What the sales-AI and browser workstreams still need

- A service principal for the sales AI (it books through the same service as staff, with its own identity and audit).
  The in-process part exists (ghl-13, `src/cloud/assistant/principal.ts`): one conversation, facade calls only,
  booking only with the buyer's agreement message, audited `assistant:ai:conv:<lead>`, real-customer writes off
  (D31). An HTTP route and its service credential are still an owner and security decision.
- A trigger from the future lead engine (ENGAGED is provisional, D31).
- The O06 consent rules before a real salesperson signs in.
- Gates O01 and O02 before any real Marketplace traffic. Until then every result is testmarket only.
