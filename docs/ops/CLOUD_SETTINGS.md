# Optional cloud settings

The optional settings `src/cloud/main.ts` reads, in one table. Later tasks add their own rows here. The basic settings
(`DATABASE_URL`, `CLOUD_DATA_DIR`, `CLOUD_HOST`, `CLOUD_PORT`, `CLOUD_TLS_*`, `CLOUD_SIGNING_KEY_FILE`,
`BOOTSTRAP_ADMIN_*`) are described at the top of `src/cloud/main.ts` and in `docs/ops/PILOT_CLOUD.md`.

Every optional feature is **off** unless its setting is `1` (or, for the inbox sync, a number of minutes). A cloud
started without these settings behaves exactly as before: it reads no dealer website, plans no listings, creates no
inbox job unless staff press "Check inbox now", and the run-now API answers `503 SYNC_NOT_RUNNING`. An empty value
counts as not set.

Results are **testmarket only**. The planner plans listings for the worker, which posts on our test app; nothing here
publishes on Facebook Marketplace (O01/O02 stay closed).

| Setting | Values | Default | What it does | What the operator sees |
| --- | --- | --- | --- | --- |
| `META_LISTER_INVENTORY_SYNC` | `0` or `1` | `0` (off) | `1` reads each active inventory source (a dealer website) with the safe fetcher: robots.txt, at most one request per site at a time, at least 2 s apart, and never a loopback or private-network address. A source set to be read through its dealership's box is read through that box (`docs/ops/INVENTORY_BOX_COLLECTION.md`); a source set to the cloud is read by this server itself, which needs the contact address below. | `"inventory_sync":"on"` in the `cloud features` log line. "Run now" on the source page starts a run (`202`). Runs appear under the source, and vehicles are imported. |
| `META_LISTER_INVENTORY_SYNC_INTERVAL_SECONDS` | whole number, 1 to 86400 | `60` | How often the sync looks for sources that are due (each source's own refresh interval decides when it is due). "Run now" works whatever this is. | `"inventory_sync_interval_s"` in the `cloud features` line (only when sync is on). |
| `META_LISTER_INVENTORY_CONTACT_URL` | an `http(s)` address | none | Needed only for websites **read by the cloud itself**. It is the page named in the cloud fetcher's User-Agent (`MetaListerInventoryBot/0.1 (+<address>)`), where a site owner can see who reads their site and reach us. Use a real page that loads. With sync on and no contact address, the cloud starts and **only sources read through a dealership box work**: a source set to the cloud fails each read and each website test with `CLOUD_FETCH_NOT_CONFIGURED` ("This server is not set up to read websites itself") until the address is set or the source is switched to the box on its page. A value that is not a valid `http(s)` address stops the start (exit `2`). Ignored when sync is off. | A `warn` line at start: `inventory sync is on without META_LISTER_INVENTORY_CONTACT_URL ...`. For cloud-read websites, the site owner's server logs show the address. |
| `META_LISTER_LISTING_PLANNER` | `0` or `1` | `0` (off) | `1` plans listings: after every successful sync run for that dealership, and for every dealership each interval. Plans are `HELD` with their reasons (no photo, no ready account, a daily limit) or `QUEUED` as jobs for the worker. | `"listing_planner":"on"` in the `cloud features` line. Plans and held reasons appear on the dashboard's plans page. A pass that queues or cancels jobs logs `listing planner pass`. |
| `META_LISTER_LISTING_PLANNER_INTERVAL_SECONDS` | whole number, 1 to 86400 | `60` | How often the planner passes over every dealership, besides the pass after each good sync run. | `"listing_planner_interval_s"` in the `cloud features` line (only when the planner is on). |
| `META_LISTER_INBOX_SYNC_MINUTES` | `0`, or a whole number of minutes, 1 to 1440 | off | Every n minutes, each account that is due gets one inbox job (`SYNC_INBOX`), as if staff had pressed "Check inbox now". The worker reads the inbox, so new buyer messages become leads, and in doing so checks the account's session. See [Scheduled inbox sync](#scheduled-inbox-sync) below. | `"inbox_sync":"on"` and `"inbox_sync_minutes"` in the `cloud features` line. A tick that found accounts due logs `inbox schedule tick` with counts. Each account's last scheduled time is `inbox_sync_scheduled_at` in the account list. |
| `META_LISTER_INBOX_SCHEDULE` | `enabled` or `disabled` | off | D53: every 10 minutes, each `READY` account whose Replies setting is Review each reply or Automatic gets one inbox read (`SYNC_INBOX`) within its active hours, with its box online and signed in and nothing of the account in flight. New buyer messages then get a suggested reply on the dashboard's Replies page ([REPLY_REVIEW.md](REPLY_REVIEW.md)). A read sends nothing. Separate from `META_LISTER_INBOX_SYNC_MINUTES`. Any other value stops the start. | `"reply_inbox_schedule":"on"` in the `cloud features` line; a tick that found accounts due logs `reply inbox schedule tick` with counts. |
| `META_LISTER_INBOX_HINTS` | `enabled` or `disabled` | off | D69: when a box sees the unread count go up on an account's open Facebook page, it asks for an inbox read; on, the cloud queues one `SYNC_INBOX` under the same conditions as the timed read, no sooner than 45 seconds after the last one and at most 15 reads an hour per account. Off, the box is told so and the timed read is all there is. | `"inbox_hints"` in the `cloud features` line; `inbox watch: asked for an inbox read` in the worker's log. |
| `META_LISTER_INBOX_SCHEDULE_ACCOUNT_SECONDS` | `acc_abc=300,acc_def=600`, 300 to 3600 seconds | none | Some accounts' timed inbox read on their own interval. The floor is 300 seconds: a 30 second timer got a live account blocked by Facebook on 2026-12-04. A value below it stops the start. | The start fails with the setting's name. |
| `META_LISTER_GHL_ENABLED` | `1` turns it on | off | The GHL integration (`src/cloud/ghl/runtime.ts`): the GHL client and the ledger runner that sends to GHL. Any value other than `1` keeps it off. | `GHL integration enabled` with `target` and `key_id` in the log, and `"ghl":"on"` in the `cloud features` line. A missing or bad key file logs `GHL stays disabled` as a warning and the cloud still starts. |
| `META_LISTER_GHL_KEY_FILE` | a file path | none | The file with the 32-byte AES-256-GCM key (base64) that encrypts stored GHL tokens. The key is never stored in the database. Needed when GHL is on. | Only the key id is logged, never the key. |
| `META_LISTER_ALERT_WEBHOOK_FILE` | a file path | none (off) | The file holds one `https://` webhook address. Critical health signals (the dashboard's health page) are sent there as a JSON POST: once when a signal opens, as a reminder while it stays open, and once when it clears. See [Alert delivery](#alert-delivery) below. A file that cannot be read, is empty, or holds an address that is not `https://` (plain `http` is refused, loopback included) or carries a user name or password stops the start (exit `2`). | `"alerts":"on"` and `"alert_reminder_minutes"` in the `cloud features` line. `alert notice sent` per notice, `alert delivery failed; next tick tries again` as a warning. The address is never logged. |
| `CLOUD_BACKUP_STATUS_FILE` | an absolute file path; on cloudhost `/status/backup.json` | none (off) | Issue #453. The file the readiness report reads for its backup row: the last backup's result as `backup.sh` writes it to `~/meta-lister-pilot/status/backup.json` (result, backup folder, start and finish times, how long the cloud was stopped, bytes, free space on the backup disk, a short detail). Read only, at most 16 KB, only the known fields; a missing file is "no backup status yet". `upgrade-cloud.sh` sets it and mounts `status/` read-only at `/status` at the next upgrade (`docs/ops/PILOT_CLOUD.md`, "Cloud logs"). Unset: the backup row is "Not used on this cloud". A path that is not absolute stops the start (exit `2`). | The Backups row of "Cloud readiness" on System health (`/admin/health`, the Dreidas admin only), and `checks.backup` in `GET /v1/admin/readiness`. |
| `META_LISTER_TRAINING_RETENTION_DAYS` | `off`, or a whole number of days, 30 to 3650 | off (keep everything) | Issue #471, retention of the reply training data. **The owner has not picked the period yet (decision 2026-12-12): leave it off.** With a period, a daily sweep drops the text of reply drafts a person decided (sent, skipped, or stale) more than that many days ago; the rows stay, so the counts do. The training export never reads a draft decided before the period, nor a message older than it. It does not touch the job ledger or the inbox messages. Any other value stops the start (exit `2`). | The Training data section of System health (`/admin/health`, the Dreidas admin only) says which applies; `GET /v1/admin/reply-training/export`. |
| `META_LISTER_ALERT_REMINDER_MINUTES` | whole number of minutes, 1 to 1440 | `60` | How often a reminder is sent while a critical signal stays open. Ignored when alerts are off. | `"alert_reminder_minutes"` in the `cloud features` line (only when alerts are on). |
| `META_LISTER_ALERT_DASHBOARD_URL` | an `http(s)` address | none | The dashboard's public address, for example `https://cloud.example.com/`. Each notice's `link` is this address plus the dashboard page of the problem. Without it, `link` is the bare path (`/admin/devices`). | The links in the notices. |
| `META_LISTER_REMOTE_SIGN_IN_ORIGIN` | an `https://` origin with no path, for example `https://box-name.tailnet-name.ts.net` | none (off) | Turns on one-time remote sign-in links: an admin makes a link on the Accounts page while an account's sign-in is open, and the salesperson opens `<origin>/remote-sign-in/#<secret>` from their own phone or computer. The value must be exactly the public origin the salesperson's browser shows (the page and its socket refuse any other `Origin`). Plain `http`, a path, a query, or a user name stops the start (exit `2`). Without it everything under `/remote-sign-in/` answers `404` and the Accounts page has no link form. See `docs/ops/REMOTE_SIGN_IN.md`. | `"remote_sign_in":"on"` in the `cloud features` line. Making, using and turning off a link are audit entries (`REMOTE_SIGN_IN_LINK_CREATED`, `_USED`, `_REVOKED`). Refused tries show only as counts in `remote sign-in refusals`. No link secret is ever logged. |
| `META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES` | whole number of minutes, 1 to 60 | `30` | How long a remote sign-in link works. A link also ends when the sign-in ends (signed in, cancelled, timed out) or staff turn it off. A value outside 1 to 60 stops the start (exit `2`), even when links are off. | The page that shows a new link says until when it works. |
| `META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS` | whole number of days, 1 to 30 | `7` | How long a standing remote sign-in invite (task sgn-4, TESTMARKET / SIMULATED) works. An admin makes one on the Accounts page for an account that needs a sign-in, with no sign-in open; the salesperson opens `<origin>/remote-sign-in/#invite.<secret>` and presses Start, at most 6 times in 24 hours. It also ends when staff turn it off or make a newer one, when the account is turned off or leaves the sign-in states, and when a sign-in it started finishes (account `READY`). Needs `META_LISTER_REMOTE_SIGN_IN_ORIGIN`; without it invites are off (`404`). A value outside 1 to 30 stops the start (exit `2`), even when remote sign-in is off. See `docs/ops/REMOTE_SIGN_IN.md`. | Audit entries `REMOTE_SIGN_IN_INVITE_CREATED`, `_OPENED`, `_USED`, `_REVOKED`, `_CONSUMED`. No invite secret is ever logged. |
| `META_LISTER_SOLD_PAGE_ORIGIN` | an `https://` origin with no path, for example `https://box-name.tailnet-name.ts.net` | none (off) | Turns on the salespeople's Sold page (task sold-2, TESTMARKET / SIMULATED): staff make each salesperson a personal link on the Accounts page; opening `<origin>/sold/#<secret>` once remembers that phone or computer, and plain `<origin>/sold/` then opens that salesperson's page. The value must be exactly the public origin the salesperson's browser shows (posts from any other `Origin` are refused). Plain `http`, a path, a query, or a user name stops the start (exit `2`). Without it everything under `/sold/` answers `404` and the Accounts page has no Sold page link. Making `/sold/` reachable from the internet is a separate, owner-approved Funnel step (`public-dashboard.sh on --owner-approved --with-sold-page`). See `docs/ops/SOLD_PAGE.md`. | `"sold_page":"on"` in the `cloud features` line. Audit entries `SOLD_PAGE_LINK_MADE`, `_DEVICE_REMEMBERED`, `_DEVICE_FORGOTTEN`, `_TURNED_OFF`, `_MARKED_SOLD`, `_SALE_UNDONE`. Refused tries show only as counts in `sold page refusals`. No link secret, cookie or buyer name is ever logged. |
| `META_LISTER_PILOT_FACEBOOK_ACCOUNT`, `META_LISTER_PILOT_FACEBOOK_ACCOUNTS` | retired (owner decision D47) | none | Retired. Facebook posting is switched on per account by a Dreidas admin (platform_admin) on the dashboard's Accounts page or through `POST /v1/admin/accounts/<id>/facebook-posting`, stored in the database (table `facebook_posting`, migration 0030), with no cap on the number of accounts. A `CREATE_LISTING` for a Facebook account always needs the vehicle assigned to that account. Either old setting set stops the start (exit `2`) with `Not starting: <NAME>: Facebook posting is now switched on per account in the dashboard (D47); remove the setting from cloud.env.` The value is never shown. See `docs/ops/PILOT_FACEBOOK_GATE.md`. | The `cloud features` line no longer has `pilot_facebook_account(s)`; the dashboard's Accounts page shows each account's state. |
| `META_LISTER_PILOT_UNATTENDED` | `enabled` or `disabled` | `disabled` | The global switch for the unattended pilot policy. A pilot account's policy row marked `UNATTENDED` with an `acceptance_ref` lets the system principal queue its allowed kinds within its limits only while this is `enabled`. When it is off, jobs queued that way wait. Any other value stops the start (exit `2`). Nothing in the cloud uses the unattended path yet (see the gate doc). | `"pilot_unattended":"on"` or `"off"` in the `cloud features` line. `pilot-policy show` gives `unattended_effective`. |
| `META_LISTER_PILOT_AUTO_ASSIGN` | `enabled` or `disabled` | `disabled` | Task pil-4f. Only together with `META_LISTER_PILOT_UNATTENDED=enabled`: the listing planner assigns a vehicle that has no ACTIVE pilot assignment to one eligible UNATTENDED pilot account, chosen by the dealership's assignment strategy, in the same transaction as the create. It never moves an ACTIVE assignment (staff assignments win) and never sets `allow_duplicate`. Off: only staff assign, exactly as before. Any other value stops the start (exit `2`). See `docs/ops/PILOT_FACEBOOK_GATE.md` ("Automatic vehicle assignment"). | `"pilot_auto_assign":"on"` in the `cloud features` line only while both settings are on. Each assignment is audited `PILOT_ASSIGNED_AUTO` (account, vehicle, strategy). |
| `META_LISTER_TRUST_PROXY` | `0` or `1` | `0` (off) | Task dsh-1a. `1` takes the staff sign-in client address from the last entry of `X-Forwarded-For` (falling back to the connection's address). Set it only behind a reverse proxy that writes that header (Caddy) and when the cloud's port is not reachable without it. Off: the header is ignored. Loopback addresses never get the per-address sign-in bucket. Any other value stops the start (exit `2`). See `docs/ops/PILOT_CLOUD.md` ("Staff users and sign-in limits"). | `"trust_proxy":"on"` or `"off"` in the `cloud features` line. |
| `META_LISTER_STAFF_LOGIN_MAX_FAILURES` | whole number, 1 to 100 | `5` | Task dsh-1a. Failed staff sign-ins for one email, within the lockout window, that lock that email. A value outside 1 to 100 stops the start (exit `2`). | `"staff_login_max_failures"` in the `cloud features` line. Failures and locks are audited `STAFF_LOGIN_FAILED` and `STAFF_LOCKED`, with the email masked. |
| `META_LISTER_STAFF_LOCKOUT_MINUTES` | whole number of minutes, 1 to 1440 | `15` | Task dsh-1a. Both the window in which failures are counted and how long a locked email stays locked. An admin's password reset clears a lock early. A value outside 1 to 1440 stops the start (exit `2`). | `"staff_lockout_minutes"` in the `cloud features` line. The `429` sign-in page says how many minutes to wait. |
| `META_LISTER_STAFF_2FA` | `optional` or `required` | `optional` | Task dsh-1b. Two-step sign-in for staff (a code from an authenticator app after the password, or a recovery code). `optional`: each user may switch it on at `/admin/2fa`. `required`: a user without it must set it up right after the password before any other page or the admin API works. Users who have it on must give a code at every sign-in in both modes. The code step uses the two limits above. Any other value stops the start (exit `2`). See `docs/ops/PILOT_CLOUD.md` ("Two-step sign-in (2FA)"). | `"staff_2fa":"optional"` or `"required"` in the `cloud features` line. Audited `STAFF_2FA_ENROLLED`, `STAFF_2FA_PASSED`, `STAFF_2FA_FAILED`, `STAFF_2FA_LOCKED` and `STAFF_2FA_RESET`. |
| `META_LISTER_PUBLIC_LISTEN` | `host:port` on a loopback address, for example `127.0.0.1:8480` | none (off) | Task acc-1, D45. Starts a second, public listener (plain HTTP, published by Tailscale Funnel on cloudhost's port 10000) that serves only `/admin/*` and, when remote sign-in is on, `/remote-sign-in/*`; everything else, `/v1/device`, `/v1/admin` and `/healthz` included, answers `404`. It adds HSTS, a strict CSP with `frame-ancestors 'none'`, nosniff, a referrer policy, Secure cookies, the client address from `X-Forwarded-For` (on this listener only) and the idle limit below. The private listener is unchanged. It needs `META_LISTER_STAFF_2FA=required` and the two sign-in limits; without them, with a host that is not loopback or with a malformed value the start stops (exit `2`). Switching it on is an owner-approved live step: see `docs/ops/PUBLIC_DASHBOARD.md`. | `"public_dashboard":"on"` or `"off"` in the `cloud features` line, and a `public dashboard listening` line when on. |
| `META_LISTER_PUBLIC_IDLE_MINUTES` | whole number of minutes, 1 to 1440 | `30` | Task acc-1. The pilot cloud uses `240` (4 hours, D99) since 2026-12-13 (`docs/ops/DEPLOYMENT.md`). A staff session signed in on the public listener ends after this many minutes without a request there (its token is deleted, so it ends on both listeners). Kept in memory: a cloud restart signs public sessions out. A value outside 1 to 1440 stops the start (exit `2`), even when the public listener is off. | `"public_idle_minutes"` in the `cloud features` line while the public listener is on. |
| `META_LISTER_PUBLIC_LISTEN_CONTAINER` | `yes` or unset | unset | Task pub-2. Set `yes` only when the cloud runs in a bridge-network container (cloudhost): `META_LISTER_PUBLIC_LISTEN` may then also be exactly `0.0.0.0:<port>`, which Docker must publish on host loopback only (`-p 127.0.0.1:<port>:<port>`; `docs/ops/PUBLIC_DASHBOARD.md`, "Docker on cloudhost"). Any other non-loopback address is still refused. Any value other than `yes` stops the start (exit `2`; the message names the setting, not the value). | `"public_listen_container"` in the `cloud features` line, and `public listener bound inside a container on <port>: ...` when the listener binds there. |
| `META_LISTER_DB_POOL_WAIT_SECONDS` | whole number of seconds, 1 to 600 | `10` | #459, PostgreSQL only (`DATABASE_URL`). How long a request or timer waits for one of the pool's 10 connections, or for a new one to open, before it fails. Before #459 it waited for ever, so a full pool stopped every request and every timer without a word in the log. A value outside 1 to 600 stops the start (exit `2`), with PGlite too. | `"db_pool_wait_s"` in the `cloud features` line (PostgreSQL only). Each wait that runs out logs `database pool: no connection within the wait limit` with `pool_total`, `pool_idle` and `pool_waiting`: a full pool shows `pool_total` equal to `pool_max`; a database that cannot be reached shows fewer. |
| `META_LISTER_DB_STATEMENT_TIMEOUT_SECONDS` | whole number of seconds, 0 to 3600 | `60` | #459, PostgreSQL only. `statement_timeout` of every pool session: a statement that runs longer is cancelled (SQLSTATE `57014`) and its request fails. `0`: the cloud sets no limit (the role's or server's own setting applies; PostgreSQL's default is none). Migrations run on their own connection without this limit. A parameter of the same name in `DATABASE_URL` wins. A value outside 0 to 3600 stops the start (exit `2`). | `"db_statement_timeout_s"` in the `cloud features` line. |
| `META_LISTER_DB_LOCK_TIMEOUT_SECONDS` | whole number of seconds, 0 to 3600 | `15` | #459, PostgreSQL only. `lock_timeout`: how long one statement may wait for a row, table or advisory lock (then `55P03`). It also ends the self-deadlock of a pool query inside a transaction callback that waits on that transaction's own lock, which otherwise hangs for ever. `0` and `DATABASE_URL` as above; migrations run without it. | `"db_lock_timeout_s"` in the `cloud features` line. |
| `META_LISTER_DB_IDLE_IN_TRANSACTION_SECONDS` | whole number of seconds, 0 to 3600 | `120` | #459, PostgreSQL only. `idle_in_transaction_session_timeout`: an open transaction that sends nothing for this long is ended by the server (`25P03`); it rolls back, its connection is thrown away and the rest of the cloud runs on. `0` and `DATABASE_URL` as above; migrations run without it. | `"db_idle_in_transaction_s"` in the `cloud features` line; `database connection lost during a transaction` with `pg_code` when it happens. |
| `META_LISTER_GHL_SIMULATOR_URL` | a loopback address | none | Tests and local runs only: send GHL calls to the fake GHL server at this address. Any address that is not loopback is refused and GHL stays off. | `"target":"SIMULATED"` in the `GHL integration enabled` line. |

## The start line

At start the cloud logs one line that says which features are on, with no secrets:

```json
{"msg":"cloud features","inventory_sync":"on","inventory_sync_interval_s":60,"listing_planner":"on","listing_planner_interval_s":60,"inbox_sync":"on","inbox_sync_minutes":15,"ghl":"off","alerts":"on","alert_reminder_minutes":60,"remote_sign_in":"off"}
```

## Bad values

When a switch is anything other than `0` or `1`, an interval is not a whole number from 1 to 86400,
`META_LISTER_INBOX_SYNC_MINUTES` is not `0` or a whole number from 1 to 1440, sync is on and the contact address is
set but not a valid `http(s)` address (a missing one is allowed: then only box-read sources work), or an alert, remote sign-in, pilot or database limit setting is refused (see the table), the cloud does not start. It exits with code `2` before it opens the database
and prints a plain message, for example:

```
Not starting: META_LISTER_INVENTORY_SYNC must be 0 (off) or 1 (on). See docs/ops/CLOUD_SETTINGS.md.
```

## One cloud per PostgreSQL database

Not a setting, but it decides whether a cloud starts (#459). With `DATABASE_URL`, before it runs a migration or opens
its pool, the cloud takes a PostgreSQL session advisory lock (`pg_try_advisory_lock(7314002, 0)`) on a connection of
its own (`application_name` `meta-lister-cloud-lock`) and holds it while it runs. The PGlite pid file and
`maintenance.lock` are not used with PostgreSQL.

- **A second cloud on the same database** stops at once with exit code `4` and
  `Another cloud is already running on this database (it holds the one-cloud lock: meta-lister-cloud-lock, connected since <time>) ...`.
  It has touched nothing. Under Docker's `--restart unless-stopped` it is started again (with Docker's growing delay)
  and runs as soon as the other cloud has stopped, so an overlapping deploy waits instead of running two clouds.
- **The lock is lost while the cloud runs** (PostgreSQL restarted, the session was ended with `pg_terminate_backend`,
  the network dropped, or the lock connection did not answer a check within 15 s; it is asked every 5 s): the cloud
  logs `lost the lock that keeps this the only cloud on the database: stopping, ...` at level `error`, stops cleanly
  and exits with code `5`, at the latest 10 s later. It never runs on without the lock. The supervisor starts it again
  and it takes the lock anew. A PostgreSQL restart therefore restarts the cloud.
- After a silent network drop the server can keep the old session, and with it the lock, until it notices the
  connection is gone. A new cloud then stops with exit `4` until that happens: never two clouds, at worst a wait.
- The database cannot be reached at start: `Not starting: could not reach the database to take its one-cloud lock (<code>).`, exit `1`.

## Scheduled inbox sync

`META_LISTER_INBOX_SYNC_MINUTES` (code: `src/cloud/services/inbox-schedule.ts`). Testmarket only: it schedules only
accounts on our test app, never a Facebook Marketplace account.

An account is due when all of these hold:

- it is `READY`, so not paused, disabled, `NEEDS_ATTENTION` or still enrolling;
- its box is active (not revoked) and online: a heartbeat within the last 60 seconds, the devices page's threshold;
- the box's last report for it shows no session problem (signed out, a security check, the wrong account);
- it has no inbox job still queued, running or with an unknown outcome;
- its last inbox sync, by staff or by the schedule, is at least n minutes old, plus a fixed per-account jitter (a tenth
  of the interval, at most 5 minutes) so accounts drift apart.

A session problem the job reports pauses the account (`NEEDS_ATTENTION`), as for any job. The schedule then leaves the
account alone until staff deal with it: no retry and no sign-in attempt.

The schedule looks for due accounts once a minute (or once per interval, if that is shorter). It asks for at most 20
jobs per look, taken in turn from each dealership, so a large dealership cannot crowd out a small one. It keeps nothing
in memory: a restart creates no burst and no duplicate, and two clouds on one database create one job, not two. It
writes no audit entry per job, the same as a staff press.

## Alert delivery

`META_LISTER_ALERT_WEBHOOK_FILE` (code: `src/cloud/services/alerts.ts`, state in migration `0016_alert_state`). It is
off unless the setting is present. While it is off nothing is sent and nothing is written to `alert_state`.

Once a minute the cloud reads the same health report as the dashboard's health page. Only **critical** signals are sent
(a box offline, a worker crash loop, an account paused, signed out or at a security check, a crashed browser, a failed
inventory source, a job with an unknown outcome, the critical GHL signals). Warnings are not sent. One alert is kept per
dealership, signal and subject (the box, account or source it is about):

- `opened`: once, when the signal appears.
- `reminder`: at most every `META_LISTER_ALERT_REMINDER_MINUTES` (default 60) while it stays open.
- `resolved`: once, when it clears. A signal that clears before its first notice was delivered is closed with no notice.

What was sent is kept in the database, so a restart sends no duplicate. Delivery is **at least once**: if the cloud
stops between a delivered POST and the database update, that one notice is sent again. Two clouds on one database could
both send the same notice; run one cloud per database (the pilot does).

Each notice is one JSON POST, with a 10 second timeout and no redirects followed. Any `2xx` answer counts as delivered;
the answer's body is not read. Anything else (an error status, a timeout, no connection) changes nothing, and the next
tick, a minute later, sends it again. There is no retry within a tick. The failure is logged with the alert id,
dealership, signal, event and the status or error name, never the address.

The body:

```json
{
  "type": "dreidas.alert", "version": 1, "event": "opened", "severity": "critical",
  "dealership": { "id": "dlr_...", "name": "Example Motors" },
  "code": "DEVICE_OFFLINE", "reason": "A box at this dealership stopped sending heartbeats.",
  "since": "2026-11-14T08:00:00.000Z", "opened_at": "2026-11-14T08:02:00.000Z", "resolved_at": null,
  "link": "https://cloud.example.com/admin/devices",
  "text": "[Dreidas] CRITICAL DEVICE_OFFLINE at Example Motors: A box at this dealership stopped sending heartbeats. https://cloud.example.com/admin/devices"
}
```

`event` is `opened`, `reminder` or `resolved`. `reason` is a fixed sentence per code. It never quotes the health page's
own text, which can name accounts and boxes. No notice carries a secret, a token, a buyer's name, phone or email, or
message text.

### Pointing it at a chat channel or an email relay

The operator chooses where notices go and creates that webhook in their own service. This has not been checked against
any real chat or email service. The tests send to a local receiver only (SIMULATED).

1. Create an incoming webhook in the chat or relay service. Its address is a secret: anyone who has it can post.
   - **A chat channel** whose incoming webhook shows a JSON `text` field (Slack-style and Google Chat-style webhooks
     work this way): the `text` line above appears as the message. A service that expects a different field needs a
     relay in between.
   - **Email**: use an email-relay service, or an automation tool, that accepts a JSON webhook and sends an email. Map
     `text` (or `code` and `dealership.name`) to the subject and the whole body to the message.
2. Put the address alone in a file on the cloud machine, readable only by the account that runs the cloud (on Linux
   `chmod 600`). It must start with `https://`.
3. Set `META_LISTER_ALERT_WEBHOOK_FILE` to that file. Optionally, set `META_LISTER_ALERT_DASHBOARD_URL` so the links
   open the dashboard, and `META_LISTER_ALERT_REMINDER_MINUTES`.
4. Restart the cloud and check the `cloud features` line for `"alerts":"on"`. To see a notice, stop a test box: about
   two minutes later its `DEVICE_OFFLINE` notice arrives.

To change the address, edit the file and restart the cloud. To switch alerts off, remove the setting and restart.

### Muting a dealership

While staff work on a dealership (replacing a box, say), a tenant admin of its tenant or a platform admin can mute its
alerts for 1 minute to 24 hours. Every mute ends on its own. While it is in force nothing is sent for that dealership.
Its alerts are still tracked, and a notice that is due goes out after the mute ends. Other dealerships are not affected.
Muting and ending a mute early are audited (`ALERTS_MUTED`, `ALERTS_UNMUTED`) with the reason. An operator gets `403`,
and another tenant's dealership answers `404`.

```
POST /v1/admin/alerts/mute    {"dealership_id": "dlr_...", "minutes": 120, "reason": "replacing the box"}
POST /v1/admin/alerts/unmute  {"dealership_id": "dlr_...", "reason": "box is back"}
GET  /v1/admin/alerts         open alerts and mutes in force, of your own tenant
```

These need a staff token (`Authorization: Bearer ...`) and work with or without the webhook setting. There is no
dashboard button yet.

## Not a setting

No setting lets a deployed cloud read a loopback or private-network address. The tests reach the fixture dealer sites
on 127.0.0.1 only by running `src/cloud/main.ts` through a test launcher. Three test-only files do this, and nothing
outside `test/` imports them:

- `test/helpers/cloud-entry-with-fixture-sites.ts` registers the hook below, then imports `src/cloud/main.ts` unchanged.
- `test/helpers/cloud-entry-fixture-fetch.mjs` is the module hook. Inside that launcher, every import of
  `src/cloud/inventory/fetch/index.ts` gets the wrapper below instead.
- `test/helpers/cloud-entry-fixture-fetch.ts` is that wrapper: the real fetcher package with the fixture resolver
  (`TEST_FIXTURE_SITE_HOSTS` to 127.0.0.1) and the test-only loopback token.

`test/pilot.cloud-entry.test.ts` checks that a normally started cloud with `NODE_ENV=test`, `META_LISTER_TEST_LOOPBACK=1`
or `META_LISTER_ALLOW_LOOPBACK=1` still cannot reach such a site.
