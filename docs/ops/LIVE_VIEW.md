# Live view: watching an account's browser

Owner decision D44, tasks liv-1 (worker) and liv-2 (cloud and dashboard). An admin can watch any account's browser on a dealership computer from the dashboard:
the tab the job is working in while a job runs, the open tab when the account is idle. **Watch only** is the default:
no mouse, key, text or any other input exists in a watch. D44 part 2 (task liv-3) adds an explicit, audited
**Take control** on the full view for admins; see "Take control (liv-3)" below. Results are testmarket only until
O01/O02 open.

The worker side comes first; the cloud relay, audit and the dashboard Browsers page are in "Cloud side and the
Browsers page (liv-2)" below.

## What a watch never does

- **Never launches a browser.** A browser that is not open is answered `stopped` and stays closed. The watch only
  attaches to a browser the supervisor already has open (`BrowserSupervisor.openContext`, which never launches, never
  creates a tab, never takes a display lease).
- **Never touches the account.** No executor lock, no `busy` entry, no change to session state, `accounts` in the
  heartbeat or the job ledger. Jobs are claimed, run and reported exactly as without a watch (test: same result, same
  page steps, timing within 150 ms).
- **Never touches the tab.** It does not bring a tab to the front, open one, navigate or close one. It never watches an
  extension's own page (the Store side panel).
- **Never stores a picture.** Frames stay in memory until they go out on the stream. They are never written to disk,
  logs or evidence (test: the data folder is byte-for-byte unchanged and the log never holds frame bytes).
- **CDP never leaves the worker (P03).** The worker opens its own in-process CDP session on the tab and uses only
  `Page.enable`, `Page.startScreencast`, `Page.screencastFrameAck` and `Page.stopScreencast`. Input methods are never
  called while watching; only take control (below) calls the sign-in viewer's `Input.*` methods.
- Facebook checks (identity confirmation, captchas, checkpoints) are only shown, never automated or answered.

## How a watch starts (protocol, backward compatible)

1. The worker advertises `capabilities: ["live_view_v1"]` in every heartbeat (optional field, protocol v1, no version
   bump). A worker that sends no capability supports no watch: **the cloud answers such a watch "unsupported" itself**.
   An older cloud drops the unknown field and never asks.
2. The cloud lists watch requests in the heartbeat response, optional field `live_views`:
   `{ view_id: "lv_…", account_id, quality: "thumbnail" | "full", live_view_version: 1, max_seconds? }`.
   An older cloud never sends it. Malformed entries are ignored. A view id is started once; the worker remembers the
   last 256 finished ids so a still-listed watch is not restarted.
3. For each new request the worker opens one **outbound** WebSocket (the dealership opens no port):
   `wss://<cloud>/v1/device/live-views/<view_id>/stream`, with the device bearer token and the protocol header, like the
   remote sign-in stream. A 401 is retried once with a fresh token.
4. The first text message from the worker says how the watch goes:

| Worker → cloud (text) | Meaning |
| --- | --- |
| `{"type":"ready","quality":…}` | Watching. Binary messages that follow are JPEG pictures. |
| `{"type":"stopped"}` | The browser is not open. Nothing was launched; the stream closes. |
| `{"type":"failed","reason":…}` | Refused: `UNSUPPORTED` (unknown version or quality), `NOT_ASSIGNED` (account not assigned to this device), `DEBUG_LOGGING_ON`, `WORKER_STOPPING`, `BROWSER_ERROR`. |
| `{"type":"page","present":false\|true}` | The watched tab closed and no other tab is open (waiting, nothing opened), or a tab is back. |
| `{"type":"ended","reason":…}` | The watch is over (reasons below). |

| Cloud → worker (text) | Meaning |
| --- | --- |
| `{"type":"viewer","connected":true}` | A viewer is (still) there: the worker sends a fresh picture. |
| `{"type":"viewer","connected":false}` | The viewer left: the watch ends (`VIEWER_LEFT`). |
| `{"type":"quality","quality":"thumbnail"\|"full"}` | Switch quality on the same stream. |
| `{"type":"end","reason":…}` | End now (`ENDED`). |

Anything else from the cloud, input of any kind among it, is dropped and counted, never logged and never passed on.

Schemas: `src/shared/protocol.ts` (`LiveViewRequestSchema`, `CloudToDeviceLiveViewSchema`, `DeviceLiveViewMessageSchema`,
`LIVE_VIEW_PROFILES`).

## Qualities

| Quality | Size | Rate | JPEG quality |
| --- | --- | --- | --- |
| `thumbnail` | up to 320 x 225 | 1 picture every 3 s | 50 |
| `full` | up to 1280 x 900 | at most 8 pictures a second | 60 |

The rate is held by delaying Chrome's frame acknowledgement, so Chrome itself sends no more than that. A picture larger
than 2 MB, or one that would sit behind 1 MB of unsent data, is dropped rather than queued.

## When a watch stops

| Reason | When |
| --- | --- |
| `VIEWER_LEFT` | The cloud says the viewer left. |
| `ENDED` | The cloud ends it. |
| `STREAM_CLOSED` | The stream closed or stopped answering pings. |
| `MAX_DURATION` | 30 minutes (`LIVE_VIEW_MAX_SECONDS`; a shorter `max_seconds` is honoured). |
| `BROWSER_CLOSED` | The browser closed, or the supervisor no longer has it open (fenced, revoked, crashed): seen at once from the browser's close event and checked every second. |
| `WORKER_STOPPING` | The worker is shutting down. |

When the watched tab closes (the job closed it), the watch follows the browser's current tab; with none it reports
`page present:false` and waits without opening anything.

## Limits and switches

- At most 16 watches at once per worker (`LIVE_VIEW_MAX_SESSIONS`); further requests start when a slot frees.
- Heartbeat `stats.watching_views` reports how many run now.
- `META_LISTER_LIVE_VIEW=off` turns live view off on a device: no capability is advertised, so the cloud answers
  "unsupported", and no watch starts.
- A watch is refused (`DEBUG_LOGGING_ON`) while Playwright protocol logging is on (`DEBUG=pw:protocol`, `PWDEBUG`),
  because that log would print every CDP message, pictures included.

## Cloud side and the Browsers page (liv-2)

**The page.** `/admin/browsers` (nav: Browsers) lists every account of the dealerships the staff member can see, one
tile each: name, dealership and box, account status, browser running / crashed / closed (closed when the box is
offline too), busy or idle (a job CLAIMED or SENDING), and the current job (CLAIMED, SENDING or UNKNOWN). For an admin,
every running browser on a box whose worker advertises `live_view_v1` shows a live thumbnail while the page is open;
clicking it opens the full view at `/admin/browsers/<account>`. A closed browser shows "Browser closed" and is never
launched to show it: the cloud answers `{"state":"closed"}` and sends the worker no request at all. A worker without
the capability is answered `{"state":"unsupported"}` by the cloud itself.

**Admins only.** Pictures are for `platform_admin` and `tenant_admin`. **Operators see the Browsers page with names,
statuses and jobs but no picture**: they are refused tickets (403 `LIVE_VIEW_ADMINS_ONLY`), the full view page (403)
and the viewer socket (403), even with an admin's ticket. This is the owner's D44 choice; changing it is an owner
decision, not a setting.

**How a picture flows.**

1. The page's script (`/admin/assets/live-view.js`, the page's own CSP allows only that script and ws/wss to its own
   host) posts `POST /admin/browsers/<account>/live-view` with the CSRF token and `quality` (`thumbnail` or `full`).
   The answer is a view id and a **single-use ticket valid 60 seconds**, bound to that staff member, or why there is no
   picture (`closed`, `unsupported`, 429 for a limit).
2. The script opens `/admin/live-views/<view>/watch?ticket=...` with the session cookie (same origin checked, like the
   enrollment viewer). The ticket is spent on the first good use; a second use, another staff member's cookie, no
   cookie or a wrong ticket is 401, and the wrong attempts do not burn it. One viewer per view.
3. Only now is the view listed in the box's heartbeat answer (`live_views`, `max_seconds` 1800), so the worker never
   captures pictures for a ticket nobody redeemed. The picture starts within about one heartbeat interval.
4. The worker opens `/v1/device/live-views/<view>/stream` with its device token and the protocol header (another box:
   404; no header: 426; bad token: 401; second stream: 409). The cloud tells it `viewer connected`; JPEG pictures are
   passed to the viewer's canvas as they come.
5. The viewer leaving, the worker's `stopped` / `ended` / `failed`, the stream closing, 30 minutes, the worker not
   answering within 60 seconds, the staff session ending (checked by the reaper; close code 4003) or the cloud stopping
   end the view. The viewer gets `{"type":"ended","reason":...}`, the worker `viewer connected:false` or `end`.

**Frames are never stored or logged.** A picture is checked to be a JPEG, counted against the bandwidth budgets and
sent on, in memory only: no database write, no log line, no evidence, no file. Text from the viewer (any input) is
dropped; binary from the viewer closes it. The test checks that 20 pictures cause zero database calls and that no log
line holds picture bytes or a ticket.

**Audit.** Every view writes `LIVE_VIEW_STARTED` when the viewer socket opens and `LIVE_VIEW_ENDED` when it ends
(`audit_events`, actor the staff user, target the account; data: view id, staff user, account, box, quality, and on
the end the reason and `duration_s`). A ticket that is never redeemed writes nothing (no picture was shown).

**Limits** (`LIVE_VIEW_LIMITS`, `src/cloud/services/live-view.ts`; pending tickets count too):

| Limit | Value |
|---|---|
| Thumbnails per box | 8 (429 `LIVE_VIEW_BOX_LIMIT`) |
| Full views per box | 2 (429 `LIVE_VIEW_BOX_LIMIT`) |
| Thumbnails per staff user | 24 (429 `LIVE_VIEW_USER_LIMIT`) |
| Full views per staff user | 2 (429 `LIVE_VIEW_USER_LIMIT`) |
| Length of one view | 30 minutes (`LIVE_VIEW_MAX_SECONDS`), then `MAX_DURATION`; reload to keep watching |
| Bandwidth per thumbnail | 64 KB/s, burst 256 KB |
| Bandwidth per full view | 1.5 MB/s, burst 4 MB |
| Bandwidth per box | 4 MB/s, burst 8 MB |

A picture over a budget, or while the viewer's socket is backed up past 4 MB, is dropped, never queued.

**Listeners.** The viewer socket lives under `/admin`, so it works on the private listener and through acc-1's public
listener (which applies its idle sign-out first). The device stream is under `/v1` and is refused (404) on the public
listener.

**An address that only forwards the dashboard (#488).** The Netlify front (`ops/netlify-front/netlify.toml`) forwards
`/admin` to the Funnel address, so the cloud sees the Funnel host while the browser shows `example-netlify-site.netlify.app`.
The viewer socket can never open there: it goes to the Netlify host, and the same-host Origin rule above refuses a
page from another host (measured 2026-12-12: the socket closed with 1006 without opening). The Browsers page and the
full view therefore name the host the cloud saw (`data-cloud-host`, a plain `host:port` only). Where the browser's host
differs, the script asks for no ticket, hides the pictures, shows a note ("Live pictures and Take control do not work
on this address.") with a link to the same page on the cloud-seen host, and turns Take control off with the reason. A
viewer socket that closes without ever opening says so in the picture itself ("Could not connect to the picture."),
so the full view never shows an empty box with no explanation. The Origin rule is unchanged. Not verified live yet:
that Netlify passes the Funnel host as `Host` (the note relies on it; if it does not, the never-opened words show).
Which address staff use for the dashboard is the owner's choice (#488).

**Not covered yet.** The views are held in the memory of one cloud process; several cloud processes behind one address
would need a shared hub. Nothing about approvals, the ramp and daily limits (D43), one active job per account, UNKNOWN
handling and reconciliation, the identity-hold pause, stops, pauses or dedupe changes because someone watches.

## Take control (liv-3)

Owner decision D44 part 2. On the full view (`/admin/browsers/:accountId`) an admin can press **Take control** and
drive the account's browser; **Give back** returns it. Watch-only stays the default: a view sends no input until the
cloud says this admin holds the account.

**Who and when.** Admins only (operators get 403 `TAKE_CONTROL_ADMINS_ONLY` on both routes and see no button). Only
from the admin's own open full view of that account (409 `TAKE_CONTROL_NEEDS_FULL_VIEW`), only for a worker that
advertises `take_control_v1` next to `live_view_v1` (409 `TAKE_CONTROL_UNSUPPORTED`; older workers keep plain
watching), and only while the account has no CLAIMED or SENDING job (409 `TAKE_CONTROL_JOB_RUNNING`; the button then
reads "Take control: waits for the job to finish"). One holder per account (409 `TAKE_CONTROL_HELD`; other admins'
views say "Another admin has control of this browser.").

**The hold.** `POST /admin/browsers/:accountId/take-control` (csrf, `view_id`) writes a row in
`account_control_holds` (migration `0029_account_control_holds`) and audits `TAKE_CONTROL_STARTED` with the staff
user, account, device, view, idle time and end time. While the hold is active, `claimJob` hands the account no job
(the check is `controlHeldSql` in SQL against `now()`). Take control locks the account row before it looks for a
running job, and `claimJob` skips a locked account, so a job is either claimed first (and take control is refused) or
not claimed while the hold is written. The worker also claims nothing and starts no sign-in for an account in control.

**How it ends.** Give back (`POST /admin/browsers/:accountId/give-back`, any admin who can see the account) ends it
with `GIVE_BACK`; 10 minutes without input ends it as `IDLE`; 30 minutes after it started it ends as `MAX_DURATION`,
however busy the admin is. Each end is audited `TAKE_CONTROL_ENDED` (reason, `ended_by` the staff user or `system`,
duration). The end test is done in SQL against `now()`, so a cloud restart neither loses nor stretches a hold: a hold
written before a restart still keeps jobs away afterwards, and the admin's reopened full view takes it over. The
relay's timer, its sweep and the next take control close lapsed holds. Input restarts the idle clock (written at most
every 15 seconds, so an idle end can come up to 15 seconds early). Closing the page does not end a hold; it lapses on
its idle time.

**Input.** Exactly the sign-in viewer's input (mouse, wheel, the listed keys, text), checked with the same schemas
(`LiveViewInputSchema`) and the same limits (`ENROLLMENT_INPUT_RATE`, 40 a second, burst 80; over the limit it is
dropped, never queued), in the cloud and again on the worker, which dispatches it as the sign-in viewer does. Nothing
typed is logged. Anything else from the viewer is ignored.

**Only Facebook.** While in control the worker sends pictures and input only while the tab is on https
facebook.com (or a subdomain; the same origins as the sign-in viewer); on any other address the picture is blank and input is dropped. The
worker tells the viewer (`control_browser`: active, blank, `BUSY` while a job or sign-in still runs, `NOT_FULL_VIEW`).

**Nothing about jobs changes.** Give back retries and resends nothing: a queued job is handed out afterwards as its
normal next attempt, an UNKNOWN job stays UNKNOWN for reconciliation, and approvals, the ramp and daily limits (D43),
one active job per account, the identity-hold pause, stops, pauses and dedupe are unchanged. Facebook checks
(identity confirmation, captchas, checkpoints) are never automated or bypassed; the admin is a person at the screen.

**Switches.** `startCloudServer({ liveView: { controlIdleSeconds, controlMaxSeconds } })` can only shorten the 600 s
idle time and the 1800 s cap (tests use 1 and 2 seconds).

## The whole screen (D68, 2026-12-04)

The owner asked for the browser's own part and the screen, not only the page. A full view now shows the account's own
screen on the box: the browser window with its tabs and address bar, Chrome's own dialogs and the extension's panel.

- **Who gets it.** A worker that can do it says so in its heartbeat (`live_view_screen_v1`). For such a box the cloud
  adds `surface: "screen"` to a **full** view's request. Thumbnails, older workers and older clouds are unchanged: they
  show the page. A browser with no display of its own (headless), or a display that cannot be read, also shows the page.
- **How.** The worker opens its own connection to the account's X display (the one the Store operator already uses)
  and reads the part of the screen its windows cover, about 3 times a second. A picture is sent only when the screen
  changed, as a JPEG (`jpeg-js`). No debugging protocol is used for the picture, the pointer or the keys.
  Code: `src/worker/live-view-screen.ts`, `src/worker/operator/x11_input.ts`.
- **Take control.** The same hold, audit, limits and "no job running" rule. The pointer, the wheel, the special keys
  and typed text go to the screen through the X server's test extension, so the address bar and tabs can be used.
  **There is no Facebook-only limit and no blank picture in this view**: an admin in control can open any address in
  that salesperson's browser profile. A button still held when control ends is released.
- **Typing limit (measured 2026-12-04 on Xvfb with the pinned Chromium).** Characters on a US keyboard are key presses
  and work everywhere. Other characters (accents, other scripts, emoji) are put into the page as text when the page
  has the focus, and are left out in the browser's own fields such as the address bar. Lending such a character a
  spare keycode was tried: the X server took the mapping, Chromium did not type it.
- **Tests.** `test/worker.live-view-screen.test.ts` (rules, stand-in display), two cases in
  `test/worker.live-view.test.ts` (the stream; the fall back to the page), one in `test/cloud.live-view.test.ts` (who
  is asked for the screen), and `test/worker.live-view-screen.live.test.ts` (real Xvfb and Chromium, Linux only: the
  picture is the window, a click and typing reach the page, an address typed in the address bar is opened).
- **Not measured yet.** Processor load and bandwidth on a dealership box during a job, and how it looks on the real
  Facebook pages. First live use is the measurement.

## Tests

`test/worker.live-view.test.ts`: full and thumbnail size and rate, quality switch, no input reaches the browser, stop
on browser close and on supervisor fencing, following the job's tab, never an extension page, viewer left / end /
30 minutes, STOPPED answered and never launched, frames never in the data folder or logs, stream close, refusals,
unsafe view id, the runner (capability, one start per view id, job result and timing unchanged, switch off,
unassigned account), and one real Chromium screencast that ends when the browser closes.

`test/cloud.take-control.test.ts` (cloud, PGlite, a stand-in device socket): refused while a job is CLAIMED or
SENDING and the page says it waits, operators refused on both routes, own full view and worker capability required,
the hold keeps the queued job and Give back hands it out as attempt 1, input forwarded and invalid input dropped,
another admin refused, both audit rows, the 40/s burst 80 limit, idle and cap ends (backdated and by the relay's
timers), an UNKNOWN job unchanged, and the hold across a cloud restart. `test/worker.take-control.test.ts`: the
worker side (grant, BUSY, full view only, blank off Facebook, input limits and dispatch, no job claimed while in
control).

`test/cloud.live-view.test.ts` (cloud, PGlite, a stand-in device socket): full view relay and both audit rows,
nothing written per picture and nothing in the log, ticket single use and bound to its staff member, operators refused
every picture but shown the page, live tiles only for running browsers and "Browser closed" without a request for a
stopped one, the worker's stop, "unsupported", device stream refusals, per-box and per-user limits, bandwidth drop, the
30-minute cap, and the public listener passing the viewer socket and refusing the device stream.

`test/cloud.live-view-address.test.ts` (cloud, PGlite, a stand-in box; the page script on stand-in page parts, #488):
the pages name the host the cloud saw and carry the hidden note, a Host that is not a plain host and port is left
out, and the script on another host asks for no picture, links to the same page on the cloud-seen host and turns Take
control off; on the same host (or with no host named) it works as before; a socket that closes without ever opening
says so in the picture.
