# Day-2 demo runbook

> **Status 2026-11-08: sections 0 to 9 and "If something goes wrong" are for Option 1b**, the setup the 72-hour test
> runs: the cloud and testmarket in Docker on cloudhost (`docs/ops/PILOT_CLOUD.md`, "Option 1b"; D20), the dev PC on
> another router, and the G10's VM reached through two SSH jumps. The demo tool `scripts/pilot-demo.ts` runs there
> through `ops/pilot-linux/demo.sh`, and the evidence secret scan through `ops/pilot-linux/scan.sh`. Both wrappers are
> tested only on the dev PC against a stub `docker`; they are not yet copied to cloudhost or run there (issue #5), so
> nothing in sections 0 to 9 has run on the real setup yet. The Option 1 version (the cloud on the dev PC, PowerShell)
> is kept only as the labeled rehearsal at the end.

> Everything here runs against **testmarket, our own test app**. It proves our system end to end on that app. It proves
> nothing about Facebook Marketplace: personal listing (O01) and inbox (O02) are unverified external gates, and the
> worker refuses that platform.

What the demo shows: one real vehicle with real photos is published, updated, gets a buyer message, is answered once
with a lead recorded, and is retired; then the UNKNOWN queue and a live reconcile; then the evidence. Before you start,
the box must be paired and the accounts signed in and READY (G10 day 1 did both; `docs/ops/PILOT_CLOUD.md`, "Option 1b").

Where each command runs. Every command block starts with a comment that says where:

- `# On cloudhost`: an SSH session from the dev PC, `ssh opsuser@cloudhost` (over Tailscale). Every `demo` command runs
  here, in the shell section 0 sets up. The pilot's files are in `~/meta-lister-pilot` there.
- `# On the VM`: a shell on the G10's worker VM. The dev PC reaches it only through cloudhost and then the G10 host:
  `ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10`.
- `# On the dev PC`: Git Bash on the dev PC, in the repo folder unless the block says otherwise.

The addresses are the Day-1 ones (`00_COMMAND_CENTER/evidence/2026-11-07-g10-day1/results.md`): cloudhost
192.168.50.153 on the home Wi-Fi (`cat ~/meta-lister-pilot/lan-ip` there), the G10 host 192.168.50.192, its VM
192.168.122.10.

## 0. Thirty minutes before

Keep three windows open on the dev PC: one for the browser tunnel, one on cloudhost, one on the VM (section 8).

```bash
# On the dev PC (Git Bash), in its own window, left open: the dashboard and testmarket in this PC's browser
ssh -N -L 127.0.0.1:18443:127.0.0.1:8443 -L 127.0.0.1:14100:127.0.0.1:4100 opsuser@cloudhost
```

The dashboard is then at `https://127.0.0.1:18443` (this Windows user trusts the pilot CA since Day 1; never click past
a certificate warning) and testmarket at `http://127.0.0.1:14100`. Sign in to testmarket there as the test user to show
the results. A second session in this browser does not disturb the box's own session.

```bash
# On cloudhost (ssh opsuser@cloudhost): the demo shell; define these in every new session
cd ~/meta-lister-pilot
ls demo.sh scan.sh            # both must be there (PILOT_CLOUD.md, "Option 1b": copied from the repo)
demo() { bash ~/meta-lister-pilot/demo.sh "$@"; }
idin() { [[ "$1" =~ ${2}_[a-z0-9]+ ]] && printf '%s\n' "${BASH_REMATCH[0]}"; }
account=sam.seller            # the testmarket user whose account you show (its acc_ id works too)
TS=$(date +%Y%m%d-%H%M); echo "$TS"
(umask 077 && mkdir -p demo/photos "demo/evidence-$TS")
docker ps --filter name=meta-lister --format '{{.Names}}: {{.Status}} {{.Ports}}'
docker inspect -f '{{.Config.Image}}' meta-lister-cloud
demo status
```

`demo` runs `scripts/pilot-demo.ts` as the dealership admin in a one-off container of the running cloud's image (the
tag, `meta-lister-pilot:<commit>`, names the commit the cloud runs). The container sees `~/meta-lister-pilot/demo` as
`/demo`, so `--photos`, `--out` and `--screenshots` take paths under `/demo`. `idin` picks the first id with a prefix out
of a command's output. Keep the `TS` value: section 9 uses it on the dev PC too.

Healthy means: `Cloud ok`, `testmarket ok`, both containers `Up`, the box last seen under 30 s ago, every account READY,
no UNKNOWN line. If not, see "If something goes wrong" below. With two or more READY accounts the helper never guesses
which one to use, so every `publish` and `sync` below names `$account`.

Copy the real vehicle's photos to cloudhost (JPEG, PNG or WebP; up to 20; each under 10 MB; together under 70 MB). They
are published in file-name order. Use a vehicle the owner approved for the pilot.

```bash
# On the dev PC (Git Bash): the approved photos; PHOTOS is an example path, put in the folder that holds them
PHOTOS=/c/Users/Public/demo-vehicle-photos
scp "$PHOTOS"/* opsuser@cloudhost:meta-lister-pilot/demo/photos/
```

Then pause the backups for the whole demo and take one by hand. Each backup (`~/meta-lister-pilot/backup.sh`, from the
crontab every 6 hours) stops the cloud for up to a minute: that ends any live remote sign-in and breaks a running
`--wait`, and `demo` refuses to start while the cloud is stopped.

```bash
# On cloudhost: pause the backup line in the crontab, then a backup by hand
date; crontab -l
crontab -l | sed '/^[^#].*meta-lister-pilot\/backup\.sh/s/^/#PAUSED# /' | crontab -
crontab -l                    # the backup line now starts with #PAUSED#
bash ~/meta-lister-pilot/backup.sh >> ~/meta-lister-pilot/backup.log 2>&1; tail -n 1 ~/meta-lister-pilot/backup.log
ls ~/meta-lister-pilot/demo/photos
```

The last `backup.log` line must end `ok`. A backup by hand appends to `backup.log` like the cron line does, because
`scan.sh` and `restore.sh` use only backups that `backup.log` marks `ok`. Give the cloud ten seconds after the backup,
then run `demo status` again.

Pause the same way whenever a salesperson signs in through the remote sign-in screen, and resume once the account shows
READY. If you leave the line running instead, keep every step that needs the cloud away from the backup times:
`0 */6 * * *` is 00:00, 06:00, 12:00 and 18:00 in cloudhost's own time zone (`timedatectl` shows it). Day 1's first
backup ran at 12:00 UTC; if cloudhost runs on UTC, that is 16:00, 22:00, 04:00 and 10:00 Pacific (not checked).

## 1. The box is alive

`demo status` (on cloudhost): read out the box's name, how many seconds ago it was last seen, the worker's memory and the
box's free memory, and that every account is READY.

## 2. One real vehicle with real photos

```bash
# On cloudhost, the demo shell
out=$(demo vehicle --vin 1M8GDM9AXKP042788 --stock T1001 --year 2021 --make Toyota --model Camry --trim SE --mileage 42115 --price 23995 --photos /demo/photos --description "One owner. Dealer-supplied description." | tee /dev/tty)
vehicle=$(idin "$out" veh); echo "$vehicle"
```

The values above are an example. Use the real vehicle's VIN, stock number, year, make, model, trim, mileage, price and
description from the dealership: only dealer-supplied facts, nothing invented. `| tee /dev/tty` shows the output while
it is kept in `out`.

A second showing (for example the real demo after a rehearsal) reuses this vehicle: with the same VIN and stock number,
`demo vehicle` returns the same `veh_...` id and adds nothing (the cloud keeps one vehicle per VIN and stock number at a
dealership). The vehicle keeps the facts it already has, including a price changed in section 4. Its listing was
retired in section 7 of the first showing, so section 3 publishes it again; if the first showing stopped before
section 7, retire that listing first.

## 3. Publish

```bash
# On cloudhost, the demo shell
out=$(demo publish --vehicle "$vehicle" --account "$account" --wait | tee /dev/tty)
listing=$(idin "$out" lst); echo "$listing"
```

Expected last line: `job_... CREATE_LISTING VERIFIED attempt 1`. Refresh "My listings" on testmarket: the listing with
its photos, price, mileage, VIN and stock number, under the "not Facebook Marketplace" banner.

Say: the box got a signed job and wrote it into its own journal first. It checked that the right account was signed in
and looked whether the listing was already there, got the cloud's go-ahead, and wrote "about to send" in its journal
just before it pressed publish, in the salesperson's own browser profile. Then it looked at the result again before
reporting VERIFIED.

## 4. Update the price

```bash
# On cloudhost, the demo shell
demo update --listing "$listing" --price 22495 --wait
```

Expected: `UPDATE_LISTING VERIFIED`. Refresh: same listing, new price.

## 5. A buyer writes in

```bash
# On cloudhost, the demo shell
demo buyer --listing "$listing" --name "Jordan Buyer" --message "Hi! Is the Camry still available?"
```

Say: this is the simulated outside world (testmarket's control API). The box never uses that API; it sees the message in
the seller's inbox the way a person would.

## 6. Inbox, reply and lead

```bash
# On cloudhost, the demo shell
demo sync --account "$account" --wait
demo leads
```

Expected from `sync`: `SYNC_INBOX VERIFIED`, then `SEND_REPLY VERIFIED`, then
`Lead lead_... REPLIED: Jordan Buyer about listing lst_...`. On testmarket the thread shows the buyer's message and one
reply built only from the vehicle's facts ("... It's available at $22,495 ..."). `leads` shows the lead with its
tenant, dealership, account, listing, vehicle, thread and first message.

Run `demo sync --account "$account" --wait` again: no new lead and no second reply.

## 7. Retire

```bash
# On cloudhost, the demo shell
demo retire --listing "$listing" --wait
```

Expected: `RETIRE_LISTING VERIFIED`; testmarket shows SOLD.

## 8. The UNKNOWN queue and a live reconcile

Say: when the box may have done something but cannot prove it (it crashed in the middle, or the answer got lost), the
job becomes UNKNOWN. An UNKNOWN job is never sent again. We ask the box to look, and what it sees decides.

`demo unknown` normally says `No UNKNOWN jobs`. To make one on purpose (a crash drill, test app only):

1. On cloudhost, add a second vehicle as in section 2 with another VIN and stock number, and keep its id:
   `vehicle2=$(idin "$out" veh)`.
2. Open the VM in the third window and check that the crash drill is installed. The release does not ship it, and the
   Day-1 record does not show it installed:

   ```bash
   # On the dev PC (Git Bash): a shell on the VM, through cloudhost and the G10 host
   ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10
   ```

   ```bash
   # On the VM: the names from PILOT_CLOUD.md "On the G10 VM", the release, and the drill
   UNIT=meta-lister-worker.service
   DATA_DIR=/var/lib/meta-lister-worker
   readlink /opt/meta-lister-platform/current     # Day 1: releases/meta-lister-platform-0.1.0-6f6b6ea
   test -f /usr/local/lib/meta-lister/pilot-crash-drill.mjs && echo 'drill installed' || echo 'drill missing'
   ```

   If it says `drill missing`, copy `scripts/pilot-crash-drill.mjs` from the commit in the release name (`6f6b6ea` on
   Day 1) and install it where the worker's account can read it but not change it:

   ```bash
   # On the dev PC (Git Bash), in the repo; 6f6b6ea is the commit in the release name
   git show 6f6b6ea:scripts/pilot-crash-drill.mjs > /tmp/pilot-crash-drill.mjs
   ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10 'install -d -m 0700 ~/pilot'
   scp -J opsuser@cloudhost,metalister@192.168.50.192 /tmp/pilot-crash-drill.mjs metalister@192.168.122.10:pilot/
   rm /tmp/pilot-crash-drill.mjs
   ```

   ```bash
   # On the VM
   sudo install -d -m 0755 /usr/local/lib/meta-lister
   sudo install -m 0644 ~/pilot/pilot-crash-drill.mjs /usr/local/lib/meta-lister/pilot-crash-drill.mjs && rm ~/pilot/pilot-crash-drill.mjs
   ```

3. Start the drill as the worker's own account and wait for `Watching ...`. As that account it can read the journal and
   stop the worker, and nothing else:

   ```bash
   # On the VM
   (cd / && sudo runuser -u meta-lister-worker -- /usr/local/bin/node --disable-warning=ExperimentalWarning /usr/local/lib/meta-lister/pilot-crash-drill.mjs --data-dir "$DATA_DIR" --pid "$(systemctl show -p MainPID --value "$UNIT")")
   ```

4. Publish the second vehicle, without `--wait`:

   ```bash
   # On cloudhost, the demo shell
   out=$(demo publish --vehicle "$vehicle2" --account "$account" | tee /dev/tty)
   job2=$(idin "$out" job); listing2=$(idin "$out" lst); echo "$job2 $listing2"
   ```

5. The VM prints `Killed worker pid ... while CREATE_LISTING job_... attempt 1 was MAYBE_SENT.` systemd starts the
   worker again; if it has not within a minute, on the VM: `sudo systemctl start "$UNIT"`.
6. `demo unknown` shows the job as UNKNOWN with `WORKER_RESTART_AFTER_POSSIBLE_SEND`. If the job is VERIFIED instead,
   the drill missed the moment: repeat with a third vehicle.
7. Reconcile it; the box looks for the listing on testmarket:

   ```bash
   # On cloudhost, the demo shell
   demo reconcile --job "$job2" --wait
   ```

   - found and matching: the original job becomes `VERIFIED` (it really had been created);
   - not found: it becomes `FAILED (NOT_PRESENT_AFTER_RECONCILE)` and the cloud queues a fresh job for the same
     operation, which then publishes it once (`demo status` until the queue is empty).
8. "My listings" shows exactly one listing for the second vehicle.

## 9. Evidence

Pack the worker's screenshots and its log into the VM admin's private `~/pilot` folder (the worker's folder is private
to its user):

```bash
# On the VM
sudo tar -C "$DATA_DIR" -czf ~/pilot/demo-screenshots.tgz evidence && sudo chown "$(id -un)" ~/pilot/demo-screenshots.tgz
sudo journalctl -u "$UNIT" --since '-3 hours' --no-pager > ~/pilot/worker.log
```

Bring them to cloudhost through the dev PC (cloudhost has no SSH login on the box):

```bash
# On the dev PC (Git Bash); TS is the value section 0 printed on cloudhost (an example is shown)
TS=20261109-1000
mkdir -p ~/meta-lister-demo-$TS && chmod 700 ~/meta-lister-demo-$TS && cd ~/meta-lister-demo-$TS
scp -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10:pilot/demo-screenshots.tgz metalister@192.168.122.10:pilot/worker.log .
scp demo-screenshots.tgz worker.log "opsuser@cloudhost:meta-lister-pilot/demo/evidence-$TS/"
```

Write the evidence with the screenshot hash checks, and add the cloud's log and image tag. On Option 1b the cloud's
output is only in `docker logs`, and the tag (`meta-lister-pilot:<commit>`) shows which commit of the code ran:

```bash
# On cloudhost, the demo shell, in ~/meta-lister-pilot
tar -xzf "demo/evidence-$TS/demo-screenshots.tgz" -C "demo/evidence-$TS" && rm "demo/evidence-$TS/demo-screenshots.tgz"
demo evidence --out "/demo/evidence-$TS" --screenshots "/demo/evidence-$TS/evidence"
docker inspect -f '{{.Config.Image}}' meta-lister-cloud > "demo/evidence-$TS/cloud-image.txt"
docker logs --since 4h meta-lister-cloud > "demo/evidence-$TS/cloud.log" 2>&1
```

In `summary.md` every screenshot row must say `OK` (the file matches the hash the worker reported).

Then a backup by hand, taken after the demo so that the scan knows every token the cloud issued during it, and the
secret scan of the whole evidence folder before anything leaves cloudhost:

```bash
# On cloudhost
bash ~/meta-lister-pilot/backup.sh >> ~/meta-lister-pilot/backup.log 2>&1; tail -n 1 ~/meta-lister-pilot/backup.log
bash ~/meta-lister-pilot/scan.sh ~/meta-lister-pilot/demo/evidence-$TS
```

Expected: the backup line ends `ok`; the scan prints the backup it used (the one just taken) and
`/scan/1-evidence-<TS> is ...`, then `no secrets found in 1 folders` (exit code 0). A finding prints the folder, file,
line and kind (never the secret) and `<n> findings` (exit code 1): stop, copy nothing into the repo, keep the output and
tell the owner.

Resume the cron backups:

```bash
# On cloudhost: put the backup line back
crontab -l | sed 's/^#PAUSED# //' | crontab -
crontab -l                    # the backup line starts with "0 */6" again
```

Only after `no secrets found`, copy the project record into the repo: `summary.md`, `jobs.json`, `leads.json`,
`cloud-image.txt` and the screenshots. Never copy the worker's `identity.json`, its browser profiles, `secrets.env`, a
backup, or anything from the pilot data folder.

```bash
# On the dev PC (Git Bash), in the repo; TS as above
D="00_COMMAND_CENTER/evidence/$(date +%Y-%m-%d)-day2-demo"
mkdir -p "$D/screenshots"
scp "opsuser@cloudhost:meta-lister-pilot/demo/evidence-$TS/"{summary.md,jobs.json,leads.json,cloud-image.txt} "$D/"
scp "opsuser@cloudhost:meta-lister-pilot/demo/evidence-$TS/evidence/*" "$D/screenshots/"
rm -rf ~/meta-lister-demo-$TS
```

Delete the VM's copies too:

```bash
# On the VM
rm ~/pilot/demo-screenshots.tgz ~/pilot/worker.log
```

## If something goes wrong

- **A job stays QUEUED with ACCOUNT_NOT_READY.** The account showed a login page, a security check or another account
  and was paused (NEEDS_ATTENTION). The salesperson signs in again themselves through the remote sign-in screen, which
  marks the account READY once the box sees the right user. Pause the backup line first (section 0) and resume it after.
  Never work around a security check.
- **A job ends FAILED with EXTERNAL_GATE_NOT_PASSED.** That account is a `facebook_marketplace` account. Expected: the
  gate is not passed.
- **`demo` says `meta-lister-cloud is not running`.** Usually a backup is running. Check, and try again in a minute:

  ```bash
  # On cloudhost
  docker ps -a --filter name=meta-lister --format '{{.Names}}: {{.Status}}'
  tail -n 3 ~/meta-lister-pilot/backup.log
  ```

  If the cloud stays `Exited` with no backup running: `docker start meta-lister-cloud` (on cloudhost).
- **`Cloud` is not ok.** Its log, its image and its state, and the health check from cloudhost itself:

  ```bash
  # On cloudhost
  docker logs --tail 30 meta-lister-cloud
  docker inspect -f '{{.Config.Image}} {{.State.Status}} exit {{.State.ExitCode}} restarts {{.RestartCount}}' meta-lister-cloud
  curl -fsS --cacert ~/meta-lister-pilot/data/tls/ca.crt "https://$(cat ~/meta-lister-pilot/lan-ip):8443/healthz"; echo
  ```

  The health check prints `{"ok":true}` when the cloud answers. Docker restarts a cloud that exits. Exit code 2: a
  setting is wrong, and the log says which. Exit code 4: the log names a `cloud.pid` in the data folder that looks alive;
  check with `docker ps -a` that no other container uses `~/meta-lister-pilot/data` (the restore drill uses its own
  copy), then follow the log's message.
- **The box was last seen more than a minute ago.** The worker and its way to the cloud:

  ```bash
  # On the VM
  systemctl status meta-lister-worker.service --no-pager
  journalctl -u meta-lister-worker.service -n 30 --no-pager
  curl -fsS --cacert /etc/meta-lister/pilot-ca.crt https://192.168.50.153:8443/healthz; echo
  ```

  The address is cloudhost's `lan-ip`. The curl prints `{"ok":true}` when the VM reaches the cloud.
- **testmarket restarted** (its users, listings and sign-ins are gone; `docker ps` shows it up for less time than the
  cloud): on cloudhost `bash ~/meta-lister-pilot/seed.sh`, then the salespeople sign in again through the remote
  sign-in screen (backup line paused). Never re-run `deploy.sh` during the test: it removes and recreates testmarket
  every time, so its in-memory users, listings and sign-ins are lost again.
- **Anything else odd mid-demo.** Stop, take a backup by hand (not while a sign-in is live), collect the evidence
  (section 9). Do not change jobs by hand.

## Option 1 rehearsal on the dev PC (PowerShell; no box, no cloudhost)

This is the Option 1 rehearsal, kept as it was built: the cloud, testmarket and a worker all on the dev PC on 127.0.0.1,
in a separate pilot home, with the PowerShell scripts. It touches neither cloudhost nor the box, and none of its
commands apply to Option 1b. It needs no firewall rule and no scheduled task, and it runs the code in the development
folder (its `pilot.json` has no `appDir`). The test account is signed in with the TEST FIXTURE
`test/tools/fixture-enroll.ts` (a testmarket test user only), and the photos are stand-ins (old testmarket
screenshots). The backup lines use `-PilotHome $PilotPaths.Home`, so they back up the rehearsal home, never a real pilot.

Window 1, the cloud:

```powershell
cd 'C:\Users\Founder A\meta-lister-platform'   # the development folder; use its new path if it has moved
$dry = Join-Path $env:USERPROFILE 'MetaListerPilotDryRun'
New-Item -ItemType Directory -Force -Path $dry, (Join-Path $dry 'secrets'), (Join-Path $dry 'photos') | Out-Null
[ordered]@{ lanIp = '127.0.0.1'; interfaceAlias = 'Loopback'; cloudPort = 18443; testmarketPort = 14100; adminEmail = 'ops@dryrun.test'; tenantAdminEmail = 'owner@dryrun.test'; operatorEmail = ''; testmarketUsers = 'sam.seller:Sam Seller'; dealershipName = 'Dry Run Motors'; timezone = ''; backupDir = '' } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $dry 'pilot.json')
$bytes = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
Set-Content -NoNewline -Encoding ascii -Path (Join-Path $dry 'secrets\testmarket-control-token.txt') -Value ([Convert]::ToBase64String($bytes))
Copy-Item -Path '00_COMMAND_CENTER\evidence\2026-11-06-slice-pass\screenshots\*-create.png', '00_COMMAND_CENTER\evidence\2026-11-06-slice-pass\screenshots\*-update.png' -Destination (Join-Path $dry 'photos')
. .\scripts\pilot-env.ps1 -PilotHome $dry
& 'C:\Program Files\Git\bin\bash.exe' scripts/pilot-ca.sh ($PilotPaths.Tls -replace '\\', '/') $PilotConfig.lanIp
$env:BOOTSTRAP_ADMIN_EMAIL = $env:PILOT_ADMIN_EMAIL
$env:BOOTSTRAP_ADMIN_PASSWORD = Read-PilotSecret 'Rehearsal platform admin password'
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-run.ps1 -Service cloud -PilotHome $dry
```

Window 2, testmarket:

```powershell
cd 'C:\Users\Founder A\meta-lister-platform'   # the development folder; use its new path if it has moved
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-run.ps1 -Service testmarket -PilotHome (Join-Path $env:USERPROFILE 'MetaListerPilotDryRun')
```

Window 3, seed, pair and sign in:

```powershell
cd 'C:\Users\Founder A\meta-lister-platform'   # the development folder; use its new path if it has moved
$dry = Join-Path $env:USERPROFILE 'MetaListerPilotDryRun'
. .\scripts\pilot-env.ps1 -PilotHome $dry -AskPasswords
node --import tsx scripts/pilot-seed.ts
$code = Read-Host 'Pairing code from the line above'
$workerData = Join-Path $dry 'worker'
node --disable-warning=ExperimentalWarning --import tsx src/worker/main.ts pair --cloud $env:PILOT_CLOUD_URL --code $code --data-dir $workerData --name rehearsal-box
$seed = node --import tsx scripts/pilot-seed.ts; $seed
$account = [regex]::Match(($seed -join "`n"), 'acc_[a-z0-9]+').Value
node --import tsx test/tools/fixture-enroll.ts --data-dir $workerData --account $account --url $env:TESTMARKET_URL --username sam.seller
node --import tsx scripts/pilot-demo.ts ready --account sam.seller
```

Window 4, the worker:

```powershell
cd 'C:\Users\Founder A\meta-lister-platform'   # the development folder; use its new path if it has moved
$dry = Join-Path $env:USERPROFILE 'MetaListerPilotDryRun'
. .\scripts\pilot-env.ps1 -PilotHome $dry
node --disable-warning=ExperimentalWarning --import tsx src/worker/main.ts run --data-dir (Join-Path $dry 'worker')
```

Back in window 3, sections 0 to 7 in their Option 1 form (the expected results are the ones in those sections):

```powershell
function demo { node --import tsx scripts/pilot-demo.ts @args }
function idIn($lines, $prefix) { [regex]::Match(($lines -join "`n"), "$($prefix)_[a-z0-9]+").Value }
$photos = Join-Path $dry 'photos'
$evidence = Join-Path $dry "evidence-$(Get-Date -Format yyyyMMdd-HHmm)"
New-Item -ItemType Directory -Force -Path $evidence | Out-Null
demo status
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1 -PilotHome $PilotPaths.Home
$out = demo vehicle --vin 1M8GDM9AXKP042788 --stock T1001 --year 2021 --make Toyota --model Camry --trim SE --mileage 42115 --price 23995 --photos $photos --description "One owner. Dealer-supplied description."; $out
$vehicle = idIn $out 'veh'
$out = demo publish --vehicle $vehicle --account $account --wait; $out
$listing = idIn $out 'lst'
demo update --listing $listing --price 22495 --wait
demo buyer --listing $listing --name "Jordan Buyer" --message "Hi! Is the Camry still available?"
demo sync --account $account --wait
demo leads
demo sync --account $account --wait
demo retire --listing $listing --wait
```

Section 8: add a second vehicle the same way (another VIN and stock number) and keep its id in `$vehicle2`. The drill
runs on this PC, in a fifth window, before you publish the second vehicle:

```powershell
cd 'C:\Users\Founder A\meta-lister-platform'   # the development folder; use its new path if it has moved
$workerData = Join-Path $env:USERPROFILE 'MetaListerPilotDryRun\worker'
$workerPid = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*src/worker/main.ts*run*' } | Select-Object -First 1 -ExpandProperty ProcessId
node --disable-warning=ExperimentalWarning scripts/pilot-crash-drill.mjs --data-dir $workerData --pid $workerPid
```

Then in window 3 (after the kill, start the worker again in window 4 with the same command; there is no systemd on this
PC), section 8's last steps and section 9. The screenshots are already on this PC, and the supervisor log shows which
commit of the code ran (`started pid ... (code <commit>)`):

```powershell
$out = demo publish --vehicle $vehicle2 --account $account; $out; $job2 = idIn $out 'job'; $listing2 = idIn $out 'lst'
demo unknown
demo reconcile --job $job2 --wait
demo evidence --out $evidence --screenshots (Join-Path $workerData 'evidence')
Copy-Item (Join-Path $PilotPaths.Logs 'cloud-*.out.log'), (Join-Path $PilotPaths.Logs 'cloud-supervisor.log') $evidence
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1 -PilotHome $PilotPaths.Home
```

When done, press Ctrl+C in windows 1, 2 and 4, and delete the rehearsal folder (it holds a rehearsal CA key):
`Remove-Item -Recurse -Force (Join-Path $env:USERPROFILE 'MetaListerPilotDryRun')`.
