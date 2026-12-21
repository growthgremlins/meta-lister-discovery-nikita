# Operator guide: running Pilot Dealer (the one field guide)

Updated 2026-11-22 (task doc-19) from the code on `staging/program` 3494da9 (after dsh-3 and dsh-4), PROJECT_STATE.md and
PILOT_MILESTONES.md. Results are testmarket only until O01/O02 open; every live Facebook action needs the owner's
approval for that operation (pil-3 gate). When unsure, a weaker status is used.

**Status words:** **Implemented** = in the code and tests, not on the live cloud. **Deployed** = running on cloudhost or
the G10, not proven in use. **Verified live** = observed working on the real host. **Simulated only** = proven against
testmarket or fake servers. **Pending on-site acceptance** = needs the box installed at Pilot Dealer.

## Facts measured 2026-11-22 (session 98 report)

- Cloud `e2f119d` on cloudhost since 00:37Z; the public dashboard is ON since 00:44Z. That cloud is **older than dsh-3
  and dsh-4**: the Overview page, the new menu, "Manage posting" and the new Browsers tile badges below are
  **Implemented**, not yet **Deployed**. Until the next owner-approved cloud upgrade the live pages keep the older names
  (Exceptions for Issues, "Posting controls" in the Actions cell, GHL for Appointments).
- G10 worker release `0.1.0-ade1552` (rollback `4063382` kept on the VM); VM snapshot `clean-s11-20261121`. Store build
  1.3.0 is inside the release and not loaded now. The box is paired (no re-pair needed); both Tailscale nodes have key
  expiry disabled.
- Four pilot accounts are DISABLED and the box has no browser profiles. One job is UNKNOWN (the owner-accepted RAV4); it
  is never resent.
- `META_LISTER_ALERT_WEBHOOK_FILE` is **not set** on the cloudhost cloud: no alert is pushed anywhere. Critical signals
  show only on the dashboard (System health, Alerts).
- PROJECT_STATE.md does not say the box was shut down for shipping, so this guide does not claim it. Check Devices.

## Trainer D, from home

Needs an **admin** staff login (an operator gets no live pictures, take control, posting controls or pause buttons).

| Do this | Where and exactly what | Status |
|---|---|---|
| Open and sign in | `https://cloudhost.<tailnet>.ts.net:10000/admin` (public, staff login plus two-step code, D45), or on the tailnet `:9444`. [PUBLIC_DASHBOARD.md](PUBLIC_DASHBOARD.md) | Deployed; exposure check PASS |
| Is the box and worker online? | **Overview**, card "Boxes", or **Devices**, "Connection": Online / "Offline, last seen ..." / Never connected. Offline = no heartbeat for 60 s. The worker release shows in "Versions" | Deployed (Devices); Overview Implemented |
| Monitor accounts | **Accounts**: "Status" and "Why". Only Ready accounts get jobs. A "No new jobs" badge says why a Ready account gets none | Deployed; the badge Implemented |
| Watch browsers | **Browsers**: one tile per account: account status, "Browser running / crashed / closed", "Box online / offline / never connected", "Working / Idle", current job | Tiles Implemented; the live picture Simulated only (no live box browser now) |
| Take control, give back | Click a running tile, press **Take control** (it waits while a job runs), press **Give back**. Ends after 10 min idle or 30 min total; blank outside facebook.com. [LIVE_VIEW.md](LIVE_VIEW.md) | Simulated only |
| Assign cars, set posting | **Accounts**, then **Manage posting** (Posting column; admins, pilot Facebook accounts only). That page: Daily ramp, policy, Unattended, **Assigned cars**, Live listings, Cities | Manage posting Implemented; one live Publish click (owner's RAV4, 2026-11-20) was accepted but its outcome is UNKNOWN, so posting is not Verified live |
| Leads and messages | **Leads**, open a lead | Simulated only (O02 closed) |
| Appointments | **Appointments** (page GHL), the dealership, "Bookings" | Simulated only. One synthetic GHL booking was made live on 2026-11-14 (its read-back was UNKNOWN, fix since built); real-customer GHL writes are off |
| Failed job | **Issues** (or **Jobs**): read the reason, fix the cause, request again from the posting page: preview, approve that exact payload, request. Nothing re-requests itself | Deployed |
| "Checking" job | Nothing. Meta Lister looks by itself until it knows (D94): it happened = done; it did not = tried again within the limits. **Check what happened** (Jobs, Issues, or the job page) asks for a look now. Never redo it by hand. A card on the overview asks you when it cannot find out | Live since 2026-12-10 (D94): it settled the five open ones from stored results. Looking several times and trying again: tested on the fixtures only |
| Pause or resume | One account: **Accounts**, **Turn off** (a running job finishes) and **Turn on** (it returns as "needs attention": needs a new sign-in). A dealership: **Dealerships** or **Devices**, **Pause work** with a reason, **Resume work**. A pause does not stop GHL writes (`admin ghl-link-pause` does) | Deployed |
| Upgrade or rollback | Not a dashboard action. An engineer with SSH runs it over Tailscale after the owner approves: [PILOT_RELEASE.md](PILOT_RELEASE.md) (cloud `upgrade-cloud.sh <sha>`, VM snapshot, worker `install-worker.sh`; back with `rollback-cloud.sh`, `rollback-worker.sh`). Trainer D pauses the dealership first, then checks Devices Online and Accounts Ready | Cloud and worker on the LAN Verified live; off site UNVERIFIED (G10_OFFSITE steps L1-L8 NOT RUN) |

Daily round: Overview, then System health and Alerts. Nothing is pushed to you (see Alerts below).

## The team at Pilot Dealer

The owner's team does the on-site setup with Founder B (owner, 2026-11-20). Founder B uses no developer tools for routine work.

1. **Power and network** (BOX_PREP.md section 5). Power on. Wi-Fi: `sudo bash ~/ship-network.sh` on the host, type the
   approved Wi-Fi name and password. A cable only with the USB Ethernet adapter. The box only connects outward.
   Pending on-site acceptance.
2. **Check the cloud connection.** Tailscale shows `<box1-host>` and `<box1-vm>`; Devices shows Online.
   Pending on-site acceptance (offsite L1-L8 NOT RUN).
3. **Restore the pilot Store settings** the privacy wipe set aside: the salespeople's pilot drop-in and
   `/root/s11-dropins-set-aside/30-store-bg-scene.conf` go back **together** ([HEADED_WORKER.md](HEADED_WORKER.md)).
   Restoring only one stops the worker. An engineer does this over SSH. Pending on-site acceptance.
4. **Enroll accounts.** The four are DISABLED; the admin presses **Turn on**, then **Sign in this account**, **Start
   sign-in**. Implemented and Simulated only. The sign-in screen worked on the G10 for testmarket sellers (day 1) and for the owner's own account in the owner's test (since wiped); not yet done for Pilot Dealer: Pending on-site acceptance.
5. **Each salesperson signs in to their own Facebook**, on site in the browser picture, or from a **remote sign-in link**
   (shown once, 30 minutes; [REMOTE_SIGN_IN.md](REMOTE_SIGN_IN.md)), then presses **I'm signed in**. A completed
   sign-in makes the account Ready by itself. Nobody else types the password. Pending on-site acceptance.
6. **Activate the Market Lister extension** ([STORE_UI.md](STORE_UI.md), [FACEBOOK_SIGN_IN.md](FACEBOOK_SIGN_IN.md)):
   once per account. Store build 1.3.0 is not loaded now. Pending on-site acceptance.
7. **A login challenge** (security check, identity confirmation) is answered by the salesperson. It is never worked
   around; a restricted account stops and the owner is told.
8. **First supervised listing**: preview, approve that exact payload, request, then watch it
   ([PILOT_FACEBOOK_GATE.md](PILOT_FACEBOOK_GATE.md)). Pending on-site acceptance.
9. **Unattended on only after an accepted run**, recorded with the acceptance reference (`acceptance_ref`) by a platform
   admin. Until then leave it off. NOT DONE.

**The box cannot reconnect.** Check first: power, then Wi-Fi (rerun `ship-network.sh`), then [RESCUE.md](RESCUE.md)
"First checks". Contact the owner, who sends an engineer with SSH. Waiting jobs stay queued in the cloud; a job cut off
while sending shows "Checking" after 5 minutes, and Meta Lister finds out by itself whether it happened.

## Set up a dealership from the dashboard (D47; Implemented, not Deployed)

Task dsh-dealership-setup-page. One page per dealership, **Dealerships**, then **Set up** (also shown right after
**Add dealership**, and on the **Overview** card "Dealership setup" while a step is still to do):
`/admin/dealerships/<id>/setup`. Each step shows **Done** or **To do** from the stored records. No script; it works on a
phone. Another tenant's dealership answers "not found".

| Step | What the page shows and what to do | Done when |
|---|---|---|
| 1. Dealership | Name and time zone. Posting hours and warm-up days follow this time zone | Both are set |
| 2. Box | Each box: Online / "Offline, last seen ..." / Never connected, and "Last check-in". With no box, an admin makes a **pairing code** here; it is entered on the box during box prep | A working box checked in during the last 60 s |
| 3. Inventory | Sources, the last read ("Finished ..."), vehicles in stock, **Add an inventory source** | An active source and at least one vehicle in stock |
| 4. Salespeople | Per account: platform, box, signed in, Facebook posting on/off, posting mode (Off / Supervised / Warm-up Phase p of 4 with its day / Warm-up done / Custom limits, see [WARM_UP_PHASES.md](WARM_UP_PHASES.md)), cities, **Set up posting** (cities, hours, limits). While a sign-in is open, an admin can make a one-time **Copy sign-in link** (needs "Authorized by"). **Add salesperson**: Facebook Marketplace by default | Every account that is not paused is signed in |
| 5. Start warm-up | Per Facebook account, what is still missing: not signed in, identity hold, box offline, no city, no inventory, automatic posting off on the server, account paused. The button stays disabled until the list is empty | Every Facebook account that is not paused has started |

**Start warm-up** (Dreidas platform admins only; others see "Only a Dreidas admin can start a warm-up") does three things
in one database transaction: switches Facebook posting on for the account, saves the D48 default limits if none are saved
yet (four phases over 27 days, the posting windows 07:00-10:00, 12:00-13:00 and 17:00-19:00 in the dealership's time
zone, at most 5 new listings an hour, no automatic replies; the "skip Phase 1" checkbox starts at Phase 2; see
[WARM_UP_PHASES.md](WARM_UP_PHASES.md)), and turns the
policy to Unattended with the acceptance note `D47 warm-up start by <email> at <time>`. It is audited
(`WARM_UP_STARTED`, `PILOT_UNATTENDED_ON`). The server refuses it with the same missing list the page shows, and refuses a
second start. To stop: **Back to supervised** (with a reason) stops automatic posting; **Pause the account** stops all
of its work. There is no restart while a warm-up runs; after **Back to supervised** the Start warm-up button returns
and a new start begins again at warm-up day 1.

This does not open O01/O02 and does not replace the owner's approval of live Facebook operations (pil-3 gate).

## Sold page for salespeople (D56; Implemented, SIMULATED, off)

Task sold-2-rep-sold-page, [SOLD_PAGE.md](SOLD_PAGE.md). A salesperson marks a car sold from their phone at `/sold`:
tap the car, tap or type the buyer, **Mark sold** (Undo the same day). The listing's RETIRE is requested and the
follow-ups wait on the Replies page; nothing is sent to a buyer without a person pressing Send.

- **Give each salesperson their link once:** **Accounts**, their row, **Sold page link**, **Make a Sold page link**.
  It is shown once with **Copy link** and a QR code. They open it once per phone or computer; after that plain `/sold`
  or the home-screen icon opens their page, without a password.
- **Lost phone or someone leaving:** **Turn off** (every device stops) or **Forget** one device; **Make a new link**
  stops the old link. A turned-off account loses the page too.
- **Mark sold for them:** **Open Sold page** on their row.
- **It is off** until `META_LISTER_SOLD_PAGE_ORIGIN` is set and, for phones off the tailnet, the owner approves
  `public-dashboard.sh on --owner-approved --with-sold-page` (then `check-exposure.sh --expect-public-dashboard
  --expect-sold-page` must PASS). NOT DONE.

## Alerts: switch the webhook on (NOT DONE; owner approval needed; nothing sent)

1. Put one `https://` webhook address in a file on cloudhost (readable by the cloud; plain http is refused).
2. Add `META_LISTER_ALERT_WEBHOOK_FILE=<that file>` to the cloud's `cloud.env`; optional
   `META_LISTER_ALERT_DASHBOARD_URL`. It applies at the next owner-approved cloud upgrade or restart
   ([CLOUD_SETTINGS.md](CLOUD_SETTINGS.md), "Alert delivery").
3. **One safe test:** after that restart read the start line (`"alerts":"on"`), then wait for the first real `opened`
   notice for the planned DEVICE_OFFLINE (the box is turned off or moved), or try it first on a non-production copy with
   a synthetic signal. Do not fake a signal on the live cloud.

## Could lose a real inquiry or duplicate a Facebook write

- Sending an UNKNOWN job again by hand or by request: never; only **Check what happened**.
- Turning on unattended before an accepted run, or running two listing requests for one car.
- Restoring only one of the two Store drop-ins (the worker stops; jobs wait).
- Alerts are off: a critical signal (box offline, signed-out account) is seen only if someone opens the dashboard.
- Leads and messages: inbox reading is Simulated only; a real buyer message may not reach the Leads page.
- Pausing a dealership does not stop GHL writes.
- Unattended jobs and the cloud's "held" jobs look Ready on Accounts; read System health.

More: [PILOT_OPERATIONS.md](PILOT_OPERATIONS.md), [RESCUE.md](RESCUE.md), [G10_OFFSITE.md](G10_OFFSITE.md).
