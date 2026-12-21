# Public dashboard

Task acc-1, owner decision D45 (amends D39). The staff dashboard (`/admin`) and the remote sign-in page
(`/remote-sign-in/`) can be reached from the public internet at one address:

```
https://cloudhost.<tailnet>.ts.net:10000/admin
```

**It is on at cloudhost since 2026-11-22** (owner-approved live step, see "Switching on"; acc-1 itself switched
nothing on). Switching it on elsewhere is an **owner-approved live step**: the owner's approval goes in the issue first,
and the `ops` agent runs the host steps. O01/O02 stay closed.

Live state, MEASURED 2026-12-03 by session box2-live-run (log `00_COMMAND_CENTER/evidence/2026-11-29-box2-live-run/results.md`
on branch `task/box2-live-run`): the cloud runs `92cc39d` with the Sold page setting on, and `/sold/` answers 200 on
the public listener on cloudhost. The `/sold/` Funnel handler (`on --with-sold-page`) and
`check-exposure.sh --expect-sold-page` are **NOT RUN** (they need cloudhost's sudo password, the owner's step), so
`/sold` is not reachable from the internet yet ([SOLD_PAGE.md](SOLD_PAGE.md)).

## What is public, and what is not

The cloud gets an optional second listener, `META_LISTER_PUBLIC_LISTEN=127.0.0.1:8480`. It speaks plain HTTP, binds a
loopback address only (the cloud refuses anything else) and is published by Tailscale Funnel on cloudhost's port
10000. Funnel ends TLS on cloudhost, so its relays cannot read the traffic.

| Path on the public listener | Answer |
|---|---|
| `/admin` and `/admin/*`: the dashboard pages, its script and its viewer socket | served (sign-in needed) |
| `/remote-sign-in/*`, only while remote sign-in is on (`META_LISTER_REMOTE_SIGN_IN_ORIGIN`) | served |
| `/sold` and `/sold/*`, only while the Sold page is on (`META_LISTER_SOLD_PAGE_ORIGIN`; Funnel carries it only after `on --with-sold-page`, [SOLD_PAGE.md](SOLD_PAGE.md)) | served |
| `/v1/device` (the worker's API), `/v1/admin` (the JSON admin API), `/healthz`, anything else | `404` |
| any path with `..`, `%2e`, `%2f`, `%5c` or a backslash | `404` |

The private listener (`CLOUD_HOST`/`CLOUD_PORT`, 8443, behind the tailnet-only handler on 9444) is unchanged: the G10
worker, the admin API and the health check stay private on the tailnet. CDP never leaves the worker (P03), and live
browser frames are never stored or logged.

Hardening on the public listener only:

- `Strict-Transport-Security: max-age=31536000`, the dashboard's strict CSP with `frame-ancestors 'none'`,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin` on every answer,
  404s included.
- Cookies are `Secure`.
- The client address for the sign-in limits is the last `X-Forwarded-For` entry, which Funnel writes. This header is
  trusted on this listener only. `META_LISTER_TRUST_PROXY` still governs the private listener.
- A shorter idle limit: a session signed in on the public listener ends after `META_LISTER_PUBLIC_IDLE_MINUTES`
  (default 30) without a request there. Its token is deleted, so it stops working on both listeners. The last-use
  times live in the cloud's memory, so **a cloud restart signs every public session out**. A session signed in on the
  private (tailnet) listener counts as signed out on the public one; it is not ended.

## Preconditions (the cloud refuses to start without them)

- No 2FA precondition (owner decision 2026-11-21, D45): `META_LISTER_STAFF_2FA` may be `optional` (the default) or
  `required`; any other value stops the start. With `optional` the cloud logs one warning, `public dashboard without
  required 2FA (owner decision 2026-11-21, D45)`. A staff member may still switch 2FA on for their own login at
  `/admin/2fa`. **Later hardening step (recommended):** set `META_LISTER_STAFF_2FA=required`, restart the cloud, and every
  staff user then sets up an authenticator app right after the password, before any other page works.
- The sign-in attempt limits on (`META_LISTER_STAFF_LOGIN_MAX_FAILURES`, `META_LISTER_STAFF_LOCKOUT_MINUTES`; the
  defaults count).
- `META_LISTER_PUBLIC_LISTEN` is a loopback `host:port`, and `META_LISTER_PUBLIC_IDLE_MINUTES` (if set) is 1 to 1440.
- `META_LISTER_PUBLIC_LISTEN_CONTAINER` is `yes` or unset (task pub-2). With `yes` (the cloud runs in a bridge-network
  container), `META_LISTER_PUBLIC_LISTEN` may also be exactly `0.0.0.0:<port>`; no other non-loopback address is
  accepted (`10.0.0.5`, `::` and names are refused even with `yes`). The cloud then logs `public listener bound inside
  a container on <port>: publish it on host loopback only (-p 127.0.0.1:<port>:<port>)`. Without it, loopback only.

Any other value stops the start with exit `2`, before the database is opened. The `cloud features` line shows
`"public_dashboard":"on"` or `"off"` (and `"public_idle_minutes"` when on) and `"public_listen_container":true` or
`false`. When it is on, a `public dashboard listening` line
follows.

Before the owner approves, also check:

- Every staff password is strong and unique (12 characters is only the minimum; use a password manager). The basic login is password, attempt limits and lockout only.
- **Docker on cloudhost:** the pilot cloud runs in a container on Docker's bridge network, so it needs the steps in
  "Docker on cloudhost" below before switching on (task pub-2). Never host networking: it would let a public-facing
  process reach the host's loopback services.
- If remote sign-in links are used, `META_LISTER_REMOTE_SIGN_IN_ORIGIN=https://cloudhost.<tailnet>.ts.net:10000`
  (the same origin). Links then go to the public listener instead of the private one.

## Docker on cloudhost (task pub-2, RUN 2026-11-22)

**Measured 2026-11-22 00:37Z (session 98):** cloud upgraded ade1552 -> e2f119d (backup
`pre-upgrade-20261122-003636-ade1552-to-e2f119d`) with steps 1-5 below done in ONE upgrade (`cloud-run.args` gained
`arg -p` / `arg 127.0.0.1:8480:8480/tcp`; `cloud.env` gained `META_LISTER_PUBLIC_LISTEN=0.0.0.0:8480` and
`META_LISTER_PUBLIC_LISTEN_CONTAINER=yes`; the `.pre-pub-2` backups are kept). The rollback caveat was accepted: a
rollback of that one upgrade also puts back the pre-upgrade data. Checks: `docker port` 8480 -> 127.0.0.1:8480 only;
the LAN cannot reach :8480; on 8480 `/admin/login` 200 and `/v1/device`, `/v1/admin`, `/healthz` 404; the private 8443
and tailnet 9444 `/healthz` 200; the box reconnected.

The pilot cloud on cloudhost is the container `meta-lister-cloud` on Docker's bridge network. A listener on
127.0.0.1 inside the container cannot be reached by Funnel on the host, so the public listener binds `0.0.0.0:8480`
*inside* the container and Docker publishes it on the host's loopback only. Only Funnel (on the host) can then reach
it; the LAN and the tailnet cannot.

The image already running must accept `META_LISTER_PUBLIC_LISTEN_CONTAINER` (a commit with task pub-2) **before** the
lines below are added: if an upgrade fails, `upgrade-cloud.sh` rolls back to the old image with the same
`cloud-run.args` and `cloud.env`, and an image without pub-2 refuses `0.0.0.0:8480`, so the rollback would not start.
So first upgrade to a commit with pub-2 as usual (`docs/ops/PILOT_CLOUD.md`), then do these steps with the next
upgrade:

1. Back up both files: `cp -p ~/meta-lister-pilot/cloud-run.args ~/meta-lister-pilot/cloud-run.args.pre-pub-2` and
   `cp -p ~/meta-lister-pilot/cloud.env ~/meta-lister-pilot/cloud.env.pre-pub-2`.
2. In `~/meta-lister-pilot/cloud-run.args` (one docker argument per `arg` line), right after the two lines of the
   8443 mapping (`arg -p`, then `arg 0.0.0.0:8443:8443/tcp` or similar), add exactly these two lines:

   ```
   arg -p
   arg 127.0.0.1:8480:8480/tcp
   ```

   Never `0.0.0.0:8480` or a bare `8480:8480`: Docker opens those past the host firewall to every network.
3. Add to `~/meta-lister-pilot/cloud.env`:

   ```
   META_LISTER_PUBLIC_LISTEN=0.0.0.0:8480
   META_LISTER_PUBLIC_LISTEN_CONTAINER=yes
   ```

4. Recreate the container through the normal path: `bash upgrade-cloud.sh <new commit>`. `docker restart` is not
   enough, because Docker reads both files only when a script creates the container. `upgrade-cloud.sh` refuses a
   commit the cloud already runs ("nothing to upgrade"), so the change rides on an upgrade to a new commit.
5. Check: `docker port meta-lister-cloud 8480/tcp` prints only `127.0.0.1:8480`; `docker logs meta-lister-cloud`
   shows `public listener bound inside a container on 8480` and `"public_listen_container":true`; and on the host
   `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8480/admin/login` prints 200.
6. Then the switching-on commands below. `public-dashboard.sh on` and `check-exposure.sh --expect-public-dashboard`
   read `docker port meta-lister-cloud <port>/tcp` and refuse / FAIL unless every mapping is on `127.0.0.1` (or
   `[::1]`) with the same host port. A `0.0.0.0` or `[::]` mapping, another host port, no mapping, or a Docker that
   cannot be read is named in the message. Without Docker, or without that container, the checks are as before.

`ops/pilot-linux/cloud-lib.sh` `load_run_args` takes any number of `arg` lines (it refuses only `-d`, `--rm`,
`--name`, `BOOTSTRAP_ADMIN*` and a missing data mount), and `derive_run_args` writes one `-p` per published port, so
`upgrade-cloud.sh` and `rollback-cloud.sh` accept the second `-p` mapping unchanged. This was checked by reading the
code in pub-2, not run on cloudhost.

**Undo:** `sudo bash ops/net/public-dashboard.sh off` first. From then on nothing is public, and the listener is
reachable only on the host's loopback. Then remove the two env lines and the two `arg` lines again (or put back the
`.pre-pub-2` copies), and recreate the container at the next upgrade (`upgrade-cloud.sh <new commit>`). No script
recreates the container on the same image without an upgrade. `rollback-cloud.sh` recreates it at once but also puts
back the pre-upgrade data, so use it only when that loss is acceptable.

## Switching on (owner-approved live step, RUN 2026-11-22)

**Measured 2026-11-22 00:44Z (session 98; the owner asked Claude to do it when the cloudhost sudo password was not
available):** run as the cloudhost user `opsuser`, the Tailscale OperatorUser (`tailscale debug prefs`), after the
script's pre-checks by hand (port 10000 empty, no Funnel anywhere, the funnel flags present, 8480 `/admin/login` 200 and
`/healthz` 404, Docker mapping loopback only) and with the serve config saved first
(`~/meta-lister-pilot/serve-before-public-20261122T004317Z.json`): the script's own two commands
`tailscale funnel --bg --https=10000 --set-path=/admin/ http://127.0.0.1:8480/admin/` and the same for
`/remote-sign-in/`. Afterwards 443 and 9444 were unchanged and 10000 held exactly `/admin/` and `/remote-sign-in/`
with Funnel on. `check-exposure.sh --expect-public-dashboard` (as `opsuser`): PASS. From the internet through the Funnel
relay (203.0.113.11): `/admin/login` 200 ("Sign in � Meta Lister"); `/v1/device`, `/v1/admin`, `/healthz` and `/` 404;
9444 and 443 not reachable through the relay; HSTS, CSP, X-Frame-Options DENY, nosniff and Referrer-Policy present.
Basic login (no required 2FA, D45 as amended).

Since task doc-17 the script (`public-dashboard.sh on` and `off`) runs as root **or** as the Tailscale operator user
(when that user can also run `docker port` while the container exists); any other user is refused as before.
`check-exposure.sh` is read-only and was never root-only in the script itself; it needs `docker port` and
`tailscale` access (the operator user has both on cloudhost).

On cloudhost, as root or the operator user, after the cloud has started with the settings above:

```
sudo bash ops/net/public-dashboard.sh status
sudo bash ops/net/public-dashboard.sh on --owner-approved          # --port N if the listener is not on 8480
sudo bash ops/net/check-exposure.sh --expect-public-dashboard      # must say PASS
```

`on`:

- Refuses without `--owner-approved`.
- Refuses when Tailscale is not running, MagicDNS or HTTPS certificates are off, or `tailscale funnel --help` lacks
  `--bg`, `--https` or `--set-path`.
- Refuses when a Funnel is on for any port other than 10000 (443 carries another app on cloudhost), or when port
  10000 carries anything except the remote sign-in handler.
- Refuses when the Docker container `meta-lister-cloud` exists and publishes `<port>` anywhere but host loopback with
  the same port (see "Docker on cloudhost").
- Refuses unless `http://127.0.0.1:<port>/admin/login` answers 200 and `/healthz` answers 404 (the public listener's
  signature).
- Then clears port 10000 and runs:

  ```
  tailscale funnel --bg --https=10000 --set-path=/admin/ http://127.0.0.1:8480/admin/
  tailscale funnel --bg --https=10000 --set-path=/remote-sign-in/ http://127.0.0.1:8480/remote-sign-in/
  ```

- Checks that 443 and 9444 are exactly as before, and that 10000 carries exactly these two handlers with Funnel on.
  Any failure puts port 10000 back as it was (exit 1).
- Running it again changes nothing. It never runs `serve reset`, `funnel reset` or `--yes`.

`check-exposure.sh --expect-public-dashboard` reads the serve and Funnel config and changes nothing. It passes only
when:

- Port 10000 carries exactly `/admin/` and `/remote-sign-in/` to the same loopback port, with Funnel on.
- No other port has Funnel. 9444 carries the cloud tailnet-only.
- When the Docker container `meta-lister-cloud` exists, it publishes that port on `127.0.0.1` or `[::1]` only, with
  the same host port.
- From this machine through the public name, `/admin/login` answers 200; `/v1/device`, `/v1/admin` and `/healthz`
  answer 404; and `https://cloudhost.<tailnet>.ts.net:9444/healthz` still answers 200.

Without the flag, the same config FAILS and says so, so a forgotten public dashboard never passes silently.

Then check by hand from a phone on mobile data (a different network, as D39 requires):

- `…:10000/admin` shows the sign-in page.
- `…:10000/v1/device` and `…:10000/healthz` answer 404.
- Signing in with a password works (and asks for the authenticator code only for a user who switched 2FA on, or when `required`).

## Switching off

```
sudo bash ops/net/public-dashboard.sh off                         # removes everything on port 10000 (as opsuser, no sudo needed)
sudo bash ops/net/public-dashboard.sh off --keep-remote-sign-in   # then puts back /remote-sign-in/ alone (private listener)
sudo bash ops/net/check-exposure.sh                               # must say PASS
```

`off` touches only port 10000 and checks that 443 and 9444 are unchanged. It is safe to run any time. To stop the
cloud serving it at all, also remove `META_LISTER_PUBLIC_LISTEN` (in Docker also the other pub-2 lines, see "Docker on cloudhost") and
recreate the cloud (the start line then says
`"public_dashboard":"off"`).

Without the script, as the operator user: `tailscale funnel --https=10000 off`.

## Temporary Netlify address (live since 2026-12-03)

Owner, 2026-12-02: put it on a Netlify domain for now and make sure it is wired. Address:
**https://example-netlify-site.netlify.app/admin** (Netlify project `example-netlify-site`; files and deploy command in
`ops/netlify-front/` on branch `task/box2-live-run`). No cloud setting was changed for it.

- It forwards `/admin` and `/admin/*` only, to the public listener `https://cloudhost.example-tailnet.ts.net:10000`.
  MEASURED 2026-12-03 ~01:50Z: `/admin/login` 200 with the cloud's security headers and a Secure cookie; `/admin` 303
  to the login; an empty sign-in reaches the cloud (401); `/v1/device`, `/healthz`, `/remote-sign-in/x` 404.
- Does **not** work through it (not tested signed in): live pictures (Facebook sign-in from Accounts, the Browsers live
  view) use a WebSocket that Netlify does not forward; the Sold page `/sold`; salesperson sign-in links (they still open
  on the Funnel address).
- **Netlify ends TLS**, so dashboard traffic, passwords included, is readable by Netlify; with Funnel alone it was not.
  The sign-in limit sees Netlify's address for everyone who comes this way, so they share one limit.
- Remove: delete the project in Netlify. The Funnel address keeps working either way.

## Custom domain (documented only, needs owner input)

A name like `dashboard.<dealer-domain>` instead of the `ts.net` address is not built. It needs the owner to choose:

- the domain;
- the front: either **Cloudflare Tunnel** (Cloudflare's edge ends TLS and can read everything, including passwords
  and authenticator codes) or a **hosted reverse proxy** (a small VM that forwards to the tailnet; one more machine to
  patch).

Either way the same rules hold: only `/admin/*` and `/remote-sign-in/*` reach the public listener; never the private
listener, `/v1/*`, the worker or CDP; and the proxy must write `X-Forwarded-For` as its last hop.

## Open items

- The host steps above: RUN 2026-11-22 (see "Switching on"), owner-approved.
- Funnel's forwarding headers (`X-Forwarded-For` with the client's address, `Host` kept) are taken from Tailscale's
  reverse-proxy design and are not verified live. Check the audit entries of the first sign-in from outside.
- The Docker steps above (pub-2): RUN 2026-11-22 00:37Z on cloudhost in one upgrade (see "Docker on cloudhost").
- No script recreates the cloud container on the same image (`upgrade-cloud.sh` refuses the running commit), so the
  Docker change and its undo ride on the next upgrade.
- `ops/pilot-linux/remote-sign-in.sh` is still the 443 design (see `REMOTE_SIGN_IN.md`). On cloudhost use
  `public-dashboard.sh` or the 10000 commands by hand.
