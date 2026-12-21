# Box preparation: one box, ready to ship to a dealership

Status: **the script and checks are STUB-tested only. Every step on the real G10, its VM, the tailnet admin console,
the cloud and Facebook below is NOT RUN**: each is a session 98 procedure for an owner-approved session at the box.
Results stay testmarket only; O01/O02 stay unverified gates. Every Facebook path and phrase here is UNVERIFIED
against live Facebook.

Tools: `ops/host/prepare-box.sh` (the steps in order, plus read-only checks) and `ops/host/privacy-sanitize.sh` (the
shipping privacy gate). `prepare-box.sh` adds no install logic: it runs the existing scripts in order. `prepare-box.sh
plan` prints the order without running anything. Tests: `test/ops.prepare-box.test.ts`,
`test/ops.privacy-sanitize.test.ts`, `test/ops.check-network.test.ts` (STUB results).

## 1. What makes a box unique (and what must never travel)

Each box gets, at preparation, typed by the preparer when the script asks:

- its own **pairing code**, made for its dealership (`meta-lister-admin.mjs pairing-code --dealership <id>
  --device-name dreidas-<box>-vm`; it works once, for 15 minutes);
- its own **tailnet identities**, `dreidas-<box>-host` and `dreidas-<box>-vm`, each from a one-off, tagged key the
  owner makes in the admin console (docs/ops/G10_OFFSITE.md);
- its **dealership binding**: `prepare-box.sh vm` stops if the pairing names another dealership.

Nothing reusable (the release tarball, the repo, a VM image or snapshot, a cloud-init seed, a settings file, the
shell history) may carry a Facebook password, a shared tailnet key, an extension licence or a signed-in profile.
The script refuses a code or key on the command line or in the environment (exit 2), and every run starts and ends
with a secret scan that names any file holding a tailnet key or a pairing code, never its content.

## 2. Checklist (one line per step; tick and initial)

| # | Where | Step | Command | Result |
|---|---|---|---|---|
| 1 | G10 host | Host setup, VM, tailnet identity, network report, host record | `sudo bash prepare-box.sh host --box <box> --ssh-key-file <keys.pub> [--grow-root]` | NOT RUN |
| 2 | G10 host | USB Ethernet adapter fitted, cable route preferred, Wi-Fi fallback (section 4) | `sudo netplan try --timeout 120`, then `bash check-network.sh` | NOT RUN |
| 2a | G10 host | Built-in Ethernet port: `setup-host.sh` step 6 installs the HWE kernel (reboot when asked, then run step 1 again); the cable gets DHCP and wins over Wi-Fi (section 4) | `ip -br addr` shows `eno1` UP with an address; `bash check-network.sh` shows no `NO DRIVER BOUND` | NOT RUN |
| 2b | G10 host | Dealership Wi-Fi added on site: rerun `sudo bash ~/ship-network.sh`, type the Wi-Fi name at step 2 (section 5) | `bash check-network.sh` | NOT RUN |
| 3 | worker VM | Worker install, tailnet identity, pairing (code typed), dealership check, cloud over the tailnet | `sudo bash prepare-box.sh vm --box <box> --release <tarball> --cloud <url> --tailnet-url <url> --dealership <id> --accounts <file>` | NOT RUN |
| 4 | worker VM | Salesperson profiles clean | `sudo bash prepare-box.sh --check profiles --accounts <file>` | NOT RUN |
| 5 | both | Shipping privacy gate a) to g) (section 7), g) PASS `--on vm` and `--on host` | `bash privacy-sanitize.sh plan` | NOT RUN |
| 6 | both | No key or code stored | `sudo bash prepare-box.sh --check secrets` | NOT RUN |
| 7 | worker VM | Shipping manifest written and printed (section 3) | `sudo bash prepare-box.sh manifest --box <box> --preparer <name>` | NOT RUN |
| 8 | G10 | Physical security (section 6): BIOS admin password, boot order locked, no console auto-login | by hand | NOT RUN |
| 9 | both | Verified Store publishing: one owner-approved listing published through the Chrome Web Store build, its outcome verified (testmarket only; O01/O02 stay closed) | proven by OWNER_LIVE_TEST.md section 5, with PILOT_FACEBOOK_GATE.md and CYCLE2_HEADED_RUNBOOK.md section 8 | NOT RUN |
| 10 | both | Restart recovery: after a power cut and a reboot the VM, the worker and the signed-in accounts come back by themselves | proven by G10_DAY1_RUNBOOK.md sections 6 and 13, G10_OFFSITE.md L3, RESCUE.md ("The box stays off after a power cut") | NOT RUN |
| 11 | both | Reconnect after a move to an external network (not the owner's home network), an internet outage and a network change | proven by G10_OFFSITE.md L1, L2 and L4 | NOT RUN |
| 12 | owner | Remote maintenance with the owner's PC off: ssh to the host and the VM over the tailnet, diagnostics, an upgrade | proven by G10_OFFSITE.md L5 | NOT RUN |
| 13 | dealership | Safe on-site onboarding: each salesperson signs in to an own isolated profile, by the authorized steps only, no challenge bypassed | proven by gate f), DEALERSHIP_ONBOARDING.md and REMOTE_SIGN_IN.md | NOT RUN |
| 14 | owner | Sign-off (section 8) | by hand | NOT RUN |

`--accounts <file>`: one salesperson account id per line with its status, for example `acc-sales-1
PENDING_ENROLLMENT`; lines starting with `#` are notes. A step that fails can be resumed with `--from <step>`.

**SHIP READY** means checklist lines 1 to 14 are ticked, each with its real result: lines 9 to 13 are the rest of
the milestone (Store publishing, restart recovery, external-network reconnect, remote maintenance, safe on-site
onboarding), proven where each line points, and none of them is proven by this document or its STUB tests. Not part
of SHIP READY, delivered after the box is installed: the inbox, AI replies, GHL, several accounts per salesperson,
the unattended posting policy and the retire wiring.

## 3. Shipping manifest (no secrets)

`prepare-box.sh manifest` writes `dreidas-<box>-manifest.txt` and prints it. It holds ids and versions only, and
refuses to write anything that looks like a key or a code:

```text
Dreidas box shipping manifest (prepare-box.sh v1): ids and versions only
box: <box>
release: meta-lister-platform-<version>-<git sha>
release version: <version> (git <sha>)
extension tree sha256: <64 hex characters, from RELEASE.json>
worker version: <version>
tailnet device: dreidas-<box>-vm (host: dreidas-<box>-host)
device id: <device id from the pairing>
dealership id: <dealership id>
date: <UTC time>
preparer: <name>
```

The manifest goes in the box and to the owner. It never holds the pairing code, a tailnet key, the device's private
key or any account's sign-in.

## 4. Network: USB Ethernet first, Wi-Fi as fallback

### Built-in Ethernet port: measured on the real G10 host (session 98, 2026-11-21 ~00:00Z, read only)

- Host: GMKtec NucBox_G10 Pro, Ubuntu 24.04.5, kernel 6.8.0-149-generic.
- Built-in Ethernet: Realtek RTL8125 2.5GbE `[10ec:8125]` rev 0c. The kernel log says
  `r8169 0000:02:00.0: error -ENODEV: unknown chip XID 689`, so no Ethernet interface exists (only `wlp1s0`).
- **Fixed on 2026-11-29 (measured on the real G10 host, no Facebook):** the Ubuntu HWE kernel
  `linux-generic-hwe-24.04` (7.0.0-44) drives the port (`RTL8125D, XID 689`) as `eno1` at 1 Gbps. The netplan file
  `70-dreidas-wired.yaml` (match `en*`, DHCP, metric 100) covered it with no change, and Wi-Fi took over when the
  cable was pulled (docs/ops/G10_NETWORK.md, section 7). `setup-host.sh` step 6 now installs this kernel on every G10; on a box that is
  not yet running it, the script and `prepare-box.sh host` stop with exit 3: reboot, then run the same command again.
- `r8125-dkms` 9.011.00 was not needed (it does not know this chip; G10_NETWORK.md option C).
- A USB Ethernet adapter (RTL8153 or AX88179, table below) is now optional: a second port, or a fallback if a future
  board's built-in port has no driver.
- Tailscale: host `<box1-host>` and VM `<box1-vm>` joined, key expiry disabled on both, no exit node, no
  routes.
- `ship-network.sh` step 2 (dealership Wi-Fi) was skipped on 2026-11-20: the box knows only the owner's home Wi-Fi.

The G10's own RTL8125 port has no working driver on the 6.8 kernel (docs/ops/G10_NETWORK.md). A USB Ethernet adapter
avoids any kernel change. `ops/host/netplan-usb-ethernet.yaml` matches the adapter by its driver (not its name) and
gives it route metric 100; the Wi-Fi route keeps metric 600, so the cable wins while it has a link and Wi-Fi carries
the traffic without it. D39 holds: the box uses the dealership's own internet, no exit node, no subnet routes.

Adapter chips with a driver in the Ubuntu 24.04 kernel 6.8 (the purchase is the owner's):

| Chip | Speed | Driver | Primary source |
|---|---|---|---|
| Realtek RTL8153 | 1 Gb | `r8152` | kernel v6.8 `drivers/net/usb/r8152.c` device table, `USB_DEVICE(VENDOR_ID_REALTEK, 0x8153)`; `drivers/net/usb/Kconfig` `USB_RTL8152` ("Realtek RTL8152/RTL8153 Based USB Ethernet Adapters") |
| Realtek RTL8156 | 2.5 Gb | `r8152` | the same table, `USB_DEVICE(VENDOR_ID_REALTEK, 0x8156)`; v6.8 also has `rtl8152_cfgselector_choose_configuration`, which picks the vendor mode `r8152` drives |
| ASIX AX88179 | 1 Gb | `ax88179_178a` | kernel v6.8 `drivers/net/usb/ax88179_178a.c`, `USB_DEVICE_AND_INTERFACE_INFO(0x0b95, 0x1790, ...)` ("ASIX AX88179 10/100/1000"); Kconfig `USB_NET_AX88179_178A` |

- Kernel source: https://github.com/torvalds/linux/blob/v6.8/drivers/net/usb/r8152.c,
  https://github.com/torvalds/linux/blob/v6.8/drivers/net/usb/ax88179_178a.c and
  https://github.com/torvalds/linux/blob/v6.8/drivers/net/usb/Kconfig (VERIFIED: read on 2026-11-18).
- Ubuntu builds them as modules: the noble kernel's `debian.master/config/annotations` sets `CONFIG_USB_RTL8152`,
  `CONFIG_USB_NET_AX88179_178A` and `CONFIG_USB_NET_CDC_NCM` to `m` on amd64
  (https://git.launchpad.net/~ubuntu-kernel/ubuntu/+source/linux/+git/noble/plain/debian.master/config/annotations,
  VERIFIED: read on 2026-11-18).
- They are not in the generic inclusion list (`debian.master/control.d/generic.inclusion-list` has no
  `drivers/net/usb`), so they ship in `linux-modules-extra-6.8.0-*-generic`. `linux-image-generic` depends on that
  package on amd64 (`linux-meta` noble `debian/control.d/generic`, VERIFIED: read on 2026-11-18). Whether the G10 has
  it installed is UNVERIFIED: `modinfo r8152` on the host shows it (NOT RUN).
- That any given adapter, and its USB port on the G10, works is UNVERIFIED until the session 98 test. A product's box
  rarely names its chip: buy one whose listing names RTL8153, RTL8156 or AX88179.

Session 98 (NOT RUN), on a network that is not the owner's home network (a phone hotspot or a second router):

```bash
sudo install -m 600 netplan-usb-ethernet.yaml /etc/netplan/50-usb-ethernet.yaml
sudo netplan try --timeout 120          # press Enter only once the connection is checked
bash check-network.sh                   # expect: "USB Ethernet: enx.... driver r8152, link yes, ..., carries the default route (metric 100)"
ip route show default                   # the USB route (metric 100) above the wlp1s0 route (600)
# pull the cable: Wi-Fi carries the traffic; plug it back: the cable wins again
```

Undo: `sudo rm /etc/netplan/50-usb-ethernet.yaml && sudo netplan apply`. The HWE kernel (G10_NETWORK.md, option A)
stays a later option for the built-in port.

### Ship network step (`ops/host/ship-network.sh`, once per box, before it ships)

The owner runs it once on the G10 host, with the host's sudo password, after the host is set up and before the box
ships. It puts wired DHCP on any `en*` port (a USB Ethernet adapter plugged in later included) ahead of Wi-Fi, optionally
adds the dealership's Wi-Fi next to the existing one (asked; Enter skips; the password is read hidden and goes only to
a root-only netplan file), and installs Tailscale on the host for administration (D39: no exit node, no routes),
printing a login link. It backs up `/etc/netplan` first and puts it back if a step fails. From the owner's PC, through
cloudhost:

```bash
scp -J <user>@cloudhost ops/host/ship-network.sh metalister@<host lan ip>:
ssh -t -J <user>@cloudhost metalister@<host lan ip> sudo bash ship-network.sh
```

The owner opens the printed login link and approves the host. The worker VM joins the same way, not by an auth key
while the tailnet has no tags or policy: in the VM run `sudo tailscale up --reset --hostname=dreidas-<box>-vm` and
approve the printed link in the admin console. The cloud address the VM then uses is
`https://<cloudhost>.<tailnet>.ts.net:9444` (docs/ops/G10_OFFSITE.md). Undo: copy the backup folder it prints back into
`/etc/netplan`, run `sudo netplan generate && sudo networkctl reload`, and `sudo tailscale logout` for the host.

Wi-Fi at the dealership works only if its network name and password were set on the box before shipping. They are
the dealership's, typed on the box, never in the repo or the manifest. The cable needs nothing.

## 5. On site: the owner's team with the box

The owner's team works on the box at Founder B's (owner, 2026-11-20): it is not hands-off plug and play, and the team has
access to polish and fix things there. Founder B alone is not the plan.

1. Put the box where section 6.1 says, and plug in the power.
2. Connect it first. Dealership Wi-Fi: on the host rerun `sudo bash ~/ship-network.sh` and type the dealership's Wi-Fi
   name at step 2 (the password is read hidden). A cable works only once the built-in port has a driver (section 4)
   or with a USB Ethernet adapter fitted.
3. Confirm both machines (`<box1-host>`, `<box1-vm>`) show online in Tailscale.
4. The salespeople's sign-in and consent: the owner's team handles the names and the consent text (owner,
   2026-11-20); sign-in follows REMOTE_SIGN_IN.md.
5. Then the D43 policy per account (DECISIONS_AND_NONNEGOTIABLES.md).

Reconnection facts (session 98, 2026-11-22; the box was shut down cleanly for shipping, so the cloud shows
DEVICE_OFFLINE for dev_0mw6bg93a33385620bb2d1b82 until power-on; that is expected):
- No re-pairing: the worker identity is kept (cloud `https://cloudhost.<tailnet>.ts.net:9444`, dealership
  `dlr_0mw6bg39t56f02a3054865395`, device `dev_0mw6bg93a33385620bb2d1b82`). The VM autostart is enabled.
- Tailscale: <box1-host> <box1-host-tailnet-ip>, <box1-vm> <box1-vm-tailnet-ip>, key expiry disabled on both.
- Network: the host knows only the owner's home Wi-Fi. Add the dealership Wi-Fi with `ship-network.sh` step 2, or fit a
  USB Ethernet adapter (the built-in RTL8125 port has no driver on kernel 6.8).
- Rollbacks: worker 4063382 kept in `/opt/meta-lister-platform/releases`; VM snapshot `clean-s11-20261121`.
- On site at Pilot Dealer, install the from-cloud Facebook drop-in
  (`ops/vm/meta-lister-worker.service.d/20-pilot-facebook.conf.from-cloud`, installed once as
  `/etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf`, its three extension values filled from
  the release's RELEASE.json) together with the set-aside `/root/s11-dropins-set-aside/30-store-bg-scene.conf.<UTC
  time>` (installed as `30-store-bg-scene.conf`). The file's header gives the steps and the rollback.
- Adding a salesperson is dashboard-only (D47): add the account and turn Facebook posting on for it in the dashboard.
  The box's drop-in names no account (`META_LISTER_FACEBOOK_ACCOUNTS=from-cloud`), so nothing on the box changes; the
  worker refuses any Facebook job the cloud did not claim with that account's switch on, before it opens a page.

## 6. Physical security for an unencrypted box (D23)

D23 (no disk encryption on the pilot box, DEFAULT_APPLIED) means anyone who takes the box can read the disk: the
salespeople's browser sessions and the device's key are protected only by where the box stands.

1. **Placement**: a locked room or a locked cabinet with airflow, not on a desk or the showroom floor. Write down
   where it is and who has the key.
2. **BIOS**: set an admin (supervisor) password, put the internal disk first in the boot order and turn off booting
   from USB and the network, so nobody can boot another system to copy the disk. The password goes to the owner's
   password manager, not the repo or the manifest. (BIOS menu names on the G10 are UNVERIFIED.)
3. **No console auto-login**, on the host and in the VM: a screen and keyboard give a login prompt only. Check with
   `systemctl cat getty@tty1.service | grep -i autologin` (expect nothing; NOT RUN).
4. **If the box is lost or stolen**, in this order, the same day:
   1. tailnet: remove `dreidas-<box>-host` and `dreidas-<box>-vm` on the admin console's Machines page (revoking the
      key alone does not remove a joined device; G10_OFFSITE.md);
   2. cloud: "Revoke box" on `/admin/devices`, or `node ops/tools/meta-lister-admin.mjs revoke-device --device <id>`
      (it also cancels the box's queued jobs);
   3. Facebook: each salesperson signs out of the box's session in Facebook's settings, "Where you're logged in"
      (UNVERIFIED wording), and changes the password if anything looks wrong;
   4. pairing: the replacement box pairs with a new code (`pairing-code`); revoke any unused code with
      `revoke-pairing-code --id <reference>`.
5. **TPM2 disk unlock (evaluated, not applied)**: encrypting the disk with a key sealed in the TPM2 chip
   (`systemd-cryptenroll --tpm2-device=auto`) would let the box unlock itself at boot and keep a stolen disk
   unreadable. It is not applied here: it means reinstalling or re-encrypting the disk, and a firmware or boot change
   can make the TPM refuse the key, which stops the unattended reboot until someone types a recovery key at the box.
   It is a later change, to test on a spare box first, with the recovery key kept by the owner.

## 7. Shipping privacy gate (S11)

The owner's live tests ran on this G10 with the owner's own Facebook account. Before the box goes to Founder B, every
trace of that account leaves it; only sanitized evidence is kept. `privacy-sanitize.sh` runs each step as a dry run
unless given `--apply`, and never prints a file's content. All steps are NOT RUN (session 98, after the owner's live
tests).

| Step | What | Command | Undo |
|---|---|---|---|
| a) | Copy the sanitized evidence off first; the scan names files with a key, token, cookie, code or browser database; a person checks every file for names, photos and message text. Raw copies stay off the repo. | `privacy-sanitize.sh evidence --check <dir>` | read only |
| b) | Cloud: with `--device`, revoke the device first (it ends the box's open sign-ins and their sign-in links; the box then pairs again for its dealership), then disable the owner's pilot account through the existing path. Without `--device`, cancel any open sign-in of the account by hand first (Accounts page, "Sign in this account", "Cancel sign-in"): that ends its sign-in link, and `disable-account` refuses with 409 ENROLLMENT_OPEN while one is open, so a disabled account has no live link. Turn Facebook posting off for the account in the dashboard (D47), and the cloud's `META_LISTER_PILOT_FACEBOOK_ACCOUNT` no longer names it. Audit entries stay. | `privacy-sanitize.sh cloud --account <id> [--device <id>] --apply` | `enable-account`; a revoked device has none |
| c) | Facebook, the owner by hand: end the G10's session in "Where you're logged in" (UNVERIFIED wording). | by hand | none |
| d) | Box, in the VM, worker stopped (`sudo systemctl stop meta-lister-worker`). The dry run changes nothing: it counts the account's journal rows and lists the worker's screenshots by names and sizes, never their content. Each run refuses and changes nothing while a journal row of the account is not final, not reported, or an UNKNOWN no check settled (settle them first, below; for an UNKNOWN no check can settle, the owner's decision path `--owner-accepts-unknown`, below). `--apply` then deletes the account's journal rows (deleted securely, the file compacted; other accounts' rows stay); the owner's profile goes under its anchor lock and profile lock, as the worker takes them (docs/ops/PROFILE_LOCKS.md), and with it the extension activation; then the anchor, Xvfb and temp leftovers, the screenshots in `/var/lib/meta-lister-worker/evidence` (the folder stays), the pilot drop-in (and the store background drop-in `30-store-bg-scene.conf` with it, moved to `/root/s11-dropins-set-aside/` with a UTC time suffix, because the worker refuses `META_LISTER_STORE_BG_SCENE` without the pilot drop-in; on site put it back with the from-cloud drop-in, section 5). A from-cloud `20-pilot-facebook.conf` names no account, so it stays, and `30-store-bg-scene.conf` stays with it, log lines naming the account (gzip-rotated logs too) and the systemd journal's older entries (through journalctl only). It refuses while the worker, a browser or Xvfb runs, or without `--evidence-copied`, and prints the sanitize time. The id is typed when asked. | `sudo bash privacy-sanitize.sh box`, then `sudo bash privacy-sanitize.sh box --apply --evidence-copied` | none: a) comes first |
| e) | VM snapshots, on the host: list every snapshot (those after 2026-11-17 16:59Z, and any whose time cannot be read, are marked as able to hold the owner's profile); the owner approves a list of names; only those are deleted; one clean snapshot is taken after. cloudhost backups hold the cloud database only (accounts, jobs, audit), no browser state. | `sudo bash privacy-sanitize.sh snapshots`, then `--approved <file> --apply` | none |
| f) | Clean Pilot Dealer staff profiles: their accounts are PENDING_ENROLLMENT with isolated, never-signed-in profiles. Nobody signs in before the box is at Pilot Dealer. | `sudo bash prepare-box.sh --check profiles --accounts <file>` | not needed |
| g) | Read-only check, run twice: `--on vm` in the worker VM (profiles, Facebook or Google sign-in data, extension storage, anchors, screenshots, the worker's journal, settings, logs) and `--on host` on the G10 host (snapshots, settings, logs). FAIL on any profile not a listed clean PENDING_ENROLLMENT one, sign-in data, extension storage, a leftover anchor, a screenshot left (a count only), a journal file naming the removed account, a snapshot older than the sanitize or whose time cannot be read, a setting or log line naming the removed account, and on anything it could not read. PASS or FAIL per item, NOT HERE for the other place's items, no content. Both runs must PASS. | `sudo bash privacy-sanitize.sh check --on vm --accounts <file> --sanitized-at <time from d>` in the VM, the same with `--on host` on the host | read only |

The removed account's id is typed when asked, never put on the command line: sudo writes the command line to the
journal and `auth.log`, so an id given there would make the logs item fail. g) asks for the id first, then any names
the account used (its handle, its display name), one per line, an empty line ending the list; none is ever printed.
g) reads gzip-rotated logs, and xz, bzip2 and zstd ones when that tool is installed (`xz`, `bzip2`, `zstd`); a log in another format (lz4, compress), one whose tool is missing, or one it cannot read or decompress, is a FAIL to check or remove
by hand. The journal is read through `journalctl` only; its binary files under `/var/log/journal` are never read or
rewritten as text. g) needs sudo: a place it cannot read is a FAIL, never a PASS.

**Settle the account's journal rows first (before a), session 98, NOT RUN).** The worker's journal
(`/var/lib/meta-lister-worker/journal.db`) keeps one row per attempt. d) deletes the account's rows only when each one
is final, reported to the cloud and, if its outcome was UNKNOWN, settled by a check; otherwise it refuses and changes
nothing, so an unknown outcome is never erased. Do this before a), while the account is still enabled, so anything the
checks save is copied off with the rest:

1. Cloud, **Dealerships** page: "Pause work" for the box's dealership. Listing and reply jobs then wait; the checks
   still run (they change nothing on Facebook).
2. VM: `sudo systemctl stop meta-lister-worker`, then the d) dry run `sudo bash privacy-sanitize.sh box`, typing the id
   when asked. It opens the journal read only and prints a read-only count of the account's rows that are not final,
   not reported, or UNKNOWN with no check that settled them, never a row. If it does not refuse, go on with a).
3. If it refuses: `sudo systemctl start meta-lister-worker`. At start the worker closes and reports its open
   attempts: one that never reached the send is reported as not sent, one that may have been sent becomes UNKNOWN in
   the cloud and is never sent again.
4. For each of the account's UNKNOWN jobs (Jobs or Exceptions page), press "Check what happened" (a VERIFY_OPERATION
   job, which only looks) and wait for its result. Never retry a job, never mark one done by hand. If the check finds
   the listing absent for certain, the cloud queues the same operation again: the pause holds it, and b) then cancels
   it (revoke-device) or leaves it unable to run (a disabled account gets no work). A check that cannot settle a job
   leaves it UNKNOWN: the gate stops there and the owner decides.
5. `sudo systemctl stop meta-lister-worker`, then the dry run again; go on with a) only once it no longer refuses. The
   dealership's work resumes when the owner says so.

If d) still refuses after b): without `--device`, run `enable-account` (b's undo), settle as above, then b) again.
With `--device`, the revoke deleted the old pairing's tokens and the account stays on the revoked device, so the box
cannot settle those rows any more: stop there, the owner decides.

**The owner's decision path: an UNKNOWN no check can settle (`--owner-accepts-unknown`, NOT RUN).** Owner decision
2026-11-20 (session 98, the owner chose option 2 for the RAV4): the owner's RAV4 job of 2026-11-20
(`job_0mwokrkmz9fbab5250f872248`) is behind Facebook's identity notice, so no check can read its listing id, and the
owner declined to confirm identity on the account. The cloud is the source of truth for never sending it again: the
job stays UNKNOWN there (the planner never requeues an UNKNOWN) and b) disables the account. Only then may the box
forget those rows:

1. Do b) first. On the cloud's Accounts page, check that the account shows DISABLED.
2. VM, worker stopped: `sudo bash privacy-sanitize.sh box --owner-accepts-unknown` (the dry run), then
   `sudo bash privacy-sanitize.sh box --owner-accepts-unknown --apply --evidence-copied`. Each asks for the account's
   id, lists the account's UNKNOWN jobs that no check settled by job id and kind only, asks you to type `disabled`
   (after checking the cloud in step 1), then each listed job id exactly, one per line. Nothing goes on the command
   line. A different word or id, a missing id or one typed twice refuses and changes nothing.
3. Those UNKNOWN rows then count as removable, for this run only. Any other row of the account that is not final or
   not reported still refuses, and so does a new UNKNOWN that appears before the delete (the delete counts again
   inside its own transaction). Other accounts' rows are never touched.
4. `--apply` prints one line in its output, which is the sanitize report: `owner accepted UNKNOWN (removed from the box
   only; the cloud keeps each UNKNOWN and it is never resent): <job ids>`. Keep it with the sign-off. Nothing is
   retried, marked done or resent. The cloud's job record and its audit entries stay as they are.

**What stays on the box, and why.**

- The worker's journal, for the other accounts. Each row holds the whole command envelope, not a summary: the
  account's `expected_handle`, the listing package (title, price, description, photo links), the read-back in its
  result, and a reply's text. So d) deletes every row of the removed account once each is settled, with SQLite's
  secure delete, then compacts the file (VACUUM) and empties its write-ahead file; the other accounts' rows stay.
  No change to the journal's schema. g) fails while any journal file still holds the account's id or a name it used.
- `identity.json` is the box's device credential (its device id and private key): it stays, and is never printed or
  copied off (the scan in a) fails on it). d) does not touch it.
- `identity.json.old` exists only if the box paired again (b) with `--device`, or docs/ops/RESCUE.md "Pair again or
  replace the box"). It holds the old private key: delete it once the new pairing works, as docs/ops/RESCUE.md says.
  It is never printed either.
- `photo-cache/`: copies of the listing photos the cloud served. d) leaves them.
- The Pilot Dealer staff profiles (f), the worker install and the network settings (section 4).

**Positive control (session 98, before d)).** Run g) `--on vm` once before d), while the owner's profile is still
there: it must FAIL on facebook-data naming the owner's profile, and on screenshots and worker-journal when the live
tests left any. If facebook-data passes, stop: the sign-in data detection missed a real signed-in profile (it is
UNVERIFIED against a real profile until this run), and the gate cannot be trusted until it is fixed.

## 8. Owner sign-off

```text
Box: ____________   Dealership: ____________   Manifest date: ____________

[ ] Checklist lines 1-14 ticked; privacy gate g) PASS --on vm and --on host
[ ] D23 accepted for this box: no disk encryption, physical security as in section 6
[ ] BIOS admin password set and stored by the owner
[ ] Lost-box steps (section 6.4) known to: ____________

Prepared by: ____________   Signed (owner): ____________   Date: ____________
```
