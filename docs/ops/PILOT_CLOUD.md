# Pilot cloud: setup and operations

> **Status 2026-11-08: the G10 pilot runs Option 1b** (the cloud and testmarket in Docker on cloudhost, owner decision
> D20, section "Option 1b" below). The Option 1 sections before it stay as built and rehearsed, but they are not what
> runs the pilot. On Option 1b the dev PC reaches the G10 and its VM only through cloudhost; a backup by hand is
> `bash ~/meta-lister-pilot/backup.sh` on cloudhost (cron runs it every 6 hours); the demo tool, the evidence secret
> scan and the restore drill and real restore are `demo.sh`, `scan.sh` and `restore.sh` from `ops/pilot-linux`
> (section "Option 1b"). Those three are tested only on the dev PC against a stub `docker`, and are not yet copied to
> cloudhost or run there (issue #5). Never re-run `deploy.sh` during the test: it is for the first install only (it
> refuses on an existing install), and its `--recreate-testmarket` recreates testmarket. A new commit for the cloud goes
> on with `upgrade-cloud.sh` (section "Upgrading the cloud on cloudhost"; STUB-tested, NOT RUN on cloudhost yet).

This guide was written for **Option 1**: the cloud and testmarket run on the owner's Windows PC, and the worker in the
G10's Linux VM connects to the PC over the local network, always with HTTPS. **Option 2**, a hosted server, is the
alternative, described at the end.

Everything here is tested only against **testmarket, our own test app**. It says nothing about Facebook Marketplace:
personal listing (O01) and inbox (O02) are still unverified external gates, and the worker refuses that platform.

```
G10 mini PC -> Linux VM -> worker  --HTTPS, port 8443-->  this PC: cloud (database in CLOUD_DATA_DIR)
                        -> browser --HTTP, port 4100--->  this PC: testmarket (test app, test data only)
```

## What is secret, and where it lives

| Thing | Where | Rule |
|---|---|---|
| `ca.key`, `server.key` | `%USERPROFILE%\MetaListerPilot\cloud\tls` | Never leaves this PC except inside backups. Never in git (`*.key` is ignored). Whoever holds `ca.key` could make certificates for private network addresses here, never for a public website: the pilot CA is limited to private addresses and names. |
| `ca.crt` | same folder | Public. This is the file the box gets, and staff computers (see "Opening the cloud in a staff browser"). |
| `lease-signing-key.json` | `%USERPROFILE%\MetaListerPilot\cloud` | Without it every box must pair again. Backed up with the folder. |
| testmarket control token | `%USERPROFILE%\MetaListerPilot\secrets\testmarket-control-token.txt` | Test-app secret. Never on the box. |
| Staff and test passwords (Option 1) | typed at hidden prompts (`pilot-env.ps1 -AskPasswords`) | Never in a file, never in PowerShell history. |
| Staff and test passwords and the testmarket control token (Option 1b, the running pilot) | `~/meta-lister-pilot/secrets.env` on cloudhost, mode 600, made by `deploy.sh` | In that file, not typed: the Option 1 rule above does not hold here. The scripts never print them and pass each value to a container by name. The file stays on cloudhost (and in no backup); copy the two admin passwords into the password manager. |
| Backups | `%USERPROFILE%\MetaListerPilot\backups` or `backupDir` | Hold all of the above. Keep them private; no shared or synced folder. |

The "Where" column is Option 1's. On Option 1b the same things live on cloudhost: `ca.key`, `server.key` and `ca.crt`
in `~/meta-lister-pilot/data/tls`, `lease-signing-key.json` in `~/meta-lister-pilot/data`, backups in
`~/meta-lister-pilot/backups` (retention: `ops/pilot-linux/prune-backups.sh`; they hold the keys, not `secrets.env`), and the data a real restore replaced
in `~/meta-lister-pilot/data-replaced-<time>`. Of these, only `ca.crt` ever leaves that machine.

Plain HTTP for testmarket is a deliberate choice: it is our test app with test data only, and HTTPS would need the pilot
CA in the box's browser certificate store. That must never happen: that browser holds the salespeople's own sessions.
The device channel (worker to cloud) is always HTTPS: the cloud refuses to listen on a network address without a
certificate.

## One-time setup on this PC

Run the commands in Windows PowerShell, unless a step says "as administrator". Step 0 runs in the development folder
(today `C:\Users\Founder A\meta-lister-platform`; use its new path if it has moved). Every later command runs in the
pilot's own copy of the code, `%USERPROFILE%\MetaListerPilot\app`: `Set-Location (Join-Path $env:USERPROFILE 'MetaListerPilot\app')`.

### Step 0. The pilot's own copy of the code

The pilot runs one tested commit from its own folder. Nothing that happens in the development folder (edits, other
branches, new database migrations) reaches the pilot until you move it on purpose ("Update the pilot's code" below).

```powershell
$commit = git rev-parse HEAD        # in the development folder: the commit whose tests all passed (check: git log -1)
$app = Join-Path $env:USERPROFILE 'MetaListerPilot\app'
git clone --no-hardlinks --no-checkout (Get-Location).Path $app
git -C $app checkout --detach $commit
Push-Location $app; npm ci; Pop-Location
git -C $app log -1 --format='%H %s'
```

Expected: the commit and its title. Write the commit into `00_COMMAND_CENTER/BUILD_LOG.md`; build the G10's worker
release from the same commit, so the cloud and the box run the same version.

### Step 1. Give this PC a fixed address

1. See the current address: `Get-NetIPAddress -InterfaceAlias Ethernet -AddressFamily IPv4 | Select-Object IPAddress, PrefixLength`
2. In the router, reserve that address for this PC (a "DHCP reservation"). The box remembers the cloud's address when it
   pairs, and the certificate names it, so the address must not change.
3. The Ethernet network must be "Private": `Get-NetConnectionProfile -InterfaceAlias Ethernet`. If it says Public, run
   as administrator: `Set-NetConnectionProfile -InterfaceAlias Ethernet -NetworkCategory Private`
4. Keep the PC awake while plugged in (the cloud stops when the PC sleeps):
   `powercfg /change standby-timeout-ac 0` and `powercfg /change hibernate-timeout-ac 0`
5. Pause Windows updates for the test week: Settings > Windows Update > Pause updates > Pause for 1 week. An update
   restart stops the cloud, and nothing starts again until someone signs in to Windows.

### Step 2. Make the pilot folder, pilot.json and the testmarket control token

```powershell
$pilot = Join-Path $env:USERPROFILE 'MetaListerPilot'
New-Item -ItemType Directory -Force -Path $pilot, (Join-Path $pilot 'cloud'), (Join-Path $pilot 'logs'), (Join-Path $pilot 'backups'), (Join-Path $pilot 'secrets') | Out-Null
$ip = Get-NetIPAddress -InterfaceAlias 'Ethernet' -AddressFamily IPv4 -ErrorAction Stop | Select-Object -First 1 -ExpandProperty IPAddress
[ordered]@{
  lanIp = $ip; interfaceAlias = 'Ethernet'; cloudPort = 8443; testmarketPort = 4100
  adminEmail = 'ops@dreidas.example'; tenantAdminEmail = 'owner@dealership.example'; operatorEmail = ''
  testmarketUsers = 'sam.seller:Sam Seller,riley.lot:Riley Lot'; dealershipName = 'Pilot Dealership'; timezone = ''; backupDir = ''
  appDir = (Join-Path $pilot 'app')
} | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $pilot 'pilot.json')
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
Set-Content -NoNewline -Encoding ascii -Path (Join-Path $pilot 'secrets\testmarket-control-token.txt') -Value ([Convert]::ToBase64String($bytes))
notepad (Join-Path $pilot 'pilot.json')
```

In Notepad put in the real values and save: `adminEmail` (the Dreidas platform admin), `tenantAdminEmail` (the
dealership's admin), `operatorEmail` (optional), `dealershipName`, `timezone` (for example `America/Los_Angeles`; empty
means `America/Chicago`), `backupDir` (optional, better a folder on an external drive). `testmarketUsers` are test-app
users, one per salesperson profile on the box (`username:Display Name`, comma-separated). Leave `appDir` as it is: it is
the copy from Step 0, and the supervisor refuses to run the pilot from any other folder.

### Step 3. Make the certificates

```powershell
. .\scripts\pilot-env.ps1
& 'C:\Program Files\Git\bin\bash.exe' scripts/pilot-ca.sh ($PilotPaths.Tls -replace '\\', '/') $PilotConfig.lanIp
```

Expected: `Created pilot CA: ...`, `Issued server certificate for <your address>: ...` and a line starting
`sha256 Fingerprint=`. Write the fingerprint down; the box must show the same one. Running the script again keeps the CA
and only replaces the server certificate.

### Step 4. Open the firewall for the box (once, as administrator)

Open PowerShell as administrator, then:

```powershell
$cfg = Get-Content -Raw (Join-Path $env:USERPROFILE 'MetaListerPilot\pilot.json') | ConvertFrom-Json
$node = (Get-Command node).Source
New-NetFirewallRule -DisplayName 'Dreidas pilot cloud (HTTPS)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.cloudPort -LocalAddress $cfg.lanIp -RemoteAddress LocalSubnet -InterfaceAlias $cfg.interfaceAlias -Profile Private -Program $node
New-NetFirewallRule -DisplayName 'Dreidas pilot testmarket (test app)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.testmarketPort -LocalAddress $cfg.lanIp -RemoteAddress LocalSubnet -InterfaceAlias $cfg.interfaceAlias -Profile Private -Program $node
Get-NetFirewallRule -DisplayName 'Dreidas pilot*' | Format-Table DisplayName, Enabled, Profile, Direction, Action
```

If Windows asks for a different administrator account, `$env:USERPROFILE` points at that account: use the full path of
your own profile instead, for example `C:\Users\Founder A\MetaListerPilot\pilot.json`.

These rules let in only `node.exe`, only on the Ethernet card, only from the local network, only while the network is
Private. Tailscale and public Wi-Fi stay closed. The box's VM reaches this PC through the G10's own address on the
local network (the VM sits behind the G10), which `LocalSubnet` covers. If Windows once showed "Allow node.exe" and it was cancelled, a block
rule may exist; block rules win. Find and remove it:

```powershell
Get-NetFirewallApplicationFilter -Program $node | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Format-Table DisplayName, Profile
Get-NetFirewallApplicationFilter -Program $node | Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule
```

To close everything after the pilot: `Remove-NetFirewallRule -DisplayName 'Dreidas pilot*'`

### Step 5. First start of the cloud (creates the platform admin)

```powershell
. .\scripts\pilot-env.ps1
$env:BOOTSTRAP_ADMIN_EMAIL = $env:PILOT_ADMIN_EMAIL
$env:BOOTSTRAP_ADMIN_PASSWORD = Read-PilotSecret 'New platform admin password (12 or more characters)'
node --disable-warning=ExperimentalWarning --import tsx src/cloud/main.ts
```

Wait for the line with `"msg":"cloud listening"` and `"url":"https://<your address>:8443"`, press Ctrl+C (a clean
stop), and close this window. The password only ever lived in that window.

### Step 6. Keep the cloud and testmarket running

```powershell
. .\scripts\pilot-env.ps1
$app = $PilotPaths.App
$user = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$forever = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
foreach ($svc in 'cloud', 'testmarket') {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$app\scripts\pilot-run.ps1`" -Service $svc" -WorkingDirectory $app
  Register-ScheduledTask -TaskName "Dreidas pilot $svc" -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Principal $principal -Settings $forever -Force | Out-Null
}
Start-ScheduledTask -TaskName 'Dreidas pilot cloud'
Start-ScheduledTask -TaskName 'Dreidas pilot testmarket'
Get-ScheduledTask -TaskName 'Dreidas pilot*' | Get-ScheduledTaskInfo | Format-Table TaskName, LastRunTime, LastTaskResult
```

- `-ExecutionTimeLimit ([TimeSpan]::Zero)` means "no time limit". Without it Windows stops a task after 3 days, which is
  the middle of the pilot.
- The tasks run while you are signed in to Windows. After a restart, sign in and they start by themselves. A pid file
  left behind by the restart is recognised as stale and cleared (`removed a stale cloud.pid` in the supervisor log).
- Each service writes to `%USERPROFILE%\MetaListerPilot\logs`: `<service>-supervisor.log` (each start with the code's
  commit, health, exits with their meaning, restarts) and `<service>-<time>.out.log` / `.err.log` (the service's own
  output; the reason for a refusal is in the `.err.log`).
- testmarket keeps its data in memory. After it restarts, run Step 7 again and sign the test accounts in again.

To stop everything:

```powershell
. .\scripts\pilot-env.ps1
& {
  $lock = Join-Path $PilotPaths.Data 'maintenance.lock'
  Set-Content -LiteralPath $lock -Value 'manual stop'
  # The cloud sees the lock within a second, closes its database and removes cloud.pid; wait for that.
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-PilotProcess (Join-Path $PilotPaths.Data 'cloud.pid')) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if (Get-PilotProcess (Join-Path $PilotPaths.Data 'cloud.pid')) { throw 'The cloud has not stopped after 60 s. The lock stays in place; read logs\cloud-supervisor.log.' }
  Stop-ScheduledTask -TaskName 'Dreidas pilot cloud'
  Stop-ScheduledTask -TaskName 'Dreidas pilot testmarket'
  $tm = Get-PilotProcess (Join-Path $PilotPaths.Logs 'testmarket.pid'); if ($tm) { Stop-Process -Id $tm.Id }
  Remove-Item -LiteralPath $lock
  'Stopped: the cloud closed its database, and both supervisors and testmarket are stopped.'
}
```

The block (one command, so an error stops all of it) removes the lock only after the cloud has stopped cleanly and both
supervisors are stopped, so nothing keeps running unsupervised. Start again with the two `Start-ScheduledTask` lines.

### Step 7. Seed the pilot

```powershell
. .\scripts\pilot-env.ps1 -AskPasswords
node --import tsx scripts/pilot-seed.ts
```

The first run creates the tenant, the dealership, the staff users and the testmarket test users, and prints
`PAIRING CODE XXXX-XXXX-XXXX` (it works once, for 15 minutes); pair the box with it as described in "On the G10 VM". Run it again at
any time: what exists is left alone. After the box is paired it also creates one testmarket account per test user,
pointing at `http://<your address>:4100`. The ids it made are in `%USERPROFILE%\MetaListerPilot\cloud\pilot-seed.json`
(ids only, no passwords). If that file is lost, the seed refuses to make a second tenant and tells you what to do.
For a new code after 15 minutes: `node --import tsx scripts/pilot-seed.ts --new-pairing-code`

## On the G10 VM

Do this after the G10 setup (`docs/superpowers/plans/2026-11-06-g10-provisioning.md`) has installed the worker. That
setup runs the worker as the system user `meta-lister-worker` from `/opt/meta-lister-platform/current`, keeps its data in
`/var/lib/meta-lister-worker`, names the service `meta-lister-worker.service`, and pairs with
`/opt/meta-lister-platform/current/ops/vm/pair-worker.sh`, which picks up `/etc/meta-lister/pilot-ca.crt` by itself. Check the
names on the VM before you start:

```bash
systemctl show -p User -p Environment meta-lister-worker.service   # expect User=meta-lister-worker and META_LISTER_DATA_DIR=/var/lib/meta-lister-worker
```

Set these once in the VM shell (`PC` is the `lanIp` from `pilot.json`; the value shown is an example):

```bash
UNIT=meta-lister-worker.service
DATA_DIR=/var/lib/meta-lister-worker
APP=/opt/meta-lister-platform/current
PC=192.168.1.50
CLOUD="https://$PC:8443"
```

1. Copy the CA certificate, the trust script and the crash drill from the PC into a private folder in the VM admin's
   home (not `/tmp`: other accounts can write there, and Ubuntu empties it at every boot). The VM sits behind the G10's
   own network (address `192.168.122.10`), so the copy goes through the G10 host, the same way the G10 setup does it
   (`ssh -J`). In PowerShell on the PC, `$G10` is the G10's admin user and LAN address (an example is shown):

   ```powershell
   $G10 = 'metalister@192.168.1.60'
   $Vm = 'metalister@192.168.122.10'
   ssh -J $G10 $Vm 'install -d -m 0700 ~/pilot'
   scp -J $G10 (Join-Path $env:USERPROFILE 'MetaListerPilot\cloud\tls\ca.crt') scripts/pilot-vm-trust.sh scripts/pilot-crash-drill.mjs "${Vm}:pilot/"
   ssh -J $G10 $Vm
   ```

   On Option 1b (the running pilot) these single-jump lines do not work: the dev PC is on another router and reaches
   the G10 only through cloudhost, and `ca.crt` is cloudhost's `~/meta-lister-pilot/data/tls/ca.crt`. Use the jumps in
   section "Option 1b", "From the dev PC to cloudhost, the G10 and its VM". G10 day 1 trusted the CA and paired the box
   that way; its record does not show the crash drill installed (the release does not ship it), so
   `docs/ops/DEMO_RUNBOOK.md` section 8 installs it if it is missing.

2. On the VM, install the crash drill where the worker's account can read it but not change it, then trust the CA.
   Releases built after this guide carry `scripts/pilot-vm-trust.sh` themselves; the release copy is used when it is
   there:

   ```bash
   sudo install -d -m 0755 /usr/local/lib/meta-lister
   sudo install -m 0644 ~/pilot/pilot-crash-drill.mjs /usr/local/lib/meta-lister/pilot-crash-drill.mjs
   TRUST="$APP/scripts/pilot-vm-trust.sh"; [ -f "$TRUST" ] || TRUST=~/pilot/pilot-vm-trust.sh
   sudo bash "$TRUST" ~/pilot/ca.crt "$CLOUD" "$UNIT"
   ```

   Expected: the same fingerprint as Step 3, and `cloud health: HTTP 200 {"ok":true}`.
3. On the VM, check testmarket: `curl -s -o /dev/null -w '%{http_code}\n' "http://$PC:4100/login"`. Expected: `200`.
4. Check whether the box was paired before, for example by the G10 day-1 test, which used its own cloud database:

   ```bash
   sudo test -f "$DATA_DIR/identity.json" && sudo grep cloud_url "$DATA_DIR/identity.json" || echo 'not paired yet'
   ```

   - `not paired yet`: pair now (below).
   - The `cloud_url` is `$CLOUD`: the box is already paired with this cloud; go on with point 5.
   - Any other address: that cloud's database is not this one. Follow `docs/ops/RESCUE.md`, "Pair again or replace the
     box" (on the VM: stop the service and move `identity.json` aside; its step 1, revoking the old device, is for the
     cloud the box was paired with), then pair now.

   Pair with the pairing code Step 7 printed (it works once, for 15 minutes):
   `sudo bash "$APP/ops/vm/pair-worker.sh" --cloud "$CLOUD" --name g10-lot-box-1 --code ABCD-EFGH-JKLM`
   (put the real code in place of `ABCD-EFGH-JKLM`). It pairs with the pilot CA trusted and restarts the service.
5. On the PC, run Step 7 again: it now creates the testmarket accounts.
6. Each salesperson signs in to their own account on the box through the remote sign-in screen
   (`docs/superpowers/plans/2026-11-06-remote-enrollment.md`), opened as in "Opening the cloud in a staff browser"
   below. Nobody else types their password. That screen marks the account READY only once the box sees the right user
   signed in; do not mark it READY by hand (`pilot-demo.ts ready` refuses a paused account and is for rehearsals only).
7. On the PC: `node --import tsx scripts/pilot-demo.ts status` shows the box "last seen" under 30 s ago and the accounts READY
   (on Option 1b: `bash ~/meta-lister-pilot/demo.sh status` on cloudhost).

## Opening the cloud in a staff browser

The dashboard and the remote sign-in screen are pages of the cloud, at `https://<lanIp>:8443` (in a pilot window:
`$env:PILOT_CLOUD_URL`). Their certificate comes from the pilot CA, so each Windows user who opens them trusts that CA
once, for that user only. The pilot CA can only vouch for private network addresses and the names `localhost`, `*.lan`,
`*.internal` and `*.home.arpa`, so this never covers a public website.

1. Copy `%USERPROFILE%\MetaListerPilot\cloud\tls\ca.crt` to that computer (never `ca.key`).
2. In Windows PowerShell there, in the folder that holds it, check that it is the right file. It must print the same
   fingerprint as Step 3 (the part after `sha256 Fingerprint=`):

   ```powershell
   $ca = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (Resolve-Path .\ca.crt).Path
   ([System.Security.Cryptography.SHA256]::Create().ComputeHash($ca.RawData) | ForEach-Object { $_.ToString('X2') }) -join ':'
   ```

3. Trust it for this Windows user: `Import-Certificate -FilePath .\ca.crt -CertStoreLocation Cert:\CurrentUser\Root`
   (Windows asks once; choose Yes), then restart the browser. Chrome and Edge use the Windows store.

Never click past a certificate warning on these pages: the sign-in screen carries what the salesperson types. A warning
means this computer does not trust the pilot CA, or something is in the way; stop and check. Phones are not covered by
this guide: use a Windows computer. After the pilot, remove the CA on each computer (Windows asks; choose Yes):
`Get-ChildItem Cert:\CurrentUser\Root | Where-Object { $_.Subject -like '*CN=Dreidas Pilot CA*' } | Remove-Item`

## Staff users and sign-in limits

Task dsh-1a (migration `0026_staff_security`, code `src/cloud/services/tenancy.ts` and
`src/cloud/dashboard/staff-page.ts`). Testmarket only, like the rest of the cloud.

**The Staff page** (`/admin/staff`, "Staff" in the menu, admins only). A platform admin sees and manages the staff of
every tenant; a tenant admin sees and manages only their own tenant's tenant admins and operators. Operators get `403`.
On the page an admin can:

- add a user: email, role and (for a platform admin) the tenant. The page shows a **one-time password once** (the page
  is sent with `cache-control: no-store`). Pass it on by a separate channel. It opens only the password page: the
  user must choose their own password before any other page or the admin API works (`/v1/admin/login` answers `403
  PASSWORD_CHANGE_REQUIRED` until then).
- reset a user's password: a new one-time password, shown once. It ends the user's sessions and clears a lock on that
  email.
- switch a user off or on. Switching off ends their sessions at once and makes sign-in fail like a wrong password.
- change a user's role: never your own, never above your own, and never across the line between platform admin and a
  tenant role.

Every user changes their own password on the password page (`/admin/password`, "Password" in the menu): the current
password, then the new one twice, at least 12 characters. It keeps the current session and ends the user's other
sessions. A wrong current password counts as a failed sign-in. Every form is CSRF-protected, and sign-out is a form too.

**Sign-in limits** (the dashboard form and `/v1/admin/login` alike):

- Per email: `META_LISTER_STAFF_LOGIN_MAX_FAILURES` (default 5) failures within `META_LISTER_STAFF_LOCKOUT_MINUTES`
  (default 15) lock that email for the same number of minutes, even for the right password. An admin's password
  reset clears the lock early.
- Per client address: a bucket of 20 tries that refills one try every 30 seconds.
- No enumeration: an unknown email, a wrong password and a switched-off user get the same answer (`401`, "Wrong email
  or password."), and an unknown email still runs a full password check, so the timing is similar. A locked email
  and a busy address get the same `429` answer ("Too many sign-in attempts. Wait 15 minutes and try again.";
  `TOO_MANY_ATTEMPTS` on the API).
- The client address: without `META_LISTER_TRUST_PROXY=1` the cloud uses the connection's own address and ignores
  `X-Forwarded-For`. Behind a reverse proxy that writes `X-Forwarded-For` (Caddy in Option 2), set
  `META_LISTER_TRUST_PROXY=1`, so the cloud uses the last address in that header. Never set it when the cloud's port
  is reachable without the proxy. A loopback address (127.x, `::1`) has no address bucket: behind a proxy without
  the setting every visitor would look like 127.0.0.1, and one bucket would lock everyone out. The per-email limit
  still applies there.

**Audit entries** (actor type `staff_login` for sign-in, `staff` for the page): `STAFF_LOGIN_FAILED` (every failure, with
reason `UNKNOWN_EMAIL`, `WRONG_PASSWORD`, `SWITCHED_OFF` or `LOCKED`), `STAFF_LOCKED` (the failure that locks the email),
`STAFF_LOGIN_THROTTLED` (the first refusal of a busy address), `STAFF_USER_CREATED`, `STAFF_PASSWORD_RESET`,
`STAFF_DISABLED`, `STAFF_ENABLED`, `STAFF_ROLE_CHANGED` and `STAFF_PASSWORD_CHANGED`. Sign-in entries carry the email
masked (`s***@example.com`) and a short hash of it, never the email in full, and never a password.

## Two-step sign-in (2FA)

Task dsh-1b (migration `0027_staff_two_factor`, code `src/cloud/services/totp.ts`, `src/cloud/services/tenancy.ts`
and `src/cloud/dashboard/two-factor-page.ts`). A code from an authenticator app (TOTP, RFC 6238: SHA-1, 30-second
steps, 6 digits) after the password. Testmarket only, like the rest of the cloud.

- **Mandatory or not:** `META_LISTER_STAFF_2FA` (`docs/ops/CLOUD_SETTINGS.md`). `optional` (the default): each user
  may switch it on. `required`: a user without it must set it up right after the password (and after choosing their
  own password, for a new user). Until then no other page and no admin API works.
- **Setting it up:** the "Set it up" link on the password page ("Password" in the menu), or `/admin/2fa` directly (an
  admin's own row on the Staff page links there too). The page
  shows a QR code (drawn by the cloud itself as an image in the page, with no outside service) and the same key as
  text, for adding the account by hand. Scan it with any authenticator app (Google Authenticator, Microsoft
  Authenticator, 1Password and similar), then type the 6-digit code the app shows. That switches 2FA on, ends the
  user's other sessions, and shows **10 recovery codes once** (`XXXXX-XXXXX`, the page is sent with
  `cache-control: no-store`). Write them down or print them. After that `/admin/2fa` shows only that 2FA is on and
  how many recovery codes are left. The key is never shown again.
- **Signing in:** email and password as before, then the code page (`/admin/2fa/code`): the 6-digit code from the
  app, or one recovery code. A code works only once, even within its 30 seconds. The app's clock may be one step
  (30 seconds) early or late. Each recovery code works once.
- **Limits on the code step:** the same thresholds as the password (`META_LISTER_STAFF_LOGIN_MAX_FAILURES` wrong codes
  within `META_LISTER_STAFF_LOCKOUT_MINUTES` lock the code step for that user, even for the right code). It shares the
  per-address bucket with the password step. A lock ends the half-signed-in session; the user signs in again after
  the wait. Wrong codes do not lock the password, and a right password does not clear wrong codes.
- **Lost phone and recovery codes:** an admin opens the Staff page and presses **Reset 2FA** on that user's row
  ("2FA on" shows who has it). The same reach as the other Staff actions, and never on yourself. It removes the key
  and the recovery codes, ends the user's sessions and clears their code-step lock. The user signs in with the
  password only, and must set 2FA up again if it is required.
- **Admin API and CLI:** `/v1/admin/login` has no code step. For a user with 2FA on it answers `403
  SECOND_FACTOR_REQUIRED`, and in `required` mode a user without 2FA gets `403 ENROLMENT_REQUIRED`. No token is
  issued in either case. Use the dashboard for those users.
- **What is stored:** the key only encrypted (AES-256-GCM with a key derived from the cloud's signing key file
  `CLOUD_SIGNING_KEY_FILE`, bound to the user), and the recovery codes only as keyed hashes. The key, the codes and
  the recovery codes are never logged or audited. A new signing key makes the stored keys unreadable: every user with
  2FA then needs a recovery code or an admin reset. Keep the signing key file with the backups.
- **Audit entries:** `STAFF_2FA_ENROLLED`, `STAFF_2FA_PASSED` (method `totp` or `recovery_code`, recovery codes
  left), `STAFF_2FA_FAILED` (reason `WRONG_CODE`, `WRONG_RECOVERY_CODE`, `NOT_A_CODE` or `LOCKED`), `STAFF_2FA_LOCKED`
  and `STAFF_2FA_RESET` (actor: the admin).

## A short test cloud on another machine (for example the G10 host)

Some checks in other plans start their own cloud next to the VM, for example the remote-enrollment plan's gate B step
on the G10 host. On a network address that cloud refuses plain HTTP too, and the refusal is never switched off. Give it
its own throw-away CA instead. On that Linux machine, in its repo checkout:

```bash
ip -4 addr show virbr0 | grep inet          # the host's address on the VM network, for example 192.168.122.1
HOST_IP=192.168.122.1                       # put in the address the line above showed
bash scripts/pilot-ca.sh "$HOME/test-cloud-tls" "$HOST_IP"
export CLOUD_TLS_CERT_FILE="$HOME/test-cloud-tls/server.crt" CLOUD_TLS_KEY_FILE="$HOME/test-cloud-tls/server.key"
```

Then start the cloud as that step says (with `CLOUD_HOST=0.0.0.0`). For its API calls on the host use
`https://127.0.0.1:8080` with `curl --cacert "$HOME/test-cloud-tls/ca.crt"`. Copy only `ca.crt` into the VM, for example
`scp "$HOME/test-cloud-tls/ca.crt" metalister@192.168.122.10:test-ca.crt` (the VM's admin user and address from the G10
setup), and give the VM's worker that CA and the HTTPS address:

```bash
NODE_EXTRA_CA_CERTS="$HOME/test-ca.crt" npm run worker -- pair --cloud "https://$HOST_IP:8080" --code XXXX-XXXX-XXXX --data-dir ~/meta-lister-data --name g10-vm
NODE_EXTRA_CA_CERTS="$HOME/test-ca.crt" npm run worker -- run --data-dir ~/meta-lister-data
```

(`XXXX-XXXX-XXXX` is the pairing code that step printed.) An account's `platform_base_url` stays `http://HOST_IP:4100`
(testmarket). A staff browser that opens that cloud's pages trusts its `ca.crt` as in "Opening the cloud in a staff
browser" and removes it afterwards. When the check is done, delete `$HOME/test-cloud-tls` on the host and `test-ca.crt`
in the VM.

## Health checks

On Option 1b see "Health checks from cloudhost" in section "Option 1b"; the list below is Option 1's.

- Everything at once (on the PC): `. .\scripts\pilot-env.ps1 -AskDemoPassword`, then
  `node --import tsx scripts/pilot-demo.ts status`. Healthy: `Cloud ok`, `testmarket ok`, box last seen under 30 s ago
  (it reports every 10 s), accounts READY, no UNKNOWN jobs.
- The cloud alone: `node -e "fetch(process.env.PILOT_CLOUD_URL + '/healthz').then(r => r.text()).then(console.log)"`
  prints `{"ok":true}` (after `. .\scripts\pilot-env.ps1`).
- The supervisors check every 30 s and restart a service that fails four checks in a row; see
  `logs\cloud-supervisor.log` and `logs\testmarket-supervisor.log`. An exit with code 2 (a setting is wrong) or 4
  (another cloud holds the data folder) is retried every 60 s; the reason is in the newest `.err.log`:
  `Get-ChildItem (Join-Path $PilotPaths.Logs 'cloud-*.err.log') | Sort-Object LastWriteTime | Select-Object -Last 1 | Get-Content -Tail 20`.

## Backups

This section and its restore drill and real restore are Option 1's (PowerShell). On Option 1b see "Backups, restore
drill and real restore on cloudhost" in section "Option 1b".

A backup stops the cloud for a few seconds (so the database copy is consistent), copies the whole data folder (database,
lease-signing key, certificates, seed state) and starts it again through the supervisor. The box simply retries.

Every 6 hours, keeping the newest 28 (one week):

```powershell
. .\scripts\pilot-env.ps1
$app = $PilotPaths.App
$user = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$app\scripts\pilot-backup.ps1`" -Keep 28" -WorkingDirectory $app
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddHours((Get-Date).Hour + 1) -RepetitionInterval (New-TimeSpan -Hours 6) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName 'Dreidas pilot backup' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
```

By hand (always before and after the demo): `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1`

### Restore drill (once before Day 2; the running cloud is not touched)

Window 1:

```powershell
. .\scripts\pilot-env.ps1
$latest = Get-ChildItem -LiteralPath $PilotPaths.Backups -Directory -Filter 'cloud-*' | Sort-Object Name -Descending | Select-Object -First 1
$drill = Join-Path $env:TEMP "meta-lister-restore-drill-$(Get-Date -Format yyyyMMddHHmmss)"
Copy-Item -LiteralPath $latest.FullName -Destination $drill -Recurse
$env:CLOUD_DATA_DIR = $drill; $env:CLOUD_HOST = '127.0.0.1'; $env:CLOUD_PORT = '18443'
Remove-Item Env:CLOUD_TLS_CERT_FILE, Env:CLOUD_TLS_KEY_FILE
node --disable-warning=ExperimentalWarning --import tsx src/cloud/main.ts
```

Window 2:

```powershell
. .\scripts\pilot-env.ps1 -AskDemoPassword
$drill = (Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'meta-lister-restore-drill-*' | Sort-Object Name -Descending | Select-Object -First 1).FullName
$env:PILOT_CLOUD_URL = 'http://127.0.0.1:18443'
$env:PILOT_STATE_FILE = Join-Path $drill 'pilot-seed.json'
node --import tsx scripts/pilot-demo.ts status
```

Expected: `Cloud ok`, the box and accounts as they were when the backup was taken (the box's "last seen" is old: it only
talks to the real cloud, and the drill cloud listens on 127.0.0.1 only). Then press Ctrl+C in window 1 and delete the
drill folder: `Remove-Item -Recurse -Force $drill`.

### Real restore (only when the data folder is lost or broken)

```powershell
. .\scripts\pilot-env.ps1
$latest = Get-ChildItem -LiteralPath $PilotPaths.Backups -Directory -Filter 'cloud-*' | Sort-Object Name -Descending | Select-Object -First 1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1 -RestoreFrom $latest.FullName
```

What it means: the cloud goes back to the moment of that backup. The data it replaced is kept next to it
(`cloud-replaced-<time>`). Jobs that finished after the backup will run again, but every listing and reply job first
looks whether its result is already on testmarket, so nothing is sent twice there. Afterwards run `pilot-demo.ts status`
and reconcile any UNKNOWN job. Restore only a backup taken after the box was paired; an older one does not know the box,
which must then pair again.

## Update the pilot's code (only on purpose)

The pilot keeps running the commit from Step 0 until you choose a newer one whose tests all passed. A new commit can
bring database migrations, which run when the cloud starts, so a backup comes first. In the pilot's copy:

1. Stop everything (the block at the end of Step 6).
2. Back up: `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1`
3. Move the copy to the chosen commit and install exactly its packages:

   ```powershell
   $dev = 'C:\Users\Founder A\meta-lister-platform'   # the development folder; use its new path if it has moved
   $commit = git -C $dev rev-parse HEAD                  # or the exact commit that passed its tests
   git fetch $dev '+refs/heads/*:refs/remotes/dev/*'
   git checkout --detach $commit
   npm ci
   git log -1 --format='%H %s'
   ```

4. Start again with the two `Start-ScheduledTask` lines. The supervisor log's `started pid ... (code <commit>)` line
   shows the new commit. Write the commit and the reason into `00_COMMAND_CENTER/BUILD_LOG.md`.

To undo: stop everything, check out the old commit, `npm ci`, and restore the backup from point 2 ("Real restore"
above).

## When things change

- **The PC's address changes.** Avoid it with the DHCP reservation. If it happens: put the new address in `pilot.json`,
  run Step 3 again (the CA stays, so the box keeps trusting it), delete and re-create the two firewall rules (Step 4),
  and on the box change the cloud address it remembers (with the new `PC` and `CLOUD` set as in "On the G10 VM"):
  `sudo runuser -u meta-lister-worker -- node -e "const fs=require('fs');const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f,'utf8'));j.cloud_url=process.argv[2];fs.writeFileSync(f,JSON.stringify(j,null,2))" "$DATA_DIR/identity.json" "$CLOUD"`
  then `sudo systemctl restart "$UNIT"`. Existing testmarket accounts keep the old testmarket address and cannot be
  moved: add new user names to `testmarketUsers`, run Step 7, and sign those accounts in.
- **Certificates.** The server certificate lasts 825 days and the CA 1095 days, so nothing expires during the pilot.
- **testmarket restarted.** Its users, listings and messages are gone (it is an in-memory test app): run Step 7 again
  and sign the accounts in again.

## Why the box trusts the pilot CA this way

Node's built-in `fetch` (undici 6.21.2 inside Node 22.17.1) uses Node's default certificate store and passes no `ca` of
its own, and `NODE_EXTRA_CA_CERTS` adds certificates to that store when node starts (checked in the Node v22.17.1
sources: `deps/undici/src/lib/global.js`, `deps/undici/src/lib/core/connect.js`, `doc/api/cli.md`). The test
`test/cloud.tls.test.ts` proves it on the machine that runs it: with the variable the worker pairs over HTTPS, without
it the connection is refused. So the worker code is unchanged and the box only needs the systemd drop-in. Node ignores
the variable if the `node` binary has Linux file capabilities, so never give it any. Certificate checks are never
switched off anywhere.

## Option 1b: a Linux machine at home with Docker (the G10 test from 2026-11-07)

For an always-on Linux machine on the same network as the box (owner decision 2026-11-07: cloudhost, on the home
Wi-Fi with the G10, so the dev PC does not have to stay on). Same code, same pilot CA and the same data folder layout
as Option 1, with Docker in place of the PowerShell scripts: the containers `meta-lister-cloud` (HTTPS on 8443) and
`meta-lister-testmarket` (4100) restart by themselves after a reboot, and the user's crontab makes a backup every 6
hours. It needs a user in the `docker` group and no sudo. The code goes over with `git archive`, so that machine never
holds GitHub credentials.

From the dev PC (Git Bash; `<user>@<machine>` and `<commit>`, the tested commit, are examples to replace):
```bash
ssh <user>@<machine> 'mkdir -p ~/meta-lister-pilot && rm -rf ~/meta-lister-pilot/src && mkdir ~/meta-lister-pilot/src'
git archive --format=tar <commit> | ssh <user>@<machine> 'tar -x -C ~/meta-lister-pilot/src'
scp ops/pilot-linux/deploy.sh ops/pilot-linux/seed.sh ops/pilot-linux/admin.sh <user>@<machine>:meta-lister-pilot/
ssh <user>@<machine> 'cd ~/meta-lister-pilot && bash deploy.sh <commit> <lan-ip>'
```
`<lan-ip>` is that machine's address on the box's network. `deploy.sh` is for the **first install only**: when
`meta-lister-cloud`, `meta-lister-testmarket` or `~/meta-lister-pilot/data` already exists it refuses with exit code 2
and names `upgrade-cloud.sh` (section "Upgrading the cloud on cloudhost") and `--recreate-testmarket`. Expected: `image ... built`, the certificates,
`cloud: {"ok":true}`, `testmarket: HTTP 200`, both containers `Up` on `0.0.0.0:8443` and `0.0.0.0:4100`, and
`[meta-lister] first install done. Later commits: bash upgrade-cloud.sh <commit> ...`. The
passwords are in `~/meta-lister-pilot/secrets.env` (mode 600) and are never printed: copy the two admin passwords into
the password manager. It also writes `cloud-run.args` (how the cloud is started: its `docker run` arguments, image and
command; mode 600) and an empty `cloud.env` (operator settings for the cloud such as `META_LISTER_INVENTORY_SYNC`, one
`NAME=value` per line, passed with `--env-file`; the settings are listed in `docs/ops/CLOUD_SETTINGS.md`), both next to
`secrets.env`. The upgrade and rollback scripts start the cloud with exactly those (see "Changing a cloud setting" in
"Upgrading the cloud on cloudhost").

Then `bash seed.sh` on that machine replaces Step 7 (it prints the pairing code), "On the G10 VM" follows with
`CLOUD=https://<lan-ip>:8443` and that machine's `~/meta-lister-pilot/data/tls/ca.crt`, `bash admin.sh devices`
(or any other admin tool command) replaces the admin tool on the PC, and `bash demo.sh status` (or any other
`pilot-demo.ts` command) replaces `scripts/pilot-demo.ts` on the PC. A staff browser on another network reaches the
cloud through a tunnel, because the certificate also names 127.0.0.1:
`ssh -N -L 127.0.0.1:18443:127.0.0.1:8443 <user>@<machine>`, then `https://127.0.0.1:18443` in a browser that trusts the
pilot CA ("Opening the cloud in a staff browser").

How it differs from Option 1: Docker opens the two ports past that machine's own firewall (ufw), on every one of its
interfaces, so the machine stays on the home network. A backup stops the cloud for a few seconds, and the box retries.
The data folder, `ca.key` and `secrets.env` stay on that machine; backups go to `~/meta-lister-pilot/backups` and are
kept 7 days. Windows' curl checks certificate revocation, which the pilot CA does not offer: use `curl --ssl-no-revoke`
with `--cacert` there (browsers do not need it).

The G10 pilot's machine is cloudhost (user `opsuser`, LAN address 192.168.50.153 on Day 1, in
`~/meta-lister-pilot/lan-ip`), running the image `meta-lister-pilot:6f6b6ea`, the commit of the box's release
(`00_COMMAND_CENTER/evidence/2026-11-07-g10-day1/results.md`).

### Warning: a VM on cloudhost cannot reach Facebook

cloudhost has a root-owned nftables table `inet otherproject_meta_block` (`/etc/otherproject/meta-block.nft`, from the owner's
separate otherproject project) that rejects all traffic to Meta's announced address ranges coming from the `incusbr0` and
`br-otherproject` bridges. So an Incus VM on `incusbr0` cannot load any Meta site: on 2026-11-30 the export VM's sign-in
failed with `BROWSER_ERROR net::ERR_QUIC_PROTOCOL_ERROR` at `https://www.facebook.com/login/`, while other sites
answered 200 from the same VM (cloudhost itself and Docker's default bridge did reach Facebook). The rule belongs to
the other project: do not change or work around it. **Before handing out a sign-in link for a worker on any new box
or VM, load `https://www.facebook.com/login/` from inside that box or VM first.**

### From the dev PC to cloudhost, the G10 and its VM

The dev PC is wired to another router (192.168.51.0/24) than cloudhost and the box (home Wi-Fi, 192.168.50.0/24), so
it reaches them only through cloudhost, over Tailscale:

```bash
# On the dev PC (Git Bash)
ssh opsuser@cloudhost                                                           # cloudhost, the pilot in ~/meta-lister-pilot
ssh -J opsuser@cloudhost metalister@192.168.50.192                              # the G10 host
ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10    # the worker VM, behind the G10 host
```

`scp` takes the same jumps. cloudhost has no SSH login on the box, so files from the VM reach cloudhost through the
dev PC (`docs/ops/DEMO_RUNBOOK.md`, section 9).

### Never re-run deploy.sh during the test

`deploy.sh` is for the first install only and refuses (exit code 2) on an existing install. Only
`bash deploy.sh <commit> <lan-ip> --recreate-testmarket` runs it again, and then it removes and recreates the
`meta-lister-testmarket` container, which keeps everything in memory: it first warns that every TEST seller will be
signed out, because its TEST users, listings, messages and the salespeople's sign-ins are lost, so the seed has to run
again and every account be signed in again by its salesperson. It also replaces the cloud's container without a
pre-upgrade backup, which ends any live sign-in (the data folder, the CA and `secrets.env` are kept). A new commit for
the cloud goes on with `upgrade-cloud.sh` (below), which never touches testmarket. Restart only the cloud if needed:
`docker restart meta-lister-cloud`. Never restart testmarket during the test. If testmarket did restart:
`bash seed.sh`, then the sign-ins again.

### The demo, scan and restore tools

Copy them once from the repo (the tested commit's copies). They run in a one-off container of the running cloud's image
(`docker inspect -f '{{.Config.Image}}' meta-lister-cloud`), so nothing is rebuilt and the cloud is not restarted:

```bash
# On the dev PC (Git Bash), in the repo
scp ops/pilot-linux/demo.sh ops/pilot-linux/scan.sh ops/pilot-linux/restore.sh opsuser@cloudhost:meta-lister-pilot/
```

Each reads `secrets.env` and passes every value to its container by name; none prints a secret.

- **`ops/pilot-linux/demo.sh`** runs `scripts/pilot-demo.ts` as the dealership admin, with any of its commands:
  `bash ~/meta-lister-pilot/demo.sh status` on cloudhost. It sees `~/meta-lister-pilot/demo` as `/demo`, the folder for
  `--photos`, `--out` and `--screenshots`. It stops with `meta-lister-cloud is not running ...` while a backup runs, and
  with `no data/pilot-seed.json ...` before the seed. Expected from `status` (example values):

  ```
  Cloud       ok  (https://192.168.50.153:8443)
  testmarket  ok  (http://192.168.50.153:4100)
  Box         dev_... "g10-lot-box-1" ACTIVE, last seen 4 s ago, worker ... MB, box free ... of ... MB
  Account     acc_... sam.seller READY
  Account     acc_... riley.lot READY
  Jobs        VERIFIED ...
  ```

  The Day-2 demo with it: `docs/ops/DEMO_RUNBOOK.md`.
- **`ops/pilot-linux/scan.sh`** runs the evidence secret scan `scripts/pilot-secret-scan.ts`, with no network and every
  folder read-only, before evidence leaves cloudhost: `bash ~/meta-lister-pilot/scan.sh <folder> [<folder> ...]`. The
  known secrets are the testmarket token and every token the cloud issued, read from a backup (the newest one
  `backup.log` marks `ok`, or `--backup <backup folder>`), so take a backup by hand after the work you scan. Expected:
  `[meta-lister] backup <backup folder>`, one `[meta-lister] /scan/<n>-<name> is <folder>` line per folder, then
  `no secrets found in 1 folders` (with the number of folders), exit code 0. A finding prints
  `<folder>  <file>:<line>  <kind>` (never the secret) and then `<n> findings`, exit code 1. Bad input exits 2 before
  docker runs.
- **`ops/pilot-linux/restore.sh`**: the restore drill by default, the real restore with `--real`, below.

### Health checks from cloudhost

```bash
# On cloudhost
docker ps --filter name=meta-lister --format '{{.Names}}: {{.Status}} {{.Ports}}'
curl -fsS --cacert ~/meta-lister-pilot/data/tls/ca.crt "https://$(cat ~/meta-lister-pilot/lan-ip):8443/healthz"; echo
curl -s -o /dev/null -w '%{http_code}\n' "http://$(cat ~/meta-lister-pilot/lan-ip):4100/login"
tail -n 3 ~/meta-lister-pilot/backup.log
docker logs --tail 20 meta-lister-cloud
bash ~/meta-lister-pilot/demo.sh status
```

Expected: both containers `Up` on `0.0.0.0:8443` and `0.0.0.0:4100`, then `{"ok":true}`, `200`, backup lines ending
`ok` 6 hours apart (unless paused), and the `status` lines above. Until the next upgrade, the cloud's own output is only
in `docker logs meta-lister-cloud` (Option 1b has no supervisor logs); after it, also in the host's journal (see "Cloud
logs" below). The image tag names the commit it runs.

**Cloud readiness (#453).** `/healthz` answers `{"ok":true}` as long as the process listens. The Dreidas admin sees
more on the dashboard: System health (`/admin/health`), section "Cloud readiness", one row each for the database (one
query's round trip), the boxes calling in (the last call of every active box), the jobs waiting (the oldest waiting and
picked-up job of each kind), the listing planner and the inventory updates (their last pass), and the backups (the last
result `backup.sh` wrote to `~/meta-lister-pilot/status/backup.json`). Each row says Working, Needs a look or Not used
on this cloud, in words, with the page that shows more. Dealership-group staff do not see it. The same report as JSON:
`GET /v1/admin/readiness` with a platform admin's bearer token (`401` without one, `403` for other staff); it answers
`200` with `"status":"ok"` or `"degraded"` and never quotes a job's content, a setting's value or an error text. Each
check has its own 3 s limit. The listing planner and inventory rows start from "no pass yet" at every cloud start
(nothing is stored). The backup row reads the status file only after the next upgrade mounts it (below), and says
"no backup status yet" until a `backup.sh` that writes `status/backup.json` (issue #451) runs.

### Cloud logs

Until the next `upgrade-cloud.sh` run the cloud logs with docker's `json-file` driver (on cloudhost at most 3 files of
10 MB, measured 2026-12-12), and the `docker rm` of every upgrade, rollback and settings change deletes that log. The
next upgrade adds, once, to `cloud-run.args` (`ensure_log_and_status_args` in `cloud-lib.sh`, recorded before anything
changes):

- `--log-driver=journald --log-opt=tag=meta-lister-cloud`: the cloud logs to the host's systemd journal, so its lines
  outlive the container. A `--log-driver` or `--log-opt` already in `cloud-run.args` is the operator's choice and is
  kept. A docker that does not list the `journald` log driver keeps its default driver, with a warning (the log is then
  still lost at each upgrade). A listed driver is tried first: `node --version` from the running image, in a throwaway
  container (`--rm`, `--network none`, tag `meta-lister-cloud-probe`). Only when that exits 0 is the driver recorded;
  otherwise the default driver is kept with a warning that quotes docker's error. This matters because
  `rollback-cloud.sh` and `apply-cloud-settings.sh` start the cloud with these same arguments (#472). Without
  `/var/log/journal` it warns that the journal is kept in memory only (it then outlives an upgrade, not a reboot).
- `-v ~/meta-lister-pilot/status:/status:ro` and `-e CLOUD_BACKUP_STATUS_FILE=/status/backup.json`: the readiness
  report's backup row (above). The folder is made first.

`rollback-cloud.sh` and `apply-cloud-settings.sh` start the cloud with the same `cloud-run.args`, so they keep all
three; an older cloud ignores the setting. The upgrade that switches the driver still removes the old container's
`json-file` log: to keep it, save it before that upgrade with
`docker logs meta-lister-cloud > ~/meta-lister-pilot/cloud-log-before-<sha7>.txt 2>&1`.

```bash
# On cloudhost; reading the system journal needs the adm or systemd-journal group, or sudo
journalctl -t meta-lister-cloud --since "30 days ago" -o cat | tail -n 50
journalctl -t meta-lister-cloud -f -o cat                   # follow the cloud live
journalctl -t meta-lister-cloud -o short-iso | head -n 1    # the oldest cloud line still kept
journalctl --disk-usage                                     # the whole host's journal
docker logs --tail 20 meta-lister-cloud                     # still works, for the running container only
```

How long the lines are kept: journald deletes the oldest entries of the whole host's journal once it reaches its size
cap (`SystemMaxUse`); by default there is no age limit. Measured read-only on cloudhost on 2026-12-12 about 03:45 UTC:
`/var/log/journal` exists (the journal is kept on disk, across reboots); `journald.conf` has only its defaults, so the
cap is 10% of the 218 GB root filesystem, capped at 4 GiB; the journal used 1003.4 MB and held entries back to
2026-10-11 (two months); docker 29.9.0 lists the `journald` log driver. The cloud writes about 97 KB of log a day, about
3 MB in 30 days. So 30 days fits with a wide margin: the whole host's journal grows about 0.5 GB a month and stays far
under the 4 GiB cap. The 30 days hold as long as the whole host's 30-day journal stays under the cap; the commands
above show both.

Optional hardening, not required: a journald drop-in, for example `/etc/systemd/journald.conf.d/meta-lister.conf` with
`[Journal]`, `Storage=persistent` and `SystemMaxUse=4G`, then `sudo systemctl restart systemd-journald`, makes the cap
explicit so a change of the host's defaults cannot shorten it. It needs sudo on cloudhost and is an owner-approved
step; it is not done.

### Backups, restore drill and real restore on cloudhost

The crontab line `0 */6 * * * <home>/meta-lister-pilot/backup.sh >> <home>/meta-lister-pilot/backup.log 2>&1` runs at
00:00, 06:00, 12:00 and 18:00 in cloudhost's own time zone (`timedatectl` shows it). Each backup stops the cloud
(`docker stop -t 30`), copies `data/` to `backups/<YYYYmmdd-HHMMSS>` with a `SHA256SUMS` manifest of every file and
checks the copy against it, starts the cloud again, deletes backups older than 7 days (not the `pre-upgrade-*` ones) and
appends `<date> ok backups/<time> <files> <bytes>` and `<date> backup backups/<time> ok` to `backup.log`; a copy that
does not match its manifest gets neither line. `restore.sh` refuses a backup whose manifest does not match. This
manifest comes with the `backup.sh` that the new `deploy.sh` writes; cloudhost's `backup.sh` from Day 1 has none yet.
The stop ends any live remote sign-in, so pause
the line while a sign-in is live and during the demo, and resume it afterwards:

```bash
# On cloudhost: pause the backup line, a backup by hand, resume the line
crontab -l | sed '/^[^#].*meta-lister-pilot\/backup\.sh/s/^/#PAUSED# /' | crontab -
bash ~/meta-lister-pilot/backup.sh >> ~/meta-lister-pilot/backup.log 2>&1; tail -n 1 ~/meta-lister-pilot/backup.log
crontab -l | sed 's/^#PAUSED# //' | crontab -
```

A backup by hand appends to `backup.log` like the cron line does, because `scan.sh` and `restore.sh` use only backups
that `backup.log` marks `ok`.

#### Restore drill on cloudhost (once before Day 2; the running cloud is not touched)

First a backup by hand with no sign-in live, so the drill's copy knows the paired box. Then:

```bash
# On cloudhost
bash ~/meta-lister-pilot/restore.sh
```

It copies the newest finished backup (or the one `--from <backup folder>` names) to
`~/meta-lister-pilot/restore-drill-<time>` (mode 700), starts a second cloud on that copy (container
`meta-lister-restore-drill`, plain HTTP on 127.0.0.1:18443 only, no published port) and runs `pilot-demo.ts status`
against it. Expected, in this order:

- `[meta-lister] backup <backup folder>`
- `[meta-lister] copied to <home>/meta-lister-pilot/restore-drill-<time>`
- `[meta-lister] drill cloud listening on http://127.0.0.1:18443 (this machine only); pilot-demo.ts status against it:`
- the `status` lines, starting `Cloud       ok  (http://127.0.0.1:18443)`, with the box and accounts as they were at the
  backup (the box's "last seen" is old: the box only talks to the real cloud)
- `[meta-lister] restore drill passed: <backup folder> starts and answers (the running cloud was not touched)`
- `[meta-lister] drill container and drill folder removed`

Exit code 0. Exit code 1: a step failed (the drill cloud did not start, shown with its last log lines, or
`restore drill FAILED: ...`); the drill container and the copy are removed all the same. Exit code 2: bad input, or no
finished backup; nothing was started. A line `warning: an earlier drill left ... behind` names a folder to delete (it
holds `ca.key`).

#### Real restore on cloudhost (only when the data folder is lost or broken)

Pause the backup line first (a backup starting during the copy would start the cloud on half-copied data), and choose a
backup taken after the box was paired; an older one does not know the box, which must then pair again:

```bash
# On cloudhost; the backup folder name is an example
ls ~/meta-lister-pilot/backups
bash ~/meta-lister-pilot/restore.sh --real --from ~/meta-lister-pilot/backups/20261109-120000
```

It asks you to type `RESTORE` (`--yes-replace-data` skips the question). Expected:

- `[meta-lister] stopping meta-lister-cloud`
- `[meta-lister] the replaced data is kept in <home>/meta-lister-pilot/data-replaced-<time>`
- `[meta-lister] copied <backup folder> to <home>/meta-lister-pilot/data`
- `[meta-lister] cloud: {"ok":true}`
- `[meta-lister] restored <backup folder>; the replaced data is in <home>/meta-lister-pilot/data-replaced-<time>. Next: bash demo.sh status, and reconcile any UNKNOWN job`

Until the copy is complete, a failure or Ctrl-C puts the old data back and starts the cloud on it again
(`restore failed before the copy was complete: putting the old data back`). What a restore means is the same as in
Option 1's "Real restore": the cloud goes back to the moment of that backup, jobs that finished after it run again, and
every listing and reply job first looks whether its result is already on testmarket, so nothing is sent twice there.
testmarket itself is not touched. Afterwards run `bash ~/meta-lister-pilot/demo.sh status`, reconcile any UNKNOWN job,
and resume the backup line. `data-replaced-<time>` holds `ca.key`: keep it private, and delete it once the restored
cloud has been checked.

### Compacting the cloud database on cloudhost

Why: the cloud's database (PGlite, in `data/pglite`) has no autovacuum. Rows that were updated, deleted or rolled back
stay in its files as dead space, and every scan reads through it on the cloud's own event loop. On 2026-12-03 the
`jobs` table had grown to 892 MB for 59 rows, and the listing planner's passes froze the dashboard and the boxes'
connections for minutes (task fix-cloud-freeze-planner-bloat). Since that fix the cloud:

- writes nothing in a planner pass that has nothing to do, and logs `listing planner pass slow` (info, with
  `durationMs` and `vehicles`) for a pass over 2 s;
- runs `VACUUM (ANALYZE)` every hour, table by table, and logs `database vacuum` (info, with `tables`, `bytesBefore`,
  `bytesAfter`, `durationMs` and the five largest tables), or `database vacuum failed` (warn). That makes dead space
  reusable but never gives it back to the disk. On a hosted server (real PostgreSQL) it does nothing;
- logs `event loop blocked` (warn, with `blockedMs`) when its event loop was held for more than 5 s.

To give the space back, run `ops/pilot-linux/compact-cloud-db.sh` (STUB-tested in `test/ops.compact-cloud-db.test.ts`,
NOT RUN on cloudhost yet). Run it once after installing this fix (with the owner's OK), and again when the
`database vacuum` line shows `bytesBefore` far above what the data needs. It stops the cloud for about a minute: the
boxes reconnect by themselves afterwards, but a live remote sign-in ends, so never run it during one. Run it from the
source folder of the running version, like `upgrade-cloud.sh`:

```bash
# On cloudhost
cd ~/meta-lister-pilot/src-<first 7 characters of the running commit>/ops/pilot-linux
bash compact-cloud-db.sh
```

It refuses (exit code 2, nothing changed) when docker, `lan-ip`, `data/pglite` or `data/tls/ca.crt` is missing, when
`meta-lister-cloud` is not running, or when the free disk is less than twice `data/` plus 1 GB. Then it asks you to
type `COMPACT` (`--yes` skips the question). With the backup line paused (put back on every exit) it stops
`meta-lister-cloud`, copies `data/` to `backups/pre-compact-<time>/` with a `SHA256SUMS` manifest and checks it, runs
`VACUUM (FULL, ANALYZE)` on `data/pglite` in a one-off container of the cloud's own image (no network, only `data/`
mounted), starts the cloud, waits for `cloud listening` and checks `/healthz`. Expected:

- `[meta-lister] checks passed: meta-lister-cloud runs <image>; data/pglite is <n> KB`
- `[meta-lister] stopping meta-lister-cloud`
- `[meta-lister] backup backups/pre-compact-<time>: <n> files, <n> bytes, SHA256SUMS checked`
- `[meta-lister] tables before: <n> bytes (largest: ...)`
- `[meta-lister] VACUUM (FULL, ANALYZE) took <n> ms; tables after: <n> bytes (largest: ...)`
- `[meta-lister] starting meta-lister-cloud`
- `[meta-lister] cloud: {"ok":true}`
- `[meta-lister] compacted: data/pglite <n> KB -> <n> KB; the backup backups/pre-compact-<time> is kept (backup.sh removes it after 7 days)`

Each run is a `compact` line in `~/meta-lister-pilot/upgrade-history.log`. If a step fails it exits 1 and says what
was kept: a backup that failed its check is removed and the cloud starts again on its untouched data; after the
backup, a failed `VACUUM FULL` leaves every table it did not finish as it was (each table is rewritten in its own
transaction), the cloud starts again, and the message names the command that puts the backup back
(`bash restore.sh --real --from <home>/meta-lister-pilot/backups/pre-compact-<time>`, see "Real restore on cloudhost"
above). If the cloud does not start again, the message says so: `docker start meta-lister-cloud`, then
`docker logs meta-lister-cloud`. `meta-lister-testmarket` is not touched. `backups/pre-compact-*` holds `ca.key`: keep
it private.

### Upgrading the cloud on cloudhost

> **STUB-tested, NOT RUN on cloudhost yet.** `ops/pilot-linux/upgrade-cloud.sh` and
> `ops/pilot-linux/rollback-cloud.sh` are tested only on the dev PC against a stub `docker`, `curl` and `crontab`
> (`test/ops.cloud-upgrade.test.ts`). The first real run on cloudhost is a production change: the owner approves it.

An upgrade moves only `meta-lister-cloud` to a new commit. `meta-lister-testmarket` is looked at and never touched, so
the TEST sellers stay signed in and the seed does not run again. Do it with no sign-in live and outside the demo.

```bash
# On the dev PC (Git Bash), in the repo; <commit> is the tested commit, <sha7> its first 7 characters
ssh opsuser@cloudhost 'mkdir ~/meta-lister-pilot/src-<sha7>'
git archive --format=tar <commit> | ssh opsuser@cloudhost 'tar -x -C ~/meta-lister-pilot/src-<sha7>'
ssh opsuser@cloudhost 'cd ~/meta-lister-pilot/src-<sha7>/ops/pilot-linux && bash upgrade-cloud.sh <commit>'
```

It checks first, and changes nothing if one check fails (exit code 2, a line starting `[meta-lister] REFUSED: `):
docker is there; both containers run; the cloud answers `/healthz`; the cloud is not already on that commit; there is
free disk for twice `data/` plus 2 GB; and the cloud is idle. The idle check logs in to the admin API as the platform
admin from `secrets.env` (the password and the session token go to curl on standard input, never on screen) and refuses
while any job is CLAIMED or SENDING or any sign-in is open (an account ENROLLING), for example
`the cloud is not idle: 1 job SENDING, 1 sign-in open`. Wait until they finish and run it
again. If the admin API cannot answer, open `/admin/jobs` and `/admin/accounts` in the dashboard yourself and run it
again with `--i-checked-idle`.

Then it pauses the backup line in the crontab (the crontab is saved first and put back on every exit), and:

1. builds `meta-lister-pilot:<sha7>` from `src-<sha7>` next to the old image (a failed build changes nothing);
2. stops the cloud and copies `data/` to `backups/pre-upgrade-<time>-<old>-to-<sha7>/` with a `SHA256SUMS` manifest, and
   checks the copy (if the copy fails, the old cloud starts again on its untouched data and nothing was upgraded);
3. removes the old container and starts the new image **held** (#531, owner rule 2026-12-14): the arguments in
   `cloud-run.args` and `cloud.env` without any published port or network, on `--network none`. PGlite is in `data/`, so
   the held cloud needs no network: no route out, and nothing (no box, no buyer, no GHL) reaches it;
4. held, waits for `cloud listening` with its migrations, checks `/healthz` inside the container (`docker exec`), and
   checks testmarket is the same container with the same start time;
5. writes `upgrade <record> reopened <time>` to `upgrade-history.log`, and only then starts the new image again with its
   ports, checks `/healthz` and testmarket again, and records `result=ok`.

Every step goes to `~/meta-lister-pilot/upgrade-history.log`. Expected (example values):

```
[meta-lister] idle: no job CLAIMED or SENDING, no sign-in open
[meta-lister] checks passed: meta-lister-cloud runs meta-lister-pilot:6f6b6ea; upgrading it to meta-lister-pilot:1a2b3c4 (testmarket is not touched)
[meta-lister] backups paused (crontab); they are put back when this script ends
[meta-lister] building meta-lister-pilot:1a2b3c4 from src-1a2b3c4 (the old image meta-lister-pilot:6f6b6ea stays)
[meta-lister] image meta-lister-pilot:1a2b3c4 built (sha256:...)
[meta-lister] stopping meta-lister-cloud for the backup
[meta-lister] backup backups/pre-upgrade-20261114-100000-6f6b6ea-to-1a2b3c4: 41 files, 52428800 bytes, SHA256SUMS checked
[meta-lister] starting meta-lister-pilot:1a2b3c4 held: no published port and no network (--network none); its data is data/ (PGlite)
[meta-lister] held cloud listening; migrations applied: [...]
[meta-lister] held: /healthz answers inside meta-lister-cloud
[meta-lister] reopening: meta-lister-pilot:1a2b3c4 starts again with its ports on its own network (recorded in /home/.../upgrade-history.log; no automatic rollback from here on)
[meta-lister] cloud: {"ok":true}
[meta-lister] meta-lister-testmarket untouched (same container, same start time)
[meta-lister] upgraded meta-lister-cloud from meta-lister-pilot:6f6b6ea to meta-lister-pilot:1a2b3c4. The pre-upgrade backup is backups/pre-upgrade-20261114-100000-6f6b6ea-to-1a2b3c4; the old image is kept.
[meta-lister] no automatic way back from here: meta-lister-pilot:1a2b3c4 was reopened and may have acted. Fix it forward; going back to the pre-upgrade backup backups/pre-upgrade-20261114-100000-6f6b6ea-to-1a2b3c4 needs a reconciliation of everything since and a separate founder approval (owner rule 2026-12-14; docs/ops/PILOT_CLOUD.md, "Upgrading the cloud on cloudhost"); rollback-cloud.sh refuses it
[meta-lister] backups resumed (crontab put back)
```

Exit code 0. Afterwards: `bash ~/meta-lister-pilot/demo.sh status` and the health checks above.

The first upgrade on cloudhost: its install from Day 1 has no `cloud-run.args` yet, so the script reads the running
cloud's arguments from `docker inspect` once, shows them (`[meta-lister] run arguments derived from docker inspect of <container> ...`,
only `CLOUD_` and `NODE_` values in full) and records them before anything changes. It refuses if it cannot read them
completely (for example a mount that is not a folder, or no published port). It also creates an empty `cloud.env`.
The first upgrade with issue #453 also adds the journal log driver, the read-only `status/` mount and its setting to
`cloud-run.args` (see "Cloud logs"), and logs `[meta-lister] added to cloud-run.args: <what it added>`, where
`<what it added>` is a comma-separated list of "the cloud log to the systemd journal", "status/ read-only at /status"
and "CLOUD_BACKUP_STATUS_FILE" (only those not there yet).
Settings the old cloud was started with by hand (`-e`, for example `META_LISTER_INVENTORY_SYNC`) are recorded in
`cloud-run.args`; a setting that is already in `cloud.env` stays only there, so it is never passed twice.

**When a step fails while the new image is held** (it does not start, no `cloud listening` with its migrations,
`/healthz` does not answer inside it, or testmarket was restarted), the script prints `[meta-lister] ERROR: upgrade failed at <step>` and the cloud's last log
lines, and runs `rollback-cloud.sh` by itself. Exit code 1 with
`[meta-lister] rolled back: <container> runs <old image> again on the pre-upgrade backup; ...` means the old cloud
runs again; `[meta-lister] ERROR: the rollback failed too (see <history log>) ...` means it does not: then do not start the old image on
`data/` by hand, and keep `backups/pre-upgrade-*`.

**When a step fails after the reopen** (the start with ports, `cloud listening`, `/healthz` through the port, testmarket,
or writing `cloud-run.args` or the record), the new cloud may already have posted, replied or sent messages on `data/`.
Nothing is restored (owner rule 2026-12-14): the script prints `[meta-lister] ERROR: upgrade failed at <step>, after
<new image> was reopened` with the cloud's last log lines, records
`upgrade <record> ... result=failed-at-<step> reopened, no automatic rollback (owner rule 2026-12-14)`, leaves the new cloud
as it is (the message says whether it runs), puts the backup line back and exits 1.

**After the reopen there is no way back by script.** Once the new cloud was reopened (and after every successful upgrade),
the pre-upgrade backup is stale: the new cloud may have posted, replied or sent messages that only `data/` records, and
going back could repeat them. The way back is a **fix forward** (a new commit, upgraded the same way), or a restore by
hand only after a **reconciliation** of everything since the reopen and a **separate founder approval** (owner rule
2026-12-14). `rollback-cloud.sh` refuses it (exit code 2, nothing changed, no option to force it) for a record with
`upgrade <record> reopened`, a record that ended `result=ok` (also records from before #531, whose new cloud ran with its
ports from its start), a record a rollback already restored (`rollback <record> ... result=ok`: the old cloud may have
served production since), and a record with a later upgrade started after it.

**Restoring by hand after a held failure whose automatic restore failed** (`the rollback failed too`), once:

```bash
# On cloudhost
cd ~/meta-lister-pilot/src-<sha7>/ops/pilot-linux && bash rollback-cloud.sh --to pre-upgrade-<time>-<old>-to-<sha7>
```

Without `--to` it takes the latest upgrade in `upgrade-history.log`. Besides the refusals above, it refuses (exit code 2,
nothing changed) a backup whose `SHA256SUMS` does not match, a missing or incomplete backup, an unknown record, or an
old image that is gone. It
asks you to type `ROLLBACK` (`--yes-replace-data` skips the question). Then, with the backup line paused, it stops and
removes only `meta-lister-cloud`, moves `data/` as the newer code left it to `~/meta-lister-pilot/data.failed-<time>/`
(never deleted: old code never runs on data a newer version migrated), copies the pre-upgrade backup into `data/` and
checks it, starts the old image with `cloud-run.args`, waits for `cloud listening`, checks `/healthz` and that
testmarket was not restarted. Expected at the end: `[meta-lister] rolled back: <container> runs <old image> on ...`.
Anything written after the backup (jobs, messages, sign-ins) is only in `data.failed-<time>/`: run
`bash ~/meta-lister-pilot/demo.sh status` and reconcile any UNKNOWN job. `data.failed-*` and `backups/pre-upgrade-*`
hold `ca.key`: keep them private, and delete them by hand once the cloud has been checked (the 7-day cleanup keeps
`pre-upgrade-*`).

**Changing a cloud setting** (for example `META_LISTER_INVENTORY_SYNC=1` with its `META_LISTER_INVENTORY_CONTACT_URL`, or
`META_LISTER_LISTING_PLANNER=1`; every setting, its values and what the cloud logs are in `docs/ops/CLOUD_SETTINGS.md`):
edit `~/meta-lister-pilot/cloud.env`, one `NAME=value` per line (a line starting with `#` is a comment). Docker reads the
file only when a script creates the cloud's container, and `docker restart meta-lister-cloud` keeps the values the container was created with. Apply the edit now with `bash apply-cloud-settings.sh [--i-checked-idle]` (in `ops/pilot-linux`; STUB-tested, NOT RUN on cloudhost yet: the same steps ran once by hand as a one-off on 2026-11-23): it recreates the cloud on the image it already runs, with `cloud-run.args` and the edited `cloud.env`, after the same read-only and idle checks as `upgrade-cloud.sh` (no job CLAIMED or SENDING, no sign-in open). It refuses when the image in `cloud-run.args` differs from the running one, pauses the backups, keeps the earlier file as `cloud.env.before-settings-<time>` (Docker cannot tell it which file the container was created with, so it takes `cloud.env.applied`, which it writes after every success, else the newest `cloud.env.before-*`; the first run needs one of them), waits for `cloud listening` and healthz, checks testmarket was not restarted, prints the `cloud features` line and records the run in `upgrade-history.log`. If the cloud refuses a value, it puts the earlier `cloud.env` back (the edited one stays as `cloud.env.rejected`), recreates the cloud and exits 1. It makes no backup copy of `data/` (no migration) and never touches `data/` or testmarket. Check the file against the settings table first. A setting the first upgrade recorded in `cloud-run.args` (an `arg -e` line, then
`arg NAME=value`) is changed there, not in `cloud.env`.

**The public dashboard in Docker (task pub-2, NOT RUN):** the public listener needs a second port mapping, on host
loopback only. Back up `cloud-run.args` and `cloud.env`. Add the two lines `arg -p` and `arg 127.0.0.1:8480:8480/tcp`
after the 8443 mapping, and add `META_LISTER_PUBLIC_LISTEN=0.0.0.0:8480` and `META_LISTER_PUBLIC_LISTEN_CONTAINER=yes`
to `cloud.env`. Recreate the container with the next `upgrade-cloud.sh` (it refuses the commit already running, and
the image already running must have pub-2 so a rollback can start), then run the switch-on commands. `load_run_args`
and `derive_run_args` accept a second `-p`. Undo: `public-dashboard.sh off`, remove the two env lines and the two
`arg` lines, and recreate at the next upgrade. Every step, check and caveat is in `docs/ops/PUBLIC_DASHBOARD.md`,
"Docker on cloudhost". Never `--network host` for the cloud.

## Option 2 (the alternative): a hosted Linux server

Needs from the owner: a budget and a provider account; a domain with two names pointing at the server (`cloud.` and
`tm.`); a **new**, empty managed PostgreSQL database (never the old Supabase project); the fixed public addresses of the
dealership and of the owner's office (ask the internet provider); and OK to add a read-only deploy key to
`DREIDAS/meta-lister-platform` (a GitHub settings change). Nothing in this section has been run yet.

The main trade-off: on a hosted server the staff pages (the admin API, the dashboard and the remote sign-in screen)
face the internet. Staff sign-in now has attempt limits (see "Staff users and sign-in limits": per email and per client
address, with `META_LISTER_TRUST_PROXY=1` set below so the cloud sees each visitor's real address behind Caddy), but
there is still no second factor. So the Caddyfile below still lets only those fixed addresses reach the staff pages and
testmarket's control API; the box's own calls (`/v1/device/...`) and the health check stay open to every address.
Opening the staff pages any wider is an owner decision.

How it differs: Caddy serves HTTPS with a public certificate, so there is no pilot CA and no `NODE_EXTRA_CA_CERTS` on the
box, and testmarket is HTTPS too. The cloud and testmarket listen on 127.0.0.1 only (plain HTTP is allowed there) and the
database is `DATABASE_URL`. With `DATABASE_URL` the cloud uses neither `cloud.pid` nor `maintenance.lock`: PostgreSQL
handles concurrency, and the provider's backups replace `pilot-backup.ps1`.

On a fresh Ubuntu 24.04 server:

1. Node 22.17.1 from nodejs.org, checked against the published SHA-256
   (`https://nodejs.org/dist/v22.17.1/SHASUMS256.txt`):

   ```bash
   cd /tmp
   curl -fsSLO https://nodejs.org/dist/v22.17.1/node-v22.17.1-linux-x64.tar.xz
   echo "ff04bc7c3ed7699ceb708dbaaf3580d899ff8bf67f17114f979e83aa74fc5a49  node-v22.17.1-linux-x64.tar.xz" | sha256sum -c -
   sudo tar -xJf node-v22.17.1-linux-x64.tar.xz -C /opt
   sudo ln -sf /opt/node-v22.17.1-linux-x64/bin/node /usr/local/bin/node
   sudo ln -sf /opt/node-v22.17.1-linux-x64/bin/npm /usr/local/bin/npm
   node --version
   ```

2. Caddy from its official package repository (commands from `https://caddyserver.com/docs/install`):

   ```bash
   sudo apt install --yes debian-keyring debian-archive-keyring apt-transport-https curl
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
   sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
   sudo chmod o+r /etc/apt/sources.list.d/caddy-stable.list
   sudo apt update
   sudo apt install caddy
   ```

3. A service user, the code (cloned with the deploy key, then the tested commit, the same one as the G10 release) and
   the settings files. The database connection string holds its password, so it is typed at a prompt that does not
   show it:

   ```bash
   sudo useradd --system --create-home --home-dir /var/lib/meta-lister --shell /usr/sbin/nologin metalister
   sudo git clone git@github.com:DREIDAS/meta-lister-platform.git /opt/meta-lister-platform
   read -rp "Tested commit to run: " COMMIT && sudo git -C /opt/meta-lister-platform checkout --detach "$COMMIT"
   cd /opt/meta-lister-platform && sudo npm ci && sudo chown -R metalister:metalister /opt/meta-lister-platform
   sudo install -d -m 0750 -o root -g metalister /etc/meta-lister
   printf 'CLOUD_HOST=127.0.0.1\nCLOUD_PORT=8080\nCLOUD_DATA_DIR=/var/lib/meta-lister/cloud\nMETA_LISTER_TRUST_PROXY=1\n' | sudo tee /etc/meta-lister/cloud.env >/dev/null
   sudo bash -c 'read -rsp "Database connection string from the provider: " u; echo; echo "DATABASE_URL=$u" >> /etc/meta-lister/cloud.env'
   printf 'TESTMARKET_HOST=127.0.0.1\nTESTMARKET_PORT=4100\nTESTMARKET_CONTROL_TOKEN=%s\n' "$(openssl rand -base64 32)" | sudo tee /etc/meta-lister/testmarket.env >/dev/null
   sudo chmod 0640 /etc/meta-lister/cloud.env /etc/meta-lister/testmarket.env && sudo chgrp metalister /etc/meta-lister/cloud.env /etc/meta-lister/testmarket.env
   ```

4. Two services. `/etc/systemd/system/meta-lister-cloud.service`:

   ```ini
   [Unit]
   Description=Dreidas pilot cloud
   After=network-online.target
   Wants=network-online.target

   [Service]
   User=metalister
   WorkingDirectory=/opt/meta-lister-platform
   EnvironmentFile=/etc/meta-lister/cloud.env
   ExecStart=/usr/local/bin/node --disable-warning=ExperimentalWarning --import tsx src/cloud/main.ts
   Restart=always
   RestartSec=5
   NoNewPrivileges=true

   [Install]
   WantedBy=multi-user.target
   ```

   `/etc/systemd/system/meta-lister-testmarket.service` is the same with `Description=Dreidas pilot testmarket (test app)`,
   `EnvironmentFile=/etc/meta-lister/testmarket.env` and `ExecStart=/usr/local/bin/node --import tsx src/testmarket/main.ts`.

5. First start of the cloud with the platform admin (the password is typed, never stored), then the services:

   ```bash
   cd /opt/meta-lister-platform
   sudo -u metalister bash -c 'set -a; . /etc/meta-lister/cloud.env; set +a; read -rsp "New platform admin password: " BOOTSTRAP_ADMIN_PASSWORD; echo; export BOOTSTRAP_ADMIN_PASSWORD BOOTSTRAP_ADMIN_EMAIL=ops@dreidas.example; exec node --disable-warning=ExperimentalWarning --import tsx src/cloud/main.ts'
   # wait for "cloud listening", press Ctrl+C, then:
   sudo systemctl daemon-reload
   sudo systemctl enable --now meta-lister-cloud meta-lister-testmarket
   ```

6. Caddy: put this in `/etc/caddy/Caddyfile`, with the owner's domain in place of `example.com` and the dealership's and
   the office's fixed public addresses in place of the two example addresses `203.0.113.10` and `198.51.100.20`. Check
   it with `caddy validate --config /etc/caddy/Caddyfile`, then run `sudo systemctl reload caddy`:

   ```
   cloud.example.com {
   	@staff_from_elsewhere {
   		not path /healthz /v1/device/*
   		not remote_ip 203.0.113.10 198.51.100.20
   	}
   	respond @staff_from_elsewhere 403
   	reverse_proxy 127.0.0.1:8080
   }
   tm.example.com {
   	@control_from_elsewhere {
   		path /__control/*
   		not remote_ip 203.0.113.10 198.51.100.20
   	}
   	respond @control_from_elsewhere 403
   	reverse_proxy 127.0.0.1:4100
   }
   ```

   Check from a phone on mobile data (an address that is not on the list): `https://cloud.example.com/healthz` shows
   `{"ok":true}` and `https://cloud.example.com/v1/admin/login` answers 403.

7. Seed from the PC with `PILOT_CLOUD_URL=https://cloud.example.com`, `TESTMARKET_URL=https://tm.example.com` and
   `PILOT_STATE_FILE` set to a file of your choice (no `NODE_EXTRA_CA_CERTS`). Pair the box with
   `sudo bash /opt/meta-lister-platform/current/ops/vm/pair-worker.sh --cloud https://cloud.example.com` (G10 setup); it needs
   no pilot CA.

Backups for Option 2: switch on the provider's automatic backups or point-in-time restore (at least 7 days) and do one
test restore into a new database. Copy `/var/lib/meta-lister/cloud/lease-signing-key.json` once to safe offline storage: it
never changes, it is not in the database, and without it every box must pair again. testmarket keeps nothing worth a
backup. Rotate the testmarket control token after the pilot: on the internet its control API is protected only by it.
