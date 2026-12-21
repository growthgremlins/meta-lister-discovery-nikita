# Sold page

Task sold-2-rep-sold-page, owner decisions D56 and D57, spec [SOLD_PAGE_AND_FOLLOW_UP.md](../specs/SOLD_PAGE_AND_FOLLOW_UP.md).
A salesperson who has sold a car opens one short address on their phone or computer, picks the car, types or taps who
bought it, and presses **Mark sold**. The cloud records the sale (sold-1), asks for the listing to come down and drafts
the follow-ups for review on the Replies page.

**Status: installed on the pilot cloud and switched on there. It is NOT public yet (the Funnel step is not run).
No sale has been marked on the live cloud.** A live Facebook take-down is not proven (D41): "the listing is being taken
down" means a RETIRE was requested, not that the listing is gone. O01/O02 stay closed.

### Live state on cloudhost (MEASURED 2026-12-03 by session box2-live-run)

Owner approval, 2026-12-02, given to that session's list of three later approvals (install on the live cloud
once the tasks are integrated and tests pass; making `/sold` reachable from the internet; a live take-down still goes
through the existing approval path): all three approved, to be completed without asking again. Full log:
`00_COMMAND_CENTER/evidence/2026-11-29-box2-live-run/results.md` on branch `task/box2-live-run`.

- Release `92cc39d`, built on the dev PC: `verify-release` PASS (cloud tarball sha256 `0a32433d...6a32`).
- **The suite was not green.** `test:ci`: 4606 passed, **2 failed**, both in `test/worker.extension-activation-page.test.ts`.
  The same 2 fail on `74f8367` alone (task `fix-enroll-activation-page-test`), so the session judged that the release
  adds no new failure and installed on that judgement.
- Preflight on cloudhost: 14 PASS, 1 WARN (a leftover `crontab.before-26f7a4d`), 0 FAIL.
- `upgrade-cloud.sh 92cc39d` at 05:10Z, from `c0ece8e`: backup `pre-upgrade-20261203-051032-c0ece8e-to-92cc39d`
  (1445 files, checked); migrations `0042_vehicle_in_transit`, `0043_vehicle_sales`, `0044_rep_sold_access`;
  `/healthz` ok; testmarket untouched; the three boxes were heartbeating at the restart.
  Undo: `rollback-cloud.sh --to pre-upgrade-20261203-051032-c0ece8e-to-92cc39d` (it also puts back the pre-upgrade data).
- Setting: `cloud.env` gained `META_LISTER_SOLD_PAGE_ORIGIN=https://cloudhost.example-tailnet.ts.net:10000`, applied 05:11Z
  with `apply-cloud-settings.sh`: features line `sold_page on`; `/sold/` answers 200 on the public listener (on
  cloudhost itself). Undo: put `cloud.env.before-settings-20261203-051115` back as `cloud.env` and run the script again.
- In-transit status (task `inv-in-transit-status`): the live Pilot Dealer source `src_0mx6o72pp7d3c63464014686c` got
  `fields.availability=status` and `availabilityValues` `in_transit_at_factory -> IN_TRANSIT` through the admin API
  (PATCH 200).

**NOT RUN** (they need cloudhost's sudo password, the owner's step):

- Step 2 below, `public-dashboard.sh on --owner-approved --with-sold-page` (the `/sold/` Funnel handler). Until it runs,
  `/sold` is **not reachable from the internet**.
- Step 3 below, `check-exposure.sh --expect-public-dashboard --expect-sold-page`.

Also not done on the live cloud: no Sold page link made for a salesperson, no sale marked, no follow-up drafted or sent,
no take-down requested from this page.

The temporary Netlify address (`https://example-netlify-site.netlify.app/admin`, [PUBLIC_DASHBOARD.md](PUBLIC_DASHBOARD.md))
forwards `/admin` only: the Sold page does **not** work through it.

## For the salesperson

1. Their manager gives them their **personal link** once (a QR code to scan, or a text or email). They open it once on
   each phone or computer they use. That device now remembers them.
2. After that they open the plain address `https://<the public origin>/sold` (or the home-screen icon, "Sold"). No name,
   no password. The page shows their own listings, newest first, with photo, year make model, price and stock number,
   and a search box. **A car that is not on my list** shows every in-stock car of their dealership.
3. Tap the car, tap the person who asked about it (or type the buyer's name), press **Mark sold**: three taps plus the
   name. The confirmation says the listing is being taken down and how many people get a follow-up waiting for review.
   **Undo** works for the rest of that day. Marking the same car again says "already marked sold on <date> by <rep>".
4. The first time, the page shows once how to add it to the home screen (on a computer: how to bookmark it).

A device that is not remembered sees only "Open your personal link once on this device, or ask your manager." It
learns nothing else: no names, no cars, no dealership. A revoked, replaced or wrong link gets the same answer, and so
does a link opened on an 11th device (at most 10 remembered devices per salesperson; staff forget old ones).

## For staff (Accounts page)

Each salesperson's row on **Accounts** shows **Sold page link** while the Sold page is on. Tenant and platform admins
make links; another tenant's staff cannot see or change them.

- **Make a Sold page link** / **Make a new link**: shows the link **once**, with **Copy link** and a QR code drawn by the
  cloud itself (no outside service). Making a new link stops the old one; devices that already remember the
  salesperson keep working.
- The remembered devices with their last use, each with **Forget**.
- **Turn off** (operators too): the link and every remembered device stop at once.
- **Open Sold page**: staff see and use the same page for that salesperson (from the dashboard, with the staff sign-in).
- A salesperson whose account is turned off loses the Sold page too.

## How access works

- The personal link is `/sold/#<secret>` with a 256-bit random secret. The secret is in the URL fragment, which browsers
  never send, so it is not in requests or server logs; the page's script reads it, clears it from the address bar and
  posts it once. The link needs JavaScript. The cloud stores only a hash of the secret.
- Claiming it sets a separate device secret (hash stored) in a cookie: HttpOnly, Secure (on https), SameSite=Strict,
  `Path=/sold`, 400 days. Nothing under `/admin` reads that cookie, so it opens nothing on the dashboard.
- Every request is checked against the salesperson's tenant and dealership: another dealership's cars never show and
  cannot be marked.
- Limits: claims are rate-limited per address and in total; Mark sold needs the page's Origin, the device cookie and
  the page's CSRF value; at most 10 sales per salesperson per hour from the page.
- The buyer's name is plain text, 1 to 120 characters, stored only with the sale (`vehicle_sales.buyer_name`) and
  never logged or audited.
- Audit (ids only): `SOLD_PAGE_LINK_MADE`, `SOLD_PAGE_DEVICE_REMEMBERED`, `SOLD_PAGE_DEVICE_FORGOTTEN`,
  `SOLD_PAGE_TURNED_OFF`, `SOLD_PAGE_MARKED_SOLD` (with the device), `SOLD_PAGE_SALE_UNDONE`, plus sold-1's
  `VEHICLE_MARKED_SOLD`, `VEHICLE_SALE_UNDONE` and `SOLD_FOLLOW_UP`. Refused claims are logged as counts only
  ("sold page refusals").

## Switching it on (owner-approved deploy step)

1. In the cloud's `cloud.env`: `META_LISTER_SOLD_PAGE_ORIGIN=https://cloudhost.<tailnet>.ts.net:10000` (the exact
   public origin, no path; [CLOUD_SETTINGS.md](CLOUD_SETTINGS.md)). The public listener must be on
   (`META_LISTER_PUBLIC_LISTEN`, [PUBLIC_DASHBOARD.md](PUBLIC_DASHBOARD.md)). A bad value stops the cloud (exit 2). It
   applies at the next owner-approved cloud upgrade or restart; the start line then shows `"sold_page":"on"`.
   While the setting is off every `/sold` address and every Sold page action on the dashboard answers 404.
2. On cloudhost, with the owner's approval recorded in the issue:
   `sudo bash ops/net/public-dashboard.sh on --owner-approved --with-sold-page`. It refuses unless `/sold/` already
   answers 200 on the public listener, adds `/sold/` as a third Funnel handler on port 10000 beside `/admin/` and
   `/remote-sign-in/`, and puts port 10000 back as it was on any failure. Adding or removing the Sold page on a running
   public dashboard is `off`, then `on` again.
3. `sudo bash ops/net/check-exposure.sh --expect-public-dashboard --expect-sold-page` must say PASS (it probes
   `/sold/` for 200 from outside). Without `--expect-sold-page` the check fails if `/sold/` is published or answers.

**Off:** `public-dashboard.sh off`, then `on --owner-approved` without `--with-sold-page`; or remove the setting at the
next restart (the page answers 404 and Funnel no longer carries it after the re-publish).

## Not verified

- Home-screen icon on a real iPhone: whether iOS keeps the cookie for an icon opened in standalone mode is UNVERIFIED.
  If it does not, the salesperson opens their personal link once more from the icon, or uses the browser bookmark.
- The page has not been used on the pilot cloud or a real phone: it is installed and on there (see "Live state"), but
  no link was made and nothing was marked sold. The tests are SIMULATED (PGlite, a headless browser at 360 px and
  1280 px, stubbed `tailscale` and `curl`).
