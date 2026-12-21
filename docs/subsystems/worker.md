# Subsystem: worker

`src/worker/`, plus its root-side helper `src/ops/profile-anchor.ts`. Label: `subsystem:worker`.

## Purpose

The box agent inside the dealership's KVM VM. It pairs once with the cloud, then polls it over outbound HTTPS only. It
claims signed jobs for READY accounts and runs each in that account's own persistent Chromium profile through a
marketplace adapter. It writes a SQLite journal before it acts and reports outcomes until the cloud acknowledges them.
It also runs remote sign-in, live view, take control and the inbox watch.

## Entry points and key files

| Path | Role |
|---|---|
| `src/worker/main.ts` | CLI: `pair --cloud --code`, `run`, `preflight`, Store diagnostics. Reads the environment, wires everything; exit 2 means "refuse to start" |
| `src/worker/runner.ts` | Main loop: heartbeat, flush unreported outcomes, sign-ins, claim work for idle READY accounts; one controller per account |
| `src/worker/executor.ts` | The fencing protocol: verify envelope, journal PREPARED, lease and session check, read-only precheck, begin-send (cloud ack), assert ownership, journal MAYBE_SENT, act, separate read-only verify. Also VERIFY_OPERATION and the Phase 1 kinds (D49) |
| `src/worker/journal.ts` | Attempt journal on `node:sqlite` (WAL, synchronous=FULL): PREPARED, MAYBE_SENT, FINAL; recovery at start |
| `src/worker/lease.ts` | Envelope and Ed25519 lease check against the cloud key pinned at pairing; deadline on the monotonic clock |
| `src/worker/cloud-client.ts` | Outbound-only client (15 s timeout, protocol header); pairing, challenge and token |
| `src/worker/enrollment.ts` | Remote sign-in (D06): in-process CDP screencast of one tab, checked input; the only place a profile is created |
| `src/worker/browser.ts`, `browser_mode.ts` | One persistent Chromium per account, no stealth flags; headless, headed (Linux, one Xvfb per account) or legacy-headed. #340/D87: `page(account, role)` with a `listing` and an `inbox` tab when `META_LISTER_INBOX_TAB` names the account |
| `src/worker/adapters/` | `MarketplaceAdapter` implementations: `testmarket.ts`, `facebook.ts` (sign-in check), `extension_facebook.ts` (bridge, D34), `store_ui_facebook.ts` (Store UI operator, D35), `facebook_inbox_read.ts` and `facebook_inbox_reply.ts` (D37, D70), `facebook_retire.ts` (D41), `facebook_phase1.ts` (D49), `operator_assist.ts` (AI fallback, D60) |
| `src/worker/extension/` | Loads and verifies the pinned extension build (`docs/subsystems/extension.md`) |
| `src/worker/operator/` | Single-use attempt scopes, bounded visual operator, X11 XTEST input for Chrome's own dialogs |
| `src/worker/inbox-watch.ts` | D69: every 3 s a read-only script reads the unread count on an idle account's open page and asks the cloud for a read when it rises. #340: `observe` mode logs only; with separate tabs it reads both role tabs; a health line every 5 minutes |
| `src/worker/live-view.ts`, `live-view-screen.ts` | Watch-only screencast (D44); whole-screen view and take control over X11 (D68) |
| `src/worker/profile_guard.ts`, `profile_anchor.ts`, `src/ops/profile-anchor.ts` | Kernel profile locks on `DREIDAS_LOCK_ROOT`; root-owned anchors provisioned through a socket service |
| `src/worker/identity.ts` | `identity.json` (0600): device id, private key, pinned cloud key |

## Tests

```bash
npx vitest run test/worker.          # about 50 files
npx vitest run test/fb-inbox test/worker-fb test/fb-retire
npm run test:e2e                     # full stack: slice, faults, isolation, enrollment, headed, Store UI
```

Most worker and every e2e test launch real Chromium (`npx playwright install chromium`). Headed tests need Linux and
Xvfb and report NOT RUN elsewhere (they fail instead with `META_LISTER_HEADED_TESTS=1` or on CI). Lock tests need
Linux and passwordless sudo. `test/setup/network-isolation.ts` lets test browsers resolve only localhost, so a test
can never reach real Facebook.

## Invariants and safety rules

- One controller per account: a job or a sign-in, never both, never two. One sign-in per box at a time.
- PREPARED is durable before any work; MAYBE_SENT is durable after the begin-send ack and before the action. A restart
  turns PREPARED into FAILED_NOT_SENT and MAYBE_SENT into UNKNOWN. Nothing is replayed; the cloud reconciles by
  looking. Facebook "absence" is never treated as definitive.
- Extension action kinds are sent exactly once; an attempt scope is single-use; a reply is one insert and one Enter.
- CDP never leaves the process: in-process CDP sessions only, no `--remote-debugging-port`, outbound connections only.
  Sign-in and live view refuse while Playwright protocol logging (`PWDEBUG`, `DEBUG=pw:protocol`) is on.
- A logged-out, challenged or wrong account ends the job ACCOUNT_NOT_READY; the worker stops and never works around it.
- No stealth, fingerprint changes or input "humanization".
- Only enrollment creates a profile; ownership is asserted right before MAYBE_SENT.
- A Facebook sign-in screen shows only Facebook's sign-in, security-check and password-recovery pages (#493,
  `facebookScreenShown`).
  The worker stops the pictures before the tab asks for any other page, and while the screen is hidden it ignores
  input and both extension navigation kinds. Only the session check's LOGGED_IN completes a sign-in. A failed
  "I'm signed in" check shows the page again until the tab moves. Details: `docs/ops/FACEBOOK_SIGN_IN.md`.
- A sign-in screen's picture is not judged by the tab's address alone (#496). From the moment the tab is seen on a page
  off the sign-in site (`about:`, `data:`, another extension page) the worker stops the pictures, sends none and takes
  no input, until the tab is back on a shown page, that page has loaded, and the pictures were started afresh. A
  picture of the other page can arrive after the address is the site's again (measured), and Chrome drops for good the
  pictures it takes while three are unacknowledged, so a page that paints once could stay unseen (#349).
- The create form's Location field: the full city first, then the town alone (#413; on some accounts Facebook offers
  nothing for "Fairview, Texas"). The suggestion picked is always the full city. Only then the AI helper (D60).
  A try that ends without a click writes `store form: location pick ended` with the reason (`no-options`, `no-match`,
  `two-matches`, `click-failed` with the error's name, `late-list` with how late) and the suggestions' first lines, at
  most 8 of 60 characters (#423). After the last try the list is watched up to 2 s more, only for that reason; nothing
  is clicked then.
  What the helper clicks, what it calls done and what the pre-publish check accepts from it must show the city's town
  and, when the saved city names a state, that state: "TX" and "Texas" are the same, another state or no readable
  state is refused (#415, `sameTown` in `operator_assist.ts`).

## Related decisions

D06, D34–D37, D41, D44, D46, D47, D49, D59, D60, D68, D69, D70, D87.

## Known gotchas

- Headed mode, Xvfb, flock locks, `/proc` checks and X11 input are Linux-only. Elsewhere only headless or
  legacy-headed runs, with `META_LISTER_UNSAFE_NO_PROFILE_LOCKS=1` (on Linux allowed only under `NODE_ENV=test`).
- Without a valid `DREIDAS_LOCK_ROOT` the worker exits 2. The extension needs headed mode, and all four
  `META_LISTER_EXTENSION_*` settings or none.
- Playwright applies the launch viewport (1280x900) to every page, the Store's side panel included, and puts it back
  on every navigation, so the panel is laid out for 1280 px and cut off on the right. Jobs have always met it that
  way and still do. Only while an admin is in control (#438, `withPanelSize` in `src/worker/live-view.ts`) the override
  is taken off panel pages (`keepStorePanelSize`, `src/worker/browser.ts`); when control ends the panel is reloaded so
  the override is back, and a panel that is not back at 1280 px is closed and logged, before the runner may claim a
  job. A watch without control still shows the panel cut off. `Emulation.clearDeviceMetricsOverride` alone does
  nothing from a session that set no override: an all-zero `Emulation.setDeviceMetricsOverride` comes first (measured
  on ordinary tabs in `test/worker.browser-panel-viewport.test.ts`, not on a real side panel).
- `META_LISTER_INBOX_VIA` defaults to `page` in code and is read at module load; the shipped unit
  `ops/vm/meta-lister-worker.service` sets `popup` (D70). The page reader got the pilot account blocked twice, and a
  30-second inbox timer got it "Temporarily Blocked" (2026-12-04, `docs/dev/LESSONS.md`).
- Pop-up mode loads nothing when the tab is already on a Facebook page other than `/marketplace/`, the Marketplace
  inbox page included (#356): on the fixtures, a read or a chat-box reply on the parked inbox tab leaves it on
  `/marketplace/inbox/`. Live on Pilot Dealer (`ed68fff`, 2026-12-07) the reads stay VERIFIED from the parked page, but the
  tab still ends on another page after a read (a row click opened the account's own profile); open in #374. Only a
  reply to a thread with its own address loads `/messages/t/<id>/`.
- Messaging status, what is live and what is next: issue #374 (it replaces the M1–M4 milestones #340, #356, #371).
- Separate tabs (#340, D87): `META_LISTER_INBOX_TAB` = `off` (default: one shared tab, as before) | `all` | account
  ids. Inbox jobs (`SYNC_INBOX`, `SEND_REPLY`, a check of a sent reply) get the inbox tab; everything else gets the
  listing tab. The tab is brought to the front first, because the Store UI extension and X11 input act on the front
  tab. Roles live as long as the browser does; a closed role tab comes back as one new tab. With separate tabs the
  runner parks the inbox tab on `/marketplace/inbox/` once: when the tab is new or off Facebook, at most every 30
  minutes, opening the browser if needed (`META_LISTER_INBOX_PARK=off` stops it). It does this whether or not the cloud
  has paused the dealership, because the worker does not know about pauses; a restricted account (not READY) is
  never parked. `META_LISTER_INBOX_WATCH=observe` never asks the cloud for a read. The page-view live view follows the
  tab a job brings to the front (checked every second), and take control input never goes to the tab left behind.
- Inbox watch and parking log lines name the kind of page (`marketplace_inbox`, `marketplace`, `messages`, `home`,
  `other`), never its path: a path can be a buyer's profile opened during a take control. A failed look keeps the
  count it compares with, so a message right after it still shows as a rise; a closed tab starts over.
- Live evidence 2026-12-04 23:34Z to 2026-12-06 01:28Z (shared tab, pop-up reads): the watch logged one change, and
  that one came from a take control. It logged nothing before any of the three reads that stored new messages. A
  look that sees no change writes nothing, so the 5-minute health line exists to tell a quiet watch from a stopped one.
- Many Facebook selectors are marked UNVERIFIED against live Facebook (tested on the fake-Facebook fixtures only).
- Playwright's own signal handlers are off on purpose: a double close once lost cookies.
- `src/shared/log.ts` redacts by key name, so a field called `code` logs as redacted.
