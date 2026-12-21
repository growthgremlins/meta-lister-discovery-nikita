# Facebook pilot gate (tasks pil-3, pil-4a, pil-4d, pil-4e, pil-4f, cty-1 and pil-db-facebook-posting-switch)

Status: built and tested on the cloud only, against PGlite and a local test cloud (SIMULATED). Nothing in this task
is LIVE. No test contacted facebook.com, the G10 or cloudhost. Results are testmarket only until O01/O02 open.

The gate lets staff queue work for the Facebook accounts whose **Facebook posting switch** is on. Every listing
change and every reply needs a tenant admin's approval of the exact payload first.

## The Facebook posting switch per account (owner decision D47)

Status: built and tested on the cloud only, against PGlite (`test/cloud.facebook-posting-switch.test.ts`). SIMULATED;
nothing here is LIVE.

Facebook posting is switched on and off **per account, in the database** (table `facebook_posting`, migration 0030:
`tenant_id`, `dealership_id`, `account_id`, `enabled`, `changed_at`, `changed_by`). It replaced the cloud settings
`META_LISTER_PILOT_FACEBOOK_ACCOUNT` and `META_LISTER_PILOT_FACEBOOK_ACCOUNTS`. A `facebook_marketplace` account is a
"pilot account" everywhere in this document exactly while its switch is on. No row means off, so after the migration
every account is off until a Dreidas admin switches it on. There is no cap on the number of accounts that are on
(D47 supersedes the 1 to 4 of pil-4a/pil-4f).

- **Who:** only a Dreidas admin (`platform_admin`). A tenant admin or an operator gets 403 `PLATFORM_ADMIN_ONLY`.
  Another tenant's account answers 404 `NOT_FOUND`, an unknown account 404 `NO_SUCH_ACCOUNT`.
- **Which accounts:** only `facebook_marketplace` accounts; a testmarket account answers 409 `NOT_A_FACEBOOK_ACCOUNT`.
  Switching on also needs the Facebook account rules of the sign-in path (`signInPathRefusal`: exactly the Facebook
  address and a valid handle), otherwise 409 with that rule's code (for example `FACEBOOK_ADDRESS_NOT_ALLOWED`,
  `FACEBOOK_HANDLE_INVALID`). Switching off is always allowed, so a bad row can always be stopped.
- **Audit:** every change is audited as `FACEBOOK_POSTING_ENABLED` or `FACEBOOK_POSTING_DISABLED` (who, which account,
  which dealership, when). Setting the state the account already has changes nothing and audits nothing.
- **Dashboard:** `/admin/accounts` shows "Facebook posting: On/Off" for each Facebook account. A platform admin gets an
  On/Off button (a POST with the dashboard's CSRF token, then back to `/admin/accounts`); everyone else sees the state
  only.
- **Admin JSON API:** platform admins only, with the same refusals:

  | What | Endpoint | Body or answer |
  |---|---|---|
  | Read | `GET /v1/admin/accounts/:accountId/facebook-posting` | answers `{account_id, tenant_id, dealership_id, enabled, changed_at, changed_by}` |
  | Set | `POST /v1/admin/accounts/:accountId/facebook-posting` | `{"enabled": true}` or `{"enabled": false}`; any other field answers 400 |

- **Switching off** holds new work for that account at once: new requests answer 409 `PLATFORM_NOT_OPEN`, the admission
  re-reads the switch inside the transaction that makes the job, and `claimJob` does not hand out queued Facebook jobs
  of the account. A job that is already CLAIMED or SENDING is never interrupted (it may still begin its send and report
  its result), and an UNKNOWN job stays UNKNOWN until a read settles it. Switching on again hands out the held jobs.
- **Switching on opens nothing else:** every per-action approval, the unattended policy, pauses, stops and the
  assignment rule below stay as they are. Live Facebook results stay against the unverified gates O01/O02.
- **The command envelope** of a job for a `facebook_marketplace` account carries an additive `facebook_posting` flag
  with the switch's state when the job was handed out (the envelope version stays 1; testmarket jobs have no such key).
- **The old settings:** a cloud with `META_LISTER_PILOT_FACEBOOK_ACCOUNT` or `META_LISTER_PILOT_FACEBOOK_ACCOUNTS` still
  set (non-empty) does not start. It exits with code 2 and the line `Not starting: <setting>: Facebook posting is now
  switched on per account in the dashboard (D47); remove the setting from cloud.env.` The line names the setting but
  never its value. Other settings stay as they are. To move a pilot over: note the ids, remove the setting from
  `cloud.env`, start the cloud and switch those accounts on in the dashboard.

Facebook sign-in and the session check (`docs/ops/FACEBOOK_SIGN_IN.md`) work whether the switch is on or off.

## The rule

The rule is in `src/cloud/services/pilot-gate.ts` (`gateWork`). A non-testmarket account gets a job only when all of
these hold:

- the platform is `facebook_marketplace`;
- the account's Facebook posting switch is on;
- the account is READY;
- a staff principal asks;
- for a `CREATE_LISTING`, the vehicle is assigned to that account (see "Vehicle assignments" below).

Otherwise the cloud answers 409 `PLATFORM_NOT_OPEN`.

The planner, the scheduled inbox sync and auto-reply always refuse Facebook. Auto-reply skips every non-testmarket
account.

On the pilot account:

- **Staff SYNC_INBOX:** allowed. It reads only, so it needs no approval.
- **CREATE_LISTING, UPDATE_LISTING, RETIRE_LISTING and SEND_REPLY:** each needs an unused, unexpired approval of the
  same kind, account and `payload_sha256`. The `payload_sha256` is the sha256 of the job payload's canonical JSON, the
  same value as `jobs.payload_hash`. Without a matching approval the answer is 409 `PILOT_APPROVAL_REQUIRED`, and
  nothing is created.

How approvals behave:

- **Consumed with the job.** The approval is used in the same transaction that creates the job (`pilot_approvals.used_job_id`,
  migration 0021). One approval covers one job.
- **No change to the payload.** A payload edited after approval has a different hash and is refused.
- **Replays use nothing.** An idempotent re-request returns the existing job and consumes no approval.
- **A failed job is requested again with a fresh approval (ops-1e).** When every job of an operation is FAILED or
  CANCELLED (nothing was sent, or a reconcile found the effect absent), a staff re-request (`pilot-request`, or the
  admin request) reopens the operation: a new QUEUED job with the re-request's payload, audited
  `OPERATION_REREQUESTED` with the previous job and its reason. It counts as a new job, so it needs and consumes one
  fresh approval of the new payload's sha256 (preview again, then approve); the old approval stays used. Without a
  matching approval it is refused with `PILOT_APPROVAL_REQUIRED` and the operation stays FAILED. An operation with any
  QUEUED, CLAIMED, SENDING, UNKNOWN or VERIFIED job is never reopened, and the system principal (planner, auto-reply)
  never reopens a failed one.
- **Lifetime.** An approval lives 30 minutes by default and 60 at most.

Testmarket accounts are unchanged.

## Preview, approve, request

Preview and approve are for tenant admins only (platform admins too). An operator gets 403 `ADMIN_ONLY`. Both are
audited (`PILOT_PREVIEWED`, `PILOT_APPROVAL_RECORDED`, `PILOT_APPROVAL_USED`, `REPLY_REQUESTED`) with hashes and ids
only. Message text is never logged.

The CLI is `ops/tools/meta-lister-admin.mjs`, with `META_LISTER_CLOUD_URL` and an admin sign-in as for its other
commands.

0. **Description preview** (a Store-UI `CREATE_LISTING` only, task str-3). The Store extension types its own
   description (its queue row's text, tagged "Written for this car" or "Standard text"), not the dealer's. The job
   needs the vehicle's `store_description_sha256`, the hash of that text as the owner approved it. Without it the
   operator refuses with `STORE_DESCRIPTION_SHA_MISSING`, and `preview-backgrounds` refuses with
   `STORE_PREVIEW_DESCRIPTION_MISMATCH`. To show the owner that text before step 1:
   1. Run `pilot-preview` (step 1) and save its JSON as `preview.json`. It may have no
      `expected_description_sha256` yet.
   2. On the box, with the worker stopped (`sudo systemctl stop meta-lister-worker`), as the worker user and with
      the worker's environment (`META_LISTER_FACEBOOK_VIA=store-ui`, the Store extension, the pilot account):

      ```sh
      node dist/worker/main.js preview-description --package preview.json --data-dir <worker data dir>
      ```

      It does Send to Market Lister on the dealer's page and reads the row. It never clicks Fill and never
      generates a background. It opens no Facebook page and never contacts the cloud. It prints
      `description.text`, `description.sha256`, `description.tag`, `price.shown`, `price.usd` and the package's
      `package_price_usd`, and keeps the same report as `report.json` (0600) in
      `<data dir>/evidence/preview-description-<time>/` (0700). Restart the worker afterwards.
      If it refuses `STORE_UNEXPECTED_HOST_GRANTS` (an optional grant the Store never asks for, such as the bridge
      build's `https://www.facebook.com/*`), run, still with the worker stopped,
      `node dist/worker/main.js store-revoke-extra-grants --account <acc_id> --data-dir <worker data dir>` (it prints
      the `removed` origins, keeps `report.json` in `<data dir>/evidence/revoke-extra-grants-<time>/`, opens no dealer
      or Facebook page and never contacts the cloud), then run the preview again.
      If it refuses `STORE_SITE_SCRIPT_MISSING`, run, still with the worker stopped,
      `node dist/worker/main.js store-diagnose --account <acc_id> --data-dir <worker data dir>` (read-only: it prints the
      licence summary without the key or personal fields, the granted origins, the registered content scripts and the
      Store's own `[market-lister]` console lines, and keeps `report.json` in `<data dir>/evidence/store-diagnose-<time>/`).
      If store-diagnose shows `registered_scripts []` beside a granted, licensed site, run, still with the worker stopped,
      `node dist/worker/main.js store-reset-service-worker --account <acc_id> --data-dir <worker data dir>` (it
      unregisters only the Store extension's own service-worker scope, relaunches that browser once and reports the
      worker and the scripts before and after in `<data dir>/evidence/store-reset-service-worker-<time>/`; live-unverified).
   3. Show the owner `description.text` and the price. If the price is not the package's, stop: fix the dealer
      price first.
   4. When the owner approves the text, set that hash on the vehicle:
      `PATCH /v1/admin/vehicles/<vehicle_id>` with `{"store_description_sha256": "<description.sha256>"}`.
   5. Run `pilot-preview` again. Its payload now has `expected_description_sha256`. Then continue with steps 1 to 3
      on that new payload. If the Store's text changes later, the job refuses before Publish; run this step again.

   **Unattended creates have no approved hash (fix-unattended-store-description-sha, 2026-12-03).** The approved hash
   above is a per-car approval by a person. D47 says an account's creates go out without one once Start warm-up is
   pressed: "'Start warm-up' puts the account in UNATTENDED ... its creates then go out without a per-post approval"
   (owner, 2026-11-22, approved to continue). The built str-3 gate still asked for the hash on every Store-UI create, so the first
   unattended Pilot Dealer create (job `job_0mx7kdln73fc1bf4256ccdc0c`, cloud 92cc39d, worker 1122d98) ended
   `FAILED_NOT_SENT` `PRECONDITION_FAILED` with `STORE_DESCRIPTION_SHA_MISSING` and its listing stayed `PENDING_CREATE`.
   That is a gap between the built gate and D47, not a new owner decision. Since this fix:
   - A system create on an UNATTENDED Facebook account whose vehicle has no `store_description_sha256` carries
     `description_check: "UNATTENDED_V1"` in its package (an optional, versioned field, inside the payload hash). With
     that marker the operator does not ask for a hash. Everything else is still required: the dealer origin, the VIN,
     the price, the Store's text present and tagged ("Written for this car" or "Standard text", holding still), the
     identity check and the read-back after Publish.
   - Before Fill the operator guards the Store's text. It refuses, `FAILED_NOT_SENT` with nothing typed:
     `STORE_UNATTENDED_DESCRIPTION_EMPTY` (no text), `STORE_UNATTENDED_DESCRIPTION_TOO_LONG` (over 5000 characters, the
     cloud's own description cap; Marketplace's own limit is UNVERIFIED), `STORE_UNATTENDED_DESCRIPTION_NOT_THIS_VEHICLE`
     (the text names neither the year, make and model as whole words nor the VIN), `STORE_UNATTENDED_DESCRIPTION_NOT_WRITTEN`
     (not written in time) and `STORE_ROW_UNREADABLE`. The pre-publish check then requires the typed description to
     hash to that text.
   - The worker reports the sha256 of the description it typed (`description_sha256` in the job result), and the cloud
     keeps it on the listing (`listings.description_sha256`, migration 0045).
   - A vehicle with an approved hash keeps it: the package has no marker and the hash is enforced as above. Staff
     (SUPERVISED, pil-3) creates and testmarket creates never carry the marker, so they still need the approved hash.
   - The code a not-sent job stopped with is kept in the cloud job result (`jobs.result.code`; an old worker's code is
     read from its error line). The Problems page and the job page show it in plain words ("Why the box stopped").
   - The planner closes a Facebook account's `PENDING_CREATE` listing whose create the box stopped before sending (operation FAILED,
     latest create job `FAILED` `PRECONDITION_FAILED`, never MAYBE_SENT, nothing in flight, no Facebook id): audited
     `LISTING_CLOSED` with `because: "CREATE_NOT_SENT"`, the listing `RETIRED`. The car is then planned again on a new
     listing when the account's limits allow (the stopped create counts toward the day). After two such stops at the
     same vehicle version the car is HELD `CREATE_NOT_SENT_TWICE` until the vehicle changes. Any other failure
     (after MAYBE_SENT, UNKNOWN, `EXTERNAL_GATE_NOT_PASSED`, a lease that ran out) keeps the listing as before, and only
     one open listing per account and car can exist, so a second Facebook listing is not possible. No code is needed:
     the live job, which the old cloud stored with a null result, is released after the upgrade. Testmarket creates keep
     their behaviour (the plan FAILED, the car not created again).
   - **Both the cloud and the box worker need this release before unattended posting starts.** A new cloud with an
     old worker: the old worker ignores the marker and still refuses `STORE_DESCRIPTION_SHA_MISSING` (today's
     behaviour), now with the code shown and the car held after two stops. A new worker with an old cloud: the old
     cloud sends no marker, so the new worker still refuses, and the old cloud ignores the new result keys.

1. **Preview** the exact payload and its hash. This creates no job.

   ```sh
   node ops/tools/meta-lister-admin.mjs pilot-preview --kind CREATE_LISTING --account <account_id> --vehicle <vehicle_id>
   node ops/tools/meta-lister-admin.mjs pilot-preview --kind UPDATE_LISTING --listing <listing_id>   # or RETIRE_LISTING
   node ops/tools/meta-lister-admin.mjs pilot-preview --kind SEND_REPLY --lead <lead_id> --text-file reply.txt
   ```

   This prints `payload_sha256` and `canonical_payload`. Read the payload before approving it.

2. **Approve** that hash. This prints `approval_id` and `expires_at`.

   ```sh
   node ops/tools/meta-lister-admin.mjs pilot-approve --account <account_id> --kind CREATE_LISTING --sha256 <payload_sha256> [--minutes 15]
   ```

3. **Request** the job with the same options as the preview. This prints `job_id`, `state` and `payload_sha256`.

   ```sh
   node ops/tools/meta-lister-admin.mjs pilot-request --kind CREATE_LISTING --account <account_id> --vehicle <vehicle_id>
   ```

The admin API behind the CLI:

| CLI step | Endpoint | Body |
| --- | --- | --- |
| Preview | `POST /v1/admin/pilot/preview` | `{kind, account_id+vehicle_id \| listing_id \| lead_id+text}` |
| Approve | `POST /v1/admin/pilot/approvals` | `{account_id, kind, payload_sha256, minutes?}` |
| Request a listing change | the existing `POST /v1/admin/listings`, `…/listings/:id/update` and `…/listings/:id/retire` | as before |
| Request a reply | `POST /v1/admin/leads/:leadId/reply` | `{text}` |

## Turning it off

1. A platform admin presses the account's Facebook posting button on `/admin/accounts` (or sends
   `POST /v1/admin/accounts/:accountId/facebook-posting` with `{"enabled": false}`). No restart.

From then on every Facebook request for that account is refused, and the device is not handed its queued Facebook work:
`claimJob` only hands out Facebook jobs of accounts whose switch is on. CLAIMED and SENDING jobs finish; UNKNOWN jobs
stay UNKNOWN. Unused approvals expire on their own within 60 minutes. The dealership-wide stop and the account pause
stay the immediate stops for everything else.

## Several pilot accounts and the unattended policy (task pil-4a, D40)

Status: built and tested on the cloud only, against PGlite and a local test cloud (SIMULATED). Nothing here is LIVE.
No test contacted facebook.com, the G10 or cloudhost. The worker side (one profile per account on the box) is task
pil-4b. Every Facebook page selector the worker uses is UNVERIFIED until a supervised live test shows it works.
Results are testmarket only until O01/O02 open.

### The pilot accounts

Since D47 the pilot accounts are the `facebook_marketplace` accounts whose Facebook posting switch is on (see the top of
this document), each a READY account with its own profile. Before D47 they were named by the cloud setting
`META_LISTER_PILOT_FACEBOOK_ACCOUNTS` (1 to 4 ids), which is retired: the cloud refuses to start while it is set.

An account whose switch is off gets no work: requests answer 409 `PLATFORM_NOT_OPEN`, and `claimJob` does not hand out
jobs that were queued for it while it was on.

### Vehicle assignments

A `CREATE_LISTING` for a Facebook account always needs the vehicle to be assigned to that account (since D47 there is
no single-account mode without assignments).
Without an assignment, the preview and the request both answer 409 `VEHICLE_NOT_ASSIGNED`, even when an approval
exists. Updates, retires and replies follow the listing or the lead, as before.

- **One account per vehicle.** A vehicle has at most one ACTIVE assignment per dealership. A second one answers 409
  `VEHICLE_ALREADY_ASSIGNED`, and the database refuses it too (`pilot_assignments_one_active`, migration 0023).
- **Duplicates need a platform admin.** Only a platform admin may set `allow_duplicate`, and it needs a note. A tenant
  admin gets 403 `PLATFORM_ADMIN_ONLY`; a missing note gets 400 `NOTE_REQUIRED`.
- **Ending keeps the row.** Ending an assignment keeps the row as `ENDED`. Assigning the same pair again returns the
  existing row and creates nothing.
- **An account switched off** (pil-4c). If an account's Facebook posting switch goes off while it still has ACTIVE
  assignments, a tenant admin can still end them with `pilot-unassign`, so the vehicle can be assigned to an account
  that is on. That is the only action allowed on such an account; everything else answers 409
  `NOT_A_PILOT_ACCOUNT`. The audit entry says `account_listed: false`.

```sh
node ops/tools/meta-lister-admin.mjs pilot-assign --account <account_id> --vehicle <vehicle_id> [--note "why"]
node ops/tools/meta-lister-admin.mjs pilot-assign --account <account_id> --vehicle <vehicle_id> --allow-duplicate --note "why"   # platform admins
node ops/tools/meta-lister-admin.mjs pilot-unassign --id <assignment_id> [--note "why"]
```

### The per-account policy

Each pilot account has one policy row (`pilot_policies`). It is created on first use as `SUPERVISED`, with no kinds,
an empty ramp, 0 replies per hour, active hours 09:00 to 18:00, no hourly create cap and no minimum gaps.

- **SUPERVISED** is the default and changes nothing: every change needs the exact sha256 approval above. This holds for
  the first supervised live tests.
- **UNATTENDED** lets the system principal queue the allowed kinds without a per-operation approval, but only:
  - while the cloud runs with `META_LISTER_PILOT_UNATTENDED=enabled`;
  - while the row is `UNATTENDED` with an `acceptance_ref` (the database refuses `UNATTENDED` without one);
  - for the account's assigned vehicles (creates);
  - inside one of the account's posting windows, in the dealership's time zone (end not included);
  - within the day's ramp limit for that kind. Day 1 is the day it was turned on, and the last entry holds for later
    days. A kind missing from the day's entry counts as 0. No universal quota is built in (D11).
  - for `CREATE_LISTING`, within `creates_per_hour` over the last 60 minutes, and at least the day's minimum gap after
    the account's last unattended create (task pil-warmup-sheet-policy, D48);
  - and, for `SEND_REPLY`, within `replies_per_hour` over a rolling hour.

  The D48 fields (migration `0031_pilot_warmup_sheet`, additive; an older row reads exactly as before):
  - **Posting windows.** Up to 4 windows, each `HH:MM-HH:MM` with the start before the end, not overlapping (touching is
    fine). Send them as `active_windows: ['07:00-10:00', '12:00-13:00', '17:00-19:00']`, or as one comma list in
    `active_hours`; `active_hours: '09:00-18:00'` still sets one window. Sending both fields is 400 `BAD_ACTIVE_HOURS`,
    as is a window that ends before it starts, an overlap, more than 4 or an empty list. Windows are kept sorted. The
    view shows `active_windows` and `active_hours` as the comma list. One window is stored in the old columns, as
    before.
  - **`creates_per_hour`.** At most this many `CREATE_LISTING` per account in any 60 minutes; `null` (the default) is no
    cap. An integer 0 to 500.
  - **`create_gap_minutes`.** The minimum minutes between two unattended creates of the account, one entry per ramp day
    like `daily_ramp`; the last entry holds for later days, and an empty list (the default) is no gap. Each 0 to 10080
    (7 days), at most 60 entries. The gap follows the ramp day of the new create and looks back as far as it says (a
    1440 gap holds 24 hours after the last create, across the local day).

  Refusals come in this order: outside the windows, the day's ramp, the hourly create cap, then the minimum gap. The
  listing planner never fails on them: it holds the plan (`ACCOUNT_AT_DAILY_LIMIT` for the ramp,
  `ACCOUNT_WAITING_SPACING` for the hourly cap and the gap, `ACCOUNT_PLATFORM_GATED` for the rest) and plans it again
  on a later run.

  Staff requests on an UNATTENDED account still need approvals.

- **Wider limits need a new activation** (pil-4c, D40). On an UNATTENDED policy, a `pilot-policy set` that lets more
  through returns the policy to SUPERVISED. "More" means a kind added, `replies_per_hour` raised, any minute newly
  allowed by the posting windows (a window starting earlier, ending later or added), any day's ramp limit of any kind
  raised (the last ramp entry counts for the later days), `creates_per_hour` raised or removed, or any day's minimum gap
  shortened or removed. It is audited `PILOT_UNATTENDED_OFF` with reason `LIMITS_WIDENED`, and the jobs it had queued wait.
  It stays UNATTENDED only when a platform admin sends a new `acceptance_ref` in the same request. That re-activates
  it: the ramp starts again at day 1, audited `PILOT_UNATTENDED_ON` with reason `LIMITS_WIDENED`. Narrowing keeps
  UNATTENDED, for any admin. An `acceptance_ref` from a tenant admin gets 403 `PLATFORM_ADMIN_ONLY`. On a SUPERVISED
  policy it gets 409 `PILOT_NOT_UNATTENDED` (turn it on instead), and the one already recorded gets 409
  `ACCEPTANCE_REF_NOT_NEW`.

Refusals (all 409, nothing created):

| Code | Meaning |
| --- | --- |
| `WORK_PAUSED` | A dealership or platform pause is on. |
| `PILOT_NOT_UNATTENDED` | The policy row is not UNATTENDED. |
| `PILOT_KIND_NOT_ALLOWED` | This kind is not in the policy's allowed kinds. |
| `PILOT_OUTSIDE_ACTIVE_HOURS` | Outside the active hours. |
| `VEHICLE_NOT_ASSIGNED` | The vehicle is not assigned to this account. |
| `PILOT_DAILY_LIMIT` | The day's ramp limit is used up. |
| `PILOT_HOURLY_LIMIT` | The reply limit, or for creates the `creates_per_hour` cap, for the last 60 minutes is used up. |
| `PILOT_MIN_GAP` | The day's minimum gap since the account's last unattended create has not passed. |

Each admitted job gets a `pilot_usage` row, which the limits count, and a `PILOT_UNATTENDED_USED` audit entry. The
entry holds the kind, the payload hash, the ramp day, the count and the limit, never message text.

#### Start warm-up and the D48 defaults (D47, D48)

Start warm-up (the dealership setup page, or `POST /v1/admin/pilot/policies/:accountId/start-warm-up` with
`{skip_phase_1?: boolean}`, platform admins only) turns the posting switch on and the policy UNATTENDED, and fills the
D48 defaults only where nothing is saved:

| Field | D48 default |
| --- | --- |
| `daily_ramp` (27 entries, the last holds) | days 1-2: 0, days 3-7: 1, days 8-14: 2, days 15-27: 3 rising by one a day to 15 |
| `create_gap_minutes` (filled with the ramp) | days 1-2: 0, days 3-7: 1440, days 8-14: 120, days 15-27: 0 |
| `creates_per_hour` | 5 |
| posting windows | 07:00-10:00, 12:00-13:00, 17:00-19:00 |
| `replies_per_hour` | 0 |
| `allowed_kinds` | `CREATE_LISTING` |

`skip_phase_1: true` uses the same ramp and gaps without the first two days (day 1 is Phase 2). A saved ramp keeps its
gaps as saved (none if none), saved windows stay, and a saved cap stays. `WARM_UP_STARTED` records `limits`,
`defaults_applied` and `skip_phase_1`. In code, `warmUpPhase(policy, now)` gives the phase (1 to 4), the day in it and the ramp day,
with phase null for a policy that is not on the D48 ramp (full or skip variant). The phase-1 actions are the salesperson's, by hand; the system never does
them (`docs/specs/DEALERSHIP_SETUP_AND_WARMUP.md`). These are testmarket results; the rates are not verified against
live Facebook.

### Who uses the unattended path (task pil-4d)

The listing planner, the scheduled inbox sync and the automatic reply now ask for Facebook work through this policy.
This is SIMULATED wiring, tested on PGlite only. Per D40, no real Facebook account is run this way until the
unattended acceptance tests pass and the owner turns it on with `unattended-on`.

The policy is "in effect" for an account only when all of these hold:

- the cloud runs with `META_LISTER_PILOT_UNATTENDED=enabled`;
- the account's Facebook posting switch is on;
- its policy row is `UNATTENDED` with an `acceptance_ref`, and allows the kind.

If any of these is missing, nothing changes from before: the planner holds Facebook accounts with
`ACCOUNT_PLATFORM_GATED`, the scheduler skips them, no automatic reply is queued, and staff requests still need the
approval of the exact payload.

- **Planner (and APPROVE-mode approvals).** A pilot account is a candidate for a create only for a vehicle with an
  ACTIVE assignment to it and with `CREATE_LISTING` allowed. Every other rule (READY, device, in doubt, open and daily
  caps) still applies. The create is then checked against the policy (active hours, ramp, stops). A refused create is
  undone inside its own savepoint, so no listing, job or usage row is left behind. The plan is HELD with
  `NO_ELIGIBLE_ACCOUNT` and either `ACCOUNT_AT_DAILY_LIMIT` (ramp used up) or `ACCOUNT_PLATFORM_GATED` (any other
  refusal), and a later run tries again. Updates and retirements of Facebook listings stay gated.
- **Scheduled inbox sync.** A READY pilot account with the policy in effect gets `SYNC_INBOX` like an open-platform
  account. `SYNC_INBOX` needs no approval. It gets a `pilot_usage` row of kind `SYNC_INBOX`, which no create or reply
  limit counts. With that row, `claimJob` holds a scheduled sync that is still QUEUED when the policy goes back to
  SUPERVISED or the cloud starts without the setting. It goes out when both are on again, or staff cancel it. A staff
  `SYNC_INBOX` is not held: staff asking while a scheduled one waits get a read of their own.
- **Automatic reply.** On a READY pilot account whose policy allows `SEND_REPLY` and whose `auto_reply` is on, the
  newest unanswered buyer message gets the deterministic reply. It is a system `SEND_REPLY` admitted by the policy, so
  it counts against the hourly and daily limits. A paused account (NEEDS_ATTENTION after a security check or a
  restriction, or DISABLED) gets no automatic reply and uses none of the limits. So no reply is left waiting from the
  pause to go out after staff make the account READY again; the next inbox report after that asks for it. A refused
  reply is not queued: the message and the lead are kept, and a later inbox report of the same thread asks again.
  Nothing was sent, so that is not a retry. The model runtime is not used for pilot accounts.
- **Who opts in to automatic replies.** `auto_reply` belongs to each account (default on), not to the dealership. On a
  Facebook pilot account the opt-in is the policy: a platform admin turns unattended on with an `acceptance_ref`, and
  the policy must allow `SEND_REPLY` with a reply limit above 0 (the default is 0). The account's `auto_reply` set to
  off keeps its automatic replies off even then.

The rules on the worker side are unchanged. One account never runs two jobs at once: `claimJob` hands out nothing for
an account that has a CLAIMED or SENDING job, and the worker keeps its busy set. An UNKNOWN job is never handed out
again. Since D88 (2026-12-06) it holds only its own item until a read settles it: that car's listing waits as
`WAITING_RECONCILIATION`, and a reply's chat gets no later reply. The account goes on with its other work. Since D94 the
cloud looks by itself until it has a yes or a no, and after a no it tries again within the limits.

```sh
node ops/tools/meta-lister-admin.mjs pilot-policy show --account <account_id>
node ops/tools/meta-lister-admin.mjs pilot-policy set --account <account_id> --kinds CREATE_LISTING \
  --ramp '[{"CREATE_LISTING":1},{"CREATE_LISTING":2},{"CREATE_LISTING":3}]' --replies-per-hour 0 --active-hours 09:00-18:00
node ops/tools/meta-lister-admin.mjs pilot-policy unattended-on --account <account_id> --acceptance-ref "<where the passed acceptance run is recorded>"   # platform admins
node ops/tools/meta-lister-admin.mjs pilot-policy unattended-off --account <account_id> --reason "<why>"
```

`show` gives `unattended_effective`. It is true only when the row is UNATTENDED and the cloud runs with the setting on.

### Automatic vehicle assignment (task pil-4f)

Status: built and tested on the cloud only, against PGlite (SIMULATED). Nothing here is LIVE, and no test contacted
facebook.com, the G10 or cloudhost. Per D40 no real Facebook account runs unattended until its acceptance tests pass
and the owner turns it on. Results are testmarket only until O01/O02 open.

`META_LISTER_PILOT_AUTO_ASSIGN=enabled` lets the listing planner assign vehicles itself, so staff do not have to assign
each one with `pilot-assign`. It is off by default. Absent, empty or `disabled` keeps the behaviour above exactly; any
other value stops the start (exit 2) without showing the value. It acts only when the cloud also runs with
`META_LISTER_PILOT_UNATTENDED=enabled`. The `cloud features` line shows `"pilot_auto_assign":"on"` only when both are on.

What it does:

- The planner looks at a vehicle it would create a listing for that has **no ACTIVE assignment** in its dealership.
- It may give that vehicle to a pilot account that is eligible exactly as an assigned one would be: its
  Facebook posting switch on, READY, its box online and not revoked, not in doubt, its policy UNATTENDED with
  an `acceptance_ref` and `CREATE_LISTING` allowed, inside its ramp, the daily and open caps and its active hours, and
  not already listing the vehicle.
- It chooses the account with the dealership's assignment strategy (`LEAST_LOADED` by default, or `ROUND_ROBIN` or
  `PINNED`).
- It creates the assignment as the system principal (`assigned_by` `listing-planner`, never `allow_duplicate`), in the
  same transaction and savepoint as the create. The assignment is audited `PILOT_ASSIGNED_AUTO` with the account, the
  vehicle and the strategy. The create then goes through the unattended policy as above, with its `pilot_usage` row
  and its `PILOT_UNATTENDED_USED` entry.
- If the policy refuses the create (ramp used up, outside active hours, a stop), the assignment is undone with it, and
  the strategy picks the next eligible account. If none is left, the plan is HELD as before and a later run tries
  again.

What it does not do:

- It never moves an ACTIVE assignment, whether staff or the planner made it. A vehicle assigned by hand stays with
  that account, also while that account cannot take it. Staff assignments always win.
- It never assigns a vehicle to two accounts. The database index `pilot_assignments_one_active` decides a race: a
  planner run that loses it creates nothing, and the next run uses the winner's assignment.
- It never sets `allow_duplicate`, and it never touches approvals, limits, the ramp, UNKNOWN outcomes or the
  identity hold.
- An `ENDED` assignment is history. A vehicle whose assignment staff ended may be assigned again automatically.

To turn it off, unset `META_LISTER_PILOT_AUTO_ASSIGN` (or set it to `disabled`) and restart the cloud. Assignments the
planner already made stay ACTIVE, like hand ones. Staff end them with `pilot-unassign`, and queued creates still go
out within the policy. Turning `META_LISTER_PILOT_UNATTENDED` off stops it too.

### Who may do what

- **Tenant admins and platform admins** may assign vehicles, end assignments, set limits and turn unattended off.
- **Only a platform admin** may turn unattended on or allow a duplicate.
- **An operator** gets 403 `ADMIN_ONLY`.
- **Another tenant** gets 404.
- **An account that is not a listed Facebook pilot account** gets 409 `NOT_A_PILOT_ACCOUNT`, except for ending its
  ACTIVE assignments (pil-4c).

Every change is audited: `PILOT_VEHICLE_ASSIGNED`, `PILOT_VEHICLE_UNASSIGNED`, `PILOT_POLICY_SET` (before and after),
`PILOT_UNATTENDED_ON` (with `acceptance_ref`) and `PILOT_UNATTENDED_OFF` (with the reason). No secret appears in them.

| CLI | Endpoint | Body |
| --- | --- | --- |
| `pilot-assign` | `POST /v1/admin/pilot/assignments` | `{account_id, vehicle_id, note?, allow_duplicate?}` |
| `pilot-unassign` | `POST /v1/admin/pilot/assignments/:id/end` | `{note?}` |
| `pilot-policy show` | `GET /v1/admin/pilot/policies/:accountId` | none |
| `pilot-policy set` | `PATCH /v1/admin/pilot/policies/:accountId` | `{allowed_kinds?, daily_ramp?, replies_per_hour?, active_hours?, active_windows?, creates_per_hour?, create_gap_minutes?, acceptance_ref?}` (the CLI sends neither `acceptance_ref` nor the D48 fields yet) |
| `pilot-policy unattended-on` | `POST /v1/admin/pilot/policies/:accountId/unattended-on` | `{acceptance_ref}` |
| `pilot-policy unattended-off` | `POST /v1/admin/pilot/policies/:accountId/unattended-off` | `{reason}` |
| (none) | `POST /v1/admin/pilot/policies/:accountId/start-warm-up` | `{skip_phase_1?}` (platform admins only) |

### The dashboard page (task dsh-2)

Admins can do everything the pilot CLI does for an account from the dashboard: Accounts → **Posting controls**
(`/admin/accounts/:id/posting`, shown for the listed Facebook pilot accounts). The page calls the same services as the
routes above, so the rules, refusals and audit events are the same. It adds no rule of its own. It shows:

- **The policy**: mode, allowed kinds, replies per hour and active hours.
- **Today**: the ramp day and, for each kind, the day's unattended count against that day's limit. Both are counted in
  the dealership's time zone, the way `admitUnattendedWork` counts them.
- **The daily ramp** as a table.

It has these forms:

- **Change the policy.** You type the ramp as plain per-day numbers ("1, 2, 3"). A kind's last number holds for the
  later days. A platform admin can also add a new acceptance reference: it keeps unattended on and restarts the ramp
  at day 1 today. Wider limits without one turn unattended off.
- **Unattended on** (platform admin, with the acceptance reference typed) and **unattended off** (any admin, with a
  reason).
- **Assign a car** and **End assignment**.
- **Preview** of one create, update or retire. It shows every payload field, the canonical JSON and its sha256. Then
  **Approve** (1 to 60 minutes) and **Request**, which opens the job.

Operators get 403 on the page and on every form except Request. Request calls the request services, which allow any
staff role and refuse pilot work without an approval. Every form needs the CSRF value.

The dashboard also has these pages:

- **Rename** on Accounts and on Devices: `renameAccount` and `renameDevice`, audited `ACCOUNT_RENAMED` and
  `DEVICE_RENAMED`.
- **Alerts** (`/admin/alerts`): the open alerts and the mutes in force, with mute and unmute forms for admins
  (`muteAlerts` and `unmuteAlerts`, audited `ALERTS_MUTED` and `ALERTS_UNMUTED`).

Tests: `test/cloud.dashboard-pilot.test.ts` (PGlite, testmarket only).

### Cities per account (task cty-1, D46)

Admins keep, for each salesperson account, an ordered list of the cities its listings may name. Each new listing of
that account takes the next active city into the payload's optional `listing.location`.

- **The list.** 2 to 80 characters per city: letters (any script), spaces and `. , ' -`. Blanks around a city are
  trimmed. At most 20 cities per account, no two the same (ignoring case). The order is kept. An inactive city stays on
  the list and is skipped. Any other input is refused with 400 `INVALID_INPUT` and nothing changes. The table
  `account_cities` (migration 0028) is scoped by tenant, dealership and account, and its CHECK refuses a bad label
  (including a backslash) even past the service.
- **Who.** Tenant and platform admins change the list. Each change is audited as `ACCOUNT_CITIES_SET`, with the list
  before and after. Operators may read it but get 403 `ADMIN_ONLY` if they try to change it. Another tenant's account
  is a 404 `NO_SUCH_ACCOUNT`.
  - Route: `GET` or `PUT /v1/admin/accounts/:accountId/cities`, with the body `{"cities": [{"label": "Austin",
    "active": true}, ...]}`. A PUT replaces the whole list.
  - Dashboard: the **Cities** section of the posting page (`/admin/accounts/:id/posting`) shows the list, the next
    city, and a form with one row per city.
- **The rotation.** The pointer, `account_city_rotation.last_position`, is the position of the city the last new
  listing took. Every create locks it `FOR UPDATE`. The create then takes the first active city after it, wrapping
  round to the top. The pointer moves only when the create opens a job, in the same transaction. So two racing creates
  take two different cities. A refused create (not ready, sold, paused, no approval, limit reached) takes nothing, and
  so do a deduplicated repeat and a preview. When the list changes, the pointer moves to wherever the city the last
  listing took now stands (ignoring case), so a reorder never repeats or skips a city. If that city was removed, the
  next city is the first one that followed it in the old order and is still on the list and active. If none of the old
  list is left, the rotation starts again from the top.
- **One listing, one city.** Asking again for the same car returns the same job and city. A create that a stop or a
  failure reopened keeps its earlier city while that city is still active. A requeue after reconciliation reuses the
  same payload. The rotation never makes a second listing of a car: one listing per vehicle per account, approvals,
  the ramp and daily limits (D48, which replaced D43's 2-a-day: Phase 1 two days of 0 new listings, in which the operator does only SAVE_LISTING (2 a day) and JOIN_GROUP (up to 3 a day) under D49, then 1, 2, and 3 up to 15 a day, at most 5 an hour, windows 07:00-10:00, 12:00-13:00, 17:00-19:00, see `docs/specs/DEALERSHIP_SETUP_AND_WARMUP.md`), one active job per account, UNKNOWN handling, pauses and the identity hold are all
  unchanged.
- **The approval covers the city.** The preview shows the city among its facts ("City"), in the payload fields and in
  the canonical JSON, so the sha256 the owner approves includes it. If another listing takes that city between the
  preview and the request, the request still carries the approved city: on a pilot account, a create checks which of
  the account's active cities gives a payload with an unused, unexpired approval, keeps that city, and moves no
  pointer. The sha check is unchanged: the request carries only an approved payload. If the admin has made the
  approved city inactive since then, it is not kept, the payload no longer matches, and the request is refused. Preview
  again.
- **No cities, no change.** An account without an active city gets no `location` key. Its payload bytes and hash are
  exactly those of before. Update and retire packages carry no location.
- **Not yet typed into Facebook.** This task only puts the city in the cloud's payload. The worker does not set the
  location field of the selling form yet: that is task cty-2. Until then, an approved city is not applied on Facebook.

Tests: `test/cloud.account-cities.test.ts` (PGlite, testmarket only).

### Stops

The existing controls stop new Facebook pilot work in both modes:

- **Account pause.** A session problem pauses the account (NEEDS_ATTENTION). A paused account is not READY, so staff
  and the system get 409 `PLATFORM_NOT_OPEN`.
- **Facebook identity hold** (task str-9, fake-Facebook tests only). When the selling page shows "Confirm your identity to publish", the Store-UI create refuses before anything is filled (FAILED_NOT_SENT, code `FACEBOOK_IDENTITY_CONFIRMATION_REQUIRED` in the worker log) and the account is paused as CHALLENGED, the security-check path; after a Publish or in a reconcile lookup the outcome is unchanged and the evidence notes `identity_hold: true`. The worker never clicks the notice or opens Facebook's identity flow: the salesperson confirms on Marketplace > Selling, then staff check the sign-in again.
- **Dealership or platform pause** (ops-3: `POST /v1/admin/controls/pause` and the dashboard). A new create, update,
  retire or reply on a pilot account is refused with 409 `WORK_PAUSED` when it is asked for, in both modes (pil-4c).
  Nothing is created, and the owner's sha256 approval stays unused, so it still works after the resume if it has not
  expired. As the second line, `claimJob` hands no side-effect job queued before the pause to the box while it is on.
  After resume, the queued jobs are handed out as usual. Testmarket requests are not refused at request time; their
  jobs wait at `claimJob` as before.
- **Unattended off.** When the setting is unset (and the cloud restarted) or the policy is turned off, jobs the
  unattended policy queued wait, QUEUED and untouched, until both are on again or staff cancel them.

## Health signals for pilot accounts (task pil-4e)

Status: SIMULATED, tested on PGlite with an injected clock (`test/cloud.pilot-health.test.ts`). Testmarket only.

The health report (`GET /v1/admin/health`, `src/cloud/services/health.ts`) adds these signals for the accounts whose
Facebook posting switch is on (before D47: the accounts named by the retired pilot settings). They only report. None of
them pauses, retries or changes an account; the stops above and the M10 account pause stay as they are. While no
account is switched on the report adds nothing and reads no other pilot table, so it is the same as before pil-4e.

| Code | When |
|---|---|
| `SESSION_CHECK_OVERDUE` | A READY listed Facebook account had no verified inbox sync or session check within the limit (12 h by default), as testmarket accounts already had. |
| `PILOT_JOBS_FAILED` | Listing jobs (create, update, retire) and `SEND_REPLY` jobs of this account failed in the failure window (24 h by default). A failure a later verified job for the same target settled is not counted. The dealership-wide `LISTING_JOB_FAILED` is unchanged. |
| `PILOT_UNATTENDED_IN_EFFECT` | The setting, the list and the policy row (UNATTENDED with an acceptance reference) all hold: the system queues work for this account without a person. Shows the ramp day and the allowed kinds. A warning, so it is always seen. |
| `PILOT_DAILY_LIMIT_REACHED` | Today's ramp limit of an allowed kind is used, counted in the dealership's local day as the policy counts it. |
| `PILOT_HOURLY_LIMIT_REACHED` | `replies_per_hour` replies were used in the last rolling hour. |
| `PILOT_JOBS_HELD` | Queued jobs the unattended policy let through wait because the setting or the policy is off, or (a reply) because the account is not in AUTO (#458) (the `claimJob` hold of pil-4d, `unattendedHeldSql`). The fresh try of a reply a person approved is not counted (#473). |
| `PILOT_ACCOUNT_NOT_LISTED` | Queued jobs of a Facebook account whose Facebook posting switch is off. The box is never given them. Only reported while at least one account is switched on. (The reason text still says "not in the pilot list".) |
| `PILOT_VEHICLE_NOT_ASSIGNED` | While the policy is in effect with `CREATE_LISTING`, vehicles whose create plan the planner holds with this account refused (`ACCOUNT_PLATFORM_GATED`) and that have no ACTIVE assignment to it. #503: with automatic assignment on (both settings), a vehicle with no ACTIVE assignment in its dealership is left out while the account's policy refuses a new listing now (`unattendedRefusal`: outside the posting windows, at the day's limit, the hourly cap or a gap, the stopped-creates brake, a pause): the planner assigns it by itself once the account may post, so it is not waiting for staff. Reason: "N vehicles waiting to be listed are not assigned to X. X lists them only once staff assign them." |
| `PILOT_WAITING_FOR_WINDOW` | #503: the vehicles left out above while the account is outside its posting windows. Says when new listings can start, in the dealership's time zone: the next window start today while today's limit is not used up, else the first window of the next day whose ramp allows a new listing. Only the windows and the day's limit are counted, not the hourly cap, a gap or the stopped-creates brake; nothing is shown when no day of the ramp allows a new listing. Reason: "N vehicles waiting to be listed by X wait for the next posting window. New listings can start tomorrow at 07:00 (America/Chicago time). Nothing needs doing." |

All of them are warnings and link to `/admin/accounts` or the job. The counts above use the report's clock; the limit
signals count `pilot_usage` the way the unattended path does.

Limits of this first version:

- A `VEHICLE_NOT_ASSIGNED` refusal is rolled back and not stored anywhere. `PILOT_VEHICLE_NOT_ASSIGNED` therefore
  counts the held create plans the planner refuses again on every run, not each refusal. A refusal of a staff request
  shows only as the 409 that staff saw.
- A failure reason is shown only when it is a code (capital letters, digits, `_`). Free text could hold a reply or a
  token, so it is replaced by "no failure code". The acceptance reference is never read, only whether it is set.

## Phase 1 action kinds (D49; cloud side: task pil-phase1-saves-groups-cloud)

During warm-up Phase 1 (the first 2 days after Start warm-up) an account saves a few vehicle listings of its city and
joins the dealership's Facebook groups instead of posting. No likes, comments or messages. The cloud side is built: the
kinds, the gate, the planner pass, the group list and the result handling. The worker side (what the box does in the
browser) is a separate task. Results are testmarket only; O01/O02 are unchanged.

**The kinds** (`src/shared/protocol.ts`, command envelope version 1, added without changing the version):

| Kind | Payload | Result kept |
|---|---|---|
| `SAVE_LISTING` | the account, `location` (the account's first active city), `category: "vehicles"`, `n` (the save's number on the dealership's local day) | `saved_listing_id` only (digits, `SAVED_LISTING_ID`) |
| `JOIN_GROUP` | the account, `group_id`, `group_url` | `join_state` only: `JOINED`, `REQUESTED`, `NEEDS_PERSON` or `NOT_AVAILABLE` |

Both are side-effect kinds: a durable attempt before the send, `UNKNOWN` when in doubt, settled only by
`VERIFY_OPERATION`, never sent again blindly. A save's operation and target key is
`save_listing:<account>:<YYYY-MM-DD>:<n>`, so a save in doubt holds only itself. A join's key is
`join_group:<account>:<group>`, so an account asks to join a group once. Facebook accounts only (409
`NOT_A_FACEBOOK_ACCOUNT`).

**What the cloud stores.** A VERIFIED completion and a reconciliation's `target_result` keep only the field above (plus
`already_done: true` when sent). Anything else the worker reports is dropped: the seller's name, the title, a group's
members or admins. A result without a valid field is 400 `MISSING_SAVED_LISTING_ID` or `BAD_JOIN_STATE`. An UNKNOWN
completion of a Phase 1 kind stores `{}`, and an inconclusive verification audits only `{present, matches}`. A
VERIFIED join (or its reconciliation) records the account's state for the group in `account_group_joins`.

**The gate.**

- Both kinds need the account's Facebook posting switch on.
- Only the system principal through the unattended policy queues them. There is no owner approval for them: a staff
  request is 409 `PILOT_APPROVAL_REQUIRED`.
- The unattended admission applies: the kind must be in `allowed_kinds`, and the request must fall inside the posting
  windows and within today's ramp limit of the kind. One shared gap of `PHASE1_GAP_MINUTES` (30) separates any two Phase
  1 actions of an account. Creates are not counted in it, and the create hourly cap and create gap do not count saves or
  joins.

**The capability gate.**

- The cloud refuses to queue a Phase 1 job (409 `BOX_NOT_CAPABLE`) unless the box's last heartbeat lists
  `phase1_v1` in `capabilities`.
- `claimJob` never hands a Phase 1 job, or the verification of one, to a box that does not report it. An older worker
  is therefore never given a kind it does not know.

**The defaults.** Start warm-up (D48) now fills `allowed_kinds` with `CREATE_LISTING`, `SAVE_LISTING` and `JOIN_GROUP`.
Its ramp gives days 1-2 `SAVE_LISTING: 2, JOIN_GROUP: 3` (and `CREATE_LISTING: 0`), and every later day 0 saves and 0
joins. The skip-Phase-1 variant allows `CREATE_LISTING` only. The dashboard still names the phases of a ramp saved
before D49 (new listings only). These are configuration, not a proven safe rate.

**The Phase 1 pass** (`src/cloud/services/listing-planner/phase1.ts`, run for each dealership by `planAllDealerships`
after the listing plan; only with `META_LISTER_PILOT_UNATTENDED=enabled`). It visits each Facebook account with a pilot
policy, oldest first:

- **Held with a plain code:** `POSTING_OFF`, `NOT_UNATTENDED`, `IDENTITY_HOLD` (Facebook asks the owner to confirm the
  identity), `NOT_READY`, `BOX_OFFLINE` (no heartbeat within 60 s), `BOX_NOT_CAPABLE`.
- **Skipped silently:** when today's limits of both kinds are 0 or the policy allows neither, and while a Phase 1 job of
  the account still waits in the queue.
- **Held with the kind:** `SAVE_LISTING` `NO_CITY` (no active city); `JOIN_GROUP` `NO_GROUPS` (the dealership lists
  none) or `NO_GROUPS_LEFT` (the account has tried every active group). A group counts as tried when it has a join row
  or a join operation that is not CANCELLED, so an UNKNOWN join is left to reconciliation and never asked for again.
  `NEEDS_PERSON` and `NOT_AVAILABLE` are never retried automatically.
- **At most one job per account and pass:** a save while today's saves are under the limit, otherwise a join of the
  oldest untried active group. A refusal by the admission (window, limit, gap) undoes only that job, and the next pass
  asks again; nothing was sent.

The report line of `planAllDealerships` adds `phase1Queued`. A Phase 1 failure fails only that dealership's Phase 1
pass (`phase 1: ...`), not its listing plan.

**The group list** (migration `0032_facebook_groups`, `src/cloud/services/facebook-groups.ts`):

| Route | Who |
|---|---|
| `GET /v1/admin/dealerships/:dealershipId/facebook-groups` | any staff member of the tenant; each group with the join state of each account |
| `POST /v1/admin/dealerships/:dealershipId/facebook-groups` `{ url, name? }` | platform admin or the tenant's tenant_admin (403 `ADMIN_ONLY` otherwise) |
| `PATCH /v1/admin/dealerships/:dealershipId/facebook-groups/:groupId` `{ name }` | same |
| `POST /v1/admin/dealerships/:dealershipId/facebook-groups/:groupId/remove` | same; deactivates, the join states stay |

Rules for the group list:

- A group is named only by `https://www.facebook.com/groups/<id or slug>` (400 `BAD_GROUP_URL` otherwise).
- It is listed once per dealership, compared without case (409 `GROUP_ALREADY_LISTED`). Adding a removed group again
  re-activates the same row.
- There are at most 200 groups per dealership (409 `TOO_MANY_GROUPS`).
- Another tenant's dealership or group, or a group under another dealership's path, is 404.
- Changes are audited as `FACEBOOK_GROUP_ADDED`, `FACEBOOK_GROUP_RENAMED` and `FACEBOOK_GROUP_REMOVED`.

**Still to be handled outside this task.** These belong to the worker side:

- A group that needs membership answers or more than a plain Join is left for a person (`NEEDS_PERSON`).
- A checkpoint, restriction or identity screen pauses the account.
