# G10 offsite: the worker reaches the cloud over a private tailnet

Status: **scripts and STUB tests only. Every host step is NOT RUN.** Nothing in this document has been run on the G10,
its VM, cloudhost or the Tailscale admin console. The host steps (L1–L8) are for an owner-approved `ops` session
(session 98). Results stay testmarket only; O01/O02 remain unverified gates.

Tags used below:
- **VERIFIED (source)**: read in the primary source at the URL given (Tailscale's knowledge base or its source code).
- **STUB**: shown by the stub tests in `test/ops.net-*.test.ts` (fake `tailscale`, `systemctl`, `curl` on a limited
  PATH, temp folders). It proves what the scripts do with given inputs, not what a real tailnet does.
- **UNVERIFIED**: an inference, or a claim nobody has read in a primary source or checked on a host.

Owner decision D39 holds throughout: no exit node, no subnet routes, nothing routes Facebook traffic through
cloudhost, each box has its own revocable network identity, and `/admin` and the cloud API never become public
through the remote sign-in Funnel.

## 1. The decision

**HTTPS path: Tailscale Serve on cloudhost, port 9444, tailnet only, with cloudhost's own `ts.net` certificate.**
The worker's cloud address becomes `https://<cloudhost>.<tailnet>.ts.net:9444`.

- Serve shares a local service with the tailnet only; it is not public (VERIFIED (source):
  <https://tailscale.com/kb/1312/serve>). `https+insecure://` is a pseudo-protocol that proxies to a local HTTPS
  server without checking its certificate, so the local hop to the pilot cloud on `127.0.0.1:8443` (pilot CA
  certificate) works (VERIFIED (source): <https://tailscale.com/kb/1242/tailscale-serve>).
- The certificate for `<machine>.<tailnet>.ts.net` comes from Let's Encrypt and lasts 90 days (renewal by
  Serve itself: UNVERIFIED, check the expiry date on the host after 60 days). The names are published in Certificate Transparency logs (VERIFIED (source): <https://tailscale.com/kb/1153/enabling-https>).
  Publishing the box name `cloudhost` and the tailnet name is accepted; no dealership name goes into a host name
  (the boxes use `dreidas-<box>-vm`, and box names never get a certificate because they serve nothing).
- `NODE_EXTRA_CA_CERTS` only **adds** to Node's built-in root store (VERIFIED (source):
  <https://nodejs.org/api/cli.html#node_extra_ca_certsfile>); that store is Mozilla's, which holds the ISRG root
  Let's Encrypt chains to (UNVERIFIED for Node 22.23.4 itself; `set-worker-cloud-url.sh` checks with curl and the
  system store, and the worker's first heartbeat after the switch proves it for Node). So the existing
  `pilot-ca.conf` drop-in (`NODE_EXTRA_CA_CERTS=/etc/meta-lister/pilot-ca.crt`) stays in place and keeps the LAN path
  working as the rollback.
- `--bg` makes the Serve config persist across reboots and restarts of tailscaled (VERIFIED (source): kb/1242).

**Rejected: re-issuing the pilot CA for the tailnet name or the 100.x address.** The pilot CA is name-constrained to
private IP ranges and `localhost`, `lan`, `internal`, `home.arpa` (`scripts/pilot-ca.sh`, line 85). `100.64.0.0/10`
and `*.ts.net` are outside those constraints, so the CA itself would have to be rebuilt and redistributed to every
box, and the server certificate renewed by hand. Serve's certificate needs none of that.

**Why 9444.** 9443 was the first plan, but it is taken on the real cloudhost: Portainer publishes
`<cloudhost-tailnet-ip>:9443` (the tailnet address), so no cloud handler can exist there (`ss -ltn`, `docker ps` on cloudhost,
2026-11-20, session 98). 9444 is free there. It is not a Funnel port either: Funnel can listen only on ports 443, 8443
and 10000 (VERIFIED (source): <https://tailscale.com/kb/1223/funnel>), so a Serve handler on 9444 can never be made
public by a mistaken `tailscale funnel` command. 8443 is avoided on purpose: it is a Funnel port, and it is the
cloud's own Docker port. Done live on cloudhost, as the tailscale operator user:
`tailscale serve --bg --https=9444 https+insecure://127.0.0.1:8443` (`https://cloudhost.<tailnet>.ts.net:9444/healthz`
answered 200 with a publicly trusted certificate, from cloudhost and from the owner's PC); undo:
`tailscale serve --https=9444 off`.

**Why the remote sign-in Funnel is on 10000, not 443.** On the real cloudhost, `tailscale serve status` shows
`https://cloudhost.<tailnet>.ts.net:443` (tailnet only) proxying to `http://127.0.0.1:8470`: another app (the otherproject
dashboard). Funnel is switched on per `host:port` (section 2), so a Funnel on 443 would make that other app public.
The remote sign-in Funnel therefore uses port 10000, the one Funnel port nothing else uses there:
`tailscale funnel --bg --https=10000 --set-path=/remote-sign-in/ https+insecure://127.0.0.1:8443/remote-sign-in/`,
public origin `https://<cloudhost>.<tailnet>.ts.net:10000`. **Never run a `tailscale funnel` on 443 or 8443 on
cloudhost**, and never on a port that already serves something else.

**Worker placement: tailscaled runs inside the worker VM.** The VM sits on libvirt's NAT network
(`ops/host/create-vm.sh`, `--network network=default`, fixed address 192.168.122.10), so it has outbound internet
through the host and needs no inbound port. The VM gets its own identity, `dreidas-<box>-vm`, tag `tag:dreidas-box`.
The G10 host gets a **separate** identity, `dreidas-<box>-host`, same tag, used only for administration (ssh when
the VM's tailscale is broken). Either can be removed on its own. Nothing on the host routes for the VM.

## 2. The Funnel is per port, not per path

Question: can the remote sign-in Funnel on cloudhost share a port with a tailnet-only cloud handler?

**Answer: no. Funnel is switched on for a whole `host:port`, and every handler on that port is then public.**

- "If the most recent command to configure the port was `funnel`, then the port will be completely public"
  (VERIFIED (source): <https://tailscale.com/kb/1223/funnel>).
- A port cannot carry Serve (tailnet only) and Funnel (public) at the same time (VERIFIED (source): kb/1312).
- In the source, `AllowFunnel` is a map keyed by `host:port` (VERIFIED (source):
  <https://github.com/tailscale/tailscale/blob/main/ipn/serve.go>), and an incoming Funnel connection for a
  `host:port` is served by that port's whole web config, all paths
  (<https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go>, `HandleIngressTCPConn`) (VERIFIED (source)).

Consequence: the Funnel (port 10000) must carry **only** `/remote-sign-in/`, and the cloud goes on 9444, which is
never a Funnel port. Port 443 may carry other tailnet-only apps, never a Funnel. `ops/net/check-exposure.sh` checks exactly that, read-only, from `tailscale serve status --json` and
`tailscale funnel status --json`.

## 3. The scripts (STUB tested)

All in `ops/net/`. Each runs as root (`sudo`), prints what it did, exits 0 done, 1 a step failed, 2 refused
(nothing changed). None reads `secrets.env`, none prints a key.

| Script | Where | What |
|---|---|---|
| `enroll-vm.sh --hostname dreidas-<box>-vm (--auth-key-file F \| --auth-key-stdin)` | worker VM | joins the tailnet with `tag:dreidas-box`, enables tailscaled at boot, prints `tailscale status` |
| `enroll-host.sh --hostname dreidas-<box>-host (...)` | G10 host | the same, separate identity, administration only |
| `cloudhost-serve.sh [--off]` | cloudhost | serves the cloud tailnet-only on 9444; `--off` removes only that handler |
| `check-exposure.sh [--expect-cloud-off]` | cloudhost | read-only: PASS only if the Funnel carries nothing but `/remote-sign-in/` and the cloud is tailnet-only on 9444 |
| `set-worker-cloud-url.sh tailnet --url URL \| lan \| status` | worker VM | switches the worker's cloud address; `lan` is the rollback |
| `tailnet-policy.example.hujson` | admin console | example policy; **only the owner pastes it** |

### 3.1 Enroll (`enroll-vm.sh`, `enroll-host.sh`)

- The auth key comes from a file (`--auth-key-file`) or standard input (`--auth-key-stdin`), never the command line:
  the key is passed on to `tailscale up --auth-key=file:/dev/stdin`, which reads the named file
  (VERIFIED (source): <https://github.com/tailscale/tailscale/blob/main/cmd/tailscale/cli/up.go>, `file:` prefix read
  with `os.ReadFile`). Any key on argv (`--auth-key=...`, `--authkey`, a bare `tskey-...`) is refused (STUB).
- The command is `tailscale up --reset --auth-key=file:/dev/stdin --hostname=<name> --advertise-tags=tag:dreidas-box`.
  `--reset` puts every unnamed setting back to its default, so an exit node set earlier is not kept (VERIFIED
  (source): cli/up.go). Everything tailscale prints is filtered: any `tskey-...` becomes `tskey-REDACTED` (STUB: the
  key appears in no output and no file but its own, even when the fake tailscale echoes it).
- Refused before anything runs (STUB): `--exit-node`, `--exit-node-allow-lan-access`, `--auto-exit-node`,
  `--advertise-exit-node`, `--advertise-routes`, `--accept-routes`, `--snat-subnet-routes`.
- Refused when the device already uses or offers an exit node or routes (STUB). The state is read from
  `tailscale debug prefs` (`ExitNodeID`, `ExitNodeIP`, `AutoExitNode`, `AdvertiseRoutes`, `RouteAll`) and
  `tailscale status --json --peers=false` (`ExitNodeStatus`, `Self.ExitNodeOption`, `Self.PrimaryRoutes`)
  (VERIFIED (source): <https://github.com/tailscale/tailscale/blob/main/ipn/prefs.go>,
  <https://github.com/tailscale/tailscale/blob/main/ipn/ipnstate/ipnstate.go>,
  <https://github.com/tailscale/tailscale/blob/main/cmd/tailscale/cli/debug.go>). If one appears **after** joining,
  the script runs `tailscale down` and exits 1 (STUB).
- Running it again on an enrolled device with the right name and tag changes nothing (STUB). A device enrolled under
  another name is refused with the `tailscale logout` hint.
- Keys: the owner makes a **one-off, pre-approved, tagged** auth key per device in the admin console
  (<https://tailscale.com/kb/1085/auth-keys>), puts it in a root-only file (`install -m 600 /dev/null /root/ts.key`,
  then paste), runs the script, and deletes the file (`shred -u /root/ts.key`). Tagged devices have key expiry
  disabled by default (VERIFIED (source): <https://tailscale.com/kb/1068/tags>), so a box does not drop off the
  tailnet after 180 days.
- Install Tailscale on the VM and the host first, from Tailscale's Linux packages (<https://tailscale.com/download/linux>;
  the exact package steps for Ubuntu 24.04 are UNVERIFIED here, read them on the day). cloudhost already runs
  Tailscale for the remote sign-in Funnel.

### 3.2 DNS

The worker uses the MagicDNS name `<cloudhost>.<tailnet>.ts.net` (VERIFIED (source): <https://tailscale.com/kb/1081/magicdns>;
needed anyway because the certificate is for that name). A device's tailnet IP stays the same unless it is removed
and re-added (VERIFIED (source): <https://tailscale.com/kb/1033/ip-and-dns-addresses>). Fallback if MagicDNS
misbehaves inside the VM: pin the name in `/etc/hosts` to cloudhost's `100.x` address (from `tailscale status` on
the VM). The certificate check still passes, because it checks the name, not the address (UNVERIFIED on the host).

### 3.3 Serve on cloudhost (`cloudhost-serve.sh`)

- Checks first: tailscaled is `Running`, MagicDNS is on, HTTPS certificates are enabled for the tailnet
  (`Self.DNSName`, `MagicDNSEnabled`, `CertDomains` in `tailscale status --json`), 9444 is free or already exactly
  the cloud handler, and no Funnel is on for 9444. Otherwise it refuses (STUB).
- Runs `tailscale serve --bg --https=9444 https+insecure://127.0.0.1:8443` (VERIFIED (source): kb/1242 and
  <https://github.com/tailscale/tailscale/blob/main/cmd/tailscale/cli/serve_v2.go>), then checks the config again.
  If Funnel shows on for 9444, or the 10000 remote sign-in handler changed, it removes the 9444 handler again and
  exits 1 (STUB).
- Checks `https://<cloudhost>.<tailnet>.ts.net:9444/healthz` with a plain `curl`, **without** `--cacert`, so it
  passes only with a publicly trusted certificate (STUB).
- Never calls `tailscale funnel`, `serve reset` or `--yes` (STUB: no `funnel` call in any case).
- `--off` runs `tailscale serve --https=9444 off` and checks the `/remote-sign-in/` handler and its Funnel on 10000 are
  exactly as before (STUB).
- Undo: `sudo bash ops/net/cloudhost-serve.sh --off`.

### 3.4 Check the exposure (`check-exposure.sh`)

Read-only. PASS (exit 0) only when: the only Funnel port is 10000 and carries exactly `/remote-sign-in/` →
`https+insecure://127.0.0.1:8443/remote-sign-in/` (or no Funnel is on at all; a Funnel on 443 or 8443 is a FAIL, while
443 may carry other tailnet-only handlers); `/` on 9444 proxies to the cloud with
Funnel off (`--expect-cloud-off`: it is gone); nothing else is served (no other port, path, TCP forwarding, service or
foreground session). FAIL (exit 2) lists each problem. 1 when tailscale cannot be read. STUB: 12 handler
configurations plus TCP forwarding, services and foreground sessions; only the three read-only `tailscale` calls are
made. Run it after every change to Serve or Funnel on cloudhost.

### 3.5 Switch the worker's cloud address (`set-worker-cloud-url.sh`)

The worker does **not** read an address from its environment; it uses `cloud_url` in
`/var/lib/meta-lister-worker/identity.json` (same as `docs/ops/PILOT_CLOUD.md`, "When things change"). So `tailnet`:

1. refuses an address that is not `https://<name>.ts.net:9444` with no path, and refuses when tailscaled is not running;
2. checks `<url>/healthz` answers with a publicly trusted certificate (plain `curl`, no `--cacert`); if not, nothing
   is changed;
3. records the current LAN address once, in `/etc/meta-lister/worker-cloud-url.lan`;
4. writes `/etc/systemd/system/meta-lister-worker.service.d/30-tailnet.conf`: `[Unit] Wants=tailscaled.service`,
   `After=tailscaled.service`, `[Service] Environment=META_LISTER_CLOUD_URL=<url>` (a marker for the operator; the
   worker ignores it today, follow-up below);
5. sets `cloud_url` as the worker user (other identity fields untouched), `systemctl daemon-reload`, restarts the
   worker, and checks it is active; if not, it prints the rollback command.

`lan` removes the drop-in and puts the recorded LAN address back, after a `curl --cacert pilot-ca.crt` check (a
warning only if it does not answer from where the box is now). `status` prints the current address, which path it
is, and the recorded LAN address. `pilot-ca.conf` is never touched. Pairing and keys do not change (the device key
stays in `identity.json`). STUB: tailnet → again (no restart) → status → lan → lan → tailnet; 11 refusals that change
nothing; the rollback hint when the worker does not come back. `ops/vm/install-worker.sh` is not changed.

Undo: `sudo bash ops/net/set-worker-cloud-url.sh lan`.

### 3.6 Tailnet policy (`tailnet-policy.example.hujson`)

An example, **pasted by the owner only**, in the admin console (Access controls), after replacing the owner's
login. Syntax and tests: <https://tailscale.com/kb/1337/policy-syntax>. Tailscale denies what is not allowed.
- `tag:dreidas-box` → `tag:dreidas-cloud:9444` only (not 8443, 22, 443, nor another box). This matters: the cloud's
  Docker port `0.0.0.0:8443` also listens on cloudhost's tailnet interface (UNVERIFIED on cloudhost), and the
  policy is what keeps boxes off it.
- the owner's devices → ssh to the boxes, and ssh plus 9444 on cloudhost.
- the `funnel` node attribute only on `tag:dreidas-cloud`. Whether cloudhost already carries that tag or a user
  identity is UNVERIFIED; check in the admin console before pasting, and adjust the target.
- no `autoApprovers`, no `autogroup:internet`: no route and no exit node can be approved.
- `tests` assert the allowed and denied pairs, so a later edit that opens 8443 or ssh between boxes is caught (kb/1337).

## 4. Reconnection

What the sources and the repo say, and what is not known yet:

- **At boot**: the enroll scripts enable tailscaled (`systemctl enable --now tailscaled.service`, STUB). The VM has
  `--autostart` (`ops/host/create-vm.sh`). The worker unit waits for `network-online.target`, and the drop-in adds
  `After=tailscaled.service`. tailscaled being up does not mean the tailnet is reachable yet; that is covered by the
  next point.
- **Worker retries by itself**: the unit has `Restart=always`, `RestartSec=10`; inside the process a failed tick logs
  `worker tick failed` and tries again after the poll interval (`src/worker/runner.ts`). No blind external retry:
  that loop is the cloud poll, and attempts keep their unknown-outcome reconciliation.
- **Path selection**: Tailscale connects directly over UDP when it can and falls back to its DERP relays, and keeps
  re-checking for a better path (VERIFIED (source): <https://tailscale.com/kb/1257/connection-types>). So no inbound
  port is needed at the dealership or on a hotspot.
- **Tailnet addresses stay the same** when the local network changes (VERIFIED (source): kb/1033). The worker uses the
  name anyway.
- **After a DHCP change, a public-IP change or a network change (hotspot ↔ dealership)**: tailscaled is expected to
  notice the change and reconnect without a restart. That exact behaviour (how fast, and inside the VM behind libvirt
  NAT, where the VM sees no change at all when only the host's network changes) is **UNVERIFIED**: no primary page read
  states timings. L1, L2 and L4 measure it.
- **After an internet outage**: same; the worker's tick fails while the cloud is unreachable and succeeds again on its
  own. How long tailscaled takes to come back after a long outage is **UNVERIFIED**; L2 measures it.

## 5. Recovery and revocation

- Exit node or routes set by hand by mistake: `sudo tailscale set --exit-node= --exit-node-allow-lan-access=false
  --advertise-routes= --advertise-exit-node=false --accept-routes=false` (flag names to confirm with
  `tailscale set --help` on the day, UNVERIFIED), then `tailscale debug prefs` must show `ExitNodeID` empty and no
  `AdvertiseRoutes`.
- Revoke a box's network identity: remove the device on the admin console's Machines page. Revoking the auth key
  alone does not remove a device that already joined (VERIFIED (source): kb/1085). Revoke it in the cloud too:
  "Revoke box" on `/admin/devices`, or `admin revoke-device --device <device_id>`.
- Worker back on the LAN: `sudo bash ops/net/set-worker-cloud-url.sh lan`.
- Cloud off the tailnet: `sudo bash ops/net/cloudhost-serve.sh --off`, then `sudo bash ops/net/check-exposure.sh
  --expect-cloud-off`.
- Tailscale off on a box: `sudo tailscale down` (the box keeps its identity), or `sudo tailscale logout` (it loses it).

## 6. Known limits

- **Testmarket accounts keep the LAN testmarket address.** As `docs/ops/PILOT_CLOUD.md` ("When things change") says,
  existing testmarket accounts keep the address they were made with. Offsite, a testmarket on the dealership/home LAN
  is unreachable, so L3's "accounts READY" may need the testmarket reachable over the tailnet too. Follow-up.
- Remote sign-in rate limit behind Serve and Docker: every tailnet client may look like one address to the cloud
  (see `docs/ops/REMOTE_SIGN_IN.md`). Not changed here.
- `ops/net/` is not in the release bundle yet; until then copy it by hand. Follow-up.
- `shellcheck` was not run (not installed on the development PC; CI does not run it).

## 7. Host steps L1–L8 (all NOT RUN)

Preconditions for the session: owner approval in the issue; the owner pasted the policy (§3.6) and made one tagged
one-off key per device; Tailscale installed on cloudhost, the G10 host and the VM; `ops/net/` copied to each;
`cloudhost-serve.sh` and `check-exposure.sh` PASS on cloudhost; `enroll-host.sh` and `enroll-vm.sh` done;
`set-worker-cloud-url.sh tailnet --url https://<cloudhost>.<tailnet>.ts.net:9444` done in the VM. Each step writes its
real output into the session log. A step that fails is reported as failed, with the output.

Commands below run where the prefix says: `[gb]` cloudhost, `[host]` G10 host, `[vm]` worker VM, `[pc]` the owner's
PC or phone.

### L1. Hotspot: the device is online within 60 s with the right version — NOT RUN

1. Unplug the G10's Ethernet / leave the dealership Wi-Fi; join a phone hotspot (`[host] nmcli dev wifi connect <hotspot>`).
2. Note the time. Watch `[vm] journalctl -u meta-lister-worker -f` and `[vm] tailscale status`.
3. Open `/admin/devices` (from `[pc]` over the tailnet: `https://<cloudhost>.<tailnet>.ts.net:9444/admin/devices`).

Expected: `[vm] tailscale status` shows cloudhost; no `worker tick failed` after the switch settles; the device shows
**online** within 60 s (the dashboard counts a device online when its last heartbeat is under
`ONLINE_WITHIN_SECONDS` = 60 s, `src/cloud/dashboard/devices-page.ts`, line 15) and the release version on the page ("Release" column, from the heartbeat) is
the one installed (`[vm] readlink -f /opt/meta-lister-platform/current`). Record the seconds.
Undo: reconnect the original network.

### L2. Internet pulled for 5 minutes, then back — NOT RUN

1. Disconnect the uplink (`[host] nmcli networking off`, or unplug the router's WAN) for 5 minutes, timed.
2. Reconnect; watch the device page and `[vm] journalctl -u meta-lister-worker -f`.

Expected: during the outage the page shows the device offline after 60 s and the journal shows `worker tick failed`
at the poll interval (no crash loop); within a few minutes after the internet returns, the device is online again
with no manual step. Record the seconds to online. Undo: `nmcli networking on`.

### L3. Reboot: worker and accounts READY again — NOT RUN

1. `[host] sudo systemctl reboot`.
2. After boot: `[host] virsh list` (VM running), `[vm] systemctl is-active tailscaled meta-lister-worker`,
   `[vm] tailscale status`, `[vm] sudo bash ops/net/set-worker-cloud-url.sh status`.

Expected: both active; `status` says `(tailnet)`; the device online on the page; the accounts READY on the dashboard.
If an account is not READY only because its testmarket is on the LAN, record that (§6), not a failure of the tailnet.
Undo: none needed.

### L4. Network change — NOT RUN

1. While online on the dealership/home network, switch the host to the hotspot without rebooting (or back).
2. Watch as in L1.

Expected: online again within 60 s of the new network coming up; `[vm] tailscale status` shows the connection
(direct or `relay "<region>"`; either is fine, kb/1257). Record the time and the connection type. Undo: switch back.

### L5. Remote administration with the owner's PC off — NOT RUN

From another owner device on the tailnet (a laptop, with the owner's PC shut down), off the dealership network:
1. `ssh <user>@dreidas-<box>-host` and `ssh <user>@dreidas-<box>-vm` (OpenSSH over the tailnet; Tailscale SSH is not
   used).
2. Diagnostics (the list in `docs/ops/PILOT_OPERATIONS.md` §3.1): `[gb] admin diagnose` (or the `/admin` pages),
   `[host] bash ops/host/check-network.sh`, `[vm] bash ops/release/preflight-vm.sh`,
   `[vm] journalctl -u meta-lister-worker -n 100`.
3. Upgrade: `[vm] sudo bash ops/vm/install-worker.sh <tarball>` with a testmarket release; then rollback:
   `[vm] sudo bash ops/vm/rollback-worker.sh`.

Expected: both ssh sessions open; diagnostics print; the upgrade installs and the device shows the new version, and
the rollback brings back the old one; no step needs the owner's PC. Undo: `rollback-worker.sh` (already part of the
step).

### L6. Remote sign-in link from a non-home network — NOT RUN

1. On cloudhost, follow "Interaction with the remote sign-in Funnel" in `docs/ops/REMOTE_SIGN_IN.md` to turn the
   Funnel on while the cloud handler stays on 9444.
2. Make a link for a **test** account; open it on a phone on mobile data; complete the sign-in on the testmarket.

Expected: the link page opens and the live screen works end to end; `[gb] sudo bash ops/net/check-exposure.sh` PASS
before and after. Undo: `bash ops/pilot-linux/remote-sign-in.sh off`, then `check-exposure.sh` PASS.

### L7. From outside the tailnet only `/remote-sign-in/` answers — NOT RUN

From a device **not** on the tailnet (phone on mobile data, Tailscale off), with the Funnel on:
- `https://<cloudhost>.<tailnet>.ts.net:10000/remote-sign-in/` → the link page;
- `https://<cloudhost>.<tailnet>.ts.net:10000/admin/login`, `/healthz`, `/v1/admin/accounts` → 404 or not served;
- `https://<cloudhost>.<tailnet>.ts.net/` (port 443, the other app) → does not connect from outside the tailnet;
- `https://<cloudhost>.<tailnet>.ts.net:9444/healthz` → does not connect (the name's public address is Funnel's
  relay, which does not listen on 9444; UNVERIFIED until run);
- `https://<cloudhost>.<tailnet>.ts.net:8443/` → does not connect.

Expected: exactly as listed; `[gb] check-exposure.sh` PASS. Undo: `remote-sign-in.sh off`.

### L8. The VM's public IP is the local network's (no exit node) — NOT RUN

1. `[vm] curl -fsS https://api.ipify.org` and `[host] curl -fsS https://api.ipify.org`; compare with the local
   router's public IP (or the hotspot's).
2. `[vm] tailscale debug prefs` and `[vm] tailscale status --json --peers=false`.

Expected: the VM's public IP equals the host's and the local network's (libvirt NAT), and differs from cloudhost's;
`ExitNodeID` empty, no `AdvertiseRoutes`, `RouteAll` false, no `ExitNodeStatus`. If the IP is cloudhost's: stop,
`tailscale down` in the VM, and follow §5. Undo: none needed.

## 8. Sources

Tailscale knowledge base (read for this task):
- <https://tailscale.com/kb/1223/funnel> (Funnel; ports 443, 8443, 10000; per-port public; node attribute)
- <https://tailscale.com/kb/1312/serve> (Serve is tailnet only; Serve and Funnel on one port)
- <https://tailscale.com/kb/1242/tailscale-serve> (`--bg`, `https+insecure`, `off`, `status --json`)
- <https://tailscale.com/kb/1153/enabling-https> (Let's Encrypt, 90 days, CT logs)
- <https://tailscale.com/kb/1068/tags> (tags; key expiry off for tagged devices)
- <https://tailscale.com/kb/1085/auth-keys> (one-off, pre-approved, tagged keys; revoking a key keeps joined nodes)
- <https://tailscale.com/kb/1257/connection-types> (direct and relayed connections)
- <https://tailscale.com/kb/1033/ip-and-dns-addresses> (stable tailnet addresses)
- <https://tailscale.com/kb/1081/magicdns> (MagicDNS names)
- <https://tailscale.com/kb/1337/policy-syntax> (policy syntax, tests, default deny)

Tailscale source (github.com/tailscale/tailscale, `main`):
- `cmd/tailscale/cli/serve_v2.go`, `cmd/tailscale/cli/up.go`, `cmd/tailscale/cli/debug.go`
- `ipn/serve.go` (`ServeConfig`, `AllowFunnel`), `ipn/ipnlocal/serve.go` (`HandleIngressTCPConn`)
- `ipn/ipnstate/ipnstate.go` (status JSON fields), `ipn/prefs.go` (prefs fields)

Node.js: <https://nodejs.org/api/cli.html#node_extra_ca_certsfile>.
