# Dealership onboarding runbook

> **Testmarket only.** Every listing and message this runbook produces goes to testmarket, the project's own test
> marketplace. Live Marketplace publishing and inbox (O01/O02) are unverified external gates. Nothing here posts to
> Facebook. Do not label any result a Marketplace result.

Practise first. Run the same steps on a disposable stack on your PC (`docs/ops/STAGING.md`):
`node --import tsx scripts/staging/staging.ts drill` and `... recover` must both finish without errors. Then do it for
the dealership.

## Before the visit: owner-only steps

Do not start until each of these has a written owner answer:

| Gate | Why it blocks |
|---|---|
| **O06 / roadmap decision 16**: employee consent, data processing, revocation and retention | Do it before any real salesperson signs in on the box. Salesperson consent alone is not platform authorization |
| **Website authorization note** (D24) | A named person at the dealership authorizes reading its public inventory pages. Their name, role and date go in the source's `authorization_note`. Without it, the source is not created |
| **Roadmap decision 14**: remote maintenance | How staff reach the box after it leaves the building. Until it is decided, every fix needs someone on site |
| **D23**: disk encryption (currently none) | The owner accepts, in writing for this site, that browser sign-ins and the device key are protected only by where the box stands |

## Hardware limits (known, not fixed)

- **Ethernet does not work (D15).** The G10's Realtek RTL8125 2.5 GbE port has no driver in Ubuntu 24.04's kernel
  6.8. The pilot runs on Wi-Fi. Get the dealership's Wi-Fi name and password, and check the signal where the box
  will stand. "Plug in power and Ethernet" is not true yet.
- **No disk encryption (D23).** Put the box somewhere locked, not on a public counter.
- **Power-cut auto-start is untested** (G10 runbook steps 6 and 16 are still open). After any outage, check that the
  box came back: the Devices page (or the `devices` command) shows it reporting in again. If not, see
  `docs/ops/RESCUE.md 'The box stays off after a power cut'`.

## Steps

Every step names a dashboard page (`<cloud>/admin/...`, signed in as staff) or an admin CLI command. For the CLI, set
`META_LISTER_CLOUD_URL` to the cloud's address, then
`export META_LISTER_ADMIN_TOKEN=$(node ops/tools/meta-lister-admin.mjs login --email <staff email>)`.
Abbreviation: `admin` = `node ops/tools/meta-lister-admin.mjs`.

Who may do what: a Dreidas admin (platform admin) can do everything. A tenant admin works inside its own dealership
group. An operator can manage accounts but cannot create dealerships, pause work or revoke a box. Another group's
dealership, account or box always answers "not found".

1. **Tenant and dealership.** Page: **Dealerships** (`/admin/dealerships`). CLI: `admin tenants`, `admin dealerships`.
   Check first: if the group (tenant) or the dealership is already listed, reuse it.
   - A new group (Dreidas admin only): "Add a dealership group", then "Add a dealership". CLI:
     `admin setup-dealership --tenant "<group>" --dealership "<name>" --timezone <IANA zone>`.
   - Another lot in an existing group (any admin): "Add a dealership". CLI:
     `admin add-dealership --tenant-id <tenant_id> --dealership "<name>" --timezone <zone>`.
   - An unknown time zone is refused.
   - If `setup-dealership` fails on `POST /v1/admin/dealerships`, the tenant was already made. **Do not run
     `setup-dealership` again**, because it would make a second tenant. Find the tenant with `admin tenants`, then run
     `admin add-dealership --tenant-id <it> ...`.
2. **Website source.** Page: **Sources** (`/admin/inventory/sources/new`, opened from the dealership's setup
   checklist so that the dealership is preselected; then the source's page). It needs the website authorization note
   from the owner-only steps (name, role and date). Without the note, the source is not created. A source added in
   the dashboard is a draft: it reads nothing until it was tested and activated. The steps, in order, are in
   [Website inventory through the box](#website-inventory-through-the-box-dashboard-only) below.
3. **Test the website.** Page: the source's page, button "Test this website". The test reads a small sample the way
   the source is set (through the dealership's box, or by the cloud) and imports nothing.
   - A site the extractor cannot read is refused with `UNSUPPORTED_SOURCE`. That covers canvas-only pages, robots.txt
     blocks, challenges and sign-in walls. Never work around it.
   - The test and the inventory read need a cloud started with `META_LISTER_INVENTORY_SYNC=1`
     (`docs/ops/CLOUD_SETTINGS.md`). Without it, the buttons answer `503 SYNC_NOT_RUNNING`.
     `META_LISTER_INVENTORY_CONTACT_URL` is needed only for a website the cloud reads itself.
   - Changing the pilot cloud's settings is a deploy step for the ops agent, with the owner's approval. It is not part
     of this runbook.
4. **Review the preview.** Page: the preview section on the source's page. Then press "Activate" (a draft) and
   "Run now"; the run page (`/admin/inventory/runs/<run_id>`) must end `SUCCEEDED` with the vehicle counts you expect
   for the lot. Check **Inventory** (`/admin/inventory`) and **Data issues** (`/admin/inventory/issues`).
   The admin API (`POST` / `PATCH /v1/admin/inventory/sources`) takes `collector` (`CLOUD` or `BOX`) and
   `collector_device_id`; a source created there is active at once (no draft step), so test it before its first read.
5. **GHL link.** Page: **GHL** (`/admin/ghl`, then the dealership). CLI, in this order:
   - `admin ghl-link-create --dealership <id> --location <GHL location id> --environment <sandbox|production>`
   - `admin ghl-link-map --link <link_id> --pipeline <id> --stage-new <id> ... --calendar <id> --lead-ref-field <id>`
   - `admin ghl-link-token --link <link_id> --token-file <path>`. The token is read from the file. It is never typed
     on the command line and never printed.
   - `admin ghl-link-verify --link <link_id>`. This only reads; it makes no writes.
   - `admin ghl-link-status --link <link_id>`.

   To stop GHL writes, run `admin ghl-link-pause --link <link_id> --reason <text>`. To start them again, run
   `admin ghl-link-resume --link <link_id>`.

   The automated tests run these commands against the fake GHL (SIMULATED). A live GHL run is a separate,
   owner-approved step.
6. **Pair the box.** Page: **Devices** (`/admin/devices`), "Pair a new box". CLI:
   `admin pairing-code --dealership <dealership_id> --device-name <name>`. The code works once, for 15 minutes. On
   the box, run `sudo bash /opt/meta-lister-platform/current/ops/vm/pair-worker.sh --cloud <cloud URL> --name <name> --code <code>`.
   The Devices page (or `admin devices`) must then show the box online.
7. **Salesperson account.** Page: **Accounts** (`/admin/accounts`), "Add a salesperson account". CLI:
   `admin add-account --device <device_id> --name "<display name>" --base-url <testmarket URL> --handle <username>`.
   - Make one account per salesperson (2–4 at first, D14). Testmarket addresses are always accepted. A Facebook Marketplace account is accepted only when the cloud has `META_LISTER_FACEBOOK_SIGN_IN` on and it passes the Facebook account rules ([FACEBOOK_SIGN_IN.md](FACEBOOK_SIGN_IN.md)); with it off, only testmarket addresses are accepted.
   - The page requires "Authorized by": who at the dealership said yes, their role and the date. The note is stored in
     the audit log (`ACCOUNT_AUTHORIZATION_NOTED`).
   - The note is **not** employee consent text. That wording is open owner decision O06.
8. **Sign-in.** Page: **Accounts**, "Sign in this account". The salesperson types their own password into the screen
   viewer. Staff never ask for it, see it or store it, and no session token leaves the box. When the sign-in ends
   `COMPLETED`, the account is ready.
9. **Session health.** Page: **Accounts**, columns "Status", "Why" and "Browser" ("Browser" is what the box last said
   about the browser and the sign-in). Page: **Devices**, for the box's heartbeat and memory.
   CLI: `admin accounts`, `admin devices`, and `admin diagnose --dealership <dealership_id>`. `diagnose` gives the
   support bundle, which holds no secrets; keep it with the visit notes.
9a. **Identity check on Facebook (before the salesperson's first post).** The salesperson opens Marketplace > Selling on
    their own phone or computer. If Facebook shows 'Confirm your identity', they complete it themselves; staff never do it
    for them. The box does not post for that account until the Selling page shows no such notice. Without this, Facebook
    accepts a listing but holds it, not public (first live listing, 2026-11-20). Open: the box cannot yet detect the notice
    (task str-9), so staff ask the salesperson and record their answer.
10. **Vehicle assignment and listing policy.** Page: **Listing policy** (`/admin/policies/<dealership_id>`). It sets
    how accounts are chosen for vehicles, the open-listing and daily limits, and the new-account ramp. New accounts
    start at one listing a day, so most cars wait at first.
11. **Plan approval.** Page: **Plans** (`/admin/plans`). Approve or reject each planned listing, or approve them all
    for a dealership. Automatic planning needs `META_LISTER_LISTING_PLANNER=1` on the cloud.
    `ACCOUNT_AT_DAILY_LIMIT` and `NO_ELIGIBLE_ACCOUNT` are normal, not errors.
12. **Observe work and exceptions.** Pages: **Jobs** (`/admin/jobs`), **Listings**, **Exceptions**
    (`/admin/exceptions`), **Leads**. CLI: `admin job --id <job_id>`.
    - An `UNKNOWN` job is never sent again. Settle it with "Check what happened" on the job's page, or with
      `admin reconcile --id <job_id>`. Both look whether the listing exists.
    - To stop new work for a dealership, an admin presses "Pause work" and gives a reason, on **Dealerships** or on
      **Devices**. A Dreidas admin can also pause the whole platform.
    - A pause does not stop GHL writes. Use `admin ghl-link-pause` for that.
13. **Revoke and remove.**
    - Page: **Accounts**.
      - "Turn off" stops new work for one account at once.
      - "Turn on" brings it back, but it waits for a check or a new sign-in before it gets work.
      - "Move account" moves it to another working box of the same dealership.
    - Page: **Devices**, "Revoke box". Only admins can revoke. A box that is already revoked answers "already turned
      off". A revoked box never comes back; pair a new one.
    - CLI: `admin disable-account --account <id>`, `admin enable-account --account <id>`,
      `admin move-account --account <id> --device <device_id>`, `admin revoke-device --device <device_id>`.
    - No page or command removes a revoked account's browser profile from the box yet. That waits for the owner's
      O06 retention decision (see "Still owner-open").

Every step can be repeated: check what exists first, and never create a second tenant, device, account or source.
Every change made on these pages and with these commands goes into the audit log, with who made it.

## Website inventory through the box (dashboard only)

Everything below is done in the dashboard. The box must be paired first (step 6 above, or step 2 of the setup
checklist), and the cloud must run with `META_LISTER_INVENTORY_SYNC=1`.

1. **Enter the website.** The dealership's setup checklist (`/admin/dealerships/<id>/setup`), step 3, "Add an
   inventory source". The link carries the dealership and the form names it with the end of its id and its box, so
   it cannot land on a similarly named dealership.
2. **Choose who reads it.** "Read this website through": the dealership's box (preselected when it has exactly one
   active box) or the cloud. Only this dealership's boxes are offered. Next to the box: "Inventory reader ready",
   "no inventory reader yet — it needs the software update", or "offline since ...". It can be changed later on the
   source's page ("Who reads this website").
3. **Extraction settings.** "Start from a known website type" (for example "Dealer.com website") fills the kind and
   the settings from `docs/ops/inventory-configs/` and allows the photo host that type needs. For another site, fill
   the kind and the extra settings by hand (the examples are under the box). Save: the source is a **draft** and
   reads nothing yet.
4. **Test this website.** On the source's page. It reads a small sample the way the source is set (through the box,
   or by the cloud), imports nothing, and shows the cars it read field by field. A site that cannot be read says
   why: `UNSUPPORTED_SOURCE`, a robots.txt refusal, a bot check or a sign-in wall are never worked around; "the box
   is not answering" means the box or its reader is off.
5. **Activate.** The "Activate" button appears once the last test read at least one car with the current settings
   (test results are kept until the server restarts; after a restart, test again). Leave the box ticked to add the
   website's address to the addresses the box may open when it posts.
6. **Watch the first read.** The source's page shows who reads it, the reader's status, the last read started, the
   last successful read, the next read, and the cars present, missing and gone. While a read runs the page reloads
   every 15 seconds with the numbers so far. "Run now" starts a read at once; with the box's reader off it says so
   and starts nothing. The read must end `SUCCEEDED` with the vehicle counts you expect for the lot. Check
   **Inventory** (`/admin/inventory`) and **Data issues** (`/admin/inventory/issues`).
7. **When a read fails.** The problem is shown as a sentence with its code in small print. `MASS_REMOVAL_HOLD`: the
   read would have removed more cars at once than the rule allows and removed none; if the cars really left, raise
   "Most cars one read may remove" (or the percent) under "Sync rules" on the source's page and press "Run now".
   The read interval (60 to 10080 minutes) and the photo downloads per read are edited on the same page.
8. **Check the setup.** **System health** (`/admin/health`), section "Configuration check": dealerships with the
   same name, a website source on a dealership without a box, a box on a dealership without a source, and a
   dealership with no website address for its box, each with a link to the page that fixes it. A second dealership
   with a name the group already uses is refused when it is added.
9. **Website addresses for posting.** `/admin/dealerships/<id>/origins` (linked from the Dealerships page and the
   setup checklist): the `https://` addresses this dealership's box may open for vehicle pages. Admins add and
   remove them; with none listed the box opens no vehicle page.

A website the cloud reads itself uses the same pages: choose "The cloud" in step 2. It needs
`META_LISTER_INVENTORY_CONTACT_URL` on the cloud (`docs/ops/CLOUD_SETTINGS.md`).

## Still owner-open

| Open item | What it blocks |
|---|---|
| **O06**: employee consent wording, data processing, revocation and retention | Real salespeople signing in. The "Authorized by" note records who said yes. It is not consent text, and the dashboard shows no consent text until the owner decides the wording |
| **Profile deletion on the box after a revoke** (part of O06 retention) | Deleting a revoked or removed account's browser profile from the box. This is out of scope until the owner decides how long profiles are kept; today the profile stays on the box |

## When a step fails

| What you see | Likely cause | Next |
|---|---|---|
| `login` exits 1 with `401` | wrong staff email or password | check `META_LISTER_ADMIN_PASSWORD`; sign in again |
| any command exits 1, cloud "could not be reached" | wrong `META_LISTER_CLOUD_URL`, the cloud is down, or the box/PC is offline | open `<cloud>/healthz`; see `docs/ops/PILOT_CLOUD.md` |
| `pair-worker.sh` refuses the code | the code expired (15 min) or was already used | make a new code (step 6) |
| device is `REVOKED` or unknown | revoked, or the cloud data was replaced | make a new code and pair again; revoked boxes never come back |
| box paired but never reports in | the worker crashed on start, or no network (Wi-Fi, see D15) | on the box: `journalctl -u meta-lister-worker -n 100` |
| "Sign in this account" opens no session | worker offline, or the account is not in a state that can sign in | Devices and Accounts pages; `admin devices`; `admin accounts` |
| sign-in ends `FAILED`/`EXPIRED` | Chromium missing, profile locked, or the stream dropped | `admin diagnose`; start the sign-in again |
| test says `UNSUPPORTED_SOURCE` | canvas-only pages, robots.txt, a challenge or a sign-in wall | ask for a feed or other pages; keep inventory manual. Never bypass |
| test or run answers `503 SYNC_NOT_RUNNING` | this cloud runs without `META_LISTER_INVENTORY_SYNC=1` (step 3) | nothing was started; ask the ops agent (needs the owner's approval) or practise on staging. Do not retry |
| sync run `FAILED`/`PARTIAL` | the site changed shape, blocked us, or pages failed | read `error_code`/`error_detail` on the run; fix the source; run again |
| listings held | the new-account ramp or no ready account | expected; wait, or check that accounts are ready |
| job `UNKNOWN` | the answer was lost after a possible send | "Check what happened" or `admin reconcile --id <job_id>`, then `admin job --id <check id> --wait` |
| job `FAILED` | testmarket refused it | `admin job --id <job_id>` for `failure_reason` |
| "Move account" says the box belongs to another dealership | an account moves only inside its own dealership | pick a box of the same dealership, or pair one (step 6) |
| "Move account" or "Turn off/on" says a job or a sign-in is open | a job is in flight or unknown, or a sign-in is open | wait for it, settle an `UNKNOWN` job (step 12), then try again |
| "Pause work" is missing or refused | operators cannot pause; another group's dealership is "not found" | ask an admin of the dealership group |
| `ghl-link-verify` fails | wrong token, location, pipeline or field ids | fix with `ghl-link-map` or `ghl-link-token`, then verify again |

Write down each visit in the results with the exact error text, and keep every result labelled **testmarket only**.
