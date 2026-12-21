# Rescue notes: G10 host, worker VM and worker service

Plain-words fixes for what the day-1 runbook (`docs/ops/G10_DAY1_RUNBOOK.md`) can run into. **Box** = the G10 host
(`ssh metalister@<HOST_IP>`), **VM** = the worker VM (`ssh -J metalister@<HOST_IP> metalister@192.168.122.10`), **dev PC** =
PowerShell in `C:\Users\Founder A\meta-lister-platform`. Never copy `/var/lib/meta-lister-worker/identity.json`, a
browser profile or a VM snapshot off the box.

> **Status 2026-11-08: the pilot cloud runs on cloudhost (Option 1b, D20), not on the dev PC.** Where a check below
> uses the dev PC's cloud, use instead: box `ssh -J opsuser@cloudhost metalister@192.168.50.192`; VM
> `ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10`; cloud health from the VM
> `curl --cacert /etc/meta-lister/pilot-ca.crt https://192.168.50.153:8443/healthz` (HTTPS on 8443, not HTTP on 8080);
> admin commands on cloudhost `bash ~/meta-lister-pilot/admin.sh <command>`. A working box has an address on
> cloudhost's network (192.168.50.x), not the dev PC's.

## First checks

Box:
```bash
sudo virsh list --all
sudo virsh domifaddr meta-lister-vm
free -m; df -h /
```
VM:
```bash
systemctl status meta-lister-worker --no-pager
journalctl -u meta-lister-worker -o cat -n 50
curl -fsS http://<DEVPC_IP>:8080/healthz; echo
```
If `journalctl` prints `-- No entries --` with a hint about messages from other users, the VM user is missing the
`adm` group (`id -nG`): put `sudo` in front of the command for now.

Dev PC: `node ops/tools/meta-lister-admin.mjs devices` (does `last_seen_at` move?) and
`node ops/tools/meta-lister-admin.mjs accounts`.

If the VM cannot reach the dev PC: window 1 (cloud) or window 2 (testmarket) is closed; the firewall rule is missing
(`Get-NetFirewallRule -DisplayName "Dreidas day-1 test from the G10"`); or Windows blocked Node.js. Block rules show
with `Get-NetFirewallRule | Where-Object { $_.DisplayName -like "*node*" -and $_.Action -eq "Block" }`; remove each
with `Remove-NetFirewallRule -Name <Name>` (PowerShell as Administrator).

If the box itself does not answer and it is on Wi-Fi, use its own screen and keyboard. `ip -br addr` should show the
Wi-Fi interface (its name starts with `wl`) as `UP`, with an address that starts like the dev PC's. If it has none,
`sudo netplan apply` makes it join again; `networkctl status` and `journalctl -u systemd-networkd -n 30` say why it did
not. If a phone or an adapter was used for the install, so the installer never set up the Wi-Fi, join it like this
while the phone or adapter is still connected (Ubuntu needs `wpasupplicant` for Wi-Fi). First replace
`WIFI_INTERFACE` (from `ip -br link`), `WIFI_NAME` and `WIFI_PASSWORD`:
```bash
sudo apt-get install -y wpasupplicant
sudo tee /etc/netplan/60-wifi.yaml > /dev/null <<'EOF'
network:
  version: 2
  wifis:
    WIFI_INTERFACE:
      dhcp4: true
      access-points:
        "WIFI_NAME":
          password: "WIFI_PASSWORD"
EOF
sudo chmod 600 /etc/netplan/60-wifi.yaml
sudo netplan apply
ip -br addr
```
The file holds the Wi-Fi password, so it stays on the box. If the Wi-Fi password changes later, change it in that file
and run `sudo netplan apply`.

## The VM will not boot

Box:
```bash
sudo virsh domstate meta-lister-vm
sudo virsh start meta-lister-vm
sudo tail -n 50 /var/log/libvirt/qemu/meta-lister-vm.log
sudo virsh console meta-lister-vm
```
The console shows the boot messages (leave it with Ctrl+]). It cannot log you in: the VM has no password on purpose.
- `failed to get domain`: the VM does not exist: 'Rebuild the VM from scratch' below.
- The log mentions KVM: SVM is off. `grep -c -E 'svm|vmx' /proc/cpuinfo` must print more than 0 and `ls -l /dev/kvm`
  must show the device; otherwise fix the BIOS (runbook step 4).
- `No space left on device`: `df -h /` on the box; delete snapshots you do not need ('Take a snapshot' shows how).
- It boots but gets no address: `sudo virsh net-list --all` must show `default  active  yes  yes`; if not,
  `sudo virsh net-start default && sudo virsh net-autostart default`.
- It broke after a change: 'Restore the VM from a snapshot'.

## No SSH access to the VM

1. Dev PC: `ssh -v -J metalister@<HOST_IP> metalister@192.168.122.10` and read where it stops. The box has no key of its
   own, so always connect from the dev PC through the box.
2. Box: `sudo virsh domifaddr meta-lister-vm` must show `192.168.122.10`. Empty: the VM is still booting or has no address
   ('The VM will not boot').
3. First boot only: cloud-init can take 5 minutes; wait and try again.
4. Host key warning after a rebuild: `ssh-keygen -R 192.168.122.10` on the dev PC, then connect again.
5. Key lost or SSH broken inside the VM: give the VM user a temporary password from the box while the VM is off. The
   tool is installed for rescue only:
```bash
sudo apt-get install -y libguestfs-tools
sudo virsh shutdown meta-lister-vm
while [ "$(sudo virsh domstate meta-lister-vm)" != "shut off" ]; do sleep 2; done
sudo bash -c 'umask 077; read -r -s -p "Temporary VM password: " P; echo; printf "%s" "$P" > /root/vm-rescue-password'
sudo virt-customize -d meta-lister-vm --password metalister:file:/root/vm-rescue-password
sudo shred -u /root/vm-rescue-password
sudo virsh start meta-lister-vm
sudo virsh console meta-lister-vm
```
Log in on the console, fix SSH, then lock the password again in the VM with `sudo passwd -l metalister`.

## The worker keeps restarting

VM:
```bash
systemctl status meta-lister-worker --no-pager
systemctl show -p NRestarts meta-lister-worker
journalctl -u meta-lister-worker -o cat -n 100
```

| The log says | Do this |
|---|---|
| `Not paired yet` (the service stops instead of looping: exit code 2) | pair it: runbook step 10 |
| `Cannot find module` or `ERR_MODULE_NOT_FOUND` | the release is incomplete: run `install-worker.sh` again (runbook step 8) or 'Roll back to the previous release' |
| `Failed to launch` from `launchPersistentContext` | run `sudo bash ~/release/ops/vm/install-worker.sh ~/<RELEASE>.tar.gz` again: it reinstalls Chromium and its system libraries |
| `ENOSPC` | the VM disk is full: `df -h /`, then `sudo du -sh /var/lib/meta-lister-worker/*` to see what grew |

To stop a loop while you look: `sudo systemctl stop meta-lister-worker`; start it again with
`sudo systemctl start meta-lister-worker`. A restart never repeats an external action: an attempt that may have gone out
is reported as UNKNOWN and checked by looking, never by sending again.

If the log instead repeats `worker tick failed` with `cloud refused: 403 DEVICE_NOT_ACTIVE`, the device was revoked in
the cloud: 'Pair again or replace the box'.

## An account says NEEDS_ATTENTION

This is the account health rule (M10) working as designed: the worker found a sign-in page, a security check or a
different user, so it stopped using that account. It never tries to get around any of them.

Dev PC: `node ops/tools/meta-lister-admin.mjs accounts` shows `status_reason` `LOGGED_OUT`, `CHALLENGED` or `WRONG_ACCOUNT`.
- testmarket: was testmarket (window 2) restarted? It forgets sign-ins when it restarts. Sign in again the same way
  runbook step 11 did: on the sign-in screen (the account becomes READY by itself), or with
  `ops/testing/enroll-test-account.sh` and then `ready` for the account.
- A real platform (later): the salesperson signs in again themselves through the enrollment screen. Nobody types their
  password for them.

The account's waiting jobs stay queued without using up retries and run after `ready`.

## Pair again or replace the box

Same box, identity lost or device revoked:
1. Dev PC: revoke the old device if it still shows ACTIVE:
   `node ops/tools/meta-lister-admin.mjs revoke-device --device <old DEV_ID>`.
2. VM: `sudo systemctl stop meta-lister-worker`, then
   `sudo mv /var/lib/meta-lister-worker/identity.json /var/lib/meta-lister-worker/identity.json.old` (delete it once the new
   pairing works: it holds the old private key).
3. Make a new pairing code and pair (runbook step 10). The box gets a NEW device id.
4. Accounts belong to a device, and the cloud cannot move an account to another device yet. Add each account again for
   the new device (runbook step 11) and have each salesperson sign in again. Listings made by the old accounts stay
   linked to them (known gap; follow-up: an admin call that moves an account to a replacement device).

Replacement box: build it with the runbook (steps 3 to 10), then step 4 above. Never copy browser profiles from the old
box: the account owners sign in again. If the old box's disk is moved into a new box and the VM boots, it keeps its
identity and needs no pairing.

## Take a snapshot

Box (the VM stops for about a minute; take one before any risky change):
```bash
sudo virsh shutdown meta-lister-vm
while [ "$(sudo virsh domstate meta-lister-vm)" != "shut off" ]; do sleep 2; done
sudo virsh snapshot-create-as meta-lister-vm "before-change-$(date +%Y%m%d-%H%M)" --description "why you took it"
sudo virsh start meta-lister-vm
sudo virsh snapshot-list meta-lister-vm
```
Delete one you no longer need with `sudo virsh snapshot-delete meta-lister-vm <name>`. Snapshots live inside the VM disk
file on the box and include the device key and the browser sign-ins, so they never leave the box.

## Restore the VM from a snapshot

Box:
```bash
sudo virsh snapshot-list meta-lister-vm
sudo virsh shutdown meta-lister-vm
while [ "$(sudo virsh domstate meta-lister-vm)" != "shut off" ]; do sleep 2; done
sudo virsh snapshot-revert meta-lister-vm <name>
sudo virsh start meta-lister-vm
```
Going back in time means: the worker's local diary forgets everything after the snapshot, the cloud does not. A job
that was running becomes UNKNOWN; check it by looking, never by sending again:
`node ops/tools/meta-lister-admin.mjs reconcile --id <job_id>` (dev PC). Sign-ins made after the snapshot are gone, so
accounts may show NEEDS_ATTENTION ('An account says NEEDS_ATTENTION').

## Roll back to the previous release

VM, on a release that has `ops/vm/rollback-worker.sh` (every release with profile locks):
```bash
ls -1 /opt/meta-lister-platform/releases/
readlink /opt/meta-lister-platform/current /opt/meta-lister-platform/previous
sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh                 # back to "previous"
sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh --to <RELEASE>  # or a named kept release
```
Expected: `worker running on <RELEASE>`. It also installs that release's own service files (a release without profile
locks gets no lock-anchor socket); profiles, the lock root and its anchors stay as they are (docs/ops/PROFILE_LOCKS.md,
"Rollback"). Switching only the `current` link is no longer enough between such releases: the worker unit differs.
On an older release without that script:
```bash
sudo ln -sfn releases/<PREVIOUS_RELEASE> /opt/meta-lister-platform/current.new
sudo mv -T /opt/meta-lister-platform/current.new /opt/meta-lister-platform/current
sudo install -m 0644 /opt/meta-lister-platform/current/ops/vm/meta-lister-worker.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl restart meta-lister-worker
systemctl is-active meta-lister-worker
```
Expected: `active`. Each kept release keeps the Chromium it was installed with: `install-worker.sh` installs Chromium
from the release's own folder, and Playwright only removes a browser that no release folder still needs. Old
releases stay until you delete them with `sudo rm -rf /opt/meta-lister-platform/releases/<OLD>`; never delete the one
`current` points to. A browser only the deleted release used is removed at the next install.

## Rebuild the VM from scratch

Last resort: the VM gets a new device identity, so plan to pair again. Box:
```bash
sudo virsh destroy meta-lister-vm 2>/dev/null || true
sudo virsh undefine meta-lister-vm --snapshots-metadata
sudo mv /var/lib/libvirt/images/meta-lister-vm.qcow2 /var/lib/libvirt/images/meta-lister-vm.qcow2.old
sudo rm -rf /var/lib/libvirt/meta-lister/meta-lister-vm
sudo bash ~/release/ops/host/create-vm.sh --ssh-key-file ~/.ssh/authorized_keys
```
Then runbook steps 8, 10 and 11, and 'Pair again or replace the box' for the cloud side. On the dev PC run
`ssh-keygen -R 192.168.122.10` (the VM's host key changed). Delete the old disk once the new VM works:
`sudo rm /var/lib/libvirt/images/meta-lister-vm.qcow2.old`.

## The box stays off after a power cut

1. Enter the BIOS (runbook step 4) and check the power-after-power-cut setting is on Power On, Always On or S0 State.
2. Test again by pulling the adapter out of the wall socket, not out of the box.
3. Still off: this is a day-1 blocker for the owner. The options to choose between: a GMKtec BIOS update that adds the
   setting (if GMKtec offers one for the G10), a small UPS that rides through short outages, a wake-up signal
   (Wake-on-LAN) sent by another always-on device at the dealership, or a different mini PC model.

Until it is solved, someone at the dealership presses the power button after an outage.
