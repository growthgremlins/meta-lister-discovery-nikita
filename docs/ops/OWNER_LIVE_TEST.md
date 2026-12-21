# Owner live test: the first Facebook acceptance run on the owner's own account

**Status: NOT RUN. Testmarket only until O01 and O02 open.** Nothing here has run on the G10, cloudhost, Tailscale or
Facebook. `OPEN_PLATFORMS` is `{'testmarket'}` (`src/cloud/services/jobs.ts:223`). The planner and scheduler are refused
`PLATFORM_NOT_OPEN` for a Facebook account (`src/cloud/services/jobs.ts:230-233`), but a **staff** request is not checked
(`src/cloud/services/jobs.ts:171-177`). What stops a Facebook publish, inbox read or reply today is the worker: its Facebook
adapter implements the session check only (`src/worker/adapters/facebook.ts:76-90`). Beyond that, the stop is the owner's
written O01/O02 approval in section 5.

Owner instruction, 2026-11-16: the first live test uses the **owner's own Facebook account** and **one explicitly
approved dealership vehicle**. The dealership salesperson stays the eventual operator, is **not** signed in for this
proof, and nothing of that salesperson's intended account is created, changed or reused. That later enrollment is
`docs/ops/FOUNDER_B_LIVE_ACCEPTANCE.md`. This page adapts it and `docs/ops/PILOT_DEALER_PILOT.md`; it does not repeat them.

Holds no key, token, password, address or person's name. Values are `<placeholders>`. Anything outside this repo is
**UNVERIFIED**, with what would verify it.

Citations: `path:line` is this repo; `PL:` is `docs/ops/PILOT_DEALER_PILOT.md`; `CLA:` is `docs/ops/FOUNDER_B_LIVE_ACCEPTANCE.md` (line numbers of that file with its pointer line at the top, as in this commit); `app:` and `ext:` are the dreidas-app and extension repos as in `PL:13-27` (read-only, not re-read here).

## 1. Account mapping: a new account, separate from every other

| Item | Value | Cite |
|---|---|---|
| Display name | `Owner pilot (Facebook)`. Role only; no personal name or handle in any doc | |
| Platform | `facebook_marketplace`, base URL exactly `https://www.facebook.com`, handle = the owner's profile link, kept normalized | `src/cloud/services/accounts.ts:63-79` |
| Device | the pilot box `dev_0mw6bg93a33385620bb2d1b82` (UNVERIFIED that it is under the Pilot Dealer dealership: `CLA:82` check 0.5, `admin.sh diagnose`) | `CLA:48` |
| Starts as | `PENDING_ENROLLMENT` | `src/cloud/migrations/0001_init.ts:87-88` |

**Precondition: the Facebook sign-in setting is on at both ends.** The cloud runs the W3 release with
`META_LISTER_FACEBOOK_SIGN_IN` exactly `enabled` in `cloud.env` (read when the container is created; `docker restart` does
not reload it: `CLA:117-118`, `:122`), and the worker's drop-in says the same (`CLA:146-148`). Any other value is off
(`src/shared/protocol.ts:236-248`, `docs/ops/FACEBOOK_SIGN_IN.md:29-31`). Off, the address and handle rules and the READY
refusal below do not run, and a hand `ready` marks the account READY (`src/cloud/services/accounts.ts:24`, `:92-102`), so
**never** use the hand-`ready` probe of `CLA:131-132` on this account. Read-only checks, **UNVERIFIED** (not run):
`docker exec meta-lister-cloud printenv META_LISTER_FACEBOOK_SIGN_IN` (container name: `ops/pilot-linux/cloud-lib.sh:13`)
prints `enabled`; on the VM `systemctl show meta-lister-worker.service -p Environment | tr ' ' '\n' | grep '^META_LISTER_FACEBOOK_SIGN_IN='`
prints `...=enabled`. Anything else: stop.

**The commands.** `admin.sh add-account` makes testmarket accounts only: it hard-codes `platform: 'testmarket'`
(`ops/tools/meta-lister-admin.mjs:345`) and refuses a Facebook address (`:126-127` in `testmarketUrl`, pattern at
`:51`). So on cloudhost, with the `api POST` wrapper of `CLA:59-65` (the token stays in the subshell; nothing is printed).
**`"auto_reply":false` is required.** It defaults to true (`src/cloud/migrations/0001_init.ts:90`,
`src/cloud/services/accounts.ts:49`), and while it is true an inbox sync queues a reply on its own
(`src/cloud/services/inbox.ts:72-92`). It is written only at create (`src/cloud/api/admin-api.ts:35`, `:148`), so set it here:

```bash
bash ~/meta-lister-pilot/admin.sh accounts          # BEFORE: note the existing account ids; none is changed below
api POST /v1/admin/accounts '{"device_id":"dev_0mw6bg93a33385620bb2d1b82","display_name":"Owner pilot (Facebook)","platform":"facebook_marketplace","platform_base_url":"https://www.facebook.com","external_handle":"<owner profile link>","auto_reply":false}'
bash ~/meta-lister-pilot/admin.sh accounts          # AFTER: exactly one new account_id, <OWNER_ACC_ID>; all others unchanged
```

Pass: 201, a new `acc_...` id, `PENDING_ENROLLMENT`, and **`"auto_reply":false` in the 201 answer** (the stored row:
`src/cloud/services/accounts.ts:37-53`, `src/cloud/api/admin-api.ts:140-150`). `admin.sh accounts` does **not** print the field
(`ops/tools/meta-lister-admin.mjs:192-201`, `:353`); the dashboard's `Replies` column does, as its
"Auto reply setting: Yes/No" line (`src/cloud/dashboard/accounts-page.ts`, `replyModeCell`). **Stop on `"auto_reply":true`: run nothing past row 2**; the owner
decides. Stop on `FACEBOOK_ADDRESS_NOT_ALLOWED` or `FACEBOOK_HANDLE_INVALID`: they exist only with the setting on at the cloud
(`src/cloud/services/accounts.ts:24`, `:69`, `:74`), so a clean 201 does not show it is on; the precondition does. Never run
`rename-account`, `move-account`, `enable-account` or `ready` on any other account.

**Why it is separate** (everything keys on `account_id`):

| What | Where it is keyed | Cite |
|---|---|---|
| Profile directory | `<profiles dir>/<account_id>`: on the VM `/var/lib/meta-lister-worker/profiles/<OWNER_ACC_ID>` | `src/worker/browser.ts:93-95`, `src/worker/main.ts:99`, `src/ops/profile-anchor.ts:60`, `:393` |
| Profile lock anchor | one root-owned anchor per profile, granted by the cloud's signature for this account id | `src/ops/profile-anchor.ts:385-394` |
| Enrollment (sign-in) rows | `enrollment_sessions.account_id`; one open sign-in per account and per device | `src/cloud/migrations/0002_enrollment.ts:15`, `:31`, `:33` |
| Audit rows | `audit_events.target`, with the link and sign-in actions | `src/cloud/migrations/0001_init.ts:241-250`, `docs/ops/REMOTE_SIGN_IN.md:55-58` |
| Dashboard / jobs | the `accounts` row; one device per account | `src/cloud/migrations/0001_init.ts:78-93` |

**Status.** The account stays non-READY until sgn-1's identity check passes. **With the setting on** (the precondition
above), a Facebook account is never made READY by hand (`READY_NEEDS_SESSION_CHECK`,
`src/cloud/services/accounts.ts:92-93`); only a session check that finds the expected profile signed in does it
(`docs/ops/FACEBOOK_SIGN_IN.md:14-16`, `:138`). With it off, `ready` would mark it READY (`src/cloud/services/accounts.ts:96-102`),
which is why row 2 checks the setting. No salesperson account exists on the box today (`PL:318`); none is created here.
The box is single-sign-in: while the owner signs in, no other sign-in runs on the device
(`src/cloud/migrations/0002_enrollment.ts:33`).

## 2. Authorization checklist (before anything is published)

| # | Item | Done |
|---|---|---|
| 2.1 | **Written Pilot Dealer permission** naming this Facebook account (by role and profile link) **and the one VIN**, kept in the issue (no personal data in git). The requirement is the owner's instruction of 2026-11-16 (top of this page): owning the Facebook account gives **no** permission to advertise a dealership vehicle. **No repo record type exists yet for an account-and-VIN permission.** D24's `authorization_note` covers only reading the dealership's public inventory website (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:33`, `src/cloud/migrations/0010_inventory.ts:43-45`, `docs/ops/DEALERSHIP_ONBOARDING.md:18`); it is **not** this permission. The permission is named in the approval of step 7 | [ ] |
| 2.2 | **Seller representation.** Marketplace shows the owner's personal profile as the seller (UNVERIFIED: Facebook behaviour; verify by looking at the listing preview on the first approved run). The listing text must say whose vehicle it is and who is offering it. The owner and the dealership choose the wording; it is shown with the payload in the run (step 7) | [ ] |
| 2.3 | **Facts from the approved inventory record only:** price, mileage and photos for that VIN. Nothing is typed, estimated or edited by hand. The platform does not read dealer inventory (`PL:316`), so the owner and the dealership confirm each value against the record | [ ] |
| 2.4 | **Facebook's own rules** for a personal profile listing a dealership vehicle are external and **UNVERIFIED**. Verify: the primary Facebook Marketplace policy text, read by the owner before step 7. Owner consent does not prove platform authorization (CLAUDE.md) | [ ] |
| 2.5 | O01 opened by the owner for this one publish, in writing. In code it gates only the planner and scheduler (`src/cloud/services/jobs.ts:223`, `:230-233`), not a staff request (`:171-177`), so this written approval is the gate for this run | [ ] |
| 2.6 | The disclosures of section 4 read and approved by the owner (O06, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:53`) | [ ] |

Unchecked or unclear: stop. The run does not start.

## 3. The owner's key

- **Created by dreidas-app staff** through the existing licensing system, as an **internal** key with **auto = false**.
  Never pasted in chat, a log, a commit, a ticket or a screenshot (`PL:131-155`). Delivered by the one-time link
  (`PL:104-111`); marking it internal is a staff step (`PL:123-129`).
- **Verify with doc-4's read-only queries** (`PL:157-198`, queries 1 to 3): `auto_global.enabled = false`; no Pilot Dealer
  `auto_settings` row or both false; the owner's key `active = true`, `internal = true`, `auto = false`,
  `auto_consented_at` null. Paste ids only, never the key. Production state is **UNVERIFIED** until they are run.
- **The legacy scheduler stays off.** An internal key never gets `auto` set, and the planner loops only over keys with
  `auto` and consent (`PL:71-81`, `app:0025_auto_posting.sql:335`, `:958-968`, `:1048-1060`). `auto` set by raw SQL
  would still be planned, so `auto = false` is checked, not assumed (`PL:78-81`).
- **Extension build:** cycle3 / bridge-harden `b79675b` or later, with no `bootAuto` and no `alarms` permission
  (`PL:244-257`). **UNVERIFIED here (extension repo):** read the loaded extension's manifest on the VM and the build id.
- **Only this platform's cloud creates the listing job**, with a per-publish owner approval (`PL:236-243`). The extension
  is an executor only. No `auto_*` call is ever made (`PL:263-265`).
- Activation uses `META_LISTER_EXTENSION_ACTIVATION_URL` on the worker, exactly `chrome-extension://<32 letters a-p>/<path>.html`
  (`src/shared/protocol.ts:257`, `:264`). It is offered only in a Facebook sign-in viewer, before **I'm signed in**
  (`src/worker/enrollment.ts:184`, `CLA:340-352`). The owner types the key themselves.

## 4. O06 disclosures for the account owner: **DRAFT for the owner's own approval**

> **DRAFT. Not approved. This is not a salesperson's consent form and is not sent to anyone else.** The owner reads it
> before sign-in and records approval in the issue. Each line cites its source or is marked UNVERIFIED.

| Topic | What is true | Cite |
|---|---|---|
| **Where the session lives** | One Chromium profile for this account only, on the G10's VM: `/var/lib/meta-lister-worker/profiles/<OWNER_ACC_ID>`, owned by the worker's system account. Cookies are in `Default/Cookies`. A person with sudo on the VM can read it; an administrator of the G10 controls the VM and its snapshots | `src/ops/profile-anchor.ts:60`, `:393`; `docs/ops/G10_DAY1_RUNBOOK.md:239-242`, `:430-436`; `PL:389-392` |
| **What passes through the cloud relay** | You sign in through a one-time link. Screen pictures and every keystroke pass through the cloud: **the Facebook password and the extension key too**. They are held in memory only, never written to a database, log or file. The key field is plain text, so pictures can show the key (UNVERIFIED for the current extension: `ext:src/panel/view/screens.ts:29-35` at the time of `PL`; verify by looking at the activation page) | `docs/ops/FACEBOOK_SIGN_IN.md:168-170`; `docs/ops/REMOTE_SIGN_IN.md:59-60`; `PL:139-149` |
| **Logs** | The link, the binding, the socket ticket, typed text and screen pictures are never logged or stored. Tests on testmarket and local fakes (SIMULATED) check that a fixture password, code, link tokens and binding secrets appear in no database table, cloud log, worker log or journal, test output or run file, and that no profile's saved-password store holds the password. **UNVERIFIED for this run:** no test used real Facebook, the G10 or a real extension-key entry. The evidence scan (`scan.sh`) finds the pilot cloud's known tokens and, by pattern, private keys, `tm_sid` cookie values, bearer tokens and password fields: **not an arbitrary typed password or a Facebook cookie** | `docs/ops/REMOTE_SIGN_IN.md:59-60`; `docs/ops/FACEBOOK_SIGN_IN.md:170`, `:173-175`; `test/e2e.remote-facebook-sign-in.test.ts:842-907`; `test/e2e.enrollment.test.ts:285-301`, `:533-565`; `scripts/pilot-secret-scan.ts:1-7`; `test/pilot.secret-scan.test.ts:48-59`; `CLA:419-420` |
| **Snapshots** | Snapshots of the VM exist: `day1-working` and `pre-release-<SHA7>` (kept at least 7 days). **Any snapshot taken after you sign in holds your live session**, like a password. Snapshots stay on the box. **None is taken after your sign-in without telling you first; the owner confirms this for the run** (today's procedures snapshot before every change: `PL:352`) | `docs/ops/G10_DAY1_RUNBOOK.md:512-518`; `docs/ops/PILOT_RELEASE.md:180-188`; `docs/ops/PILOT_OPERATIONS.md:71` |
| **Deletion** | (1) Log this device out in Facebook's security settings (UNVERIFIED: that Facebook lists the device and that this ends the session; verify with a session check afterwards, expecting `LOGGED_OUT`). (2) Turn the account off, then remove its profile folder by hand on the VM: there is **no deletion command or page** (`docs/ops/PILOT_OPERATIONS.md:258`), so an administrator runs `sudo rm -rf /var/lib/meta-lister-worker/profiles/<OWNER_ACC_ID>` with the account off and no browser open on it (`src/ops/profile-anchor.ts:393`). The root-owned anchor stays: it lives in `/var/lib/meta-lister-profile-locks`, apart from the profile, and the repo's tool never removes one (`docs/ops/PROFILE_LOCKS.md:16-17`, `:25`; `src/ops/profile-anchor.ts:42`, `:298-299`). (3) Revoke the key in dreidas-app. (4) Snapshots taken while signed in stay until deleted with the owner's go-ahead (`PL:349`, OWNER DECISION) | `docs/ops/PILOT_OPERATIONS.md:249-258` |
| **Disk security of the G10** | **Not encrypted.** The session and the device key are protected only by where the box stands (D23, `00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:32`; `docs/ops/G10_DAY1_RUNBOOK.md:123`). Whether anything has changed since is UNVERIFIED; verify with `lsblk -f` on the G10 host showing no `crypto_LUKS` | |
| **Revocation and stop** | "Turn off" on `/admin/accounts` or `admin.sh disable-account --account <OWNER_ACC_ID>` stops new jobs for this account (the ops-3 pause control). On the cloudhost cloud as of `6f6b6ea` one account cannot be turned off: start no job, check `/admin/jobs` for QUEUED ones, or `admin.sh revoke-device` stops the whole box. **Funnel off:** `bash remote-sign-in.sh off`, then `status` prints `REMOTE SIGN-IN FUNNEL: OFF`. Removing `facebook-sign-in.conf` on the VM makes the worker refuse any Facebook sign-in | `docs/ops/PILOT_OPERATIONS.md:178`, `:249-257`; `ops/pilot-linux/remote-sign-in.sh:2`, `:216`; `CLA:212-218` |

Also true: the cloud keeps the account's name, platform, normalized handle, status and audit rows
(`src/cloud/migrations/0001_init.ts:83-89`, `:241-250`), backed up every 6 hours for 7 days (D21,
`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:30`). The extension sends the key, the VIN, the price and the car
facts to the dreidas-app service (`PL:432-449`). If Facebook shows a security check, the account pauses and nobody
answers it for you (M10, `docs/ops/FACEBOOK_SIGN_IN.md:24`).

Owner approval: `DISCLOSURES APPROVED by the account owner on ____-__-__` in the issue (no personal data in git).

## 5. The supervised live run

Every row ends in **PASS, FAIL, BLOCKED or NOT TESTED**. Paste real output into a new
`00_COMMAND_CENTER/evidence/<date>-owner-live-test/` folder and run `bash ~/meta-lister-pilot/scan.sh <folder>` before
it leaves cloudhost (`CLA:419-420`). Never the link, the key, a password, a cookie, a token or a screen picture.

**Stop rules for the whole run.** Stop at once on a Facebook challenge or security check, an account restriction or
"disabled" page, an unclear permission, an uncertain side effect, or a failed identity verification (`WRONG_ACCOUNT`,
`CHALLENGED`, `LOGGED_OUT`: `docs/ops/FACEBOOK_SIGN_IN.md:138`). **Never bypass one**: no code typed for the owner, no
retry, no second link. Press **Cancel sign-in**, run `remote-sign-in.sh off`, leave the account where the cloud put it
(`CLA:300-301`, `:305-306`), and the owner decides. An UNKNOWN job is reconciled, never resent (`admin.sh reconcile`).

| # | Step | Who | Approval needed | Evidence | Stop rule | Result |
|---|---|---|---|---|---|---|
| 1 | W3 combined release (cloud + headed worker + remote enrollment + extension, **one manifest**) approved and deployed per `CLA:95-221` | ops agent | Owner: `APPROVED for release <SHA7>` in the issue (`CLA:78`) | `PILOT_RELEASE.md` step 7 files; `GET /v1/admin/accounts` shows no READY Facebook account first | Any red check; roll back one layer at a time (`CLA:199-210`). Blocked while Cycle 2 (headed) is not integrated | BLOCKED |
| 2 | Account created (section 1), **after** its precondition: the sign-in setting is exactly `enabled` at the cloud and the worker | operator | Sections 2 and 4 approved | the output of both setting checks; the `accounts` before and after; the 201 answer showing `"auto_reply":false` | Setting not `enabled`; any existing account changed; either error of section 1; **`"auto_reply":true`: run nothing past row 2** | NOT TESTED |
| 3 | Time-boxed Funnel window (ops-6): `remote-sign-in.sh on --minutes 60` | operator | Owner: `APPROVED window <date> <start>-<end> UTC` (`CLA:79`) | `on`, `status`, `off` output and the history log; phone check on mobile data | `REFUSED` (exit 2, nothing changed: `ops/pilot-linux/cloud-lib.sh:19-23`, `ops/pilot-linux/remote-sign-in.sh:32`); the public self-test failed (exit 1; the Funnel is turned off again, or, if that cannot be confirmed, the armed auto-off timer stays to do it: `remote-sign-in.sh:25-28`, `:463`); or the Funnel is already ON (`remote-sign-in.sh:343`, `CLA:83-84`). Never open it in advance | NOT TESTED |
| 4 | The owner signs in through the one-time link: **Sign in this account**, **Start sign-in**, **Authorized by**, one link, sent privately (`CLA:261-269`). Clocks: 30 min sign-in, 10 min idle, 2 min pickup (`src/cloud/services/enrollment.ts:32-38`) | owner | Owner is ready now, phone in hand | audit actions `REMOTE_SIGN_IN_LINK_CREATED`/`_USED` (database only) | Any page that is not Facebook's own password and code step; link used before it was sent | NOT TESTED |
| 5 | Extension activation on the activation page (sgn-3), in the same window, **after row 4 and before row 6** (`CLA:340-352`); doc-4 queries 1 to 3 re-run the same day | owner | Section 3 checks pasted; build `b79675b` or later read on the VM | the page reports the key valid (never the key); the manifest has no `alarms` | Key refused, page not the pinned one, tab leaves by itself (`CLA:364-365`). Row 6 never runs first: a later window on a READY account is refused (`src/cloud/services/enrollment.ts:165`) | BLOCKED (Cycle 3, UNVERIFIED) |
| 6 | **READY only after the identity check, and only after row 5:** the owner presses **I'm signed in** on their own home page; then a session check `api POST /v1/admin/accounts/<OWNER_ACC_ID>/session-check {"wait_seconds":90}` must answer `LOGGED_IN` and `READY` (`CLA:276-282`) | owner, operator | none beyond rows 4 and 5. If row 5 is BLOCKED, the owner first decides whether to sign in without activation (open decision 5) | the session-check answer, as it is | `ENROLLMENT_NOT_SIGNED_IN_YET`, `CHALLENGED`, `WRONG_ACCOUNT`, `LOGGED_OUT` (`src/cloud/services/enrollment.ts:64`, `:542`). Row 5 neither PASS nor decided by the owner: do not press **I'm signed in** | NOT TESTED |
| 7 | **The exact listing payload shown to the owner and approved:** VIN, price, mileage, photos, text (with the seller wording of 2.2) read side by side with the inventory record | owner, dealership | Owner and dealership each approve **this** payload; O01 for this one publish (2.5) | the payload as shown, and the approval line | Any value not in the record; wording unclear | BLOCKED (O01; the Facebook adapter has no `createListing`, `src/worker/adapters/facebook.ts:86`) |
| 8 | **One publish job**, VERIFY by reading the listing back | operator | Per-publish owner approval from 7 | job id, `VERIFIED` at attempt 1 | Any other state; UNKNOWN is reconciled, not resent; a duplicate means stop | BLOCKED (O01) |
| 9 | **Controlled inquiry** from another consenting real person, one message about that vehicle | that person, owner | That person's consent, told it is a test | the time sent | They see anything unexpected | NOT TESTED |
| 10 | **Inbox capture:** `sync-inbox --account <OWNER_ACC_ID> --wait` finds the thread | operator | O02 opened by the owner (`00_COMMAND_CENTER/DECISIONS_AND_NONNEGOTIABLES.md:49`) | thread count, no message text copied out | No inbox code for Facebook exists today: the adapter throws `PlatformNotSupportedError` (`CLA:377`; `src/worker/adapters/facebook.ts:89`) | BLOCKED (O02) |
| 11 | **One owner-approved reply**, text shown first (see the note under this table) | owner | Owner approves this reply; no reply AI (`CLA:379`) | the reply job `VERIFIED` | Reply differs from the approved text | BLOCKED until pil-3 integrates |
| 12 | **A real GHL appointment**, only if a real Pilot Dealer calendar exists, else BLOCKED (`CLA:378`, `docs/ops/GHL_PILOT.md`) | operator | D31 live workflow decision and a real calendar | the appointment id | No real calendar: do not use the test one | BLOCKED |
| 13 | **Windows development PC off, then a read-only job started from another device after it is off,** and the three checks below (procedure under this table, `CLA:385-399`) | owner | Owner: go for two more session checks of the owner's own profile (one before, one after shutdown) and for shutting the PC down | the three checks with times; the id and answer of the session check **started after shutdown** (check 4(c)) | Any check fails: something still depends on the PC. Write down what; turn the PC on only to find out (`CLA:398-399`). A check run before shutdown never counts as proof | NOT TESTED |
| 14 | **Funnel off:** `bash remote-sign-in.sh off`, then `status` | operator | none | `REMOTE SIGN-IN FUNNEL: OFF` | Not OFF: stop everything else and fix it first | NOT TESTED |

**Row 11 note.** The only code that queues a reply is the inbox sync's own auto-reply (`src/cloud/services/inbox.ts:72-92`;
`inbox.ts:80` is the only `SEND_REPLY` request in `src/`, by grep), and it is skipped when the account's `auto_reply` is
false (`inbox.ts:72`). So with `auto_reply` false (row 2) the cloud queues no reply by itself, and nothing here sends one
on request or after the owner's approval. Row 11 stays BLOCKED until pil-3 integrates; no reply goes out before then.

**Row 13 procedure** (the supervisor and every Claude session on the PC are development only; `CLA:389-399`):

1. **Warm-up only, not the proof.** From a shell on cloudhost opened from a device that is **not** the PC, run one
   session check of `<OWNER_ACC_ID>` before the PC goes off, to see the pieces work. A publish or reply job is never
   started for this row (O01, O02). Which job best proves "a job runs while the PC is off" is **UNVERIFIED**; the
   session check is the only read-only one this page names.
2. On the PC, stop: the program supervisor, every Claude session, any SSH session or tunnel to cloudhost, the G10 or the
   VM (for example `ssh -N -L 127.0.0.1:18443:127.0.0.1:8443 ...`), and any staff browser tab on the dashboard. Then shut
   the PC down.
3. Wait at least 30 minutes.
4. From a device that is **not** the PC, check all three: (a) on cloudhost `bash ~/meta-lister-pilot/admin.sh devices`
   shows the pilot box with a `last_seen_at` under a minute old, read after the 30 minutes (`CLA:394-395`); (b) the
   dashboard `https://<lan-ip>:8443/admin/login` loads in a browser that trusts the pilot CA, on a laptop or phone **on
   the LAN** (`CLA:396`, `docs/ops/PILOT_CLOUD.md:501-506`); (c) **start a new session check now**, after the 30
   minutes: `api POST /v1/admin/accounts/<OWNER_ACC_ID>/session-check {"wait_seconds":90}`. It must answer `LOGGED_IN`
   for `<OWNER_ACC_ID>` (`CLA:397`). That job, created and answered while the PC is off, is the PASS proof; step 1's
   check is not. If the run never reached READY at row 6, (c) cannot run and row 13 is not PASS (record NOT TESTED).
5. **Tailnet access is UNVERIFIED.** The dashboard is documented at the LAN address; the Funnel serves only
   `/remote-sign-in/` and the dashboard must never be exposed (`docs/ops/REMOTE_SIGN_IN.md:114`). Whether a tailnet
   device reaches `https://<lan-ip>:8443` is not in this repo. Verify by trying it from one and writing down the answer;
   do not open a new route for it.

Row 14 runs even when an earlier row stopped the run. After the run the account stays READY or NEEDS_ATTENTION as the
cloud left it; ending the test is section 4's deletion and revocation row.

## Open owner decisions

1. Written Pilot Dealer permission naming the account and the one VIN (2.1), where it is kept (no repo record type exists
   for it), and the vehicle's seller wording (2.2).
2. O01 for one publish, O02 for the inbox and one reply, D31 for GHL.
3. Whether any snapshot may be taken after the owner's sign-in (section 4), and how long a profile or snapshot is kept.
4. Disk encryption (D23) before any production dealership install.
5. If extension activation (row 5) is not integrated by the window: sign in without it, or wait. A later activation
   window on a READY account is refused (`CLA:347-350`), so this is decided before the owner presses **I'm signed in**.
