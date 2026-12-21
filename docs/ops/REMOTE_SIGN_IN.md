# Remote sign-in link

A one-time link that lets **one** salesperson see and use **one** account's live sign-in screen from their own phone or
computer, outside the dealership. Code: `src/cloud/services/sign-in-links.ts`, `src/cloud/dashboard/remote-sign-in-page.ts`,
the link part of `src/cloud/api/enrollment-ws.ts`. Task sgn-2.

Scope is **sign-in and the session check only**. Listing, inbox and replies on Facebook stay closed (O01/O02). The
one-time link (c) is still **TESTMARKET / SIMULATED**: its tests use our test app and a local server, and none touched
facebook.com, cloudhost, the G10 or its VM. The standing invite (below) has one **LIVE** use: a new salesperson at Pilot
Dealer signed in through it on 2026-12-07, on the G10 box (issue #377).

## The three credentials, and which one this is

| | What it is | Who issues it | Opens |
| --- | --- | --- | --- |
| (a) | The dreidas-app extension access key | app.dreidas.example. Not handled by this cloud. | The extension's own features. Nothing here. |
| (b) | The G10 device pairing code | `/admin/devices` (done for the pilot) | Pairs one box with one dealership, once, within 15 minutes. |
| (c) | **The remote sign-in link** (this page) | An admin, on the Accounts page | One person, one account, one open sign-in, for 30 minutes (at most 60). |

The link (c) is not a staff login. It opens no dashboard page, no staff API and no other account. It cannot start a
sign-in, list, read an inbox or reply. It only shows the screen of a sign-in that staff already opened, and lets the
salesperson click, type, press "I'm signed in" or cancel.

## How it works

1. Staff press **Sign in this account** and start the sign-in, as today. The account is `ENROLLING`.
2. An admin (`tenant_admin` or `platform_admin`; operators cannot) fills in **Authorized by** on the Accounts page and
   presses **Make a remote sign-in link**. "Authorized by" names who said yes; it goes into the audit log
   (`REMOTE_SIGN_IN_LINK_CREATED`). It is **not** the employee consent text: that wording is open owner decision **O06**
   and is not written here.
3. The page shows the link once, in a field to copy: `<origin>/remote-sign-in/#<secret>`. The secret has 256 bits and
   sits after `#`, so browsers never send it in the address. The cloud keeps only its sha256 hash. Staff send it to the
   salesperson in a private message.
4. The salesperson opens it. The first browser that uses it is bound to it (a second secret, kept in that tab's
   sessionStorage, also stored only as a hash). Any other browser gets "This link does not work". The bound tab can
   reload and reconnect.
5. The page shows the account's label (its display name), the live screen, "I'm signed in" and "Cancel sign-in", and
   a short explanation. Nothing else: no menu, no staff, dealership or other account details.
6. The salesperson signs in themselves and presses **I'm signed in**. The box checks the session. Only a real signed-in
   check makes the account `READY`, as for a sign-in on the dashboard.

While the link page is connected, staff do not get the screen (the dashboard says so and asks again every 10 seconds).
Staff can still press **Cancel sign-in**, which ends the sign-in and closes the link page.

### A link ends when

- its time is up (`META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES`, default 30, at most 60);
- the sign-in ends: signed in, cancelled by staff or by the salesperson, timed out, or failed (once a sign-in is past
  its own end time, the link opens nothing more, even before the cloud has marked it timed out);
- any staff member of the tenant presses **Turn off the link** on the Accounts page (or calls the revoke route);
- an admin makes a new link for the same sign-in (the old one is turned off).

The open link page then loses the screen at once and says the link has ended.

### What is recorded, and what never is

Audit entries: `REMOTE_SIGN_IN_LINK_CREATED` (with "Authorized by"), `REMOTE_SIGN_IN_LINK_USED` (each successful use),
`REMOTE_SIGN_IN_VIEWER_CONNECTED`, `REMOTE_SIGN_IN_LINK_REVOKED` (reason `STAFF` or `REPLACED`) and
`REMOTE_SIGN_IN_CANCELLED_BY_LINK`. Refused tries are counted only: one `remote sign-in refusals` log line at most
every 10 seconds, with counts per kind. The link, the binding, the socket ticket, typed text and screen pictures are
never logged or stored. Passwords and cookies stay in the account's browser profile on the box.

## Staff steps

1. Accounts page: the account shows **Sign in this account**. Press it, then **Start sign-in**. Wait until the screen
   shows the site's sign-in page.
2. Back on the Accounts page, the account row has **Authorized by** and **Make a remote sign-in link**. Write who said
   yes (name, role, how and when), then press the button.
3. Copy the link from the field. It is shown only this once. Send it to the salesperson only, in a private message.
4. Tell the salesperson: open it on your own phone or computer, sign into your own account, press "I'm signed in".
5. Watch the account row: "Remote sign-in link live until ..., in use", then `READY` when they are done.
6. Wrong person, or something looks wrong: press **Turn off the link** (any staff member can). To stop the whole
   sign-in, press **Cancel sign-in** on the sign-in screen.

JSON routes for the same (staff bearer token):

```
POST /v1/admin/accounts/<account_id>/remote-sign-in-links   {"authorized_by":"<who said yes>"}  -> 201 {link_id, account_id, enrollment_id, url, expires_at}
POST /v1/admin/remote-sign-in-links/<link_id>/revoke                                          -> 200 {link_id, account_id, revoked}
```

Errors: `409 SIGN_IN_NOT_OPEN` (no sign-in open), `400 LINK_AUTHORIZED_BY_REQUIRED`, `403 ADMIN_ONLY` (an operator
making a link), `404` for an account or link of another tenant.

## What the salesperson does

1. Opens the link on their own phone or computer. Nothing to install.
2. Waits for "Ready". Sees the sign-in page of their own account's browser at the dealership.
3. Clicks the picture and signs into their **own** account themselves. If the site asks for a code or a security
   check, they handle it themselves; nobody else does it for them (M10). A forgotten password is reset the same way,
   through Facebook's own password-recovery pages in the picture. For Facebook, once they are past the sign-in,
   security-check and password-recovery pages the picture goes away and the page says "You're signed in. Press I'm
   signed in to finish." Nothing of their account is shown (#493, `docs/ops/FACEBOOK_SIGN_IN.md`).
4. Presses **I'm signed in**. The box checks the sign-in. "Done. You are signed in." means the account is ready. They
   can close the page. If the check finds they are not signed in (or another account is), the picture comes back so
   they can put it right.

Nobody enters their password for them, and nobody imports cookies.

## Standing remote sign-in invite (task sgn-4)

**LIVE once (2026-12-07); otherwise TESTMARKET / SIMULATED.** The tests use the stand-in worker and a local server
(`test/cloud.sign-in-invite.test.ts`). One live run, on the G10 box at Pilot Dealer (issue #377):

| Step | Result | Source |
| --- | --- | --- |
| Setup page, **Add salesperson** | a new account, "Not signed in, waiting for sign-in" | live dashboard, read back |
| Accounts page, **Make a remote sign-in invite** | the invite was shown once, valid 7 days | live dashboard |
| The salesperson opened it in a normal Chrome window, pressed **Start**, signed in to Facebook themselves and pressed **I'm signed in** | done | reported by the founder; nobody else watched that window |
| Accounts page afterwards | "Ready", "Browser running, signed in"; no live invite shown (it ended by itself) | live dashboard, read back |

The founder's own account on the same box stayed signed in throughout. Not read in that run: the worker log on the box,
the `REMOTE_SIGN_IN_*` audit events, and whether Facebook asked for a code or an approval. Still not proven live: the
one-time link (c), a second browser taking an invite over (D51), and Start again after a timeout or a cancel.

An invite sits next to the one-time link (c). It is for a salesperson who cannot sign in at the moment staff open the
sign-in: staff make the invite in advance, and the salesperson presses **Start** when they are ready. The link's rules
above stay as they are. Code: `src/cloud/services/sign-in-invites.ts`, migration `0034_sign_in_invites`.

| | Link (c) | Invite |
| --- | --- | --- |
| Needs an open sign-in when made | yes | no |
| Lasts | 30 minutes (at most 60) | 7 days (`META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS`, at most 30) |
| Can start a sign-in | no | yes: one at a time, at most 6 starts in any 24 hours |
| Address | `<origin>/remote-sign-in/#<secret>` | `<origin>/remote-sign-in/#invite.<secret>` |

The same rules as for a link hold: admins only make it (operators cannot), one account, a required **Authorized by**
note (at most 300 characters, in the audit log; **not** the O06 consent text), a 256-bit secret after `#` that the cloud
keeps only as a sha256 hash, and every invite that does not work gets the same answer as an unknown one. Unlike a
link, an invite is not tied to the first browser that opens it (owner decision D51, task sgn-8, below).

**Any browser, the latest takes over (task sgn-8, owner decision D51, TESTMARKET / SIMULATED).** Whoever holds the
invite address can open it in any browser while it is valid. Each open gives that browser a new binding secret (the
cloud keeps only its hash) unless the browser presents the current one; the new binding replaces the older, so the
latest browser to open the invite is the one whose **Start** and **Continue** work. A browser whose binding was
replaced is told "This link was opened in another browser or tab since, or it has ended. Reload this page to use it
here."; a reload opens the invite again and takes it back. When a sign-in is open and a second browser opens the invite
and presses **Continue**, the cloud makes a new session link bound to that browser and turns off the session's earlier
links: the first browser's live screen closes ("This screen has closed. Reload this page to try again."). Each new
binding is audited as `REMOTE_SIGN_IN_INVITE_OPENED` with `{account_id, rebind: true}` (no secret). Background: on
2026-11-29 the owner opened an invite himself before forwarding it, and the first-browser binding then refused the
real person for good. What still protects an invite: the 256-bit secret in the address (never logged or stored, only
its hash), its expiry (7 days by default), **Turn off the invite** by any staff member, a newer invite replacing it,
one sign-in at a time, at most 6 starts in 24 hours, the account-state checks, the try limit and Origin check, and the
audit log. Forward the address only to the salesperson, in a private message: anyone holding it can use it until it
ends. One-time session links that staff make directly (`#<secret>`, sgn-2) keep their first-browser binding.

**The binding is kept per browser profile, not per tab (task sgn-6, TESTMARKET / SIMULATED).** The page keeps the
invite's binding secret in the browser's `localStorage`, so the invite opens again in a new tab, after the tab was
closed, or after a browser restart, in the same browser profile. The binding is filed under a fingerprint of the invite
(the first 16 hex characters of its SHA-256), never the invite itself, and the page keeps at most 5 such bindings
(oldest dropped); the invite secret stays per tab (`sessionStorage`, cleared from the address bar). The page removes the
stored binding when the invite is used up or the cloud answers that it does not work, and replaces it whenever the
cloud hands out a new one (sgn-8). Another browser or profile opens the invite with its own new binding and takes it
over (above). A private window that refuses `localStorage` keeps the binding per tab only; a new tab there simply
gets a new binding. One-time session links (`#<secret>`) are unchanged and stay in their tab. Tested
with the page script run against stand-in page parts and the local server (`test/cloud.sign-in-invite.test.ts`); no
real browser has run it yet.

### How Start works

1. The salesperson opens the invite. The page shows the account's label and a **Start sign-in** button (or **Continue
   sign-in** if a sign-in it started is still open). Opening alone starts nothing.
2. **Start** opens a fresh sign-in exactly as when staff press **Start sign-in**, in the name of the admin who made the
   invite (the session's `requested_by`). The box must be online (heard from in the last minute).
3. The cloud makes an ordinary session link for that sign-in, already bound to the browser that opened the invite
   last, and the page
   continues on the link's own path: the same live screen, "I'm signed in" and "Cancel sign-in".
4. If the sign-in times out, fails or is cancelled, the page says "Reload this page to start again", and the invite
   still works. A reload while the sign-in is open gives a fresh link to the same sign-in (not a new start).

A Start that cannot happen leaves the invite usable and is not counted as a start: the box is offline
(`DEVICE_OFFLINE`), a sign-in or session check is already open for the account or on its box (`SIGN_IN_OPEN`), the box is busy in that account
(`ACCOUNT_BUSY`), the day's 6 starts are used (`START_LIMIT`), or the account cannot start a sign-in right now
(`CANNOT_START`). The page says each in plain words.

The invite never shows a sign-in staff started: while one is open, Start answers `SIGN_IN_OPEN`. Staff still see and
control every sign-in an invite started: any staff member can press **Cancel sign-in** or **Turn off the invite**.

### An invite ends when

- its time is up (`META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS`, default 7, at most 30);
- any staff member of the tenant presses **Turn off the invite** on the Accounts page (or calls the revoke route);
- an admin makes a newer invite for the same account (the old one is turned off);
- the account is turned off, or leaves the states that can start a sign-in (`PENDING_ENROLLMENT`, `NEEDS_ATTENTION`,
  `ENROLLING`): checked at every use and by the cloud's timer;
- a sign-in it started finishes with a real signed-in check and the account is `READY`: the invite is used up for good,
  even if the account needs a sign-in again later.

Turning an invite off also turns off the session link it made: the open page loses the screen at once. The sign-in
itself stays open for staff to watch or cancel.

### Staff steps (invite)

1. Accounts page: an account that needs a sign-in shows **Authorized by** and **Make a remote sign-in invite**. Write
   who said yes (name, role, how and when), then press the button.
2. Copy the invite from the field. It is shown only this once. Send it to the salesperson only, in a private message.
3. Tell the salesperson: open it on your own phone or computer when you are ready, press Start, sign into your own
   account, press "I'm signed in".
4. The account row shows "Remote sign-in invite live until ...". Wrong person, or something looks wrong: press **Turn
   off the invite** (any staff member can).

JSON routes (staff bearer token):

```
POST /v1/admin/accounts/<account_id>/remote-sign-in-invites   {"authorized_by":"<who said yes>"}  -> 201 {invite_id, account_id, url, expires_at}
POST /v1/admin/remote-sign-in-invites/<invite_id>/revoke                                        -> 200 {invite_id, account_id, revoked}
```

Errors: `400 LINK_AUTHORIZED_BY_REQUIRED`, `403 ADMIN_ONLY` (an operator making an invite), `404` for an account or
invite of another tenant, `409` for an account that cannot start a sign-in (for example `READY` or turned off).

The page calls `POST /remote-sign-in/invite/open` and `POST /remote-sign-in/invite/start` have the same guards as
redeem: the exact `Origin`, the same shared try limit, a JSON body. Only refused tries (bad invite, bad `Origin`, too
many tries) count in `remote sign-in refusals`; a Start that cannot happen right now is an answer, not a refusal.

Audit entries: `REMOTE_SIGN_IN_INVITE_CREATED` (with "Authorized by"), `REMOTE_SIGN_IN_INVITE_OPENED` (first open;
each later new binding with `rebind: true`), `REMOTE_SIGN_IN_INVITE_USED` (each start, with the starts in the last 24 hours),
`REMOTE_SIGN_IN_INVITE_REVOKED` (reason `STAFF`, `REPLACED` or `ACCOUNT_STATE`) and `REMOTE_SIGN_IN_INVITE_CONSUMED`.
The session links it makes have their own `REMOTE_SIGN_IN_LINK_*` entries. The invite, its binding, the links, tickets
and typed text are never logged or stored.

## Settings

| Setting | Value |
| --- | --- |
| `META_LISTER_REMOTE_SIGN_IN_ORIGIN` | The exact public `https://` origin the salesperson opens, no path. Off when absent. |
| `META_LISTER_REMOTE_SIGN_IN_LINK_MINUTES` | 1 to 60, default 30. |
| `META_LISTER_REMOTE_SIGN_IN_INVITE_DAYS` | 1 to 30, default 7: how long a standing invite lasts. |

Details in [CLOUD_SETTINGS.md](CLOUD_SETTINGS.md). With the origin absent, everything under `/remote-sign-in/` answers
`404`, the Accounts page has no link or invite form, and the cloud and worker behave exactly as before.

Every answer under `/remote-sign-in/` has `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and a strict content security policy: a fresh nonce per
page for the inline script and styles, `connect-src` only the redeem address, the socket and the two invite calls under `/remote-sign-in/invite/`, `frame-ancestors 'none'`.

Using the link (`POST /remote-sign-in/redeem`) needs the exact configured `Origin` and a JSON body, and is limited to
about 10 tries a minute per client address and 10 a minute for everyone together. Every bad link gets the same answer.
The socket (`/remote-sign-in/ws`) needs a single-use 60-second ticket from that call and the exact `Origin`.

## Path-limited exposure (host steps NOT RUN)

Only the path `/remote-sign-in/` may be reachable from the internet. **Never** expose the staff dashboard, port 8443 as
a whole, the worker, or Chrome debugging (CDP).

None of the host steps below have been run. They need the owner's approval in an issue and the `ops` agent. Check each
flag on the host first: `tailscale funnel --help` (and `tailscale serve --help`), because the CLI has changed between
versions.

### Recommended: Tailscale Funnel on cloudhost, `/remote-sign-in/` only

Why: TLS ends on cloudhost itself. Funnel's relays pass encrypted traffic and cannot decrypt it
(<https://tailscale.com/kb/1223/funnel>). The salesperson installs nothing. Funnel adds **no** login of its own, so
the link's secret is the only gate. That is why it is long, single-browser, short-lived and revocable.

> **Warning: never port 443 on cloudhost.** Funnel is per `host:port` and on the real cloudhost 443 carries another
> app (the otherproject dashboard, tailnet only, `http://127.0.0.1:8470`). A Funnel on 443 would make that app public. Use
> **port 10000** (a Funnel port nothing else uses there), so the public origin is
> `https://<machine>.<tailnet>.ts.net:10000`. Funnel may use only 443, 8443 and 10000 (kb/1223), and the cloud's
> tailnet port 9444 is none of them. `ops/net/check-exposure.sh` fails any Funnel on 443 or 8443. (`ops/pilot-linux/
> remote-sign-in.sh` still hardcodes 443 and must not be used on cloudhost until it is changed: follow-up.)

Procedure (NOT RUN), with port 10000 on cloudhost:

1. On cloudhost, check the CLI: `tailscale version` and `tailscale funnel --help`. Confirm it has a path flag
   (`--set-path`) and serves on 10000. Funnel must be allowed for this machine in the tailnet policy (the `funnel`
   node attribute); an admin of the tailnet sets that.
2. Turn it on, for the path only, proxying to the local cloud (the pilot cloud serves HTTPS on 8443 with its own
   certificate authority, so the local hop skips certificate checks):

   ```
   sudo tailscale funnel --bg --https=10000 --set-path=/remote-sign-in/ https+insecure://127.0.0.1:8443/remote-sign-in/
   sudo tailscale funnel status
   ```

   `status` must show **only** `/remote-sign-in/` under the public `https://<machine>.<tailnet>.ts.net:10000` address.
   If it shows `/` or any other path, turn it off (step 5) and fix it before anything else.
3. Set `META_LISTER_REMOTE_SIGN_IN_ORIGIN=https://<machine>.<tailnet>.ts.net:10000` (the origin `status` shows, no path) in
   the cloud's environment, the same way as the other optional settings, and restart the cloud. The start line must
   show `"remote_sign_in":"on"`.
4. Check from a phone on mobile data (not the dealership network):
   - `https://<machine>.<tailnet>.ts.net:10000/remote-sign-in/` shows "Open the full link you were sent";
   - `https://<machine>.<tailnet>.ts.net:10000/admin/login` and `https://<machine>.<tailnet>.ts.net:10000/healthz` do **not** load;
   - a test link on a test account works end to end, including the live screen (the socket must pass through).
5. Turn it off when not needed:

   ```
   sudo tailscale funnel --https=443 --set-path=/remote-sign-in/ off
   sudo tailscale funnel status
   ```

   (`sudo tailscale funnel reset` removes every Funnel and Serve setting on the machine; use it only if nothing else
   is served.) Then remove `META_LISTER_REMOTE_SIGN_IN_ORIGIN` and restart the cloud.

Rate limit behind Funnel: the per-address limit uses the last `X-Forwarded-For` entry only when the connection comes
from loopback. Behind Funnel and Docker the cloud may see one address for everyone, so the per-address and the global
limit act as one: about 10 tries a minute in total. That is still safe; check it on the host (NOT RUN).

Known trade-off: the global limit is one budget for everyone, and it is spent before a link is looked at. Someone
sending junk to the public address can keep it spent, and then a real salesperson's page also waits ("Too many
tries", it tries again by itself every minute). The link stays safe; only the sign-in is delayed. If that happens,
turn Funnel off (step 5) and make a new link later. A per-client limit behind the tunnel needs a forwarded address
the cloud can trust, which is not built yet.

### Turning the Funnel on and off with `remote-sign-in.sh` (host steps NOT RUN)

`ops/pilot-linux/remote-sign-in.sh` does steps 2, 4 (the checks that can be made from the node) and 5 above with
guards. It is tested only against STUB `tailscale`, `curl`, `systemctl`, `systemd-run` and `loginctl`
(`test/ops.remote-sign-in.test.ts`). **None of the steps in this section have been run on cloudhost or with a real
tailnet.** Every result so far is STUB.

**When it may be on.** Only inside a window the owner approved in an issue, for a salesperson's sign-in on a test
account. The window has a start and an end. Outside that window the Funnel stays OFF. While the owner sleeps it stays
OFF. The auto-off ends it after at most 180 minutes even if nobody runs `off`.

**The owner's one-time Tailscale admin steps (NOT RUN).** These are in the Tailscale admin console, done by the owner
(an admin of the tailnet):

1. DNS page: **MagicDNS on**.
2. DNS page: **HTTPS Certificates on** (this publishes the node's name in the public certificate logs).
3. Access controls (tailnet policy file): allow Funnel for the cloudhost node only, with the `funnel` node attribute,
   for example `"nodeAttrs": [{ "target": ["<cloudhost node, tag or user>"], "attr": ["funnel"] }]`. Do not give it
   to the whole tailnet.

**The one-time steps on cloudhost (NOT RUN),** as the pilot user, once:

```
sudo tailscale set --operator=$USER      # the script runs tailscale without sudo
sudo loginctl enable-linger $USER        # the auto-off timer keeps running after you log out
tailscale version                        # at least 1.38.3
tailscale funnel --help                  # must list --bg, --https and --set-path
```

Then put the node's origin in `~/meta-lister-pilot/cloud.env`, for example
`META_LISTER_REMOTE_SIGN_IN_ORIGIN=https://cloudhost.<tailnet>.ts.net` (no path, no trailing slash). The cloud reads
`cloud.env` only when a script creates its container. `docker restart` keeps the old values, so the next upgrade
brings the setting in (see "Changing a cloud setting" in `docs/ops/PILOT_CLOUD.md`).

**The commands (NOT RUN),** run from the pilot's source folder `~/meta-lister-pilot/src-<sha7>/ops/pilot-linux`:

```
bash remote-sign-in.sh status              # read-only
bash remote-sign-in.sh on --minutes 60     # default 60, at most 180
bash remote-sign-in.sh off                 # safe to run twice
```

- `status` changes nothing. It prints:
  - `tailscale funnel status` and `tailscale serve status --json`;
  - `REMOTE SIGN-IN FUNNEL: ON` or `OFF`. If it is still on after its auto-off time, it says that time has
    `PASSED` and prints the command to run (`bash remote-sign-in.sh off`);
  - the state file, whether the auto-off timer is armed and whether an auto-off is running (retrying);
  - the origin in `cloud.env`;
  - whether the running cloud answers the link page at `https://127.0.0.1:8443/remote-sign-in/` (checked with the
    pilot CA).
- `on` checks first. If a check fails it refuses (`REFUSED`, exit 2) and changes nothing. The checks:
  - tailscale is installed, at least 1.38.3, and its `funnel --help` lists `--bg`, `--https` and `--set-path`;
  - the node is running, with MagicDNS, an HTTPS certificate for its name and the `funnel` attribute;
  - `META_LISTER_REMOTE_SIGN_IN_ORIGIN` in `cloud.env` is exactly `https://<this node's MagicDNS name>`;
  - the running cloud answers the link page locally;
  - **there is no serve or funnel config at all** on the node. A config this script did not make is printed and left
    as it is. The script never runs `tailscale funnel reset` or `--yes` and never replaces another config. An empty
    config may print as `{}` or as `null`; both count as empty (which one this tailscale prints is checked in the
    host rehearsal, NOT RUN);
  - no state file, no armed timer and no running auto-off from an earlier `on`;
  - lingering is on and the systemd user manager answers.

  Then it:
  1. writes `~/meta-lister-pilot/remote-sign-in.state` (host, port 443, path, target, minutes, the auto-off time);
  2. arms the auto-off **before** the Funnel is turned on, and checks the timer is active: a transient systemd user
     timer, `meta-lister-remote-sign-in-off.timer`. It is made with `systemd-run --user --on-active=<N>min` and
     survives the shell and the SSH session because lingering is on. If the script is killed later (even by
     `kill -9` or the out-of-memory killer), the timer still turns the Funnel off. When it fires it runs
     `remote-sign-in.sh off --timer`. If that fails (for example while tailscaled restarts), it writes
     `off-by-timer-failed` to the history log and tries again every minute until the Funnel is confirmed off. If
     the script file is gone, it runs `tailscale funnel --https=443 --set-path=/remote-sign-in/ off` itself;
  3. runs the one command
     `tailscale funnel --bg --https=443 --set-path=/remote-sign-in/ https+insecure://127.0.0.1:8443/remote-sign-in/`;
  4. checks that the serve config is now exactly that one handler on 443, with Funnel allowed for `<node>:443` only;
  5. self-tests through the public origin, `https://<node>/...`:
     - `/remote-sign-in/` must answer the link page;
     - these must answer 404 or not be served at all (sent with `--path-as-is`, so the dot segments reach the node
       unchanged): `/`, `/admin/accounts`, `/admin/login`, `/v1/admin/accounts`, `/healthz`,
       `/remote-sign-in/../admin` and `/remote-sign-in/%2e%2e/admin/accounts`. "Not served" means curl could not
       resolve the name or connect (curl exit 6 or 7). Any other request without an HTTP answer (a timeout, a TLS
       error, a reset) fails the self-test, because a slow or broken answer is not proof that nothing is there.

  **Any failure after the change ends with the Funnel off.** This covers the timer, the funnel command, the config
  check and the self-test. The script turns the Funnel off again, checks it, removes the timer and the state file,
  prints `the Funnel is off again` and exits 1. If the timer could not be armed, the Funnel was never turned on and
  it says so. If it cannot confirm the Funnel is off, it says so loudly, keeps the state file and the armed auto-off
  timer (so the Funnel still goes off by the auto-off time) and prints the command to run now.
- `off` removes only the handler this script made. It knows the handler from the state file. It checks the handler is
  gone, stops the timer and any auto-off still retrying, and removes the state file. Any other serve or funnel config
  is left as it is. Running it twice is harmless.
- `off` without a state file removes the handler only if the whole config is exactly this script's one handler: port
  443, `/remote-sign-in/` to `https+insecure://127.0.0.1:8443/remote-sign-in/`, Funnel for `<node>:443` only. That is
  also what the manual step 2 above makes, so `off` turns off a Funnel made by hand that way too. This is on purpose:
  removing that handler only takes something off the internet and touches nothing else. Any config with more in it,
  or another target, is printed as not made by this script and left as it is. Do not mix the manual steps and the
  script in one window.

Steps are written to `~/meta-lister-pilot/upgrade-history.log`: `remote-sign-in on`, `on-failed` (with
`off=confirmed`, `off=not-turned-on` or `off=NOT-CONFIRMED`), `self-test-passed`, `off-by-timer` and
`off-by-timer-failed`. Nothing secret is read or printed. The script does not read `secrets.env`.

The script has not been checked with `shellcheck` yet: it is not installed on the development PC and CI does not run
it (NOT RUN).

**What the self-test does not prove (NOT RUN).** From cloudhost itself, the node's MagicDNS name resolves inside the
tailnet. The self-test therefore reaches the same serve handlers as the Funnel, but not through Tailscale's public
relays. The outside check is still step 4 above, done by hand from a phone on mobile data. The dot-segment checks
matter because the cloud cleans `..` and `%2e%2e` out of a path itself. If Tailscale ever forwarded such a path
unchanged, `/remote-sign-in/%2e%2e/admin/accounts` would reach `/admin/accounts`. The self-test then fails and the
Funnel goes off.

### Interaction with the remote sign-in Funnel (host steps NOT RUN)

When the G10 worker reaches the cloud over the tailnet ([G10_OFFSITE.md](G10_OFFSITE.md)), cloudhost serves two
things: the cloud, tailnet only, on port 9444 (`ops/net/cloudhost-serve.sh`), and, while a link is out, this Funnel
on port 10000 for `/remote-sign-in/` only (`tailscale funnel --bg --https=10000 --set-path=/remote-sign-in/ https+insecure://127.0.0.1:8443/remote-sign-in/`).
Not 443: it carries another tailnet-only app on cloudhost, and a Funnel there would make it public.

- **Funnel is per port, not per path.** "If the most recent command to configure the port was `funnel`, then the port
  will be completely public" (<https://tailscale.com/kb/1223/funnel>), and one port cannot carry Serve and Funnel at
  once (<https://tailscale.com/kb/1312/serve>). So nothing but `/remote-sign-in/` may ever sit on 10000, the cloud
  never goes on 10000 or 443, and no Funnel is ever started on 443 or 8443.
- **9444 can never be a Funnel port**: Funnel listens only on 443, 8443 and 10000 (kb/1223). `cloudhost-serve.sh`
  never calls `tailscale funnel` (STUB-tested).
- **`remote-sign-in.sh` is a 443 script** (see the warning above), so on cloudhost turn the Funnel on and off by
  hand on 10000: the `tailscale funnel --bg --https=10000 ...` command above, and
  `sudo tailscale funnel --https=10000 --set-path=/remote-sign-in/ off`. The 9444 handler is a different port and is not
  touched. The notes below describe the script on a host where 443 is free; it also refuses any serve or funnel config
  it did not make. If the script is changed to 10000 and still refuses while the 9444 handler is there (follow-up),
  turn the Funnel on in this order (the worker loses the cloud for the minute in between and retries by itself):

  ```
  sudo bash ops/net/cloudhost-serve.sh --off
  bash ops/pilot-linux/remote-sign-in.sh on          # as the tailscale operator, as above
  sudo bash ops/net/cloudhost-serve.sh
  sudo bash ops/net/check-exposure.sh                # must say PASS
  ```

- **`remote-sign-in.sh off`** (by hand or by the auto-off timer) removes only its own handler when its state file is
  there, so the 9444 handler stays. Without the state file it acts only if the whole config is exactly its handler,
  so with 9444 present it changes nothing; then remove the Funnel handler by hand (step 5 above) and leave 9444.
- After every change to Serve or Funnel on cloudhost, run `sudo bash ops/net/check-exposure.sh`. It passes only
  when the Funnel carries `/remote-sign-in/` alone (or nothing) and the cloud is tailnet-only on 9444; it lists each
  problem otherwise and changes nothing.
- The rate-limit note above applies to tailnet clients on 9444 too: behind Serve and Docker they may all look like
  one address. Not changed by net-1.

### With the public dashboard on (task acc-1, D45, host steps NOT RUN)

When the owner approves the public dashboard ([PUBLIC_DASHBOARD.md](PUBLIC_DASHBOARD.md)), port 10000 carries two
handlers as one public origin, `https://<machine>.<tailnet>.ts.net:10000`: `/admin/` and `/remote-sign-in/`, both to
the cloud's public listener (`META_LISTER_PUBLIC_LISTEN`, `http://127.0.0.1:8480`), not to 8443. This amends the
"nothing but `/remote-sign-in/` on 10000" rule above for that one shape. The public listener answers `404` to
everything else (`/v1/*`, `/healthz`). `META_LISTER_REMOTE_SIGN_IN_ORIGIN` stays the same origin, so links work unchanged.
Turn it on and off with `sudo bash ops/net/public-dashboard.sh on --owner-approved` and `off --keep-remote-sign-in`
(which puts back `/remote-sign-in/` alone to 8443), and check with `sudo bash ops/net/check-exposure.sh
--expect-public-dashboard`. Without that flag, `check-exposure.sh` keeps failing on anything but `/remote-sign-in/`.

### Alternative: Cloudflare Tunnel with Cloudflare Access

A Cloudflare Tunnel limited to `/remote-sign-in/*` with an Access policy adds a one-time email code before the page
(a second gate besides the link). The cost: Cloudflare's edge ends TLS and **can read everything**, including what
the salesperson types (their password). Use it only if the owner accepts that. If used, the same rules hold: only the
path, never the dashboard, 8443 as a whole, the worker or CDP, and `META_LISTER_REMOTE_SIGN_IN_ORIGIN` set to the
public hostname.

## Open items

- O06: the employee consent wording. Not written; the link and the invite record only "Authorized by".
- The invite page has no browser (Playwright) test yet; its server side is tested with the stand-in worker.
- The host steps above: NOT RUN. Needs owner approval and the `ops` agent.
- READY counts only after a real session check on the box. A link never marks an account ready by itself.
