# G10 day-1 runbook: from a blank box to a paired worker

Day 1 of the 72-hour window (`00_COMMAND_CENTER/LEAN_72_HOUR_BUILD.md`). Every command is exact. "Expected" shows
what you should see. If you see something else, stop and look in `docs/ops/RESCUE.md`.

What day 1 proves: gate A (the real box, one VM and a worker the cloud can see) and gate B's persistence half (two
test accounts, each with its own browser, keep their sign-ins after the VM restarts). When the remote sign-in screen
is built (step 11 checks), it also shows gate B's other half: the test seller signs in from the dashboard. It proves
nothing about Facebook Marketplace: everything runs against testmarket, our own test app, and the live Marketplace
gates (O01, O02) stay closed.

Where commands run: **dev PC** = PowerShell in `C:\Users\Founder A\meta-lister-platform`; **box** = the G10 host
(`ssh metalister@<HOST_IP>`); **VM** = the worker VM (`ssh -J metalister@<HOST_IP> metalister@192.168.122.10`).

> **Status 2026-11-08: Day 1 ran on 2026-11-07 with the cloud on cloudhost (Option 1b, D20), not on the dev PC.**
> Results: `00_COMMAND_CENTER/evidence/2026-11-07-g10-day1/results.md`. Still open: steps 6 and 16 (power cut). In
> that setup the dev PC is on another router and reaches the box only through cloudhost, so read the commands as:
> - box: `ssh -J opsuser@cloudhost metalister@192.168.50.192` (for example `... uptime` in step 6);
> - VM: `ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10`;
> - "on the dev PC, `node ops/tools/meta-lister-admin.mjs <command>`" (step 16): on cloudhost,
>   `bash ~/meta-lister-pilot/admin.sh <command>`, for example `bash ~/meta-lister-pilot/admin.sh devices` and
>   `bash ~/meta-lister-pilot/admin.sh sync-inbox --account <ACC_ID> --wait`.

## 1. What you need

- The G10, its USB-C power adapter, a USB stick of 8 GB or more (it will be erased), and a monitor (HDMI) and USB
  keyboard for the install.
- A network connection on the same router as the dev PC: an Ethernet cable, or the router's main Wi-Fi with its name
  and password. Not a guest network: guest networks usually keep devices apart, and the dev PC's firewall lets in only
  its own local network. The box works the same on Wi-Fi: the worker VM only connects outward, from behind the box's
  own address.
- The dev PC on the same network, plugged in, with sleep switched off for the day.
- The team password manager, for two new passwords: the box admin password and the cloud admin password.
- About 4 hours.

Values you write down as you go (copy this table into the results file):

| Name | Where it comes from | Example |
|---|---|---|
| RELEASE | step 2, `npm run release` | `meta-lister-platform-0.1.0-1a2b3c4` |
| HOST_IP | step 5, the box's network address | `192.168.1.60` |
| VM address | fixed by `create-vm.sh` | `192.168.122.10` |
| DEVPC_IP | step 9, `ipconfig` on the dev PC | `192.168.1.50` |
| DLR_ID, DEV_ID | step 10, printed by the admin tool | `dlr_...`, `dev_...` |
| ACC_ID, ACC_ID_2 | step 11, printed by the admin tool (Sam's account, Riley's account) | `acc_...`, `acc_...` |

## 2. Before the box arrives: build the release on the dev PC

Dev PC:
```powershell
cd "C:\Users\Founder A\meta-lister-platform"
npm ci
npm run typecheck
npm run test:ops
npm run release -- --with-test-fixtures
```
Expected: `npm run test:ops` ends with `Test Files  7 passed`. `npm run release` prints four lines; the first starts
with `release meta-lister-platform-0.1.0-` and ends with `(includes TEST FIXTURES: for test boxes only)`. Write the
name (without the note in brackets) down as RELEASE. Today is a test day, so the release carries the testmarket
sign-in helper; a release for a real dealership is built without `--with-test-fixtures`.

If it stops with `these release files have uncommitted changes: ...`, look at each file it names. Commit a file only
if it is a finished change of your own that belongs in the release. Never commit a key, a password or an `.env`
file: move such a file out of the repo folder. If someone else is still working on a listed file, stop and ask them.
Never delete a file you did not create. Other files in the folder (for example plan documents) do not stop a release.

Make an SSH key if you do not have one (press Enter for the default file; a passphrase is recommended):
```powershell
if (-not (Test-Path "$env:USERPROFILE\.ssh\id_ed25519.pub")) { ssh-keygen -t ed25519 -C "meta-lister-admin" }
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub"
```
Expected: one line starting with `ssh-ed25519 `. That is the public half and safe to copy. Never copy the file without
`.pub`.

Download Ubuntu Server from https://releases.ubuntu.com/24.04/ : `ubuntu-24.04.5-live-server-amd64.iso` (about
3.8 GB; the newest 24.04 server ISO on 2026-11-06; if a newer 24.04.x server ISO is listed, use it). Check it:
```powershell
(Get-FileHash "$env:USERPROFILE\Downloads\ubuntu-24.04.5-live-server-amd64.iso" -Algorithm SHA256).Hash.ToLower()
curl.exe -s https://releases.ubuntu.com/24.04/SHA256SUMS | Select-String "live-server-amd64.iso"
```
Expected: the first hash is the same as the one on the `ubuntu-24.04.5-live-server-amd64.iso` line (on 2026-11-06:
`97f3d7ffb032c3eb3b23d2c8be9cc76e60c2c1f2c0146ba5ba9fe01cafae0fd8`). If they differ, download again.

Write the ISO to the USB stick with Rufus (https://rufus.ie/en/): pick the stick, pick the ISO, keep the defaults,
Start, choose "Write in ISO Image mode". This erases the stick.

## 3. Unbox and write down what is in the box

- Write down the model and serial number from the label.
- Connect Ethernet (if you use a cable), the monitor, the keyboard and the USB stick, then the power adapter last.
- Optional, only if a RAM or SSD upgrade is planned: open the bottom cover and look. One spec page (starryhope.com)
  lists two memory slots (2 x 8 GB fitted) and a second M.2 slot; confirm by eye and write it down. Step 6 checks the
  memory and disk sizes in software anyway.

## 4. BIOS settings

Switch on and press Del repeatedly (if that does nothing, try F2, then Esc). The G10's exact menu names are not known
yet: look for the closest match and write down the exact menu path you used.

| Setting | Look for | Set to | Why |
|---|---|---|---|
| CPU virtualization | `SVM Mode`, `SVM` or `Virtualization` | Enabled | the VM needs it |
| Power after a power cut | `Restore on AC Power Loss`, `AC Power Loss`, `Power On after Power Failure` or `State After G3` | Power On, Always On or S0 State | the box must start by itself after an outage |
| Graphics memory | `UMA Frame Buffer Size` | the smallest value offered, for example 512M | more memory for the VM; the box runs without a screen |
| Boot order | `Boot Option #1` | the USB stick, for the install only | |
| Firmware TPM | `AMD fTPM`, `TPM Device` or `Security Device Support` | leave as it is; write down whether it is there and on | the owner's disk encryption choice depends on it |

Leave Secure Boot as it is. Save and exit (usually F10). If there is no power-after-power-cut setting at all, write
"not found" and carry on: steps 6 and 16 test it.

## 5. Install Ubuntu Server on the box

Boot from the USB stick (boot menu key: try F7, then F11, then Esc) and choose "Try or Install Ubuntu Server". This
erases the Windows that came on the box; nothing on it is needed. If you want it back for a warranty return, stop and
make a Windows recovery USB first.

| Installer screen | Choose |
|---|---|
| Language, keyboard | English, your keyboard |
| Type of install | Ubuntu Server (not minimized) |
| Network | Cable: the wired port gets an address automatically. Wi-Fi: open the Wi-Fi interface (its name starts with `wl`), pick the router's main network and type its password. Either way, write the address down as HOST_IP. It must start like the dev PC's address (`ipconfig` on the dev PC; on 2026-11-06 it was `192.168.51.20`); if it does not, the box is on another network, for example a guest network. If the installer shows no Wi-Fi interface, stop: for the install, connect a phone with USB tethering switched on or a USB-to-Ethernet adapter, then join the Wi-Fi at the box's own keyboard as `docs/ops/RESCUE.md 'First checks'` shows |
| Proxy, mirror | leave empty, keep the default |
| Storage | Use an entire disk (the ~512 GB NVMe), "Set up this disk as an LVM group" ticked, no encryption unless the owner has decided otherwise before today (open owner decision: disk encryption). With a passphrase the box would wait for someone to type it after every power cut; an encrypted disk that unlocks by itself needs the TPM and setup this runbook does not cover. Changing this later means installing the box again |
| Profile | Your name `Dreidas Admin`, server name `meta-lister-g10-01`, username `metalister`, a new long password saved in the password manager now |
| Ubuntu Pro | Skip for now |
| SSH | tick "Install OpenSSH server"; leave password login on for now (step 6 turns it off, then only your key works). SSH answers on the dealership's local network only: nothing changes on the dealership's router or firewall |
| Featured snaps | none |

Wait for "Installation complete!", choose "Reboot Now" and pull out the USB stick when asked.

Dev PC: copy your public key to the box (asks for the box password once), then log in with the key:
```powershell
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub" | ssh metalister@<HOST_IP> "umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys"
ssh metalister@<HOST_IP> "hostname; lsb_release -ds"
```
Expected: the first command asks `Are you sure you want to continue connecting (yes/no/[fingerprint])?` (type `yes`),
then the box password. The second asks at most for your key passphrase, never the box password, and prints
`meta-lister-g10-01` and `Ubuntu 24.04.5 LTS`.

## 6. Prepare the host and do a first power-cut check

Dev PC: copy the release to the box and log in:
```powershell
scp ".tmp\release\<RELEASE>.tar.gz" ".tmp\release\<RELEASE>.tar.gz.sha256" metalister@<HOST_IP>:~/
ssh metalister@<HOST_IP>
```
Box:
```bash
sha256sum -c <RELEASE>.tar.gz.sha256
mkdir -p ~/release && tar -xzf <RELEASE>.tar.gz -C ~/release
sudo bash ~/release/ops/host/setup-host.sh --grow-root
```
Expected: `<RELEASE>.tar.gz: OK`; then steps `1/8` to `8/8` with `8 CPU threads report svm/vmx`, a growing message for
the root volume, `virt-host-validate` lines ending in PASS (WARN lines about IOMMU or "secure guest support" are fine),
`password login over SSH is off`, then the line `[meta-lister] host ready: KVM on 8 threads, ...` followed by a
`[meta-lister] next: ...` hint. If it stops at `1/8`, SVM is off in the BIOS (step 4). The script is safe to run again,
for example after fixing the BIOS.

Record the hardware (paste the table into the results file):
```bash
sudo bash ~/release/ops/host/record-host.sh --label "fresh host"
```
Compare it with what the one spec page said and write both into the results file. A different value is not a
failure: it corrects D17. The spec page said: CPU `AMD Ryzen 5 3500U with Radeon Vega Mobile Gfx`, cores per socket /
threads `4 / 8`, memory seen by Linux about 15000 MiB (about 14000 if the BIOS still keeps 2 GB for graphics), modules
`8 GB + 8 GB`, a disk of about 476.9G, network speed `2500Mb/s` on a 2.5 GbE switch or `1000Mb/s` on a gigabit switch.
Also write down the TPM line.

What the VM really needs, and what to do when the box has less:
- At least 13824 MiB seen by Linux (12288 for the VM plus 1536 for the box). Less: set the BIOS graphics memory to
  the smallest value (step 4). If it is still less, step 7 stops and prints a smaller `--memory-mib` value: use it and
  write it down.
- At least 7 CPU threads (the VM gets 6). Fewer: step 7 stops and prints the `--vcpus` value to use.
- svm and at least 150 GB free on `/`: `setup-host.sh` above already stopped if either was missing.

First power-cut check: pull the power adapter out of the wall socket (that is what a real outage looks like), count 30
seconds, plug it back in. Do not touch the power button.
Expected: the box starts by itself; within about 2 minutes `ssh metalister@<HOST_IP> uptime` answers with `up 1 min`. On
Wi-Fi this also proves the box joins the Wi-Fi again by itself; if it starts but SSH takes longer than that, write
down how long. If the box stays off: press the power button, write "BIOS does not power on after a power cut" in the results and carry
on (`docs/ops/RESCUE.md 'The box stays off after a power cut'`).

## 7. Create the worker VM

Box:
```bash
sudo bash ~/release/ops/host/create-vm.sh --ssh-key-file ~/.ssh/authorized_keys
```
Expected (10 to 25 minutes: downloading the 600 MB Ubuntu cloud image, then the VM's first boot with its updates):
`checksum OK: ubuntu-24.04-server-cloudimg-amd64.img`, `Domain creation completed.`, then `[meta-lister] first boot:
updates and settings inside the VM ...`. The VM switches itself off once when its first boot is done, and the script
starts it again (`first boot finished; the VM starts again with its final settings`): virt-install runs the first boot
in a mode where a reboot would end the VM, so without this restart the VM's first reboot left it switched off (seen on
the G10 on 2026-11-07). Then `[meta-lister] VM meta-lister-vm is up at 192.168.122.10` followed by a `[meta-lister] from
the dev PC: ...` hint. If it stops because the box has less memory or
fewer CPU threads (step 6), run it again with the `--memory-mib` or `--vcpus` value it printed. If it stops otherwise,
see `docs/ops/RESCUE.md 'The VM will not boot'`.

Dev PC: log in to the VM through the box:
```powershell
ssh -J metalister@<HOST_IP> metalister@192.168.122.10
```
VM:
```bash
cloud-init status --wait
timeout 300 bash -c 'until [ -f /var/lib/cloud/instance/boot-finished ]; do sleep 2; done' && echo first-boot-done
id -nG
free -m | head -2
nproc
```
Expected: `status: disabled` (up to 5 minutes on the first boot while updates install; "disabled" is right: the first
boot switches cloud-init off as its last step, so it never runs again), then `first-boot-done`; `id -nG` lists `adm`,
`systemd-journal` and `sudo` among its groups (so you can read the worker's logs); a memory total of about 11900 MiB;
and `6`. If SSH does not answer, see `docs/ops/RESCUE.md 'No SSH access to the VM'`.

## 8. Install the worker in the VM

Dev PC: copy the release into the VM through the box:
```powershell
scp -J metalister@<HOST_IP> ".tmp\release\<RELEASE>.tar.gz" ".tmp\release\<RELEASE>.tar.gz.sha256" metalister@192.168.122.10:~/
```
VM:
```bash
sha256sum -c <RELEASE>.tar.gz.sha256
mkdir -p ~/release && tar -xzf <RELEASE>.tar.gz -C ~/release
sudo bash ~/release/ops/vm/install-worker.sh ~/<RELEASE>.tar.gz
```
Expected (5 to 10 minutes): steps `1/7` to `7/7`, the warning `this release includes TEST FIXTURES ...` (right for
today), `checksum OK: node-v22.23.4-linux-x64.tar.xz`, npm's `added ... packages`, Playwright downloading Chromium,
then:
```
[meta-lister]    worker CLI starts
[meta-lister]    browser ok 156.0.8078.4
[meta-lister] Not paired yet. Next: sudo bash /opt/meta-lister-platform/current/ops/vm/pair-worker.sh --cloud <cloud URL>
```
Check the layout:
```bash
ls -l /opt/meta-lister-platform/
sudo stat -c '%U %a' /var/lib/meta-lister-worker
systemctl is-enabled meta-lister-worker
```
Expected: `current -> releases/<RELEASE>`, `meta-lister-worker 700`, `enabled`.

## 9. Start the test cloud and testmarket on the dev PC

For day 1 the cloud runs on the dev PC on the local network (if the owner chose a hosted cloud, use its address
wherever `http://<DEVPC_IP>:8080` appears and skip window 1). Plain HTTP is acceptable on the local network for this
test only.

First check whether the pilot cloud guide exists: `Test-Path .\docs\ops\PILOT_CLOUD.md`. If it prints `True`, the
cloud refuses plain HTTP on the network, and that guide replaces the firewall rule, windows 1 and 2 and the VM check
below. Its one-time setup on the dev PC was done before the box arrived (the cloud with HTTPS on port 8443,
testmarket on port 4100). Today run, in this order, that guide's Step 7 (the seed: it creates the pilot's tenant,
dealership, staff users and testmarket test users, at least two, and prints a pairing code), then its "On the G10 VM"
points 1 to 5 (the VM trusts the pilot CA with `scripts/pilot-vm-trust.sh`, the box pairs with the seed's code, and
the seed's second run creates one testmarket account per test user). Only the seed creates the tenant, the pairing
code and the accounts: the seed, the Day-2 demo and the dealership admin's pages look only at the seed's dealership.
The seed's second run prints DLR_ID (`Dealership`), DEV_ID (`Box`) and one `Account` line per test user. From then on:
- run the dev PC commands of steps 10 to 16 in a PowerShell window in the pilot's code folder
  (`%USERPROFILE%\MetaListerPilot\app`, which has the same tools) after `. .\scripts\pilot-env.ps1`, and use
  `https://<DEVPC_IP>:8443` wherever this runbook says `http://<DEVPC_IP>:8080` or `http://127.0.0.1:8080` (the pilot
  cloud listens only on the dev PC's network address; open it in a browser that trusts the pilot CA, as that guide's
  "Opening the cloud in a staff browser" says);
- step 10: set `$env:META_LISTER_CLOUD_URL = $env:PILOT_CLOUD_URL`, sign in with `--email $env:PILOT_ADMIN_EMAIL`, and
  skip `setup-dealership`, `pairing-code` and `pair-worker.sh`: the box is paired already, named `g10-lot-box-1`;
- step 11: skip `add-account`. ACC_ID is the account of the first test user (`sam.seller` in that guide's example)
  and ACC_ID_2 the second; they sign in with the seed's usernames and its TEST password;
- step 17: leave the pilot cloud and testmarket running for days 2 and 3, and skip the firewall clean-up.

If it prints `False`, carry on here.

Find DEVPC_IP with `ipconfig` ("IPv4 Address" of the adapter on the box's network). Then open PowerShell **as
Administrator** and keep that window open until windows 1 and 2 below are running. It notes the Node.js firewall
rules that exist before today, then lets only the box reach ports 8080 and 4100 on the dev PC (the VM's traffic
arrives from HOST_IP because the box hides the VM behind its own address):
```powershell
$node = (Get-Command node).Source
$nodeRules = { Get-NetFirewallApplicationFilter | Where-Object { $_.Program -eq $node } | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' } }
@((& $nodeRules).Name) | Set-Content "$env:USERPROFILE\meta-lister-node-rules-before.txt"
New-NetFirewallRule -DisplayName "Dreidas day-1 test from the G10" -Direction Inbound -Protocol TCP -LocalPort 8080,4100 -RemoteAddress <HOST_IP> -Action Allow -Profile Any
```

Window 1, the cloud (normal PowerShell):
```powershell
cd "C:\Users\Founder A\meta-lister-platform"
npm run build
$env:CLOUD_HOST = "0.0.0.0"; $env:CLOUD_PORT = "8080"; $env:CLOUD_DATA_DIR = "data\cloud-g10-day1"
$env:BOOTSTRAP_ADMIN_EMAIL = "<admin email>"
$env:BOOTSTRAP_ADMIN_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host "New cloud admin password (save it in the password manager)" -AsSecureString)))
npm run start:cloud
```
Expected: a line with `"msg":"bootstrap platform admin created"`, then
`{"ts":"...","level":"info","msg":"cloud listening","svc":"cloud","url":"http://0.0.0.0:8080","db":"pglite","migrations_applied":["0001_init"]}`
(when later plans have added migrations, they are listed after `0001_init`, for example `"0002_enrollment"`). If
Windows asks whether Node.js may use the network, choose **Allow**: "Cancel" would add a block rule that also blocks
the box. The next part narrows what Allow opened. Keep this window open all day.

Window 2, testmarket (normal PowerShell). Pick two TEST passwords now, one for each test seller, using letters and
digits only (testmarket splits this setting at `:` and `,`, so either character would cut a password short). They
are test data for our own app, not anyone's real password:
```powershell
cd "C:\Users\Founder A\meta-lister-platform"
$env:TESTMARKET_HOST = "0.0.0.0"; $env:TESTMARKET_PORT = "4100"
$env:TESTMARKET_CONTROL_TOKEN = [guid]::NewGuid().ToString("N")
$env:TESTMARKET_USERS = "sam.seller:<test password 1>,riley.seller:<test password 2>"
npm run start:testmarket
```
Expected: `{"msg":"testmarket listening","url":"http://0.0.0.0:4100"}`. Keep this window open all day: testmarket keeps
its users and sign-ins in memory only, so restarting it signs everyone out (that is testmarket, not the worker).

Back in the Administrator window: when Windows asked about Node.js and you chose Allow, Windows added its own rules
that let any address in. Narrow every Node.js rule added today to the box's address (and drop a block rule, if
Cancel was chosen), then look:
```powershell
$before = @(Get-Content "$env:USERPROFILE\meta-lister-node-rules-before.txt")
$new = @(& $nodeRules | Where-Object { $_.Name -notin $before })
$new | Where-Object { $_.Action -eq 'Allow' } | Set-NetFirewallRule -RemoteAddress <HOST_IP>
$new | Where-Object { $_.Action -eq 'Block' } | Remove-NetFirewallRule
& $nodeRules | Format-Table DisplayName, Action, Enabled, @{ Name = 'RemoteAddress'; Expression = { ($_ | Get-NetFirewallAddressFilter).RemoteAddress } }
```
Expected: every `Allow` line shows `<HOST_IP>` as RemoteAddress, or nothing is listed (Windows did not ask). A line
that shows `Any` comes from before today: Node.js programs on this PC were already open to the whole network. Leave
it as it is and write it under "Problems" in the results file, because then the test cloud is reachable from other
devices on this network today.

VM: check the VM can reach both:
```bash
curl -fsS http://<DEVPC_IP>:8080/healthz; echo
curl -fsS -o /dev/null -w '%{http_code}\n' http://<DEVPC_IP>:4100/login
```
Expected: `{"ok":true}` and `200`. If either hangs, see `docs/ops/RESCUE.md 'First checks'`.

## 10. Pair the worker with the cloud

Window 3 on the dev PC (normal PowerShell):
```powershell
cd "C:\Users\Founder A\meta-lister-platform"
$env:META_LISTER_CLOUD_URL = "http://127.0.0.1:8080"
$env:META_LISTER_ADMIN_TOKEN = node ops/tools/meta-lister-admin.mjs login --email <admin email>
node ops/tools/meta-lister-admin.mjs setup-dealership --tenant "Pilot Dealer" --dealership "Pilot Lot" --timezone America/Chicago
```
Expected: `Admin password:` (typing shows nothing; if it says there is no terminal to ask in, set
`$env:META_LISTER_ADMIN_PASSWORD` the same way as the bootstrap password in step 9 and run the login line again), then
`signed in as <admin email> (platform_admin); token valid until ...`, then JSON with `"tenant_id": "ten_..."` and
`"dealership_id": "dlr_..."`. Write DLR_ID down.

```powershell
node ops/tools/meta-lister-admin.mjs pairing-code --dealership <DLR_ID> --device-name g10-pilot-1
```
Expected: `"code": "XXXX-XXXX-XXXX"` and `expires_at`. The code works once, for 15 minutes.

VM:
```bash
sudo bash /opt/meta-lister-platform/current/ops/vm/pair-worker.sh --cloud http://<DEVPC_IP>:8080 --name g10-pilot-1
```
Type the code when asked. Expected: a log line with `"msg":"paired"` and `"device_id":"dev_..."`, then `[meta-lister]
paired and running. Logs: journalctl -u meta-lister-worker -f -o cat`. That log command works without sudo for the
`metalister` user (it is in the `adm` and `systemd-journal` groups); stop following the log with Ctrl+C.

Dev PC:
```powershell
node ops/tools/meta-lister-admin.mjs devices
```
Expected: one device with `"name": "g10-pilot-1"`, `"status": "ACTIVE"`, `"agent_version": "0.1.0"`, a `last_seen_at`
that moves forward when you run the command again 10 seconds later, and `stats` with `host_total_mb` about 12500.
**Gate A is met** when this shows. Write DEV_ID down.

## 11. Add two test accounts and sign them in

Two accounts on one box, each with its own browser profile, as at a dealership with several salespeople. Dev PC:
```powershell
node ops/tools/meta-lister-admin.mjs add-account --device <DEV_ID> --name "Sam Seller (test)" --base-url http://<DEVPC_IP>:4100 --handle sam.seller
node ops/tools/meta-lister-admin.mjs add-account --device <DEV_ID> --name "Riley Seller (test)" --base-url http://<DEVPC_IP>:4100 --handle riley.seller
```
Expected: two JSON objects, each with `"account_id": "acc_..."`, `"platform": "testmarket"` and
`"status": "PENDING_ENROLLMENT"`. Write Sam's account down as ACC_ID and Riley's as ACC_ID_2.

Now each test seller signs in inside their own account's browser. First check which way this release has, on the dev
PC: `Test-Path .\src\cloud\dashboard\enroll-page.ts`. Write the answer in the results file.

**If it prints `True`** (the remote sign-in screen is built), the test seller signs in from the dashboard, the way a
salesperson will. For Sam:
1. On the dev PC, open a browser at the cloud address from step 10 (normally `http://127.0.0.1:8080`) followed by
   `/admin/accounts/<ACC_ID>/enroll`, and sign in with the cloud admin email and password from step 9.
2. Press **Start sign-in**. After a few seconds a picture of Sam's own browser on the VM appears.
3. Click the username box in the picture, type `sam.seller`, press Tab, type Sam's TEST password from step 9 and press
   Enter. The picture shows the "My listings" page.
4. Press **I'm signed in**. Expected: "Done. The salesperson is signed in, and Meta Lister can now work in this
   account." The account becomes READY by itself.

Then the same for Riley: `/admin/accounts/<ACC_ID_2>/enroll`, `riley.seller` and Riley's TEST password. If the page's
words differ a little from these, follow the page.

**If it prints `False`** (the screen is not built yet), use the TEST FIXTURE, which works only with testmarket. VM:
```bash
sudo bash /opt/meta-lister-platform/current/ops/testing/enroll-test-account.sh --account <ACC_ID> --base-url http://<DEVPC_IP>:4100 --username sam.seller
sudo bash /opt/meta-lister-platform/current/ops/testing/enroll-test-account.sh --account <ACC_ID_2> --base-url http://<DEVPC_IP>:4100 --username riley.seller
```
Each one asks for that seller's TEST password from step 9 (nothing shows). Expected each time: a line like
`{"enrolled":true,"username":"sam.seller","profile":"/var/lib/meta-lister-worker/profiles/<ACC_ID>"}` (Riley's names
`riley.seller` and `<ACC_ID_2>`) and `[meta-lister] signed in ... Next, on the dev PC: ...`. Then, dev PC:
```powershell
node ops/tools/meta-lister-admin.mjs ready --account <ACC_ID>
node ops/tools/meta-lister-admin.mjs ready --account <ACC_ID_2>
```
Expected: `"status": "READY"` twice.

Either way, dev PC: `node ops/tools/meta-lister-admin.mjs accounts` lists both accounts with `"status": "READY"`.

## 12. Run one job for each account

VM: start a CPU sample first (one line per second for 90 seconds), and run the two jobs on the dev PC while it runs:
```bash
vmstat 1 90 | tee ~/vmstat-first-jobs.txt
```
Dev PC, within those 90 seconds:
```powershell
node ops/tools/meta-lister-admin.mjs sync-inbox --account <ACC_ID> --wait
node ops/tools/meta-lister-admin.mjs sync-inbox --account <ACC_ID_2> --wait
```
Expected for each, within about 30 seconds: JSON with `"kind": "SYNC_INBOX"`, `"state": "VERIFIED"`,
`"attempt_no": 1`, `"failure_reason": null` and a `result` with `threads` 0, `new_messages` 0, `new_leads` 0 and
`reply_jobs` empty. Each job went cloud, worker, that account's own browser, testmarket and back, and the worker first
checked that the right test user was signed in. In the `vmstat` lines, find the lowest number in the `id` column
(percent of CPU idle): 100 minus it is how busy the VM was at the busiest second. Write it in the results file.

VM, the worker's side:
```bash
journalctl -u meta-lister-worker -o cat --since "15 min ago" | grep '"job finished"'
sudo ls /var/lib/meta-lister-worker/profiles/
sudo ls -l /var/lib/meta-lister-worker/profiles/<ACC_ID>/Default/Cookies /var/lib/meta-lister-worker/profiles/<ACC_ID_2>/Default/Cookies
```
Expected: two lines with `"kind":"SYNC_INBOX"` and `"outcome":"VERIFIED"`; exactly two folders, `<ACC_ID>` and
`<ACC_ID_2>` (one separate browser profile per account); both `Cookies` files exist (each sign-in lives in its own
profile, inside the VM only). The worker's Chromium on Linux keeps them in `Default/Cookies`, not in
`Default/Network/Cookies` as Chrome on Windows does (seen on the G10 on 2026-11-07).

## 13. Reboot the VM and check both sign-ins survived

VM: `sudo reboot` (the SSH session closes). Wait one minute. Dev PC:
```powershell
ssh -J metalister@<HOST_IP> metalister@192.168.122.10 "systemctl is-active meta-lister-worker; cloud-init status"
node ops/tools/meta-lister-admin.mjs devices
node ops/tools/meta-lister-admin.mjs sync-inbox --account <ACC_ID> --wait
node ops/tools/meta-lister-admin.mjs sync-inbox --account <ACC_ID_2> --wait
node ops/tools/meta-lister-admin.mjs accounts
```
Expected: `active` and `status: disabled` (cloud-init only ran on the first boot); the device's `stats.uptime_s` is small
again; both new jobs end `"state": "VERIFIED"`; both accounts are still `"status": "READY"`. **This is the persistence
half of gate B**: each account's own browser kept its own sign-in through a VM reboot.

If a job does not finish and `accounts` shows `NEEDS_ATTENTION` with `LOGGED_OUT`, that sign-in did not survive. First
check that testmarket (window 2) was not restarted. If it was not, this is a real finding: save the logs from before
the reboot (VM: `journalctl -u meta-lister-worker -b -1 -o cat > ~/worker-before-reboot.log`) and see
`docs/ops/RESCUE.md 'An account says NEEDS_ATTENTION'`.

## 14. Record the numbers

VM, then the box (paste both tables into the results file):
```bash
sudo bash /opt/meta-lister-platform/current/ops/vm/record-vm.sh --cloud http://<DEVPC_IP>:8080 --label "after the first jobs"
```
```bash
sudo bash ~/release/ops/host/record-host.sh --label "VM running, worker idle"
```
Look at: worker memory now and peak, synced writes (ms each; under 5 ms is comfortable for the worker's diary), the
download speed, the cloud round trip, and the host's free memory with the VM running. Under "Problems" in the results
file, write anything that went wrong today with the exact error text.

## 15. Memory benchmark with 1, 2, 4 and 8 browser profiles

This measures what each extra salesperson browser costs on this VM. The pilot plans 2 to 4 accounts; 8 is measured
early for the 7 to 9 question. VM:
```bash
sudo systemctl stop meta-lister-worker
cd /opt/meta-lister-platform/current
export PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright
node scripts/measure-browser-memory.mjs about:blank 1,2,4,8 20 | tee ~/membench-blank.jsonl
node scripts/measure-browser-memory.mjs http://<DEVPC_IP>:4100/login 1,2,4,8 20 | tee ~/membench-testmarket.jsonl
sudo systemctl start meta-lister-worker
```
Expected: four JSON lines per run (`"browsers":1`, `2`, `4`, `8`), each with `"measure":"pss"`, `per_browser_mib`,
`avg_launch_ms`, a number for `idle_cpu_pct` and `host_free_mib`; about 2 minutes per run.

Copy `browsers`, `pss_mib`, `per_browser_mib`, `avg_launch_ms`, `idle_cpu_pct` and `host_free_mib` of every line into
the results file. How to read it: memory for N accounts is roughly N x `per_browser_mib` plus the worker itself (step
14). `idle_cpu_pct` is the share of all the VM's CPU that N browsers use while they just sit on a page; `avg_launch_ms`
and the busiest second from step 12 show the CPU cost of real work. testmarket pages are tiny; real Marketplace pages
are heavier and cannot be measured until the live gate (O01, O02) is open, so these numbers alone do not settle a RAM
upgrade or a stronger box.

## 16. Power-cut test with everything running

Pull the power adapter out of the wall socket, count 30 seconds, plug it back in. Do not press the power button.
Expected within about 3 minutes, without touching anything, on the dev PC:
```powershell
node ops/tools/meta-lister-admin.mjs devices
node ops/tools/meta-lister-admin.mjs sync-inbox --account <ACC_ID> --wait
```
`last_seen_at` is fresh, `stats.uptime_s` is small, and the job ends `"state": "VERIFIED"`.

If the box stays off: press the power button to continue and write in the results "Day-1 blocker: the box does not
power on by itself after a power cut (BIOS setting found: ...)". The owner chooses the fix
(`docs/ops/RESCUE.md 'The box stays off after a power cut'`).

## 17. Finish: snapshot, results and clean-up

Box: snapshot the working VM (it stops for about a minute):
```bash
sudo virsh shutdown meta-lister-vm
while [ "$(sudo virsh domstate meta-lister-vm)" != "shut off" ]; do sleep 2; done
sudo virsh snapshot-create-as meta-lister-vm day1-working --description "Day 1: paired, two test accounts signed in"
sudo virsh start meta-lister-vm
sudo virsh snapshot-list meta-lister-vm
```
Expected: `Domain 'meta-lister-vm' is being shutdown`, `Domain snapshot day1-working created`, `Domain 'meta-lister-vm'
started` and a list containing `day1-working`. The snapshot holds the device key and the browser sign-ins: it stays on
the box and is never copied anywhere else.

Write the results file `00_COMMAND_CENTER/evidence/<date>-g10-day1/results.md` (date of the day, for example
`2026-11-12`): the values table from step 1, the BIOS menu paths and settings, the host table compared with the spec
page (step 6), which sign-in way step 11 used, the busiest second from step 12, the VM and host tables (step 14), the
benchmark lines (step 15), both power-cut results (steps 6 and 16), problems with exact error text, and how long each
step took. Never put `/var/lib/meta-lister-worker/identity.json`, a browser profile or a snapshot in it.

Dev PC clean-up at the end of the test day, only if step 9 used windows 1 and 2. With the pilot cloud guide, skip
it: the pilot cloud, testmarket and that guide's two firewall rules keep running for days 2 and 3, and the guide says
how to close them after the pilot. Otherwise stop windows 1 and 2 with Ctrl+C. Then, in PowerShell as Administrator,
remove every Node.js rule Windows added today and the day's own rule. The block removes nothing unless the list that
step 9 wrote exists, so it can never remove a rule from before today:
```powershell
$node = (Get-Command node).Source
$beforeFile = "$env:USERPROFILE\meta-lister-node-rules-before.txt"
if (Test-Path $beforeFile) {
  $before = @(Get-Content $beforeFile)
  Get-NetFirewallApplicationFilter | Where-Object { $_.Program -eq $node } | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Name -notin $before } | Remove-NetFirewallRule
  Remove-NetFirewallRule -DisplayName "Dreidas day-1 test from the G10"
  Remove-Item $beforeFile
} else { 'No list from step 9, so nothing was removed.' }
```
Expected: no output and no error. `No list from step 9, so nothing was removed.` means step 9 wrote no list (the
pilot cloud guide was used): remove nothing by hand.
