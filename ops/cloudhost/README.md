# cloudhost host scripts and backups (inventory, 2026-12-04)

cloudhost (user `opsuser`) runs the pilot cloud from `~/meta-lister-pilot` (`docs/ops/PILOT_CLOUD.md`, "Option 1b"). Over
the pilot, 68 meta-lister helper scripts were written straight onto the host and never committed (plus 8 of another
project in the same home folder). This folder records them,
read-only, as of 2026-12-05 ~03:20Z (host clock is UTC).

- `host-scripts/` holds copies of the 14 reusable ones. Each copy starts with a line naming its host path. None of them
  is installed by anything. **Running one against the live cloud is a production action** (see "Needs the owner's OK").
- Every script was pulled to a local quarantine, scanned for secrets (key prefixes, JWTs, bearer literals, keyword
  assignments, long hex and high-entropy strings, URLs with credentials) and read only after redaction. No literal secret
  was found in any pulled file. `~/inv-token.sh` was not pulled or read (it holds a token).
- What changed in the copies: the header line; `pause-dlr.mjs`, `resume-dlr.mjs` and `ghl-pause.mjs` take the
  dealership id, link id and reason as arguments (the host copies had Pilot Dealer's ids and one day's reason written in);
  `raise-ramp.mjs` takes the owner-approval text as an argument (the host copy quoted a 2026-12-03 approval);
  `inv-api.sh` and `inv-dash.sh` read the token from `ADMIN_TOKEN` instead of sourcing `~/inv-token.sh`. Nothing else.

## How the scripts run

- `api.sh METHOD PATH [json]`: one admin API call. `dash.sh <script.mjs> [args]`: runs a `.mjs` file. Both start a
  one-off container of the running cloud image (`docker inspect -f '{{.Config.Image}}' meta-lister-cloud`), log in as the
  platform admin with `ops/tools/meta-lister-admin.mjs login` using `PILOT_ADMIN_EMAIL` / `PILOT_ADMIN_PASSWORD` from
  `~/meta-lister-pilot/secrets.env`, and pass the session token as `T` and the cloud address as `META_LISTER_CLOUD_URL`.
  The password and token stay inside the container.
- Every `.mjs` below runs through `dash.sh` (copy it next to `dash.sh` on the host first). It sends `T` as
  `authorization: Bearer` (the `/v1/admin/...` JSON API) or as the `ml_staff` cookie (dashboard pages and forms).
- `inv-api.sh` / `inv-dash.sh` call the cloud with curl from `~/meta-lister-pilot` (relative `lan-ip`,
  `data/tls/ca.crt`), using a token you supply in `ADMIN_TOKEN`.

## Copied to `host-scripts/` (reusable)

| File | Host path, size, modified | Purpose | Calls | Writes production |
|---|---|---|---|---|
| `api.sh` | `~/meta-lister-pilot/`, 1216 B, 2026-12-04 00:04Z | One admin API call as the platform admin | docker inspect/run, admin login, any `/v1/admin` path | Depends on METHOD |
| `dash.sh` | `~/meta-lister-pilot/`, 768 B, 2026-12-04 00:05Z | Run a `.mjs` in the cloud image with `T` | docker inspect/run, admin login | Depends on the script |
| `backup.sh` | `~/meta-lister-pilot/`, replaced 2026-12-05 20:44Z (#314; the old one is `backup.sh.bak-20261205-204400`) | The cron backup actually running (see "Backups") | `docker stop/start meta-lister-cloud`, `cp -a data/`, then `prune-backups.sh` | **Yes**: stops the cloud, deletes old backups |
| `prune-backups.sh` | `~/meta-lister-pilot/`, installed 2026-12-05 20:44Z (#314) | The retention, run by `backup.sh` after the cloud is started again; repo: `ops/pilot-linux/prune-backups.sh` | `rm -rf` of folders in `backups/` only | **Yes**: deletes old backups |
| `compact.sh` | `~/meta-lister-pilot/`, 1073 B, 2026-12-03 19:58Z | Cron stopgap: stop the cloud, `VACUUM FULL` every table, start it | flock, du, docker stop/run/start, `vac.mjs` | **Yes**: stops the cloud 1-2 min, rewrites `data/pglite` |
| `vac.mjs` | `~/meta-lister-pilot/`, 1125 B, 2026-12-03 19:58Z | Used by `compact.sh`: `VACUUM (FULL, ANALYZE)` per table, checks row counts | `@electric-sql/pglite` on `/data/pglite` | **Yes** |
| `pause-dlr.mjs` | `~/meta-lister-pilot/`, 530 B, 2026-12-04 19:49Z | Pause one dealership's work | POST `/v1/admin/controls/pause` | **Yes** |
| `resume-dlr.mjs` | `~/meta-lister-pilot/`, 528 B, 2026-12-04 19:48Z | Resume one dealership's work | POST `/v1/admin/controls/resume` | **Yes**: posting and replying start again |
| `ghl-pause.mjs` | `~/meta-lister-pilot/`, 786 B, 2026-12-04 06:42Z | Pause a dealership's GHL link, show availability | POST `/v1/admin/ghl/links/<id>/pause`, GET `/v1/admin/ghl/dealerships/<id>/availability` | **Yes** |
| `set-listing-caps.mjs` | `~/meta-lister-pilot/`, 1618 B, 2026-12-04 00:05Z | Set the two per-account daily caps on a Listing policy through the dashboard form; without a cap it only shows the form | GET/POST `/admin/policies/<dealership>` | **Yes** with a cap |
| `raise-ramp.mjs` | `~/meta-lister-pilot/`, 1120 B, 2026-12-04 00:06Z | Set day-1 `CREATE_LISTING` of an account's pilot ramp and switch unattended on | GET/PATCH `/v1/admin/pilot/policies/<acc>`, POST `.../unattended-on` | **Yes**: turns unattended posting on |
| `job.mjs` | `~/meta-lister-pilot/`, 363 B, 2026-12-04 02:46Z | Show jobs by id | GET `/v1/admin/jobs/<id>` | No |
| `jtext.mjs` | `~/meta-lister-pilot/`, 386 B, 2026-12-04 04:55Z | Show a job's state and its payload `text` | GET `/v1/admin/jobs/<id>` | No |
| `inv-api.sh` | `~/`, 468 B, 2026-12-02 22:03Z | D53 onboarding: one admin API call with a stored token | curl `https://<lan-ip>:8443/v1/admin/...` | Depends on METHOD |
| `inv-dash.sh` | `~/`, 1023 B, 2026-12-02 22:03Z | Dashboard page GET, or form POST with the page's CSRF value | curl `/admin/...` | **Yes** for POST |

## Everything else on the host that is not in the repo (not copied)

Sizes in bytes; times are modification times, UTC. "ro" = read-only. All `.mjs` files run through `dash.sh` (needs `T`,
`META_LISTER_CLOUD_URL`). Nearly all have Pilot Dealer's dealership, account, job or vehicle ids written in.

**`~/meta-lister-pilot`, one-off (2026-12-03/04 investigations and changes):**

| File | Size | Modified | What it did | Writes |
|---|---|---|---|---|
| `send1.mjs` | 973 | 12-04 04:10 | Submits the single draft's Send form on `/admin/replies`: **sends a live reply to a buyer** | **Yes, external message** |
| `auto.mjs` | 1561 | 12-04 04:25 | Pilot policy: replies allowed (200/day, 60/h), unattended on, reply mode AUTO for one account; quotes an owner approval | **Yes** |
| `lift.mjs` | 1376 | 12-04 02:03 | Pilot policy: day-1 creates 10, active hours, unattended on; quotes an owner approval | **Yes** |
| `restore.mjs` | 836 | 12-04 02:15 | Pilot policy back to day-1 creates 1 and the usual hours (not related to `restore.sh`) | **Yes** |
| `ghl-cfg.mjs` | 1249 | 12-04 06:42 | PATCH a GHL link's pipeline, stage, calendar and field ids; POST verify; GET availability | **Yes** |
| `ghl-link.mjs` | 1639 | 12-04 06:42 | Create a sandbox GHL link if missing, then PUT the GHL private integration token read from a file mounted at `/pit` | **Yes, stores a credential** |
| `apply-unattended-20261122.sh` | 3168 | 11-23 00:41 | Appended four settings to `cloud.env` and recreated the cloud on 7e76110 (owner OK 2026-11-22); superseded by `ops/pilot-linux/apply-cloud-settings.sh` | **Yes** |
| `acc.mjs` | 554 | 12-04 04:18 | Accounts list and one pilot policy | ro |
| `after.mjs`, `after2.mjs`, `after3.mjs` | 855, 908, 1152 | 12-04 02:56-03:02 | Listing jobs, their operations and check results, unknown jobs | ro |
| `cfg.mjs` | 702 | 12-04 06:05 | Effective assistant configuration of a dealership | ro |
| `drafts.mjs` | 566 | 12-04 03:57 | Text of the `/admin/replies` page | ro |
| `j3.mjs`, `jf.mjs`, `look.mjs`, `look2.mjs` | 749, 587, 757, 1129 | 12-04 00:21-18:31 | One job's result, latest failed job, vehicle and listing fields | ro |
| `look3.mjs` | 680 | 12-04 02:07 | Price context on two dashboard vehicle pages | ro |
| `last.mjs`, `leads.mjs`, `rep.mjs`, `rep2.mjs` | 382, 967, 435, 805 | 12-04 03:02-03:57 | Leads and reply drafts of one account; probes four reply API paths | ro |
| `lastfail.mjs` | 504 | 12-04 04:28 | `inbox_layout` of the last failed `SYNC_INBOX` job | ro |
| `msgs.mjs` | 444 | 12-04 04:55 | Last six messages of one lead (prints buyer message text) | ro |
| `lp.mjs` | 687 | 12-04 13:18 | Policy form values on `/admin/policies` | ro |
| `pl5.mjs` | 881 | 12-04 13:19 | Pilot assignments and matching rows of `/admin/plans` | ro |
| `plans.mjs`, `plans2.mjs`, `plans3.mjs`, `plans4.mjs` | 681, 759, 695, 534 | 12-04 12:20-13:18 | Counts of held-plan reasons on `/admin/plans?state=HELD` | ro |
| `pol.mjs`, `pol2.mjs`, `q.mjs`, `q2.mjs`, `state.mjs` | 701, 422, 662, 524, 828 | 12-04 02:34-13:13 | Pilot policy, dealership diagnostics, unknown jobs, plans by state | ro |
| `pp.mjs`, `ps.mjs`, `ps2.mjs` | 766, 688, 388 | 12-04 13:13-13:19 | Text of `/admin/pilot`, `/admin/jobs` and an account's posting page | ro |
| `veh.mjs`, `veh2.mjs` | 765, 494 | 12-04 06:44-06:45 | Vehicle background fields and their counts | ro |
| `vphotos.mjs` | 712 | 12-04 06:58 | Downloads two photos of a vehicle page and prints them base64 | ro |

**`~/meta-lister-pilot`, in the repo or generated by it:** `admin.sh` (identical to blob from da49b55, same as now),
`demo.sh` (da49b55, same as now), `scan.sh` (da49b55, same as now), `seed.sh` (5aaf233, same as now), `deploy.sh`
(5aaf233, older than now), `restore.sh` (206d149, older than now), `admin.sh.bak-20261109T065534Z` (5aaf233).
`Dockerfile` is written by `write_dockerfile` in `ops/pilot-linux/cloud-lib.sh` at each upgrade. `backup.sh` is the
backup heredoc of `deploy.sh` at 5aaf233 with `#!/bin/bash` as its first line; it is copied above because no commit
holds it as a file and it is the one cron runs.

**`~/` (home), meta-lister:**

| File | Size | Modified | What it is | Kind |
|---|---|---|---|---|
| `inv-token.sh` | 456, mode 0644 | 12-02 22:03 | Sourced by `inv-api.sh` and `inv-dash.sh` to set `TOK`, a platform-admin token. Not read, not copied | **Secret** |
| `export-tool/export-inbox.mjs` | 7378 | 11-30 22:12 | GM conversation export: opens one account's persistent browser profile on a box VM with the worker's own launcher and runs read-only page steps on Facebook (stops at sign-in, check or restriction pages) | One-off, live Facebook |
| `export-tool/run-export.sh` | 1451 | 11-30 22:12 | `sudo` wrapper on the box VM: stops `meta-lister-worker`, runs the export under `systemd-run` as the worker user, starts the worker | One-off, stops a worker |
| `gate1-tools/enroll-run.sh`, `enroll-start.mjs` | 1013, 2563 | 11-13 20:55-20:56 | Gate 1 (testmarket only): show or start an account sign-in through the dashboard form | One-off, TEST |
| `gate1-tools/probe-signin.sh`, `probe-signin.mjs` | 1189, 6194 | 11-13 21:19 | Gate 1: start a sign-in, open the viewer WebSocket, type a TEST user's password, save frames to `gate1-tools/out/` | One-off, TEST |
| `gate1-tools/viewer-run.sh`, `viewer-frame.mjs` | 1075, 2972 | 11-13 21:12 | Gate 1: watch an open sign-in's viewer and save frames | One-off, TEST, ro |
| `gate1-tools/tm-users.sh` | 665 | 11-13 21:14 | List testmarket usernames through its control API (image pinned to 26f7a4d) | One-off, TEST, ro |
| `scratch-db/sizes.mjs`, `scratch-db/vac.mjs` | 928, 1499 | 12-03 19:33-19:34 | Bloat investigation on a copy of the cloud database in `~/scratch-db/pglite` | One-off, on a copy. **Deleted 2026-12-05 20:44Z** with `~/scratch-db` (#314, owner OK) |

The Gate 1 tools read `PILOT_ADMIN_EMAIL`, `PILOT_ADMIN_PASSWORD`, `PILOT_TESTMARKET_PASSWORD` and
`TESTMARKET_CONTROL_TOKEN` from `secrets.env`. `ghl-link.mjs` needs a GHL private integration token file; its host
location is not recorded in the script.

**`~/` (home), not meta-lister:** scripts and notes of the owner's other, unrelated projects. Out of scope; not
copied (and not described in this discovery copy).

**Not scripts, never copied:** `secrets.env`, `cloud.env` and its 15 `cloud.env.*` copies, `cloud-run.args` (+
`.pre-pub-2`), `~/.inv-token` (0600, 44 bytes, modified 2026-12-05 02:42Z), everything in `data/` and `backups/`,
logs, 38 `src-*` source folders, cloud and worker release tarballs, two `pv-veh_*.json` vehicle previews, and
`~/.claude` / `~/.claude.json` (Claude Code is installed for `opsuser`).

## Cron jobs and timers

`crontab -l` (user `opsuser`), the only meta-lister schedule on the host:

```
0 */6 * * * /home/opsuser/meta-lister-pilot/backup.sh >> /home/opsuser/meta-lister-pilot/backup.log 2>&1
5 */6 * * * /home/opsuser/meta-lister-pilot/compact.sh >> /home/opsuser/meta-lister-pilot/compact.log 2>&1
```

- So the cloud stops twice every 6 hours (00:00, 06:00, 12:00, 18:00 UTC): the backup (about 20 s to 2 min) and,
  5 minutes later, `compact.sh` (`VACUUM FULL` took 58-77 s on 12-04/05). A live remote sign-in ends at each stop.
- Last runs: `2026-12-05T00:00:18+00:00 backup backups/20261205-000001 ok`; `2026-12-05T00:06:26Z compact: exit 0,
  3579 MB -> 3622 MB`. The cloud container's last start is 2026-12-05 00:06:26Z, from `compact.sh`.
- `compact.sh` says to remove its line "once the cloud vacuums itself". The running cloud (a1e29d4) does: it vacuums
  every hour (`src/cloud/db/maintenance.ts`, started in `src/cloud/main.ts`). Removing the line is a production change.
- `systemctl list-timers`: no meta-lister timer. The others are the OS's and the owner's other projects
  (names omitted in this discovery copy). The user
  timers list only `launchpadlib-cache-clean`.

## Backups

### Since 2026-12-12: on the second disk (#451)

- **Where:** `~/meta-lister-pilot/backups` is a symlink to `/srv/data/meta-lister/backups` on `/dev/sdb1` (WD10EZEX,
  931.5 GB HDD, ext4, UUID `00000000-0000-4000-8000-0000000000d1`, in `/etc/fstab` with `nofail`). `data/` and Docker
  stay on the SSD. `/srv/data/meta-lister/BACKUP_DRIVE_UUID` marks the disk; `/srv/data/isos` and `/srv/data/meta`
  belong to other projects: never touch them.
- **The guard:** `~/meta-lister-pilot/backup-drive` holds `/srv/data <UUID>`. `backup-drive.sh` (repo:
  `ops/pilot-linux/backup-drive.sh`) refuses when that mount point is not mounted, is another filesystem, `backups` is
  not the symlink into it, or the target is not writable. `backup.sh`, `upgrade-cloud.sh` and `compact-cloud-db.sh`
  refuse before stopping anything (exit 2). With `nofail` a missing disk leaves `/srv/data` an empty root-owned folder
  on the SSD, so a backup that did not check would fill the SSD.
- **`backup.sh` (repo: `ops/cloudhost/host-scripts/backup.sh`):** the cloud is stopped only for a copy of `data/` to
  `staging/` on the SSD (same short stop as before); with the cloud running again it writes `SHA256SUMS`, copies to
  `backups/.incoming-<ts>` on the HDD, `sync`s, checks every file against the manifest there, renames it to
  `backups/<ts>`, and only then logs `backup backups/<ts> ok`. `status/backup.json` holds the last result (ok, failed or
  refused, with the stop length and the free space). Refuses (cloud untouched) when the SSD has less than `data/` +
  2 GB free or the HDD less than `data/` + 50 GB. A second run while one is going is refused (`flock`).
- **Retention:** `prune-backups.sh` with `KEEP_SIX_HOURLY_HOURS=24 KEEP_MIDNIGHT_DAYS=7 KEEP_OTHER_DAYS=10` (the script
  defaults stay 24/4/7 for other hosts): 6-hourly ones for 24 hours (the 4 newest always), the midnight one of each of
  the 7 days before, and `pre-upgrade-*`/`pre-compact-*` (the rollback points) for 10 days. About 30 folders of ~5 GB.
- **The move:** `move-backups-to-hdd.sh copy|swap|cleanup|status` (repo: `ops/cloudhost/host-scripts/`), log
  `~/meta-lister-pilot/move-backups-to-hdd.log`, ledger `/srv/data/meta-lister/moved-from-ssd.list`. `copy` checks each
  folder on the HDD (pre-upgrade ones against their own `SHA256SUMS`; periodic ones against a manifest made from the
  SSD original); `swap` renames `backups` to `backups.ssd-old` and links the HDD; `cleanup` re-reads every HDD copy
  from the platters (page cache dropped) before deleting `backups.ssd-old`.
- **Disk health (2026-12-12 03:13Z, owner ran `sudo sh ~/smart-check.sh`, smartmontools installed with his OK):** the
  script first checks the drive by serial (`/dev/disk/by-id/ata-WDC_WD10EZEX-08WN4A0_WD-XXXXXXXXXXXX`) and partition
  UUID. SMART overall health PASSED; Reallocated_Sector_Ct 0, Current_Pending_Sector 0, Offline_Uncorrectable 0,
  UDMA_CRC_Error_Count 0, Reallocated_Event_Count 0; error log "No Errors Logged"; short self-test "Completed without
  error"; 12,809 power-on hours, 38 C. Re-run: `ssh -t opsuser@cloudhost "sudo smartctl -H -A -l selftest /dev/disk/by-id/ata-WDC_WD10EZEX-08WN4A0_WD-XXXXXXXXXXXX"`.
  The backups still never leave the host (#307).

### Before 2026-12-12 (history)

Measured 2026-12-05 ~03:16Z with `ls`, `du -sm` and `df -h`:

- **Where:** `~/meta-lister-pilot/backups`, on `/dev/sda2`, the same disk as `data/` and Docker. No copy leaves the
  host.
- **Disk:** 218 GB, 161 GB used (78%), **47 GB free**.
- **Count:** 57 folders, **82,079 MB** in all.
  - 32 periodic, oldest `20261127-060001`, newest `20261205-000001`.
  - 24 `pre-upgrade-*`, oldest `pre-upgrade-20261129-185204-36c7c63-to-9bace62`, newest
    `pre-upgrade-20261204-233415-2a5eb15-to-a1e29d4`.
  - 1 `pre-vacuum-20261203-194322` (5,128 MB, `pglite` only).
- **Size per backup:** 96-98 MB up to 2026-12-02 18:00, then 594 MB, then 2,791-5,451 MB since 2026-12-03 06:00.
  The newest is 3,579 MB. `data/` is 5,207 MB now.
- **Retention (since 2026-12-05 20:44Z, #314, owner OK):** `backup.sh` runs `prune-backups.sh` after each backup.
  Periodic backups are kept for 24 hours, plus the midnight one of each of the 3 days before, and the 4 newest are
  always kept. Every other folder (`pre-upgrade-*`, `pre-vacuum-*`, `pre-compact-*`) keeps the old rule: deleted once
  it is more than 7 whole days old. So a cloud rollback target still expires after about 8 days. The first run removed
  25 periodic backups, deleted `~/scratch-db` and removed 13 cloud images that had no pre-upgrade backup. Free disk went
  from 36 GB (83% used) to 66 GB (69% used); 32 backup folders and 26 cloud images are left. The repo's first-install
  `deploy.sh` still writes its own `backup.sh` (keeps `pre-upgrade-*`, writes a `SHA256SUMS` manifest); cloudhost never
  got it.
- **Manifests:** periodic backups have no `SHA256SUMS`; `pre-upgrade-*` ones (made by `upgrade-cloud.sh`) do.
  `rollback-cloud.sh` refuses a backup without a matching manifest, so only `pre-upgrade-*` backups are rollback points.
- **Secrets inside:** each backup holds `tls/` (with `ca.key`), `lease-signing-key.json`, `ghl-token.key` and
  `model-credentials/`.
- **Forecast (estimate, not measured; written before the 2026-12-05 retention change):** each periodic backup is now
  ~3.6 GB and the ~0.1 GB ones from 11-27 to 12-02 are the ones being deleted, so the folder grows about 14 GB a day,
  plus ~3.6 GB per cloud upgrade. At that rate the 47 GB are gone around 2026-12-08. `upgrade-cloud.sh` (twice `data/` + 2 GB) and `compact-cloud-db.sh` refuse sooner.
  Docker reports 14.5 GB of reclaimable images and 8.7 GB of reclaimable build cache. Freeing any of it is a production
  change.

**Rollback images:** 39 `meta-lister-pilot` images, from `825ae82` (2026-11-07) to `a1e29d4` (2026-12-04). An image is
usable with `rollback-cloud.sh` only while its `pre-upgrade-*` backup exists: today that is the old side of each of the
24 upgrades listed in `backups/`, newest `2a5eb15` (`--to pre-upgrade-20261204-233415-2a5eb15-to-a1e29d4`), oldest
`36c7c63`. `rollback-cloud.sh` has never run on cloudhost (`upgrade-history.log` has no rollback record).

## Needs the owner's OK

Anything that writes to the live cloud, its data or its schedule:

- **Copied here:** `backup.sh`, `compact.sh` + `vac.mjs` (both in cron), `pause-dlr.mjs`, `resume-dlr.mjs`,
  `ghl-pause.mjs`, `raise-ramp.mjs`, `set-listing-caps.mjs` (with a cap), and `api.sh`, `dash.sh`, `inv-api.sh` and
  `inv-dash.sh` with a writing method or script.
- **Only on the host:** `send1.mjs` (sends a buyer reply), `auto.mjs`, `lift.mjs`, `restore.mjs`, `ghl-cfg.mjs`,
  `ghl-link.mjs`, `apply-unattended-20261122.sh`, `export-tool/run-export.sh` (on a box VM), and the Gate 1
  `enroll-start.mjs` / `probe-signin.mjs` (testmarket).
- **Owner decisions this inventory raises:**
  - remove the `compact.sh` cron line;
  - put a backup that keeps `pre-upgrade-*` and writes manifests on the host, plus space and an off-host copy;
  - delete the one-off scripts and `backups/pre-vacuum-20261203-194322` from the host (`~/scratch-db` was deleted
    2026-12-05, #314);
  - retire the stored admin token behind `inv-token.sh`.
