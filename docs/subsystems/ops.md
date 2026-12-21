# Subsystem: ops

`ops/` and `src/ops/`. Label: `subsystem:ops`.

## Purpose

Build a release on the dev PC, put the cloud on cloudhost (Docker), install the worker on a box VM, prepare a box for
shipping, wire its network, and back up, restore and roll back. Every script that changes a machine is an
owner-approved step (`AGENTS.md`); what is live right now is in `docs/ops/DEPLOYMENT.md`.

## Entry points and key files

| Path | Role |
|---|---|
| `ops/release/cli.ts` | `npm run release`: builds the worker tarball and the cloud bundle into `.tmp/release/`; also `verify-release` and `pilot-accounts-check` |
| `ops/release/make-release.ts` | Refuses a dirty tree (unless `--allow-dirty`), fresh `tsc` build, import gate (`dist-check.ts`), CRLF check, tarball, `RELEASE.json`, `.sha256` |
| `ops/release/release-blocks.ts` | The pinned extension builds and their checks (see `docs/subsystems/extension.md`) |
| `ops/release/preflight-cloudhost.sh`, `preflight-host.sh`, `preflight-vm.sh` | Read-only PASS/WARN/FAIL checks before an install |
| `ops/pilot-linux/deploy.sh` | First cloud install on cloudhost only; refuses an existing install. Never re-run it |
| `ops/pilot-linux/upgrade-cloud.sh` | Idle check, verified backup, new image next to the old, started held (no port; PGlite `--network none`, #531); automatic rollback only for a failure while held; after the `reopened` record none (owner rule 2026-12-14) |
| `ops/pilot-linux/rollback-cloud.sh`, `restore.sh`, `apply-cloud-settings.sh`, `compact-cloud-db.sh` | Rollback, restore (drill by default), settings-only restart, PGlite compaction |
| `ops/pilot-linux/pg-cutover.sh` | The PostgreSQL cutover (B3, #518; runbook `docs/ops/POSTGRES_CUTOVER.md`): `install` (step 1), `cutover` (step 2, a to j, timed; the cloud is first held on the `--internal` `ml-hold-net`, which reaches only PostgreSQL, then reopened on `ml-net` after the `production-reopened` marker), `rollback` (to PGlite, refused past the marker, a later cutover or the point of no return); both hold `backup.lock` (`flock -n`); `--dry-run` uses only the `ml-rehearsal-*` names and skips step i. Not run on cloudhost yet; test `test/ops.pg-cutover.test.ts` (stubs in `test/fixtures/ops-cutover/`) |
| `ops/pilot-linux/admin.sh`, `ops/tools/meta-lister-admin.mjs` | Operator CLI for the admin API, run from the cloud image |
| `ops/vm/install-worker.sh` | Installs a worker tarball on the box VM (Node, Playwright Chromium, units, profile-lock root); rolls back on failure |
| `ops/vm/rollback-worker.sh`, `pair-worker.sh`, `setup-inventory-agent.sh` | Worker rollback, one-time pairing code, inventory agent unit |
| `ops/vm/*.service`, `ops/vm/*.socket`, `ops/vm/meta-lister-worker.service.d/` | systemd units and drop-ins (headed mode, pilot Facebook list) |
| `ops/host/setup-host.sh`, `create-vm.sh`, `prepare-box.sh`, `privacy-sanitize.sh` | G10 host: KVM/libvirt, the Ubuntu 24.04 VM, the box-prep sequence, the shipping privacy gate |
| `ops/net/` | Tailscale enrollment, tailnet-only serve, the public dashboard Funnel (D45), `check-exposure.sh` |
| `src/ops/profile-anchor.ts` | Root-owned socket service that creates and anchors per-account profile locks on the box |

Runbooks: release `docs/ops/PILOT_RELEASE.md`; cloud on cloudhost `docs/ops/PILOT_CLOUD.md` (the "Option 1b"
sections); box prep `docs/ops/BOX_PREP.md`; repairs `docs/ops/RESCUE.md`; profile locks `docs/ops/PROFILE_LOCKS.md`.

## Tests

```bash
npm run test:ops                      # test/build.smoke* and test/ops.*
npx vitest run test/ops.cloud-upgrade # one script
```

Most ops tests run the real shell scripts against stub `docker`, `curl`, `crontab`, `systemctl` and `virsh` on `PATH`.
On Windows they need Git Bash (`META_LISTER_BASH` overrides the path). `test/ops.profile-anchor.test.ts` has a
privileged block (Linux, sudo); `test/vm.rehearsal.test.ts` runs only with `META_LISTER_VM_REHEARSAL=1` on a GitHub
Linux runner (`.github/workflows/vm-rehearsal.yml`).

## Invariants and safety rules

- A failed check exits 2 and changes nothing. Destructive steps need `--yes-replace-data` or a typed word (ROLLBACK,
  RESTORE, COMPACT); the public dashboard needs `--owner-approved`.
- A verified backup (SHA256SUMS) comes before every upgrade or compaction; the backup cron is paused during the change
  and restored on every exit.
- Failed data is moved aside (`data.failed-*`, `data-replaced-*`), never deleted.
- Secrets never go on a command line or into a log; containers get them by variable name from files on the host.
- No CDP port: the headed self-check fails if a remote-debugging flag is present. Tailscale Funnel is only ever on
  port 10000, never on the cloud's 8443 or cloudhost's 443 (`ops/net/net-lib.sh`).
- The inventory agent's unit denies the dealership LAN (RFC 1918 ranges).
- Agents do not run `npm run release`, `deploy.sh`, `seed.sh` or a Netlify deploy: `.claude/hooks/guard.mjs` refuses
  them. Release builds are owner-run.

## Related decisions

D20 (cloud on cloudhost), D21 (backups on cloudhost), D23 (no disk encryption on the pilot box), D35 (Store build in
the release), D39 and D45 (Tailscale, public dashboard), D44/D60/D70 (worker unit defaults), D47 (posting list from the
cloud), D52 (assistant fields in the admin CLI).

## Known gotchas

- Three Node versions: `engines` `>=22.13 <23`; CI and the cloud image 22.17.1; `install-worker.sh` installs 22.23.4.
- The cloud image is built on cloudhost from the source (no registry); the Dockerfile text lives in both `deploy.sh`
  and `cloud-lib.sh`, and `make-release.ts` refuses a build if they differ.
- The pilot cloud runs PGlite, which has no autovacuum; `compact-cloud-db.sh` exists because the jobs table grew to
  892 MB for 59 rows (2026-12-03).
- `backup.sh` (`ops/cloudhost/host-scripts/`) stops the cloud for about a minute every 6 hours on PGlite, for the copy
  of `data/`; the backups go to the second disk (#451). On PostgreSQL (#516, cutover B1, not yet installed) it never
  stops the cloud: it copies `data/` without `pglite*`, then runs `pg-backup.sh`. It finds which database from
  `cloud_postgres_settings`, so `cloud-db.sh` and `pg-backup.sh` must be installed beside it; without `cloud-db.sh` it
  refuses (exit 2). Its `data/` copy on PostgreSQL never logs the `backup backups/<time> ok` line, which `restore.sh`
  and `scan.sh` take for a PGlite backup. Test: `test/ops.backup-drive.test.ts`.
- Cloud logs (#453): until the next `upgrade-cloud.sh` run the cloud logs with docker's `json-file` driver, which every
  `docker rm` (upgrade, rollback, settings change) deletes. That upgrade's `ensure_log_and_status_args` (`cloud-lib.sh`)
  records once in `cloud-run.args`: `--log-driver=journald --log-opt=tag=meta-lister-cloud`, the read-only
  `status/:/status` mount and `CLOUD_BACKUP_STATUS_FILE=/status/backup.json`. An operator's own `--log-driver` or
  `--log-opt` is kept; a docker without journald keeps its driver (warned). Read the log with
  `journalctl -t meta-lister-cloud`; retention is the host journal's size cap (measured 2026-12-12: defaults, 4 GiB, two
  months kept, the cloud about 97 KB a day). Details: `docs/ops/PILOT_CLOUD.md`, "Cloud logs". Test:
  `test/ops.cloud-upgrade.test.ts` (`#453`).
- Upgrades on PostgreSQL (#517, cutover B2): the upgrade and rollback scripts read the database from `DATABASE_URL` in
  `cloud.env` only (`cloud_pg_load` in `cloud-db.sh`) and refuse it anywhere else. A new commit that lists a migration
  id in `src/cloud/db/migrate.ts` that `schema_migrations` lacks gets a `pg_dump` with the cloud stopped
  (`backups/pre-upgrade-*-pg/`), then starts HELD (no port, the `--internal` network `meta-lister-upgrade-hold`) until its
  checks pass; `upgrade <id> reopened <time>` is recorded before the ports open, and from then on there is no automatic
  rollback and `rollback-cloud.sh` refuses a restore (owner rule 2026-12-14). A restore goes into a temporary database
  renamed to the canonical name (the old one kept as `<database>_failed_<time>`), so `cloud.env` and `pg-backup.sh`
  keep naming the live database. Without a new migration the rollback reuses the database (and that upgrade starts with its ports at once, not held).
  On PGlite (#531) the new image also starts held, on `--network none` (PGlite is in `data/`: no network needed, nothing to
  create or remove); the reopened record, the end of the automatic rollback and `rollback-cloud.sh`'s refusals (reopened,
  `result=ok`, already restored, a later upgrade) are the same; details in `docs/ops/PILOT_CLOUD.md`, "Upgrading the cloud
  on cloudhost". Details:
  `docs/ops/POSTGRES_BACKUPS.md`, "Rolling back with PostgreSQL". STUB tests: `test/ops.cloud-upgrade.test.ts`,
  `test/ops.rollback-postgres.test.ts`.
- The pilot drop-in `20-pilot-facebook.conf.from-cloud` has placeholders that block `install-worker.sh` until they are
  filled from `RELEASE.json`.
- Several runbooks still say "STUB-tested" or "NOT RUN"; `docs/ops/DEPLOYMENT.md` records what actually ran.
- `meta-lister-admin.mjs` still prints "testmarket only, O01/O02 not passed", which is stale since D47.
