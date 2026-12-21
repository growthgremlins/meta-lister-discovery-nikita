# Pilot operations package

**testmarket only.** Everything here runs against testmarket, our own test marketplace, until the owner opens the
external gates O01 (real Marketplace publishing interface) and O02 (real Marketplace inbox interface). The worker
refuses the real platform. Nothing in this package proves that a real Marketplace listing or a real buyer message works.

This is a checklist, not a manual. Each step names the runbook that holds the detail; follow the runbook, tick the box
here. When this package and a runbook disagree, the runbook is right and this file needs fixing.

| Runbook | What it covers |
|---|---|
| [PILOT_RELEASE.md](PILOT_RELEASE.md) | the owner-approved release: build, preflights, cloud upgrade, VM snapshot, worker install, post-checks |
| [PILOT_CLOUD.md](PILOT_CLOUD.md) | the pilot cloud: secrets, certificates, start, seed, health checks, backups |
| [CLOUD_SETTINGS.md](CLOUD_SETTINGS.md) | the cloud's switches: inventory sync, listing planner, inbox sync, GHL, alerts, mute |
| [DEALERSHIP_ONBOARDING.md](DEALERSHIP_ONBOARDING.md) | a new dealership: staff, box pairing, accounts, sign-in, inventory, first job |
| [GHL_PILOT.md](GHL_PILOT.md) | linking a GHL location, the CRM and booking stages, what was proven live |
| [PILOT_REHEARSAL.md](PILOT_REHEARSAL.md) | the end-to-end rehearsal on the dev PC and its gates |
| [G10_NETWORK.md](G10_NETWORK.md) | the G10's network: Wi-Fi today, the wired port's missing driver, the options |
| [PROFILE_LOCKS.md](PROFILE_LOCKS.md) | the browser-profile lock anchors: install, upgrade, rollback, faults |
| [RESCUE.md](RESCUE.md) | when the box or VM is in trouble: boot, SSH, restarts, snapshots, rebuild, power cuts |

Shorthand used below:

- `admin <command>` means `node ops/tools/meta-lister-admin.mjs <command>` on a staff PC, or
  `bash ~/meta-lister-pilot/admin.sh <command>` on cloudhost (see [PILOT_RELEASE.md](PILOT_RELEASE.md), "The admin
  tool on cloudhost").
- This package is written for the release [PILOT_RELEASE.md](PILOT_RELEASE.md) installs. The cloud
  on cloudhost since 2026-11-22 00:37Z is e2f119d (session 98 report) and has all of these. The notes below that name
  the old 6f6b6ea cloud apply only to a cloud that has not been upgraded: that one has no GHL, does not know `admin diagnose`, `admin disable-account`,
  `admin enable-account` or `admin move-account`, and has no System health, exceptions, dealerships, inventory or plans
  page. Until the upgrade, use `/admin/devices`, `/admin/accounts` and `/admin/jobs`
  ([PILOT_RELEASE.md](PILOT_RELEASE.md), "The admin tool on cloudhost"). Sections 2.4, 3.1, 3.4 and 3.5 say what works
  there today.
- Result labels: TESTMARKET (our own test app), SIMULATED (a fake server, such as the fake GHL), STUB (scripts run
  against stub commands), REHEARSAL (a GitHub runner or the dev PC, real services), LIVE (the real G10, cloudhost or
  GHL). A STUB, SIMULATED or REHEARSAL result is never a G10 result or a live result.
- Real hosts (cloudhost, the G10 and its VM) are changed only with the owner's written approval in the issue, by the
  ops role. Nothing in this package is run against a real host without that.

## 1. Installation

Order matters: cloud first, then the G10 host and VM, then pairing, then accounts, then inventory, then GHL.

### 1.1 The device (as observed on the G10, 2026-11-07)

Source: [G10 day 1 results](../../00_COMMAND_CENTER/evidence/2026-11-07-g10-day1/results.md).

| Part | Observed | Note |
|---|---|---|
| CPU | AMD Ryzen 5 3500U, 4 cores, 8 threads, SVM on | KVM works |
| Memory | 16 GB fitted; Linux sees 15426 MiB | the BIOS says 32 GB at most; the spec page said 64 (D17) |
| Disk | NVMe 476.9G (GMK 512GB) | |
| TPM | TPM 2 present | not used: no disk encryption (D23) |
| OS | Ubuntu Server 24.04.5, kernel 6.8.0-139-generic | |
| Network | Wi-Fi only (RTL8822CE, wlp1s0, `/etc/netplan/60-wifi.yaml`) | the RTL8125 2.5GbE port has no driver (D15); see [G10_NETWORK.md](G10_NETWORK.md) |
| VM | `meta-lister-vm`, 6 vCPUs, 11960 MiB, 96G disk, 192.168.122.10 | worker used 105 to 112 MiB |
| Browser memory | 8 browsers on testmarket pages used 579 MiB | membench, testmarket pages only |
| Power cut | runbook steps 6 and 16 NOT done | see [RESCUE.md](RESCUE.md), "The box stays off after a power cut" |

A read-only look on 2026-11-12 found `worker tick failed` 10 to 152 times a day in the worker journal. The cause is
UNVERIFIED. Check it again after the next release (section 3.1).

### 1.2 OS and VM

- [ ] The owner has approved the release, and it was built with `npm run release -- --with-test-fixtures` and
      verified ([PILOT_RELEASE.md](PILOT_RELEASE.md), step 1) before anything is installed.
- [ ] Host prepared with `sudo bash ops/host/setup-host.sh` and the VM made with `sudo bash ops/host/create-vm.sh`
      ([G10 day 1 runbook](G10_DAY1_RUNBOOK.md)). Record the host with `ops/host/record-host.sh` and the VM with
      `ops/vm/record-vm.sh`.
- [ ] Network: the G10 is on Wi-Fi. Do not change the network without the owner-approved session in
      [G10_NETWORK.md](G10_NETWORK.md), section 4.
- [ ] Snapshot the VM before every change ([RESCUE.md](RESCUE.md), "Take a snapshot").

### 1.3 Cloud connection

- [ ] Pilot cloud up on cloudhost (Docker, `~/meta-lister-pilot`, https on LAN port 8443 with the pilot CA):
      [PILOT_CLOUD.md](PILOT_CLOUD.md). First install only: `ops/pilot-linux/deploy.sh`. **Never run `deploy.sh`
      again on a running pilot**: it recreates testmarket and signs the TEST sellers out. Upgrades use
      `bash ~/meta-lister-pilot/upgrade-cloud.sh` through [PILOT_RELEASE.md](PILOT_RELEASE.md), step 3.
- [ ] The VM trusts the pilot CA: `sudo bash scripts/pilot-vm-trust.sh <ca.crt> <cloud URL>`
      ([PILOT_CLOUD.md](PILOT_CLOUD.md), "On the G10 VM").
- [ ] Cloud settings chosen and the start line `cloud features` read back
      ([CLOUD_SETTINGS.md](CLOUD_SETTINGS.md)). Every feature is off by default: `META_LISTER_INVENTORY_SYNC=1` with
      `META_LISTER_INVENTORY_CONTACT_URL`, `META_LISTER_LISTING_PLANNER=1`, `META_LISTER_INBOX_SYNC_MINUTES`,
      `META_LISTER_GHL_ENABLED=1` with `META_LISTER_GHL_KEY_FILE`, and `META_LISTER_ALERT_WEBHOOK_FILE` for alerts.
      With a feature off, its "run now" button answers 503 `SYNC_NOT_RUNNING`.

### 1.4 Worker pairing

- [ ] Worker installed on the VM with `sudo bash ops/vm/install-worker.sh` ([PILOT_RELEASE.md](PILOT_RELEASE.md),
      step 5; lock anchors in [PROFILE_LOCKS.md](PROFILE_LOCKS.md)). The unit is `meta-lister-worker`
      (`ops/vm/meta-lister-worker.service`, anchor socket `ops/vm/meta-lister-profile-anchor.socket`).
- [ ] A pairing code made on `/admin/devices` or with `admin pairing-code`; it works once, for 15 minutes.
- [ ] The VM paired with `sudo bash ops/vm/pair-worker.sh` ([DEALERSHIP_ONBOARDING.md](DEALERSHIP_ONBOARDING.md)).
- [ ] The box shows as active and recently seen on `/admin/devices`, and `/admin/health` has no `DEVICE_OFFLINE`.

### 1.5 Account sign-in

- [ ] Each salesperson account added on `/admin/accounts` or with `admin add-account`, on the right box.
- [ ] The salesperson signs in **themselves**, on the box or by a remote sign-in link, through the enrollment flow in
      [DEALERSHIP_ONBOARDING.md](DEALERSHIP_ONBOARDING.md). Staff never type or store a salesperson's password, and no
      cookie or session token is copied out. For testmarket TEST accounts only: `ops/testing/enroll-test-account.sh`.
- [ ] Each account shown READY on `/admin/accounts`. A completed sign-in makes it READY by itself (the box checks the
      session); `admin ready` only reads that state ([REMOTE_SIGN_IN.md](REMOTE_SIGN_IN.md)).

### 1.6 Inventory source

- [ ] Source added on `/admin/inventory/sources/new` and its first run read on `/admin/inventory/sources` and
      `/admin/inventory/issues` ([DEALERSHIP_ONBOARDING.md](DEALERSHIP_ONBOARDING.md)).
- [ ] Section 4.1 done first: who allowed us to read the dealership's vehicle website.
- [ ] Vehicles and photos look right on `/admin/inventory` and `/admin/vehicles` before any listing plan runs
      (`/admin/plans`).

### 1.7 GHL configuration

- [ ] Only if the dealership uses GHL: follow [GHL_PILOT.md](GHL_PILOT.md) (spec:
      `docs/specs/GHL_INTEGRATION_SPEC.md`). Link with `admin ghl-link-create`, map with `admin ghl-link-map`, store
      the token with `admin ghl-link-token` (an admin only; the token never goes in a ticket, a chat or this file),
      then `admin ghl-link-verify`.
- [ ] The dealership's GHL page (`/admin/ghl/<dealershipId>`) shows the Configuration checklist complete.
- [ ] The calendar is the dealership's own, with its salespeople as team members. The TEST calendar "Dreidas Test
      Drive (TEST)" has no team members and so no salesperson availability; it is for tests only.

## 2. Daily operation

Start every day on `/admin/health`, then `/admin/exceptions`. Each item on the exceptions page has a "next step".

### 2.1 Device health (`/admin/health`)

The health page lists every open signal, most serious first. Critical signals are also sent as alerts (2.8).

| Signal | Means | Do |
|---|---|---|
| `DEVICE_OFFLINE` | the box has not sent a heartbeat | check power and Wi-Fi at the dealership; then [RESCUE.md](RESCUE.md), "First checks" |
| `WORKER_CRASH_LOOP` | the worker keeps restarting | [RESCUE.md](RESCUE.md), "The worker keeps restarting" |
| `WORKER_RESTARTED` | the worker restarted once | watch; becomes a crash loop if it repeats |
| `ACCOUNT_NEEDS_ATTENTION` | an account is paused for a person to look | 2.4 |
| `ACCOUNT_SIGNED_OUT` | the account's session has ended | 2.4 |
| `ACCOUNT_CHALLENGED` | the site asked the salesperson to prove who they are | 2.4; never get around a challenge |
| `SESSION_CHECK_OVERDUE` | no session check came in time | check the box is online; then 2.4 |
| `BROWSER_CRASHED` | a browser profile crashed | [RESCUE.md](RESCUE.md); [PROFILE_LOCKS.md](PROFILE_LOCKS.md), "When something is wrong" |
| `SOURCE_FAILED` | the inventory source's last run failed | `/admin/inventory/sources`; ask the dealership if the site changed |
| `SOURCE_STALE` | no fresh inventory for too long | same as above |
| `JOB_UNKNOWN` | a job's result is unknown | 2.3; never resend by hand |
| `LISTING_JOB_FAILED` | a listing job stopped | 2.3 |
| `LISTING_JOB_STUCK` | a listing job waits too long | the support bundle (3.1) says why QUEUED jobs wait |
| `DEALERSHIP_PAUSED` | a person paused the dealership's work | resume on `/admin/dealerships` when the cause is fixed |
| `PLATFORM_PAUSED` | a Dreidas admin paused all work | only a Dreidas admin resumes |
| `GHL_AUTH` | GHL refused the token | 2.6 |
| `GHL_ATTENTION` | a GHL item needs a person (critical or warning) | 2.6 |
| `GHL_STATUS_UNREADABLE` | the cloud could not read the GHL link's state | 2.6 |
| `GHL_VERIFY_FAILED` | the last connection check failed | 2.6 |
| `GHL_BOOKING_FAILED` | a booking was refused | 2.7 |
| `GHL_BOOKING_UNKNOWN` | a booking's result is unknown | 2.7 |

- [ ] `/admin/health` read; every critical signal has an owner and a next step.

### 2.2 New leads

- [ ] `/admin/leads` read; each lead (`/admin/leads/<leadId>`) shows its messages and replies.
- [ ] If inbox sync is off, `admin sync-inbox` pulls one account's inbox
      ([CLOUD_SETTINGS.md](CLOUD_SETTINGS.md), "Scheduled inbox sync").
- Today every lead comes from testmarket. There is no mode that sends real Marketplace leads to GHL.

### 2.3 Failed listings

- [ ] `/admin/listings` and `/admin/jobs` read; the exceptions page lists "Stopped jobs" and "Jobs with an unknown
      result".
- [ ] A stopped job: read its reason on `/admin/jobs/<jobId>`, fix the cause (photo, vehicle data, account), then
      request it again (the vehicle page, or `pilot-request` for the pilot account). A stopped job sent nothing, so
      the request reopens the same operation with a new job carrying the current payload (audited
      `OPERATION_REREQUESTED`). On the Facebook pilot account it needs a new approval: `pilot-preview` again, then
      `pilot-approve` that sha256, then `pilot-request`; without it the request is refused with
      `PILOT_APPROVAL_REQUIRED` and nothing changes. The planner never requests a stopped job again by itself.
- [ ] An UNKNOWN job is **never** sent again blind. Settle it with "Check what happened" on its job page or
      `admin reconcile`, which asks the worker whether the effect exists and never resends.

### 2.4 Session expiry

- [ ] An account flagged signed out, challenged or needing attention is paused on purpose (M10). The salesperson signs
      in again themselves on the box ([RESCUE.md](RESCUE.md), "An account says NEEDS_ATTENTION";
      [DEALERSHIP_ONBOARDING.md](DEALERSHIP_ONBOARDING.md)), on the Accounts page ("Sign in this account") or through a
      remote sign-in link. A completed sign-in makes the account READY by itself, after the box's real session check
      ([REMOTE_SIGN_IN.md](REMOTE_SIGN_IN.md)); `admin ready` is only a check, not a step.
- [ ] If the site restricted the account, stop using it and tell the owner. Do not work around a restriction.
- [ ] To stop one account on purpose: "Turn off" on `/admin/accounts` or `admin disable-account`; back on with
      "Turn on" or `admin enable-account`. Neither exists on the old 6f6b6ea cloud (replaced by e2f119d on 2026-11-22): see 3.4.

### 2.5 Exceptions

- [ ] `/admin/exceptions` read: unknown and stopped jobs, held listing plans, accounts that need attention, offline
      boxes, failing or stale sources, open data issues.
- [ ] To stop a dealership's work: pause it on `/admin/dealerships` or `/admin/devices`. Pausing does **not** stop GHL
      writes; for that use `admin ghl-link-pause` (and `admin ghl-link-resume`).

### 2.6 CRM sync

- [ ] `/admin/ghl` and the dealership's GHL page read: Connection, Configuration, Operations.
- [ ] `admin ghl-link-status` and "Check the connection now" (reads only, writes nothing).
- [ ] A refused token: an admin replaces it with `admin ghl-link-token`. Never paste a token anywhere else.

### 2.7 Appointments

- [ ] Bookings go to the dealership's own GHL calendar ([GHL_PILOT.md](GHL_PILOT.md)). A booking with an unknown
      result is settled by reading GHL, never by booking again.
- [ ] The person who owns the calendar (section 4.5) confirms the slot with the buyer if anything looks wrong.

### 2.8 Alerts: what one means and what to do

Alerts are on only when `META_LISTER_ALERT_WEBHOOK_FILE` is set ([CLOUD_SETTINGS.md](CLOUD_SETTINGS.md), "Alert
delivery"). Only critical signals are sent: when they open, as a reminder while still open
(`META_LISTER_ALERT_REMINDER_MINUTES`, default 60) and when they resolve.

- [ ] An alert arrives: open `/admin/health`, find the signal, follow its row in 2.1.
- [ ] Planned work on a dealership: mute it for 1 minute to 24 hours (admins only, on the Alerts page
      (`/admin/alerts`, the mute and unmute forms), or through the API in
      [CLOUD_SETTINGS.md](CLOUD_SETTINGS.md), "Muting a dealership".
- [ ] A resolved alert needs no action, but note repeats: a signal that opens and resolves every day is a fault.

## 3. Support

### 3.1 Remote diagnostics

- [ ] Support bundle: `admin diagnose` (boxes, accounts, jobs, why QUEUED jobs wait; no secrets). The cloud now on
      cloudhost (the old 6f6b6ea cloud) does not have it: read `/admin/devices`, `/admin/accounts` and `/admin/jobs` instead.
- [ ] Network report on the G10 host or VM: `bash ops/host/check-network.sh` (read-only, writes no file; tested only
      against stub commands in `test/ops.check-network.test.ts`; never yet run on the G10).
- [ ] Release preflights, all read-only ([PILOT_RELEASE.md](PILOT_RELEASE.md), step 2):
      `bash ops/release/preflight-cloudhost.sh`, `bash ops/release/preflight-host.sh`,
      `bash ops/release/preflight-vm.sh` (STUB-tested in `test/ops.preflight.test.ts`; NOT RUN on a real host).
- [ ] Worker journal on the VM: `journalctl -u meta-lister-worker` ([RESCUE.md](RESCUE.md), "First checks").
- Remote maintenance of a dealership's box is not designed yet (roadmap decision 14). Never expose the browser's
  debugging interface or open the network to reach a box.

### 3.2 Evidence collection and the secret scan

- [ ] Evidence goes in a dated folder under `00_COMMAND_CENTER/evidence/`, with the result label on every line.
- [ ] Before anything leaves a machine, scan it: `node --import tsx scripts/pilot-secret-scan.ts --backup <backup folder> <folders>` on a PC, or
      `bash ~/meta-lister-pilot/scan.sh` on cloudhost (`ops/pilot-linux/scan.sh`). Exit 0 means nothing found, 1
      means findings (remove them, scan again), 2 means a usage mistake.
- [ ] Never copy `secrets.env`, `identity.json`, keys, cookies, tokens or browser profiles into evidence, a ticket or
      a chat.

### 3.3 Backup, recovery and rollback

- [ ] Cloud backups: `~/meta-lister-pilot/backup.sh` runs from cron every 6 hours, keeps 7 days, logs to
      `~/meta-lister-pilot/backup.log` and stops the cloud for a moment ([PILOT_CLOUD.md](PILOT_CLOUD.md)). Check the
      log shows a backup in the last 6 hours.
- [ ] Only for a cloud on the Windows pilot PC (Option 1): `scripts/pilot-backup.ps1` ([PILOT_CLOUD.md](PILOT_CLOUD.md)).
- [ ] Restore drill: `bash ~/meta-lister-pilot/restore.sh` (the drill is the default; it touches nothing live). A real
      restore is a separate, owner-approved step ([PILOT_CLOUD.md](PILOT_CLOUD.md)).
- [ ] Cloud rollback: `bash ~/meta-lister-pilot/rollback-cloud.sh` (type ROLLBACK) ([PILOT_RELEASE.md](PILOT_RELEASE.md)).
- [ ] Worker rollback: `sudo bash ops/vm/rollback-worker.sh` ([RESCUE.md](RESCUE.md), "Roll back to the previous
      release"; anchors in [PROFILE_LOCKS.md](PROFILE_LOCKS.md), "Rollback").
- [ ] VM rollback: restore the snapshot taken before the change ([RESCUE.md](RESCUE.md), "Restore the VM from a
      snapshot").

### 3.4 Account revocation

- [ ] A salesperson leaves or withdraws consent: "Turn off" on `/admin/accounts` or `admin disable-account` at once,
      so no new job runs for the account.
- [ ] On the old 6f6b6ea cloud (not the e2f119d now on cloudhost) one account cannot be turned off. There,
      nothing runs for an account unless staff start a job: start none for it, and look on `/admin/jobs` for jobs
      already QUEUED for it, which still run. If it must stop at once, revoke its box with `admin revoke-device` (3.5).
      That stops every account on the box, and the box must be paired again as a new one
      ([RESCUE.md](RESCUE.md), "Pair again or replace the box").
- [ ] The account's browser profile stays on the box. No page deletes it yet; what happens to it is O06 (open).

### 3.5 Lost or stolen device

- [ ] Revoke the box at once: "Revoke box" on `/admin/devices`, or `admin revoke-device`.
- What that does: cancels its accounts' QUEUED jobs, flags its accounts, refuses new requests for the box, and the
  worker's next call to the cloud is refused. A revoked box never comes back; pair a new one
  ([RESCUE.md](RESCUE.md), "Pair again or replace the box"); `admin move-account` moves an account to the
  new box, where the salesperson signs in again.
- On the old 6f6b6ea cloud (not the e2f119d now on cloudhost) only `admin revoke-device` works, and it does less: the box's next call is
  refused, but QUEUED jobs are not cancelled, accounts are not flagged and there is no `admin move-account`. Add each
  account again for the new box ([RESCUE.md](RESCUE.md), "Pair again or replace the box", step 4).
- What it does **not** do: it cannot reach the box. The browser profiles, with the salespeople's signed-in sessions,
  stay on its disk, and the disk is not encrypted (D23). No page deletes them (O06).
- [ ] Tell the dealership the same day. Each salesperson should end the box's sessions from their own account
      settings on the site, and change their password if they think it was exposed.
- [ ] Tell the owner and record the incident (3.6).

### 3.6 Incident escalation

The owner fills this in before the first dealership pilot. Until then it is blank on purpose.

| Role | Name | How to reach | Hours |
|---|---|---|---|
| First response (Dreidas support) | | | |
| Engineering on call | | | |
| Owner (commercial and approval decisions) | | | |
| Dealership contact | | | |
| GHL account owner | | | |

- [ ] A critical signal open for more than one reminder goes to the next row up.
- [ ] A lost or stolen box, a suspected leak of a secret, or a platform restriction goes to the owner at once.

## 4. Dealership readiness

Do this before the visit ([DEALERSHIP_ONBOARDING.md](DEALERSHIP_ONBOARDING.md), "Before the visit: owner-only
steps"). Record each answer with the person's name and the date.

- [ ] **4.1 Vehicle website access.** Who at the dealership authorized us to read their vehicle website or feed, in
      writing. The inventory feed's freshness promise is O03 (open).
- [ ] **4.2 Authorized salesperson accounts.** A list of salespeople, each one's account, and that each will sign in
      themselves. Each account runs on one box only.
- [ ] **4.3 Employee permission and consent.** Each salesperson's written consent for their account to be used this
      way. What the consent must say, and how long profiles are kept, is O06 (open). Consent alone does not prove the
      platform allows it (O01/O02).
- [ ] **4.4 Network and power.** Where the box sits; that it reaches the cloud over the dealership's Wi-Fi (the wired
      port has no driver: [G10_NETWORK.md](G10_NETWORK.md)); who can restart it; whether power cuts are common
      (behaviour after a power cut is untested: [RESCUE.md](RESCUE.md)).
- [ ] **4.5 Appointment calendar.** Who owns the calendar that receives bookings, and that its salespeople are team
      members with real availability. The TEST Event calendar has no salesperson availability and is never used for a
      dealership.
- [ ] **4.6 GHL location access.** Who at the dealership granted access to their GHL location, and who holds the
      token ([GHL_PILOT.md](GHL_PILOT.md)).
- [ ] **4.7 Test vehicles and images.** Which vehicles and photos may be used for tests, and that they are marked as
      tests.
- [ ] **4.8 Real Marketplace authorization.** Confirmation that publishing and messaging on the real Marketplace are
      allowed for this use. **O01/O02: OPEN.** Until they open, every result stays testmarket only.

## 5. Owner decisions still open

These are listed, not answered. Nobody but the owner fills them in.

| # | Decision | Status |
|---|---|---|
| 1 | The qualified-lead definition: what counts as a lead the dealership pays for (O04) | OPEN |
| 2 | The billable-lead dedupe window: when a repeat contact is the same lead (O04) | OPEN |
| 3 | The refund and dispute policy for leads the dealership challenges (O04) | OPEN |
| 4 | The paid pilot terms: price, length, what the dealership gets | OPEN |
| 5 | Who handles buyer messages if an external interface is unavailable | OPEN |
| 6 | Support responsibilities and hours: who answers, when, how fast | OPEN |

## 6. Readiness

Three levels, each needing the one before it:

- **TESTMARKET-ready**: the whole flow works against testmarket, proven by tests, the rehearsal and a few LIVE runs
  with test data (each labelled LIVE).
- **G10-deployment-ready**: the current release is installed and checked on cloudhost and the G10 VM.
- **Real-dealership-pilot-ready**: a real dealership can start: its people, permissions, calendar and the owner's
  decisions are in place.

| Level | Item | Status | Evidence |
|---|---|---|---|
| TESTMARKET | End-to-end pilot rehearsal, 25 gates (F01 to F19, R01 to R06) | PASS (REHEARSAL, TESTMARKET, SIMULATED GHL; dev PC) | `00_COMMAND_CENTER/evidence/pilot-rehearsal-testmarket/summary.md`: "25 PASS, 0 FAIL, 0 NOT RUN of 25 gates"; run with `npx vitest run test/e2e.pilot-rehearsal.test.ts` |
| TESTMARKET | Rehearsal on CI | NOT RUN | CI is stopped by GitHub billing; no CI run of the rehearsal exists |
| TESTMARKET | Health signals and the System health page | PASS (TESTMARKET, unit tests) | `test/cloud.health.test.ts`, `test/cloud.dashboard-health.test.ts` |
| TESTMARKET | Alerts: opened, reminder, resolved, mute | PASS (TESTMARKET, unit tests) | `test/cloud.alerts.test.ts` |
| TESTMARKET | Support bundle without secrets | PASS (TESTMARKET, unit tests) | `test/cloud.diagnostics.test.ts` |
| TESTMARKET | Pause and revoke controls | PASS (TESTMARKET, unit tests) | `test/cloud.controls.test.ts`, `test/cloud.revoke-enrollment.test.ts` |
| TESTMARKET | Secret scan | PASS (TESTMARKET, unit tests) | `test/pilot.secret-scan.test.ts` |
| TESTMARKET | Preflights and network report are read-only | PASS (STUB) | `test/ops.preflight.test.ts`, `test/ops.check-network.test.ts` |
| TESTMARKET | Cloud backup and restore drill on cloudhost with testmarket data (old release 6f6b6ea) | PASS (LIVE, cloudhost, testmarket data, release 6f6b6ea, 2026-11-09) | `00_COMMAND_CENTER/evidence/2026-11-09-cloudhost-tools/results.md`: "restore drill passed" |
| TESTMARKET | Worker install, pairing and rollback with lock anchors on a throwaway Ubuntu VM | PASS (REHEARSAL, CI runner VM, not the G10) | `00_COMMAND_CENTER/evidence/2026-11-12-lock-provisioning/results.md`: VM rehearsal 9/9 |
| TESTMARKET | GHL CRM write | PASS (LIVE, GHL TEST location, testmarket leads) | [GHL_PILOT.md](GHL_PILOT.md): Stage 1 read and Stage 2 crm-write `LIVE PASS` |
| TESTMARKET | GHL booking | PENDING | [GHL_PILOT.md](GHL_PILOT.md): Stage 3 left UNKNOWN by a read-back defect fixed in ghl-8; to be settled by a read |
| G10 | Release built and verified (A0) | NOT RUN | [PILOT_RELEASE.md](PILOT_RELEASE.md), step 1 |
| G10 | Preflights on cloudhost, the G10 host and the VM | NOT RUN | [PILOT_RELEASE.md](PILOT_RELEASE.md), step 2 |
| G10 | Cloud upgrade on cloudhost from 6f6b6ea | NOT RUN | [PILOT_RELEASE.md](PILOT_RELEASE.md), step 3 |
| G10 | VM snapshot, worker install and post-checks | NOT RUN | [PILOT_RELEASE.md](PILOT_RELEASE.md), steps 4 to 6 |
| G10 | Backup and restore drill on the new release | NOT RUN | [PILOT_CLOUD.md](PILOT_CLOUD.md), "Restore drill on cloudhost"; the only drill so far ran on 6f6b6ea |
| G10 | Old-to-new compatibility cases | PENDING REHEARSAL | [PILOT_RELEASE.md](PILOT_RELEASE.md) (rel-3) |
| G10 | Gate 1 evidence | PENDING EVIDENCE | [PILOT_RELEASE.md](PILOT_RELEASE.md), step 7; the G10 runs release 0.1.0-6f6b6ea from day 1 |
| G10 | Network report on the G10 | NOT RUN | `ops/host/check-network.sh` never run on the G10 |
| G10 | Cause of `worker tick failed` in the journal | OPEN | read-only look on 2026-11-12: 10 to 152 a day, cause UNVERIFIED |
| G10 | Power-cut behaviour | NOT RUN | G10 day 1 runbook steps 6 and 16 not done; [RESCUE.md](RESCUE.md) |
| G10 | Wired network | OPEN | D15: no RTL8125 driver; [G10_NETWORK.md](G10_NETWORK.md), section 4 NOT RUN |
| Real dealership | Real Marketplace publishing and inbox (O01/O02) | OPEN | unverified external gates; the worker refuses the real platform |
| Real dealership | Employee consent and profile retention (O06) | OPEN | section 4.3 |
| Real dealership | Vehicle website authorization and feed promise (O03) | OPEN | section 4.1 |
| Real dealership | Dealership calendar with salesperson availability | OPEN | section 4.5; the TEST calendar has none |
| Real dealership | Profile deletion after revoke | OPEN | not built; O06 |
| Real dealership | Incident escalation contacts | OPEN | section 3.6 is blank |
| Real dealership | Owner decisions in section 5 | OPEN | six decisions, none answered |
| Real dealership | Remote maintenance of a dealership's box | OPEN | roadmap decision 14 |
