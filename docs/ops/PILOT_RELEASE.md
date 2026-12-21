# Pilot release checkpoint: one owner-approved install of cloud and worker

**Owner approval (the only checkpoint):** `APPROVED for release <SHA7> by ____________ on ____-__-__` (if this line is
blank, nothing below that changes a machine may run).

**Status: NOT RUN.** No step below has run on cloudhost, the G10 host or its VM. The release tooling and the three
preflights are tested only on the dev PC and in CI, with STUB commands (stub `docker`, `virsh`, `systemctl`, `readlink`,
`stat`, `df` on PATH), a fake `/proc` and temporary folders (`test/ops.release.test.ts`, `test/ops.preflight.test.ts`).
Those are STUB results, not G10 or LIVE results. TestMarket only: no live Marketplace account, listing or conversation
is involved.

This page replaces the separate approvals A0–A4 and B of the Cycle 1 runbook
(`00_COMMAND_CENTER/evidence/2026-11-12-cycle1-final-verification/g10-acceptance-runbook.md`, kept unchanged as
evidence) with one approval for one release that covers both halves: the cloud bundle on cloudhost and the worker
tarball on the VM. A host reboot of the G10 (approval C) is still its own window and is **not** part of this checkpoint.

## Who runs each step (D91, 2026-12-07)

- **Build and verify (step 1):** a Claude session, in a clean release worktree (`.worktrees/release-<SHA7>`, detached
  at a commit on `origin/main`, no changes to tracked files). The session guard allows `npm run release` and
  `verify-release` there and nowhere else (#355). A founder may run it too.
- **Copy, preflights, snapshot and the worker install (steps 2, 4, 5, 6):** a Claude session, after a founder's yes for
  this release in the session (D86, D91). The founder does not type the commands.
- **Cloud upgrade (step 3):** a founder (`upgrade-cloud.sh`, refused by the session guard). So are `deploy.sh`,
  `seed.sh`, `netlify deploy` and anything that applies a migration.

Claude Code's own permission check decides whether a session may `ssh`/`scp` to a host; the repo cannot grant that.
On 2026-12-07 it refused the ssh to the Pilot Dealer VM twice, the second time because the session retried with the IP
address. A founder who wants Claude to do the copy and the install adds allow rules on their own PC, in
`~/.claude/settings.json` or this repo's `.claude/settings.local.json` (neither is committed), for that VM only, with
the user and address from the Hosts table in `docs/ops/DEPLOYMENT.md`:

```json
{ "permissions": { "allow": ["Bash(ssh <vm-user>@<vm-address> *)", "Bash(scp * <vm-user>@<vm-address>:*)"] } }
```

Add a `-J <jump hosts>` to both patterns when the VM is reached through jump hosts, as in step 1's copy. A refused ssh
is never retried by another name or address: the session asks the founder.

## Prerequisite: a green release

- `<SHA>` is a commit on `main` with **the full Linux tests and the VM rehearsal green on that exact sha**. Since
  #378 neither runs by itself on `main`. Cut the release from the tip of `main` and start both there (about 80
  Actions minutes together): `gh workflow run "Full Linux tests" --ref main` and
  `gh workflow run "VM rehearsal" --ref main`. Then `gh run list --commit <SHA> --limit 10` shows the
  `Full Linux tests` and `VM rehearsal` runs on `<SHA>`, both `success` (if `main` moved before they started, they
  ran on another commit: start them again on the new tip and release that one).
- The rel-3 compatibility cases are on that sha and have run green. Until they have, they are **PENDING REHEARSAL** and
  this checkpoint must not be approved. Green below means a named case in `test/vm.rehearsal.test.ts` passed in the
  VM rehearsal workflow (read from `gh run view <id> --log`; both runs: 18 of 18 passed, none skipped):

| rel-3 case | Status | Evidence, or what would cover it |
|---|---|---|
| The staging worker against the 6f6b6ea cloud | Run green | GitHub Actions run 43682015546 on `dd94631` and run 43674323963 on `1cf152f` (cases "compat: this branch's worker installed over the 6f6b6ea worker, still on the 6f6b6ea cloud" and "a NEW sign-in on the 6f6b6ea cloud fails closed"). |
| The order "cloud fails and rolls back, worker already new" | PENDING REHEARSAL | The rehearsal never fails the cloud while the new worker is connected; a case that breaks the new cloud's healthz with the new worker paired and then runs rollback-cloud.sh would cover it. |
| Pilot TLS (`NODE_EXTRA_CA_CERTS` drop-in): the worker trusts the pilot CA, and keeps trusting it when the cloud process is swapped for this branch's build | Run green | run 43682015546 on `dd94631` and run 43674323963 on `1cf152f` (cases "pilot TLS: the 6f6b6ea worker trusts the pilot CA only through the drop-in" and "the same worker pointed at this branch's cloud"). Narrower than the pilot: the second case stops the old cloud node process and starts the new one on the same data at `https://127.0.0.1:18443`. It does not use `upgrade-cloud.sh`, docker or `https://<lan-ip>:8443`. |
| Pilot TLS at `https://<lan-ip>:8443` through the real `upgrade-cloud.sh`, with a worker connected over the drop-in | PENDING REHEARSAL | The real-docker cases use `https://<lan-ip>:8443` but connect no worker; a case that pairs a worker over the pilot CA to the docker cloud and then runs `upgrade-cloud.sh` would cover it. |
| Pilot TLS through a worker rollback and roll-forward | Run green | same two runs ("the drop-in and the CA survive a rollback and a roll-forward"). |
| Pilot TLS through a cloud rollback | PENDING REHEARSAL | The real-docker cloud rollback case is not run over TLS; a case that runs rollback-cloud.sh with the worker connected over the pilot CA would cover it. |
| The cloud upgrade with real docker (`upgrade-cloud.sh`, not the stub docker) | Run green | run 43682015546 on `dd94631` and run 43674323963 on `1cf152f` (cases "upgrades the cloud to this branch" and "an upgrade whose cloud never answers healthz rolls itself back"). Also the operator's report of the 2026-11-15 release: `upgrade-cloud.sh` on cloudhost at 08:54 UTC passed (upgrade half only). |
| The cloud rollback with real docker (`rollback-cloud.sh`) | Run green | run 43682015546 on `dd94631` and run 43674323963 on `1cf152f` (case "rollback-cloud.sh after the good upgrade"). `rollback-cloud.sh` was NOT run on cloudhost on 2026-11-15. |

  rel-3 (`4119e74`) has been on `staging/program` since the merge `7f69bf3`; `dd94631` contains it.
- **Gate 1 (2026-11-13) evidence: PENDING EVIDENCE.** The folder
  `00_COMMAND_CENTER/evidence/2026-11-13-g10-cycle1-acceptance/` is not on `staging/program`. Whatever Gate 1 showed
  on the G10 is not assumed here; the preflights below re-check the machines as they are.

## Connections

```bash
ssh opsuser@cloudhost                                                         # cloudhost: the pilot cloud (Docker)
ssh -J opsuser@cloudhost metalister@192.168.50.192                            # the G10 host
ssh -J opsuser@cloudhost,metalister@192.168.50.192 metalister@192.168.122.10  # the VM (two hops)
```

Those addresses (`192.168.50.192`, `192.168.122.10`) work only on the home LAN. Off site (at Pilot Dealer, or an engineer
at home) the hosts are reached by their tailnet names, `<box1-host>` and `<box1-vm>`
([G10_OFFSITE.md](G10_OFFSITE.md)); its steps L1-L8 are NOT RUN, so the off-site path is UNVERIFIED.

`$P` below is `~/meta-lister-pilot` on cloudhost. Never paste cookies, tokens, `secrets.env`, `identity.json`,
`ca.key` or signing keys into notes.

## The admin tool on cloudhost (Cycle 1 runbook fix)

`bash $P/admin.sh <command>` runs the admin tool **from the image the cloud runs now** (`docker inspect … meta-lister-cloud`).

- On the old cloud (`meta-lister-pilot:6f6b6ea`) the tool has only `login`, `setup-dealership`, `pairing-code`,
  `devices`, `revoke-device`, `add-account`, `accounts`, `ready`, `sync-inbox`, `job` and `reconcile`.
  **`admin.sh diagnose` and `admin.sh disable-account` do not exist there.** Use the dashboard pages `/admin/jobs` and
  `/admin/accounts` instead. This also applies again after a `rollback-cloud.sh`.
- `diagnose`, `disable-account` and `enable-account` exist only once the cloud runs the new release.
- **No version has a sign-in command.** A sign-in is always started from the dashboard (**Start sign-in** on
  `/admin/accounts`, `G10_DAY1_RUNBOOK.md` step 16).

## The steps

Each step says where it runs, what it checks, and how it is undone. Stop at the first failure and go to its undo.
Every real-host step is **NOT RUN**.

### Step 1. A0: build and verify the release (dev PC, Claude in a clean release worktree, D91). NOT RUN

```bash
git fetch origin
git worktree add --detach .worktrees/release-<SHA7> <SHA>
cd .worktrees/release-<SHA7>
npm ci
npm run release -- --with-test-fixtures        # the G10 is a test box; a dealership release leaves the flag out
node --import tsx ops/release/cli.ts verify-release .tmp/release/meta-lister-platform-0.1.0-<SHA7>.RELEASE.json
```

- **Checks:** the release line has no `dirty` note; `verify-release` prints `PASS` for both sha256s and
  `PASS  the cloud bundle is commit <SHA>`, then `release verified`. `RELEASE.json` lists the version, the sha, the
  migration ids (`0001_init` … `0020_ghl`), `protocol_version` 1 and `envelope_version` 1, and the sha256 of
  `meta-lister-platform-0.1.0-<SHA7>.tar.gz` (worker) and `meta-lister-cloud-0.1.0-<SHA7>.tar.gz` (cloud).
- **Copy:** the cloud bundle and its `.sha256` to cloudhost (`scp … opsuser@cloudhost:~/`). The worker tarball and its
  `.sha256` to the VM (`scp -J opsuser@cloudhost,metalister@192.168.50.192 … metalister@192.168.122.10:~/`).
  `preflight-host.sh` (from the worker tarball: `tar -xzf <worker>.tar.gz -C <scratch> ./ops/release/preflight-host.sh`; the bundle's members are named with a leading `./`, so `ops/release/…` without it fails with "Not found in archive")
  to the G10 host (`scp -J opsuser@cloudhost … metalister@192.168.50.192:~/`). Then on each machine
  `sha256sum -c <file>.sha256` must print `OK`.
- **Undo:** nothing to undo; delete `.tmp/release/` and the worktree. A `dirty` or not-verified release is never copied.

### Step 2. Preflights on all three machines (read-only). NOT RUN

Each prints one `PASS`/`WARN`/`FAIL` row per check and a summary line, exits 1 on any `FAIL` and 2 on a usage error.
They never start, stop, build, snapshot, copy or remove anything (proved with stubs in `test/ops.preflight.test.ts`).

**2a. cloudhost.** Unpack only the source folder of the bundle next to the pilot, then run its preflight. `make-release.ts` packs the bundle with `tar -C <stage> .`, so every member is named `./src-<SHA7>/…`; name the folder with the `./` (`tar -tzf` shows the names; GNU tar 1.35 fails with "Not found in archive" for `src-<SHA7>` alone):

```bash
tar -xzf ~/meta-lister-cloud-0.1.0-<SHA7>.tar.gz -C ~/meta-lister-pilot ./src-<SHA7>
bash ~/meta-lister-pilot/src-<SHA7>/ops/release/preflight-cloudhost.sh --release <SHA7>
```

- **Checks:** docker answers; `meta-lister-cloud` and `meta-lister-testmarket` running (id, start time, image);
  `lan-ip`, `secrets.env`, `data/tls/ca.crt` present; free disk at least twice `data/` plus 2 GB; the latest backup in
  `$P/backups/` at most 7 h old and matching its `SHA256SUMS`; the last line of **`$P/backup.log`** ends `ok` (Cycle 1
  runbook fix: the log is `$P/backup.log`, not `backups/backup.log`); `backup.sh` in the crontab and no
  `crontab.before-*` left by an interrupted upgrade; `/healthz` through the pilot CA; the migrations in the last
  `cloud listening` line; `src-<SHA7>` extracted and not already the running image.
- **Record:** the cloud's container id and start time and testmarket's container id and start time (testmarket must
  be the same container at the end).
- **Undo:** none needed (read-only). The unpacked `src-<SHA7>/` is what step 3 runs from.

**2b. The G10 host.**

```bash
sudo bash ~/preflight-host.sh --snapshot pre-release-<SHA7>
```

- **Checks:** `meta-lister-vm` running; its snapshots (`day1-working` expected); the name `pre-release-<SHA7>` is free;
  host memory; free space under `/var/lib/libvirt/images`; whether the host wants a reboot (WARN only: that is approval
  C, never part of this release).
- **Undo:** none needed (read-only).

**2c. The VM.**

```bash
mkdir -p ~/release-<SHA7> && tar -xzf ~/meta-lister-platform-0.1.0-<SHA7>.tar.gz -C ~/release-<SHA7>
sudo bash ~/release-<SHA7>/ops/release/preflight-vm.sh --target meta-lister-platform-0.1.0-<SHA7>
```

- **Checks:** `current` and `previous` releases (the target must not be `current`: reinstalling the running release
  removes it before `npm ci`, finding P2-3); the worker active, its MainPID and NRestarts; the lock root
  `/var/lib/meta-lister-profile-locks` `0:0 755`, an anchor `0:0 644` for every profile, the anchor socket active;
  free disk and memory; the pilot-CA drop-in and its CA file; and the worker's own `preflight` (only on a release that
  has it).
- **The profile lock check (replaces Cycle 1 runbook item 7).** For every open profile (a Chromium with
  `--user-data-dir=/var/lib/meta-lister-worker/profiles/<id>`, or a lock holder for it):
  - exactly one `node` child of the worker MainPID holds it, with **fd 3 = its anchor** (`sha256(profile path).lock`
    under the lock root) and **fd 4 = the profile folder**;
  - that child's `/proc/<pid>/fdinfo/3` and `fdinfo/4` each show a `FLOCK … WRITE` lock;
  - `/proc/locks` has **exactly one** `FLOCK  ADVISORY  WRITE` line for the anchor inode and exactly one for the folder
    inode (waiter lines with `->` are not counted). The pid in those lines is the `flock(1)` that took the lock and has
    exited, so it is expected not to exist. The old item 7 (`pgrep -af flock | grep -c …`, "one lock helper per open
    profile") counts the wrong thing and is dropped.
  - No profile open is a WARN; run the check again right after an inbox check, while the browser is open.
- **Undo:** none needed (read-only).

**Go/no-go:** all three exit 0. Every WARN is read and written into the evidence with a reason.

### Step 3. Cloud upgrade on cloudhost. NOT RUN

Before it, confirm the cloud is idle on the dashboard (`/admin/jobs`: no job `CLAIMED` or `SENDING`; `/admin/accounts`:
no sign-in open). On the 6f6b6ea cloud this is dashboard-only; `admin.sh diagnose` does not exist there.

```bash
cd ~/meta-lister-pilot/src-<SHA7>/ops/pilot-linux
bash upgrade-cloud.sh <SHA>          # add --i-checked-idle only if it says the admin API cannot answer
```

- **Where:** cloudhost. It replaces only `meta-lister-cloud`; `meta-lister-testmarket` is looked at, never touched
  (the TEST sellers stay signed in). **`deploy.sh` is never run** (it recreates testmarket and signs the TEST sellers
  out).
- **Checks:** exit 0; the image is `meta-lister-pilot:<SHA7>`; the `cloud listening` line lists the newly applied
  migrations; `/healthz` answers; testmarket is the same container id and start time as in step 2a; the backup cron is
  back (`crontab -l`); `upgrade-history.log` has the record `pre-upgrade-<time>-6f6b6ea-to-<SHA7>`. Then run 2a again:
  every row PASS, and `release` now FAILs with "the cloud already runs meta-lister-pilot:<SHA7>", which is expected.
- **Undo:** `bash ~/meta-lister-pilot/src-<SHA7>/ops/pilot-linux/rollback-cloud.sh` (type `ROLLBACK`). It puts the
  old image back on the pre-upgrade backup and keeps the data the new code wrote in `data.failed-<time>/`. Jobs,
  messages and sign-ins after the backup are only there: reconcile every job the dashboard shows as `UNKNOWN`
  (`admin.sh reconcile --id <job_id>`), never resend. A failed upgrade runs this rollback by itself.

### Step 4. Snapshot the VM (G10 host). NOT RUN

Time it for when no sign-in is open and no job is in flight (`/admin/jobs`, or `admin.sh diagnose --dealership <DLR_ID>`
now that the cloud is new).

```bash
sudo virsh shutdown meta-lister-vm
while [ "$(sudo virsh domstate meta-lister-vm)" != "shut off" ]; do sleep 2; done
sudo virsh snapshot-create-as meta-lister-vm pre-release-<SHA7> --description "before release <SHA7>"
sudo virsh start meta-lister-vm
sudo virsh snapshot-list meta-lister-vm          # day1-working and pre-release-<SHA7>
```

- **Where:** the G10 host. The worker is offline for about a minute.
- **Checks:** both snapshots listed; the VM running; 2c on the VM passes again (the worker active, the same profiles).
- **Undo:** the snapshot itself changes nothing in the VM. It may be deleted only with the owner's go-ahead, and not
  for at least 7 days after a successful install (`sudo virsh snapshot-delete meta-lister-vm pre-release-<SHA7>`).

### Step 5. Worker install on the VM. NOT RUN

```bash
readlink /opt/meta-lister-platform/current      # must NOT be meta-lister-platform-0.1.0-<SHA7>
sudo bash ~/release-<SHA7>/ops/vm/install-worker.sh ~/meta-lister-platform-0.1.0-<SHA7>.tar.gz 2>&1 | tee ~/install-<SHA7>.log
```

- **Where:** the VM.
- **Checks:** steps 1/9 to 9/9 with no `FAILED`; an anchor line (`CREATED` or `EXISTS`) for each existing profile;
  `device trust pinned` (or unchanged); `profile lock provisioning: ready` and `preflight: ready`;
  `kept for a rollback: <old release> (/opt/meta-lister-platform/previous)`; `worker restarted on
  meta-lister-platform-0.1.0-<SHA7>`. Then 2c again (without `--target`): every row PASS. Any `FAILED`,
  `ANCHOR_UNSAFE`, trust-pin mismatch or `Rolled back to …` stops the checkpoint.
- **Undo, least invasive first:**
  1. `sudo bash /opt/meta-lister-platform/current/ops/vm/rollback-worker.sh` → `worker running on <previous>`. It never
     touches profiles, the lock root, the anchors or the trust pin.
  2. **Last resort, snapshot revert** (G10 host, `RESCUE.md` "Restore the VM from a snapshot", with
     `pre-release-<SHA7>`), only if step 1 does not bring the worker back. **What it loses:** everything the VM did
     after the snapshot: the sign-ins in the profiles go back to the snapshot moment (a TEST seller may need a fresh
     sign-in), the local attempt journal loses its later attempts, and any anchor or profile created after it is gone.
     Afterwards find every job that is not finished (`/admin/jobs`, or `admin.sh diagnose` on the new cloud) and run
     `admin.sh reconcile --id <job_id>` for each `UNKNOWN` job. Never resend.

### Step 6. Post-checks. NOT RUN

All results are TESTMARKET (TEST sellers on the controlled testmarket app), never LIVE.

**6a. Two inbox checks VERIFIED (cloudhost).**

```bash
bash ~/meta-lister-pilot/admin.sh sync-inbox --account acc_0mw6bgls55a342bd784b2ba84 --wait --timeout-s 300; echo "exit=$?"
bash ~/meta-lister-pilot/admin.sh sync-inbox --account acc_0mw6bgls99423e33b72da2eb6 --wait --timeout-s 300; echo "exit=$?"
```

Pass: both `exit=0`, state `VERIFIED`, attempt 1; neither account goes to `NEEDS_ATTENTION` or `LOGGED_OUT`. Right
after each, run the profile lock check (2c) on the VM while its browser is open: PASS for that profile.

**6b. The `gate1.probe` testmarket user (cloudhost; Cycle 1 runbook fix: the runbook never created it).** Create the
TEST user on testmarket through its control API. The control token stays inside the subshell and goes to curl on
standard input; it is never printed:

```bash
( set -a; . ~/meta-lister-pilot/secrets.env; set +a
  printf 'x-control-token: %s\n' "$TESTMARKET_CONTROL_TOKEN" | curl -sS -H @- -H 'content-type: application/json' \
    -d '{"username":"gate1.probe","password":"<a TEST password>","displayName":"Gate1 Probe (test)"}' \
    "http://$(cat ~/meta-lister-pilot/lan-ip):4100/__control/users"; echo )
```

Pass: `{"userId":…}` (or `USER_EXISTS` if it is already there). Testmarket keeps users in memory: they are gone if
testmarket restarts, which this checkpoint never does. **Undo:** none needed; it is a TEST user on the controlled app.

**6c. A probe sign-in that gets a profile grant (cloudhost dashboard and the VM).**

```bash
bash ~/meta-lister-pilot/admin.sh add-account --device <DEV_ID> --name "Gate1 Probe (test)" \
  --base-url http://<testmarket LAN address>:4100 --handle gate1.probe
```

Then **Start sign-in** for "Gate1 Probe (test)" on `/admin/accounts` (dashboard only; there is no sign-in command) and
sign in as `gate1.probe`. Pass: the viewer shows the testmarket sign-in page and completes; on the VM
`journalctl -u 'meta-lister-profile-anchor@*' -o cat -n 20` shows one `CREATED` for `<probe acc_...>`, its folder is
`meta-lister-worker` 700 and its anchor `0:0 644`; 2c passes with three profiles; `sync-inbox --wait` for the probe
ends `VERIFIED`. **Undo:** `admin.sh disable-account --account <probe acc_...>` (exists on the new cloud only); never
remove a profile folder by hand.

**6d. A worker restart and a VM reboot keep both TEST sign-ins (VM, then the G10 host).**

```bash
sudo systemctl restart meta-lister-worker                 # VM
sudo virsh reboot meta-lister-vm                          # G10 host, after 6a passes again
```

Pass after each: 2c every row PASS (the anchors keep their inode and mode); 6a again, both `VERIFIED` at attempt 1 with
no fresh sign-in; no `OWNERSHIP_LOST`, `PROFILE_LOCKED` or `UNCERTAIN` that stays after one retry.
**Undo:** none for a restart or reboot itself; a failure goes to step 5's undo.

**6e. The health page clean (cloudhost).** Dashboard `/admin/exceptions` lists no open exception for this device;
`bash ~/meta-lister-pilot/demo.sh status` shows the box seen recently, both TEST sellers READY and no job `UNKNOWN`;
2a again with every row PASS except the expected `release` row.

### Step 7. Evidence to keep. NOT RUN

In a new folder `00_COMMAND_CENTER/evidence/<date>-pilot-release-<SHA7>/` (never edit an older evidence folder):

- the approval line above, filled in, and `<name>.RELEASE.json` with the `verify-release` output;
- the three preflight outputs before (step 2) and after (steps 3, 5 and 6), with every WARN explained;
- `upgrade-cloud.sh` output and the `upgrade-history.log` record; the testmarket container id and start time before
  and after;
- `~/install-<SHA7>.log`, `readlink` of `current` and `previous`;
- `virsh snapshot-list` after step 4;
- each `sync-inbox` job id with state and attempt (6a, 6c, 6d), the probe `CREATED` line;
- the error count from `journalctl -u meta-lister-worker --since "<install time>" -o cat | grep -cE '"level":"error"'`
  with every line read;
- a note that the notes contain no cookie, token, key or `identity.json` content.

Label every result TESTMARKET, and say which steps ran and which did not.

## The Facebook pilot account list (task pil-4b). NOT RUN

**Status:** built and tested on the dev PC only. The worker side was tested against the local facebook-fake with two
accounts, and the release tool and the check with STUB files (`test/worker-fb.pilot-accounts.test.ts`,
`test/ops.release.test.ts`). These are SIMULATED and STUB results. Nothing here ran on cloudhost, the G10 or its VM,
and no test contacted facebook.com. Every Facebook selector the worker uses is still UNVERIFIED against live Facebook.
Results are testmarket only until O01/O02 open. A live Facebook action still needs the owner's approval of that exact
operation through the pil-3 gate.

**The worker setting.**

`META_LISTER_PILOT_FACEBOOK_ACCOUNTS=<id>,<id>[,<id>]` names 1 to 3 different Facebook pilot accounts on the worker.
It has the same shape as the cloud's setting from pil-4a (`docs/ops/PILOT_FACEBOOK_GATE.md`). It replaces
`META_LISTER_PILOT_FACEBOOK_ACCOUNT` and does not add to it:

- **Absent or empty (the default):** nothing changes. The single setting works as before.
- **Both settings set:** the worker does not start. The message names both settings and never shows a value.
- **4 or more ids, a repeated or empty id, or a malformed id:** the worker does not start. The message names the
  setting and never shows its value.
- **An account that is not listed:** the adapter refuses its job before any page action (no navigation and no
  extension request). A create ends DEFINITE_FAILURE, and nothing is retried.

The list says which accounts may act. It never changes how an account acts. Each listed account keeps its own
persistent profile (`profiles/<account id>`). In headed mode it also keeps its own display lease, so two accounts
never share a profile, a display or X11 input. The executor, the attempt ledger and the one-executor-per-account rule
are unchanged.

**The release.**

```bash
npm run release -- --headed --extension <built dir> --extension-sha256 <sha> [--extension-build store-ui] \
  --pilot-accounts <id>,<id>[,<id>]
```

`--pilot-accounts` writes `20-pilot-facebook.conf` with `META_LISTER_PILOT_FACEBOOK_ACCOUNTS=<the ids>` and an empty
`META_LISTER_PILOT_FACEBOOK_ACCOUNT=`, so the worker never sees both settings. RELEASE.json's pilot block then has
`account_ids` instead of `account_id`. `verify-release` checks that the block names exactly one of the two, that the
list is valid, and that the drop-in text matches the list and the pinned extension. `--pilot-accounts` needs
`--headed` and `--extension`, and it is refused together with `--pilot-account`. A release without it is unchanged.

**The cloud and worker lists must match (session 98). NOT RUN.**

The cloud reads its list from `~/meta-lister-pilot/cloud.env` on cloudhost. The worker reads its list from the pilot
drop-in on the VM. Neither process can see the other's list, so the operator compares them with
`cli.ts pilot-accounts-check`. That check reads only the two pilot settings, prints only account ids, and never
connects to anything. Exit codes: `0` MATCH, `1` MISMATCH, `2` usage or an unreadable file.

1. **On cloudhost:** copy only the two pilot lines of the running cloud. Never copy the whole `cloud.env` or
   `secrets.env`.

   ```bash
   docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' meta-lister-cloud \
     | grep -E '^META_LISTER_PILOT_FACEBOOK_ACCOUNTS?=' > ~/pilot-cloud.txt
   grep -E '^META_LISTER_PILOT_FACEBOOK_ACCOUNTS?=' ~/meta-lister-pilot/cloud.env > ~/pilot-cloud-next.txt   # what the next start uses
   ```

2. **On the VM:** copy only the two pilot lines of the running worker. The drop-in file shows what the next start
   uses.

   ```bash
   sudo cat /proc/"$(systemctl show -p MainPID --value meta-lister-worker)"/environ | tr '\0' '\n' \
     | grep -E '^META_LISTER_PILOT_FACEBOOK_ACCOUNTS?=' > ~/pilot-worker.txt
   cp /etc/systemd/system/meta-lister-worker.service.d/20-pilot-facebook.conf ~/pilot-worker-next.conf
   ```

3. **On the dev PC**, in the release worktree, with the files copied over:

   ```bash
   node --import tsx ops/release/cli.ts pilot-accounts-check pilot-worker.txt pilot-cloud.txt
   node --import tsx ops/release/cli.ts pilot-accounts-check pilot-worker-next.conf pilot-cloud-next.txt
   node --import tsx ops/release/cli.ts pilot-accounts-check .tmp/release/<name>.RELEASE.json pilot-cloud-next.txt   # before the install
   ```

   **Pass:** every run prints `MATCH: worker and cloud name the same <n> pilot account(s): <ids>` and exits `0`.

   **Fail:** `MISMATCH`, followed by `only the worker names: …`, `only the cloud names: …`, or a line saying that one
   side sets both settings or names no pilot account. Stop on any failure. Don't let a worker act for an account the
   cloud does not list, or the reverse. Fix the side that is wrong and restart that process, then run the check again.

**Rollback:** remove `20-pilot-facebook.conf`, run `systemctl daemon-reload`, then restart `meta-lister-worker`. On the
cloud, unset `META_LISTER_PILOT_FACEBOOK_ACCOUNTS` in `cloud.env` and restart the cloud. Profiles and the attempt
ledger are never touched. Any job left `UNKNOWN` is settled by `admin.sh reconcile`, which reads; it is never resent.
