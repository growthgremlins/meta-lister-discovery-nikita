# Profile locks on the worker VM: lock root, anchors and their provisioning

testmarket only until O01/O02 open. Since Cycle 1 the worker starts a salesperson's browser only inside an exclusive
kernel lease on that profile (`src/worker/profile_guard.ts`). Each lease locks two things: the profile directory and a
root-owned **anchor** file named after the profile's canonical path, in a root-owned **lock root** the worker cannot
write. Without a safe lock root the worker refuses to start (exit 2); without an anchor a profile cannot be used.

The worker must never be able to create, replace or remove anchors, so root does it: at install or upgrade for the
profiles already on the box, and at every new sign-in through a small socket-activated tool. Nobody runs a root command
per salesperson.

## What is where

| Thing | Path | Owner, mode | Written by |
|---|---|---|---|
| Lock root (`DREIDAS_LOCK_ROOT`) | `/var/lib/meta-lister-profile-locks` | root:root 0755, every parent root-owned and not group/other-writable, outside the worker's `ReadWritePaths` | `install-worker.sh` |
| Anchor of one profile | `<lock root>/<sha256 of /var/lib/meta-lister-worker/profiles/<account id>>.lock` | root:root 0644 regular file | root only: `provision-existing` or the socket service |
| Device trust | `/etc/meta-lister/device-trust.json` | root 0644 | `pair-worker.sh` (after pairing), `install-worker.sh` (box paired earlier) |
| Provisioning socket | `/run/meta-lister-profile-anchor.sock` | root:meta-lister-worker 0660 | `meta-lister-profile-anchor.socket` |
| Root's tool | `/opt/meta-lister-platform/current/dist/ops/profile-anchor.js` (`src/ops/profile-anchor.ts`) | root, from the release | the release |

The device trust holds the device, tenant and dealership ids and the cloud's signing key, pinned from the worker's
identity at pairing. Root checks every new profile's grant against it, never against the worker-writable identity file.

What this protects, honestly: an anchor is an inert root-owned file with a name root computes, so the real boundary
is "only the worker's uid, only an account id, root computes the path, nothing is ever replaced". The grant is defence
in depth on top: a worker cannot get anchors for accounts the cloud never gave this device. Its limits: on a box paired
before profile locks, the pin is taken at that first upgrade from the identity file the worker can write (trust on
first upgrade; a fresh pairing pins at once); and a grant does not expire and is not tied to one sign-in, so it stays
usable for that account on that device after the account is moved away. Neither can make root write anywhere else.

## How a new sign-in gets its anchor

1. Staff start a sign-in on the dashboard. The cloud hands it to the box in the next heartbeat, with a **profile
   grant**: the cloud's signature (its lease key) over tenant, dealership, device and account, given only when the
   account is assigned to that very device (`src/cloud/services/enrollment.ts`).
2. The worker checks that the account is assigned to it, then sends root only `{account_id, grant}` over the socket
   (`src/worker/profile_anchor.ts`). No path is ever sent.
3. systemd starts one short-lived, sandboxed copy of root's tool for that connection
   (`ops/vm/meta-lister-profile-anchor@.service`: no network, writes only the lock root, at most 30 s) and passes it
   the caller's uid. The tool serves only `meta-lister-worker`, verifies the grant against the pinned trust, computes
   the profile path and anchor name itself, refuses symlinks, unsafe lock roots, unsafe profiles and unsafe existing
   anchors, and creates the anchor under a temporary name, then hard-links it into place: it appears fully formed or
   not at all and never replaces anything. A valid anchor already there is kept as it is (`EXISTS`).
4. Only then does the worker create the profile directory, take both locks and start the browser. If anything above
   fails, nothing is created: the sign-in ends `FAILED` with `PROFILE_LOCK_UNAVAILABLE` ("the dealership computer could
   not set up this salesperson's browser profile safely") and the worker log says exactly why.

A sign-in that was cut off part way simply runs again: the anchor is `EXISTS` the second time.

## Install, pairing and upgrade

`sudo bash ~/release/ops/vm/install-worker.sh ~/<RELEASE>.tar.gz` (see the G10 runbook, step 8). On top of what it
did before:

- before it changes anything, it stops if `/var/lib/meta-lister-profile-locks` exists and is not a plain root:root 0755
  directory (it never repairs one: that is a finding to look at);
- step 7/9, with the running worker untouched: creates the lock root if missing, pins the device trust if the box is
  already paired (an existing pin that differs stops the install), creates an anchor for every existing profile, and
  runs the checks that need no switch (worker CLI, Chromium, root's `check`). Profiles are only looked at, never
  opened or changed. Names that are not account ids are `SKIPPED`; an account-id entry that is not a worker-owned
  plain directory, or whose anchor is unsafe, is `FAILED` and stops the install: look at it first. Any failure here
  leaves the old release running (restarted if this install had stopped it);
- step 8/9 stops the worker, anchors any profile a sign-in made meanwhile, records the running release as
  `/opt/meta-lister-platform/previous`, switches, installs the worker unit (now with `DREIDAS_LOCK_ROOT` and
  `META_LISTER_PROFILE_ANCHOR_SOCKET`) and the two provisioning units, and starts the socket;
- step 9/9, on a paired box: the worker's own `preflight` (as the worker user: lock root, every profile's anchor, one
  ping through the socket), then the start. From the switch on, any failure runs `rollback-worker.sh` back to the
  release that was running and says so (`Rolled back to ...`); only a reinstall of the same release has nothing to go
  back to, and then the worker stays stopped with a message.

Expected on a paired box: `CREATED <hash>.lock for /var/lib/meta-lister-worker/profiles/<account>` once per existing
profile (`EXISTS` on a repeat), `profile lock provisioning: ready`, `preflight: ready`, `worker restarted on <RELEASE>`.

`pair-worker.sh` pins the trust right after pairing, then runs the same two checks before it starts the worker.

Read-only checks at any time (VM):
```bash
sudo /usr/local/bin/node /opt/meta-lister-platform/current/dist/ops/profile-anchor.js check
sudo /usr/local/bin/node /opt/meta-lister-platform/current/dist/ops/profile-anchor.js provision-existing --dry-run
journalctl -u 'meta-lister-profile-anchor@*' -o cat -n 20     # one line per request: peer uid, CREATED/EXISTS/refused
```
At start-up the worker also logs `profile has no usable lock anchor` for each profile it cannot use.

## Rollback

```bash
sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh                 # to /opt/meta-lister-platform/previous
sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh --to <RELEASE>  # or a named kept release
```
It stops the worker, switches `current`, installs that release's own worker unit, and either installs the provisioning
units and runs the install's lock steps before the start (a release that has them: anchors for profiles made while
an older release ran, trust, `check`, the worker's `preflight`) or disables and removes them (an older release: its
worker uses no locks). It never
touches profiles, the lock root, anchors or the device trust: the older worker ignores them and the next upgrade
reuses them unchanged. Expected: `worker running on <RELEASE>`. Roll forward again with `install-worker.sh` and the
newer tarball. To remove profile locks from a box entirely, after a rollback to a release without them:
`sudo rm -rf /var/lib/meta-lister-profile-locks /etc/meta-lister/device-trust.json` (never while a release with locks is
current).

## When something is wrong

- **A sign-in ends `PROFILE_LOCK_UNAVAILABLE`.** `journalctl -u meta-lister-worker -o cat | grep -i 'lock'` shows the
  reason. `the provisioning socket ... does not exist` or `nothing listens`: `sudo systemctl enable --now
  meta-lister-profile-anchor.socket` (or run `install-worker.sh` again). `no profile grant came with this sign-in
  request`: the cloud is older than the worker; upgrade the cloud. `root refused ...: NOT_AUTHORIZED`: the grant is not
  for this device (re-paired box with an old pin, or an account moved between boxes). `UNSAFE_PROFILE`: something that is
  not a plain worker-owned directory sits at the profile path; look at it before removing it.
- **An unsafe anchor** (`ANCHOR_UNSAFE`, or the worker's `the lock anchor is unsafe and is left as it is`): the file at
  the anchor's name is not a root-owned regular file that only root can write. Nothing replaces it automatically. Look
  at it (`sudo ls -la /var/lib/meta-lister-profile-locks`), make sure no browser uses that profile
  (`systemctl stop meta-lister-worker`), remove it by hand, then `provision-existing`.
- **`the pinned device trust ... differs`**: the worker's identity no longer matches what root pinned (a re-pairing by
  hand). `pair-worker.sh` replaces the pin on purpose; otherwise find out why before changing it.
- **The provisioning socket failed** (`systemctl status meta-lister-profile-anchor.socket` shows failed, for example
  after a burst of connections hit systemd's trigger limit): `sudo systemctl restart meta-lister-profile-anchor.socket`.
  Until then new sign-ins fail closed.
- **The worker refuses to start** (`Refusing to start: ... lock root`): the lock root is missing or unsafe; run
  `install-worker.sh` again, or roll back.

## Controlled upgrade of the G10 (needs the owner's go-ahead)

Nothing below has been run on the G10. The rehearsal in `.github/workflows/vm-rehearsal.yml` runs these same scripts
on a throwaway machine, from the release the G10 runs today (`0.1.0-6f6b6ea`).

1. Dev PC: build the release from the merged, CI-green commit: `npm run release -- --with-test-fixtures` (the G10 is a
   test box; leave out `--with-test-fixtures` for a dealership).
2. VM (read-only, before): `systemctl show meta-lister-worker -p ActiveState -p MainPID -p NRestarts`,
   `readlink /opt/meta-lister-platform/current`, `sudo ls -la /var/lib/meta-lister-worker/profiles`,
   `sudo test -f /var/lib/meta-lister-worker/identity.json && echo paired`. No job should be running.
3. Box: `sudo virsh snapshot-create-as meta-lister-vm pre-profile-locks` (RESCUE.md 'Take a snapshot').
4. Copy the tarball and its `.sha256` to the VM, extract the release's `ops/` next to it as in runbook step 8, then
   `sudo bash ~/release/ops/vm/install-worker.sh ~/<RELEASE>.tar.gz`. Check the output against "Install, pairing and
   upgrade" above: two `CREATED` lines (the two TEST sellers), `device trust pinned`, both checks ready, worker running.
5. Run one inbox check per TEST seller from the dashboard: both `VERIFIED` at attempt 1 means both sign-ins survived.
6. New sign-ins also need a cloud that sends grants. The pilot cloud on cloudhost runs `meta-lister-pilot:6f6b6ea`
   and sends none, so until it is upgraded a NEW sign-in ends `PROFILE_LOCK_UNAVAILABLE` (fails closed; the existing
   sellers are unaffected). Upgrading it is a separate approval: replace only the `meta-lister-cloud` container with an
   image of the new commit. Do not re-run `deploy.sh` as it stands: it also recreates testmarket, which signs the TEST
   sellers out.
7. Rollback if anything is off: `sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh`, or restore the
   snapshot from step 3.
