# Facebook sign-in and session check (task sgn-1)

Status: built and tested against a **local fake** only (SIMULATED). Nothing in this task is LIVE. No test, script or
session in this task contacted the real facebook.com or any Meta host. Every host step below is a procedure marked
**NOT RUN**.

## What this turns on, and what it does not

Turned on when both settings below are on:

- A salesperson can sign in to their own Facebook account in their own browser profile on the dealership computer,
  through the existing remote sign-in screen (pictures out, clicks and keys in). Staff start it as they do for
  testmarket.
- Staff (tenant admin or platform admin) can ask for a **session check**: the worker opens the account's browser,
  loads one page, and reports whether the expected person is still signed in. No screen, no input.
- The account becomes READY only from a session check that saw the expected person.

Not turned on, by owner policy:

- No listing, no inbox sync, no replies on Facebook. These wait for O01/O02. `OPEN_PLATFORMS` in
  `src/cloud/services/jobs.ts` stays `{'testmarket'}`, and `JOB_KINDS` is unchanged. The Facebook adapter's listing
  and inbox methods throw a typed error (`PlatformNotSupportedError`) before they touch the page.
- No user-agent change, fingerprint or stealth patch, no hiding of automation flags, no CAPTCHA or security-check
  handling, no input made to look human. A security check pauses the account (NEEDS_ATTENTION, `CHALLENGED`) and a
  person handles it (M10).

## The two settings

Both ends need `META_LISTER_FACEBOOK_SIGN_IN=enabled`, each set separately. Any other value (absent, `yes`, `Enabled`,
`1`) means off, and the cloud and worker then behave exactly as before this task. That includes the pilot Docker
entrypoints and the G10's current workers talking to a newer cloud.

| End | Where | When off |
|---|---|---|
| Cloud | `META_LISTER_FACEBOOK_SIGN_IN=enabled` in the cloud's environment. On the pilot cloud that is one line in `~/meta-lister-pilot/cloud.env`, read when a script creates the container (see "Changing a cloud setting" in `docs/ops/PILOT_CLOUD.md`). | Facebook has no sign-in path: starting a sign-in or a session check is refused `EXTERNAL_GATE_NOT_PASSED`, and accounts keep today's rules. |
| Worker | `META_LISTER_FACEBOOK_SIGN_IN=enabled` in the worker's own environment (systemd drop-in below). | The worker refuses a Facebook sign-in or check before any browser opens (`EXTERNAL_GATE_NOT_PASSED`). This includes an old-style request with no `mode` field. |

Worker drop-in. **NOT RUN.** Only with the owner's approval in the issue, and done by the `ops` agent:

```ini
# /etc/systemd/system/meta-lister-worker.service.d/facebook-sign-in.conf   (NOT RUN)
[Service]
Environment=META_LISTER_FACEBOOK_SIGN_IN=enabled
```

followed by `sudo systemctl daemon-reload && sudo systemctl restart meta-lister-worker.service` (NOT RUN). A restart
ends any open sign-in. To turn it off, remove the file and do the same two commands.

### Adding a salesperson (D47, task wkr-fb-accounts-from-cloud)

Adding a salesperson is dashboard-only. A box set up with the from-cloud drop-in
(`ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf.from-cloud`, installed once per box as
`20-pilot-facebook.conf`, with `META_LISTER_FACEBOOK_VIA=store-ui` and `META_LISTER_FACEBOOK_ACCOUNTS=from-cloud`)
holds no account list. Add the account in the dashboard, sign it in here, and turn Facebook posting on for it in the
dashboard. The worker then runs that account's Facebook jobs in the account's own profile, browser and display; a job
the cloud claims without the switch on is refused as final (`PRECONDITION_FAILED`) before any page opens. Sign-in, the
session check, the live view and the inbox are unchanged. `META_LISTER_FACEBOOK_ACCOUNTS=from-cloud` together with
`META_LISTER_PILOT_FACEBOOK_ACCOUNT(S)` stops the worker at start ("set one, not both"), and from-cloud needs
`META_LISTER_FACEBOOK_VIA`. The old account-list drop-in still works, as the rollback. On site at Pilot Dealer, install
the from-cloud drop-in together with the set-aside `30-store-bg-scene.conf` (docs/ops/BOX_PREP.md, section 5).

### Turning the cloud setting on (NOT RUN)

Turning the setting on changes no account by itself. A Facebook account made READY by hand while the setting was off
stays READY. It still gets no work (no listing or inbox work for Facebook, see above), but nobody can make it READY by
hand any more, and its next session check decides. So, when the setting is turned on:

1. Before the switch, list the READY Facebook accounts (the Accounts page, or `GET /v1/admin/accounts` and look at
   `platform` and `status`).
2. After the switch, run a session check on each one. LOGGED_IN keeps it READY. Any other answer takes it out of READY
   (NEEDS_ATTENTION).
3. A session check is refused for an older account whose address is not exactly `https://www.facebook.com` or which
   has no profile handle (409 `FACEBOOK_ADDRESS_NOT_ALLOWED` or `FACEBOOK_HANDLE_INVALID`). There is no edit for an
   account's address, so disable that account and add the salesperson again with the address and handle.

With the setting off, the old rules stay exactly as they were (manual READY allowed, any address), on purpose: other
parts of the product and their tests rely on them.

### Workers from before this task

A worker from before this task does not know the session-check request (`mode: "session_check"`), and the cloud cannot
tell such a worker apart (every build so far reports agent version 0.1.0). Update the worker before relying on session
checks. Until then, what such a worker does is slower but still safe:

- Testmarket account with a profile: it opens an ordinary sign-in screen instead of looking once. Nobody can watch it
  or type into it, because a check gets no viewer ticket. The request's 60-second idle limit makes that worker look
  once and end, so the answer comes after about a minute. READY is still kept or given only on LOGGED_IN.
- Facebook account: such a worker refuses (`EXTERNAL_GATE_NOT_PASSED`), and the account leaves READY.
- Account without a profile, under the kernel guard: the request carries no profile grant, so that worker cannot
  create the profile (`PROFILE_LOCK_UNAVAILABLE`). The check fails and the account leaves READY.

`test/cloud.facebook-sign-in.test.ts` replays what such a worker sends (SIMULATED).

## Allowed hosts, and why

- Facebook accounts: the account's web address must be exactly `https://www.facebook.com`, or it is refused (400
  `FACEBOOK_ADDRESS_NOT_ALLOWED`). Sign-in starts at `https://www.facebook.com/login/`
  (`signInPathFor` in `src/shared/protocol.ts`; `ENROLLMENT_SIGN_IN_PATHS` keeps its old meaning, testmarket only).
- The worker's navigation guard on the sign-in tab allows main-frame pages only on exact https origins. For Facebook
  that is `https://www.facebook.com` only. It:
  - aborts a main-frame navigation to any other origin before it is sent;
  - holds each **server redirect** of the tab's own pages inside Chrome itself (`guardHops`: the browser protocol's
    `Fetch` step for page documents) and stops a redirect to any other origin before it leaves the browser. The other
    site is never asked and the tab stays where it was. The session check tab has the same hold;
  - sends `about:`, `data:` and `chrome:` pages back to the sign-in page;
  - sends the viewer no picture of the tab, and lets nothing the viewer types or clicks reach it, while the tab shows
    any page outside the list (the moment before it is sent back);
  - closes popups, `noopener` tabs and pages anyone else opens in that profile during the session.
- Left out on purpose until a live run shows one is needed (each needs a written reason here and in
  `src/worker/adapters/facebook.ts` before it is added):
  - `https://m.facebook.com` and `https://web.facebook.com`: other front ends of the same site. Sign-in opens on
    `www`, so a tab sent to one of them is a sign that something unexpected happened.
  - `https://accountscenter.facebook.com` and Meta's own sites (`meta.com`): account settings, not sign-in.
- The live address is written in one product file only, `src/shared/protocol.ts` (`FACEBOOK_BASE_URL`). Every other
  file imports it. A test (`test/shared.test-hosts.test.ts`) fails if any other file under `src/` names a Facebook or
  Meta host, or if that file names any host other than `www.facebook.com`.
- Sub-resources (images, scripts, styles from other hosts) are not blocked. The rule is about which site the person is
  typing into, not about what that site loads.
- Testmarket keeps its private-address rule unchanged.
- Why so narrow: the salesperson types a real password into this tab. Keeping the tab on one known site means a link,
  a popup or a script cannot move them to a look-alike page while staff watch.

Known limits, measured with Playwright 1.64.1 and its Chromium 156 against the local fake on 2026-11-15 (SIMULATED):

- Playwright lets the next step of a **server redirect** through by itself, so a Playwright route never sees it. That
  is why the worker holds those steps in Chrome (above). Measured: a same-site address that redirects to another site
  stops at the redirect, and the other site, which would have answered in the test, is never asked. The same holds
  after the tab has been on another page and back. Playwright reports the stop as a failure (`net::ERR_ABORTED`) of the
  same-site address that redirected, not of the other site's address.
- The session check tab has the same hold: a `/me` that redirects to another site stops there and the check answers
  "no state", never LOGGED_IN.
- If the real site redirected sign-in to another of its own hosts (for example `m.` or `web.`), the hold would stop
  it and sign-in would stay on the page it was on. This is an inference to check in the first owner-approved live run;
  a host is added only with a written reason, as above.
- Pages that never reach the network (`about:blank`, a browser-started `data:` page) are not held. The backstop
  (`framenavigated`) sends the tab back. Until it is back, the viewer gets no picture of it and their typing does not
  reach it. Measured: a focused box on such a page got none of the typed text, and no picture of the page was sent
  while the tab was on it. The worker decides that part from the address the tab shows.
- The address alone is not enough once the tab is back (#496). Measured 2026-12-13 on the fake, real Chromium, six
  runs at a time: in 7 runs out of 48, one picture of the other page reached the worker 1 to 7 ms after the tab's
  address was the sign-in page again, and was sent. So from the moment the tab is seen off the site the worker stops
  the pictures, sends none and takes no input, until the tab is back on a shown page, that page has loaded, Chrome has
  answered one more stop, and the pictures were started afresh. The fresh start also makes Chrome send a picture of a
  page that paints only once: Chrome drops for good what it takes while three pictures are unacknowledged (#349).
  Not ruled out: a picture whose encoding inside Chrome takes longer than that whole way back.
- Chromium itself refuses a page script's move to a `data:` address. A script's move to `about:blank` is sent back by
  the backstop.
- Not measured: the first load of a popup (the popup is closed at once and never shown to the viewer), and a page the
  site prerenders and then swaps into the tab.

## The screen is hidden once the salesperson is past sign-in (#493)

Owner choices (2026-12-13): the viewer sees the sign-in tab only while it is on a Facebook sign-in, security-check or
password-recovery page. Every other page is hidden in the box itself. Before this, the viewer saw the salesperson's
news feed after they signed in.

- **Shown:** the addresses the session check reads as LOGGED_OUT or CHALLENGED (the first two rows of the table under
  "How READY is decided"), Facebook's password-recovery pages (`/recover`, `/recover/initiate`, `/recover/code`,
  `/recover/password` and the rest under `/recover/`; a look-alike such as `/recovery-help` stays hidden), and
  Chrome's own error page. A salesperson who has forgotten their password resets it through the picture; once
  recovery signs them in and sends them to the feed, the cover goes up as after any sign-in. The session check does
  not read the recovery pages: a check that lands there is "not signed in". One pure function holds the list:
  `facebookScreenShown` in `src/worker/adapters/facebook.ts`, sharing its reading with the session check. Also shown:
  the extension activation
  page (sgn-3). It is the worker's own page and shows nothing of the account. Hiding it would leave the salesperson
  stuck there, because "Back to Facebook sign-in" is ignored while the screen is hidden.
- **Hidden:** everything else on `www.facebook.com`: the news feed, profiles, Marketplace, messages, help.
- **How (worker):** the sign-in tab's page requests already wait in Chrome (`guardHops`, above). For a page off the
  list, the worker first stops Chrome's pictures and tells the cloud `{"type":"screen","shown":false}`. Only then is
  the request let through, so Chrome takes no picture of that page. A page that makes no request (a move within the
  page, the back-forward cache) is hidden by the `framenavigated` backstop. A picture Chrome took before it stopped
  is dropped.
- **While hidden:** no picture leaves the box. Clicks, keys, text, the wheel and both extension navigation kinds are
  ignored. **I'm signed in** still works.
- **Cloud and pages:** the cloud passes the message on and remembers it for a viewer who arrives later. It drops any
  picture while hidden (a second lock). The staff sign-in screen and the link page wipe the last picture and show
  "You're signed in. Press I'm signed in to finish." in its place (`SIGNED_IN_SCREEN` in
  `src/cloud/dashboard/words.ts`).
- **The login is still checked:** hiding never makes an account READY. **I'm signed in** runs the session check
  above, and only its LOGGED_IN completes the sign-in. If the check finds anything else, the sign-in stays open and the
  worker shows the current page again so the salesperson can put it right (for example, sign out of another
  profile). It waits for that page to finish loading first: right after a move within the site, Chrome keeps showing
  the previous page's picture for a moment. The page stays shown until the tab next moves, and a move to a page off
  the list hides it again before that page is requested. Only a check that began while the screen was already hidden
  shows it again: a press right after Enter can answer "not signed in" about a sign-in that lands moments later. A
  check after a timeout ends the sign-in and leaves the screen hidden.
- **Testmarket** sign-ins are unchanged: never hidden, no screen message.
- **Older parts:** the message is new and separate, so `PROTOCOL_VERSION` stays 1. An older cloud drops it: the worker
  still sends no picture of a hidden page, and the viewer keeps the last picture of the sign-in page. An older worker
  never sends it.

Known limits:

- A request for a hidden page that opens no page (a `204` answer, a download) leaves the screen hidden on the page
  the tab is still on. **I'm signed in** shows it again if the check finds no sign-in.
- After a failed check, the page stays shown only until the tab moves. Facebook often changes pages without loading
  a new one, and that counts as a move: the screen hides again, and another press of **I'm signed in** shows it again.
- Which addresses the real Facebook uses after sign-in is an inference from the fake. It is checked in the first
  owner-approved live run.

Measured on the local fake (SIMULATED, Playwright's Chromium):

- No picture of the fake's news feed was sent. Every picture sent was decoded and its colour compared with the feed's
  own colour.
- The screen message went out before the fake was asked for the feed.
- Pictures came back after a failed check, and input reached the page again.
- A security check that the feed moves the tab to is shown, with no picture of the feed.
- The fake's password-recovery pages were shown with no screen message, and typing reached them. The feed that
  followed was hidden before it was asked for.
- End to end through the link page: a sign-in reached the hidden screen, its check passed, and the account became
  READY. With another profile signed in, the check failed and the screen came back.

## Passkeys (task sgn-7)

Seen on the G10 at the dealership on 2026-11-30 (LIVE hardware, the owner's own Facebook account, sign-in only, no
listing): after the name, Facebook showed "Use face scan, fingerprint or screen lock to confirm it's you" and its blue
button spun forever. Approving on the phone and starting again did not help. Why: Chrome answers a passkey request with
its own window (or a QR code for a phone). That window is not part of the page, so the sign-in picture never shows it,
and a phone passkey cannot reach the box anyway (the phone must be in Bluetooth range of the browser; the VM has none).

What the worker does now: the sign-in tab gets Chrome's own virtual passkey device (`PASSKEY_REFUSER` in
`src/worker/enrollment.ts`, through the browser protocol's `WebAuthn` domain), which holds no passkey and never verifies
the user. Chrome then shows no window and answers every passkey request in that tab at once with `NotAllowedError`:
signing in with a passkey, and creating one (so Facebook's "save a passkey" offer cannot leave a dead passkey on the
person's account). The site then offers its other ways (password, a code, approval on the phone), and the salesperson
finishes in the picture as before. Nothing about the page or the browser's identity is changed; it is the answer any
computer without a passkey gives. If Chrome refuses the setting, the worker logs `passkey refusal not set` and the
sign-in runs as before.

Measured with Chromium 156 (Playwright 1.64.1), headless and headed, on a local page: with the refusal every request
answered `NotAllowedError` in about 2 ms; without it 24 to 90 s. The test `answers every passkey request at once ...`
in `test/worker.facebook-sign-in.test.ts` checks this against the local fake (SIMULATED), also after a navigation in the
tab. Not yet seen against the real Facebook: the next sign-in on the G10 after this worker is installed is the check.

Until the worker is updated: in the picture press **Try another way** and choose a password or a code, or remove the
passkey in Facebook's Accounts Center, sign in, and add it back.

## How READY is decided

The session check loads `https://www.facebook.com/me` once and reads **only the final address**, never the page text:

| Final address | Answer | Account |
|---|---|---|
| under `/login` (`/login`, `/login/...`, `/login.php`) | LOGGED_OUT | leaves READY (NEEDS_ATTENTION) |
| under `/checkpoint`, `/two_step_verification`, `/two_factor` or `/auth_platform` | CHALLENGED | leaves READY (NEEDS_ATTENTION); a person handles it |
| `/<vanity>` matching the account's handle, or `profile.php?id=<id>` matching it | LOGGED_IN | stays or becomes READY |
| a different profile | WRONG_ACCOUNT | leaves READY (NEEDS_ATTENTION) |
| anything else | not recognised | never READY |

- A manual "mark READY" is refused for Facebook while the cloud setting is on (409 `READY_NEEDS_SESSION_CHECK`).
  Testmarket keeps manual READY.
- The handle is required and normalized. Staff may paste the full profile address
  (`https://www.facebook.com/jane.seller.42/`, or `profile.php?id=...`); the cloud keeps only the handle.
- That `facebook.com/me` lands on the signed-in person's profile address is an **inference** from public behaviour.
  The fake reproduces it, and nothing here proves the real site does. It stays an inference until the first
  owner-approved live run.

Asking for a check: `POST /v1/admin/accounts/:accountId/session-check` with a bearer token for a tenant admin or
platform admin (operators get 403 `ADMIN_ONLY`; another tenant's account gets 404). The body is optional:
`{ "wait_seconds": 0..90 }`. The answer is `{ enrollment_id, state, reason, session_state, account_status,
account_status_reason }`: 200 once the check has ended, or 202 while it is still open. Every step is audited
(`SESSION_CHECK_REQUESTED`, `SESSION_CHECK_ACTIVE`, then the ending), with no secrets. Asking again while a check is
open returns that check, even if the computer has gone quiet since. A new check is refused:

- while the dealership computer is offline (409 `DEVICE_OFFLINE`, no heartbeat in the last 60 seconds);
- while a sign-in is open for the account (409 `ENROLLMENT_OPEN`);
- while another session is open on that computer (409 `DEVICE_BUSY_SIGNING_IN`);
- while a job is running for the account (409 `ACCOUNT_BUSY`).

One open session per computer, as for sign-ins. A session check also works for testmarket accounts. A check can have
no viewer (409 `SESSION_CHECK_HAS_NO_VIEWER`).

## Storage and privacy

- Only the browser profile folder is kept, on the dealership computer, as for testmarket. The password is typed by the
  salesperson, travels as keystrokes through the cloud relay to the browser, and is stored nowhere by Meta Lister.
- Screen pictures and keystrokes are never written to the database, a log or a file.
- A signed-in profile folder, or any snapshot or backup of it or of the VM, holds a live session. Treat it as a
  secret, the same as a password.
- The tests check that the fixture password appears in no database table, no cloud or worker log, no test-process
  output, no file under the run's evidence folder (profile folders included, UTF-8 and UTF-16), and not in Chromium's
  password store.

## Restart proof (NOT RUN)

Only with the owner's approval in the issue. Done by the `ops` agent, never by a coding session:

1. After a salesperson signs in, run a session check and expect `LOGGED_IN` and READY.
2. `sudo systemctl restart meta-lister-worker.service` on the G10's VM (NOT RUN), then a session check: expect
   `LOGGED_IN`.
3. An owner-approved reboot of the VM (NOT RUN), then a session check: expect `LOGGED_IN`.
4. Record each answer (the JSON above, with no secrets) in the issue.

The in-process stand-in that did run is in `test/e2e.enrollment.test.ts`: it signs in through the viewer, checks over
HTTP, closes the browser, reopens it on the same profile folder, and checks again (SIMULATED).

## Headless caveat

The worker runs Chromium headless today. How the real Facebook treats a headless browser is unknown. Wait for Cycle 2's
headed runtime before the first live sign-in. No disguise is ever added to make headless look headed: the
out-of-scope list above applies.

## How it is tested

The tests use a local fake, not Facebook. `test/fixtures/facebook-fake/server.ts` is an HTTPS server with a
throwaway self-signed certificate, made fresh for each run. Browsers launched by the tests map `www.facebook.com` to
that server with `--host-resolver-rules`, every other name fails to resolve, and the test context ignores certificate
errors. One more made-up name, `outside.example`, is mapped to the same server and stands in for another website that
would answer: the redirect tests count its requests to show it is never asked. None of this is in the worker's own
launcher. A catch-all route and a request log make every browser test fail on any request to a non-local address.

- `npx vitest run test/worker.facebook-sign-in.test.ts`: settings, adapter, every session-check case, the guard
  (redirect hold, picture and input pause included), the hidden screen and its show-list (#493), session-check mode,
  and `runEnrollment` against a real cloud.
  While a tab is on its way to another page, Chrome answers no command aimed at the page itself, so the pause test
  holds the way back on the fake and listens to the page's console instead of looking into it.
- `npx vitest run test/cloud.facebook-sign-in.test.ts`: account rules, manual READY, the endpoint (roles, offline,
  other tenant, results), and the platform gate.
- `npx vitest run test/e2e.enrollment.test.ts`: the testmarket flow and the Facebook flow end to end on the fake.

## Dashboard sign-in for Facebook accounts (task sgn-3, dashboard)

Status: SIMULATED (PGlite cloud, real dashboard pages over HTTP, no worker answering). Nothing here reached Facebook.
Every Facebook address, selector or phrase this relies on stays UNVERIFIED against live Facebook.

One exported rule decides whether an account may start a sign-in: `signInStartRefusal` in
`src/cloud/services/enrollment.ts`. `startEnrollment`, the accounts page and the enroll page all call it with the
cloud's `META_LISTER_FACEBOOK_SIGN_IN` setting (`cloud.config.facebookSignIn`), so the pages cannot offer what the
service refuses. In order it refuses:

1. a turned-off account (`ACCOUNT_DISABLED`);
2. a site with no sign-in path (`EXTERNAL_GATE_NOT_PASSED`), and, setting on, a Facebook account that fails the
   account rules (`FACEBOOK_ADDRESS_NOT_ALLOWED`, `FACEBOOK_HANDLE_INVALID`, from `checkedFacebookAccount`);
3. an account that is READY (`ACCOUNT_ALREADY_SIGNED_IN`, owner decision 3, decided by D44: admins may watch a READY account's live screen, watch-only, audited; the sign-in rule here stays until liv-1 changes it);
4. only when Start is pressed, from facts read under the locks: a missing username (`ACCOUNT_HANDLE_MISSING`), a
   dealership computer that is not ACTIVE (`DEVICE_NOT_ACTIVE`), a running job (`ACCOUNT_BUSY`). The enroll page
   offers Start and shows these as its notice after the press, as before.

What the pages show:

| | Setting off (every cloud today) | Setting on |
|---|---|---|
| Testmarket account | unchanged | unchanged |
| Facebook account that passes the rules | "Only testmarket accounts can be used for now. ..." and no links | "Sign in this account"; the enroll page offers Start |
| Facebook account that fails the rules | the same testmarket text | the plain address or handle reason, no sign-in link |
| "Check inbox now" | testmarket only | testmarket only (the Facebook inbox, inb-1, is not wired) |

Turned-off, READY and busy accounts and a computer that is not working refuse with the same notices as before, whatever
the setting. A testmarket account without a username still gets `ACCOUNT_HANDLE_MISSING` when Start is pressed. With
the setting on, a Facebook account without a username fails the account rules first, so it shows the handle reason
(`FACEBOOK_HANDLE_INVALID`, as in the table above), not `ACCOUNT_HANDLE_MISSING`.

### A READY account and a Store-panel-only step (workaround, not a fix)

A READY account cannot start a sign-in (`ACCOUNT_ALREADY_SIGNED_IN`). Session 98 (W4) found that a step that needs
only the Store extension's panel in the signed-in browser, on an account that is already READY, has no way into the
remote screen. The current workaround: on the accounts page, turn the account off, then turn it on again. Turning on
leaves it NEEDS_ATTENTION (`REENABLED`), so "Sign in this account" then opens the screen. The salesperson does the
step and presses "I'm signed in". When that check finds the expected person signed in (`LOGGED_IN`), the sign-in
closes COMPLETED and the account is READY again at once. No separate session check by an admin is needed. This rule
is unchanged on purpose: letting a READY account open a live screen is the owner's decision (decision 3), now DECIDED by D44 (2026-11-21): admins may watch, and later take control of, any account's
live browser. This page's rule changes only when the liv tasks build it.

Tests: `npx vitest run test/cloud.facebook-sign-in.test.ts` (one table drives the rule, the accounts page, the enroll
page and the press: setting off and on, Facebook pass and fail, READY, DISABLED, missing username, a computer that is
not working, a busy account) and `npx vitest run test/cloud.dashboard.test.ts` (the accounts page with the setting off
and on).

## Extension activation page (task sgn-3)

Off unless the worker has `META_LISTER_EXTENSION_ACTIVATION_URL`. When it is set, the sign-in viewer (the staff
enroll page and the one-time link page) shows **Open the Dreidas extension** and **Back to Facebook sign-in**. The
first moves the sign-in tab to that one extension page, so the salesperson types their own access key there, in their
own browser profile. The second moves the tab back to where Facebook sign-in starts (`/login/`).

### The setting

Worker only. The value is one page of one extension:

```
META_LISTER_EXTENSION_ACTIVATION_URL=chrome-extension://<32 letters a-p>/<path>.html
```

- The path is one or more segments of letters, digits, `_` or `-`, joined by single slashes, the last ending in
  `.html`. Nothing else: no `..`, no empty segment, no percent-encoding, no query, no fragment, no port, no other dot.
- A value that breaks any rule is refused. The worker writes `extension activation setting refused`, with the
  setting's name and the reason (never the value), and runs the sign-in without the feature.
- Absent: nothing changes. No button, and the cloud and the worker both drop the two new viewer messages.
- The pilot value (`chrome-extension://hjioofifbjbeieneiaebbfglmjfahlio/src/bridge/activate.html`) is deploy config
  only. It is not in the code; the tests use made-up ids.
- Today the worker checks the setting when each sign-in starts, not when the worker itself starts, because the
  worker's start-up file belongs to Cycle 2. A malformed value therefore shows up as one refusal line per sign-in.

### How it works

- The worker tells the cloud the feature is on with a separate `features` message right after `ready`, only for a
  Facebook sign-in (never testmarket, never a session check). An older cloud drops it and simply shows no button.
- The viewer sends `open_activation` or `back_to_sign_in`. Neither carries an address: the worker's own setting is
  the only target. The cloud passes them on only when the worker reported the feature for that sign-in; the worker
  checks again and ignores them when the feature is off. Both share the normal input rate limit.
- The navigation guard admits the Facebook origins from sgn-1 plus exactly that one address, compared character for
  character. Another page of the same extension, another extension, the page with a query or a fragment, and every
  `chrome://` page stay blocked. If the real page ever changes its own address (a `#` or `?`), the guard sends the
  tab back to sign-in; check this when Cycle 3 provides the page.
- Chrome does not show `chrome-extension://` page loads to the request hooks (`page.route`, CDP `Fetch`). So for
  extension pages the guard is the backstop: on any other extension page the tab goes back to sign-in at once, and
  until it is back no picture goes out and no input goes in.
- The access key is typed like the password: it travels through the same relay as text input, and is never logged
  or stored by the cloud or the worker. Only the extension's own page in the account's profile sees it.

### What Cycle 3 must provide

- The pinned extension id (fixed by the manifest `key`) and the activation page path, for example
  `src/bridge/activate.html`.
- The extension loaded in the account's headed browser profile on the dealership device.

### Proof so far

- `npx vitest run test/worker.extension-activation-page.test.ts` (SIMULATED): the setting rules, the guard with near
  misses (one id letter, path case, query, fragment, other page, other extension, `chrome://`), and in a real Chromium
  with two made-up extensions loaded on the local Facebook fake: opening exactly the configured page, typing there,
  going back, blocking the other extension pages, and the end-to-end flow through the cloud relay and the staff
  viewer, with a privacy scan for the typed key (tables, logs, process output, files outside the profile).
- Activation with the real Dreidas extension, and with Founder B's account or key: **NOT RUN**. That end-to-end proof is a
  Cycle 3 item.

## Phase 1: saving listings and joining groups (D49, task wkr-phase1-saves-groups-operator)

The worker side of D49 Phase 1. A Facebook account's operator can now run two more job kinds: `SAVE_LISTING` and
`JOIN_GROUP`, plus `VERIFY_OPERATION` reconciliation for both. They work in both `META_LISTER_FACEBOOK_VIA` modes
(`store-ui` and `extension`). They use the same account rules as every other Facebook job: the pilot list, the single
pilot account, or from-cloud with the cloud's `facebook_posting` flag. Those rules are unchanged.

Each job runs in the account's own profile, browser and display. It reads and presses ordinary Facebook pages in the
same way as listing retirement, inbox replies and page reads. There is no new browser technique: no stealth, no
humanized input, no solving of any check.

**Proof so far: the local fake Facebook only.** Live Facebook pages, labels, the city addresses
(`/marketplace/<city>/vehicles`) and group page layouts are **UNVERIFIED**.

### What it presses

The operator presses only three controls, by their exact accessible name: `Save`, `Join group` and `Close`
(`PHASE1_ALLOWED_CONTROLS` in `src/worker/adapters/facebook_phase1.ts`). Before every press it checks two things:

- the name is on that list;
- exactly one matching control is on the page, and its label still reads that name.

If either check fails, nothing is pressed and the job ends `FAILED_NOT_SENT` with
`FACEBOOK_PHASE1_CONTROL_NOT_ALLOWED`. The operator never presses Message, Send, Like, Comment, Share, Follow, Offer or a
dialog's Submit or Answer.

### SAVE_LISTING

1. **Find its own seller id.** It reads the account's selling page to get the account's own seller profile id. If the
   page shows Facebook's identity hold, the account is held exactly as for publishing.
2. **Choose a listing.** It opens the vehicles page for the payload city. It picks a listing that meets all of these:
   - another seller's (never the account's own);
   - not one of the dealership's known ids (`exclude_listing_ids`, digits, up to 200);
   - not saved yet;
   - with a Save state it can read clearly.
3. **Save it.** It presses `Save` once, then reloads to confirm the listing reads `Saved`.

Results:

| What happened | Outcome |
|---|---|
| Saved and confirmed | `VERIFIED` with `saved_listing_id` |
| No listing left to choose | `FAILED_NOT_SENT` (`FACEBOOK_SAVE_NO_CANDIDATE`), before any press |
| The press could not be confirmed | `UNKNOWN` with `candidate_listing_id` (no blind retry) |

A retry of the same job first checks its journaled candidate. If that listing is already saved, the job is done and
nothing is pressed.

### JOIN_GROUP

Payload: `group_url`, a `facebook.com/groups/<id>` address. Any other address is refused before any page opens
(`FACEBOOK_GROUP_URL_INVALID`).

| Group page | Press | Result (`join_state`) |
|---|---|---|
| Already a member (`Joined`) | none | `JOINED`, already done |
| Request already pending (`Cancel request`) | none | `REQUESTED`, already done |
| Plain `Join group` | `Join group` once | `JOINED`, or `REQUESTED` when the group needs approval |
| Join opens a questions or rules dialog | `Join group`, then `Close` | `NEEDS_PERSON`: closed unanswered, never submitted |
| Missing or removed | none | `NOT_AVAILABLE` |

If the page cannot be read clearly before the press, the job ends `FAILED_NOT_SENT` (`FACEBOOK_JOIN_STATE_UNCLEAR`).
Anything unclear after the press ends `UNKNOWN`.

### Reconciliation

`VERIFY_OPERATION` with a target of `SAVE_LISTING` or `JOIN_GROUP` only reads, and never presses anything.

- **Save:** it reads the save state of the listing that the target job journaled on this device. If no candidate was
  journaled (for example, the worker crashed before choosing one), the result is never a definitive absence.
- **Join:** it reads the group page. `Joined` and `Cancel request` count as present; anything else is a
  non-definitive absence.

### Stops (M10)

The job stops at once, with nothing pressed, on any of these:

| Screen | Outcome |
|---|---|
| Security check or checkpoint | `ACCOUNT_NOT_READY` `CHALLENGED` |
| Login page | `ACCOUNT_NOT_READY` |
| Restriction notice | `FAILED_NOT_SENT` `FACEBOOK_ACCOUNT_RESTRICTED` |
| Identity hold | `ACCOUNT_NOT_READY` `CHALLENGED`; in store-ui mode the account is held until a session check no longer shows it |

The worker never answers or bypasses any of these screens.

### Who may receive these jobs

Only a worker running Facebook (`META_LISTER_FACEBOOK_VIA` set to `store-ui` or `extension`) reports `phase1_v1` in its
heartbeat `capabilities`. The cloud only plans these kinds for a device that reports it. A testmarket account, or an
adapter without the Phase 1 steps, is refused with a final `UNSUPPORTED_JOB` (`PHASE1_FACEBOOK_ONLY`) before any page
opens.

Extension mode does not use the bridge for Phase 1, but a Facebook side-effect job still needs the configured bridge,
as before.

### How it is tested

`npx vitest run test/worker.phase1-saves-groups.test.ts` (SIMULATED, local fake Facebook). It covers:

- every result path;
- the press allowlist;
- skipping the account's own listing, saved listings and excluded listings;
- reconciliation after a cut request, without a second press;
- a checkpoint (on the way and mid-session), a restriction and the identity hold;
- the heartbeat capability;
- refusal of testmarket and of non-pilot accounts;
- the from-cloud flag rule.
