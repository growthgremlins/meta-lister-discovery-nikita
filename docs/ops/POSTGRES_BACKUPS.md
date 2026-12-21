# PostgreSQL backups, the restore drill, and rolling back with PostgreSQL

Issue #465 (part of #452). **Status: built and tested with stub tools on the dev PC only** (`test/ops.pg-backup.test.ts`,
`test/ops.rollback-postgres.test.ts`; every result there is STUB). Nothing here has run against the live cloud. The
pilot cloud on cloudhost runs on PGlite today; these tools are for the cloud after a cutover to PostgreSQL (#452), and
for rehearsals before it. Running any of them on cloudhost, and the cutover itself, need a founder's approval.

The timings below come from the isolated rehearsal on cloudhost on 2026-12-12 (a copy of the 00:00 backup in
`ml-rehearsal-pg`, PostgreSQL 18.6, `--internal` network `ml-rehearsal-net`;
[#452 comment](https://github.com/DREIDAS/meta-lister-platform/issues/452#issuecomment-7642875161)): database 4.89 GB
(`vehicle_photos` 3.8 GB), `pg_dump -Fc` with PostgreSQL running 270 s for a 4.45 GB dump, `pg_restore` into a second
database 267 s, 73 tables.

| File | What it is |
|---|---|
| `ops/pilot-linux/pg-backup.sh` | The online backup: `pg_dump -Fc` to the backup disk with the cloud running |
| `ops/pilot-linux/pg-restore-drill.sh` | The restore drill: a backup into a throwaway database on an isolated server, checked, then dropped |
| `ops/pilot-linux/cloud-db.sh` | Helpers for `upgrade-cloud.sh` and `rollback-cloud.sh`: is the cloud configured for PostgreSQL, its database from `cloud.env`, the migrations a new commit brings, pointing `cloud.env` at a restored database, what the cloud exit codes mean |
| `ops/pilot-linux/backup-drive.sh` | The backup disk checks (#455), shared with `backup.sh` |

## Online backup: pg-backup.sh

The cloud keeps running. `pg_dump` reads one consistent snapshot while the cloud writes, so no job, sign-in or message
waits for the backup. It runs `pg_dump` inside the PostgreSQL container (`docker exec`, the server's own version) and
writes to the backup disk only.

Install it beside `backup-drive.sh` as `~/meta-lister-pilot/pg-backup.sh`. It needs the backup disk set up by #455
(`~/meta-lister-pilot/backup-drive` and `backups/` as the link to the disk).

What one run does:

1. **Checks; nothing is written if one fails (exit 2).** No other backup holds `backup.lock` (the lock `backup.sh`
   takes); no `upgrade-cloud.sh`, `rollback-cloud.sh` or `compact-cloud-db.sh` runs (a migration would wait for the
   dump's locks); the backup disk is mounted and `backups/` is its link; the PostgreSQL container runs and answers; the
   disk has room for the database plus `MIN_FREE_GB` (50).
2. `pg_dump -Fc --lock-wait-timeout=60s` into `backups/.incoming-pg-<time>/pg-<time>.dump`; `pg_restore --list` must
   read it back.
3. `INFO` (versions, sizes, times; no secret) and `SHA256SUMS`; `sync`; `SHA256SUMS` is checked; then the folder is
   renamed to `backups/pg-<time>`.
4. Only then the log line `<date> backup backups/pg-<time> ok` and `status/backup.json` (the shape `backup.sh` writes,
   with `"cloud_stopped_seconds":0`). A failure removes the half-written folder and writes `"result":"failed"`.
5. Retention of the `pg-*` folders only (below).

Exit codes: `0` done, `1` failed (the half-written backup was removed), `2` refused (nothing written).

Settings (environment, all optional): `PG_CONTAINER` (`meta-lister-postgres`), `PG_DATABASE` (`metalister`),
`PG_USER` (`metalister`), `PG_PASSWORD_FILE` (`~/meta-lister-pilot/postgres-password`, mode 600 or 400, only when the
container's local socket asks for a password), `MIN_FREE_GB` (50), `PG_LOCK_WAIT_SECONDS` (60), `KEEP_PG_NEWEST` (4),
`KEEP_PG_HOURS` (24), `KEEP_PG_DAYS` (7), `META_LISTER_PILOT_DIR` (a rehearsal gives its own folder, so the live
`status/backup.json` is not touched). The password reaches the container by name only (`docker exec -e PGPASSWORD`):
it is never in an argument, the log, `INFO` or the status.

### Schedule (a suggestion; installing it is a founder's call)

Every 6 hours, half an hour after `backup.sh` (which runs at minute 0), so the two seldom meet; when they do, the later
one refuses at once on `backup.lock` and the next run catches up:

```bash
30 */6 * * * ~/meta-lister-pilot/pg-backup.sh >> ~/meta-lister-pilot/pg-backup.log 2>&1
```

Since #516 (cutover B1) `backup.sh` runs `pg-backup.sh` itself when the cloud is configured for PostgreSQL, right after
its copy of `data/` without `pglite*`. On the live cloud after the cutover the separate line above is therefore not
needed: it would dump the database a second time. It stays useful where `pg-backup.sh` runs alone, as in a rehearsal.

### Retention

A `pg-<time>` folder is kept while it is one of the `KEEP_PG_NEWEST` (4) newest, younger than `KEEP_PG_HOURS` (24 h),
or the newest of its day for `KEEP_PG_DAYS` (7) days. Every 6 hours that is about 11 dumps, about 50 GB at today's
4.45 GB per dump. Other folders in `backups/` (the PGlite backups, `pre-upgrade-*`, anything named by hand) are never
touched. A failed removal is logged and does not undo the new backup.

## The restore drill: pg-restore-drill.sh

A backup counts only once it has been restored. The drill restores one into a **throwaway database on a PostgreSQL
server that is not the live one**, checks it and drops it again. It never stops, starts or changes a container, and it
never writes to the live database or to the source it compares with.

```bash
# On cloudhost. The isolated server is named by DRILL_PG_CONTAINER; the newest backups/pg-<time> by default.
DRILL_PG_CONTAINER=ml-rehearsal-pg bash ~/meta-lister-pilot/pg-restore-drill.sh
# A named backup, and row counts compared with a source that has not changed since the dump:
DRILL_PG_CONTAINER=ml-rehearsal-pg DRILL_SOURCE_DATABASE=metalister \
  bash ~/meta-lister-pilot/pg-restore-drill.sh pg-20261212-063001
```

The argument may be `pg-<time>`, `backups/pg-<time>` or the `.dump` file itself.

What it does:

1. **Checks; nothing is created if one fails (exit 2).** `DRILL_PG_CONTAINER` is set and names a running container
   that is not the live PostgreSQL container (`PG_CONTAINER`, by name or by container id), not the cloud's own
   container (`CLOUD_CONTAINER`, default `meta-lister-cloud`, by name or id), runs a `postgres` image, and is not the server the
   cloud's `DATABASE_URL` names in `cloud.env` (only its host part is read; the address is never printed). The
   throwaway database has a plain name (`drill_<time>` by default) that is not the live database (`PG_DATABASE`), not
   the source, and not `postgres` or a template. The backup exists. A network that is not `--internal`, or a published
   port, is a warning: the restored copy holds the dealership's data.
2. `pg_restore --list` must read the dump, then the folder must match its `SHA256SUMS` (exit 1 if not; nothing
   created).
3. `CREATE DATABASE <throwaway> TEMPLATE template0`. If that fails (the name exists, no permission) it refuses
   (exit 2): a database it did not make is never used and never dropped. Then `pg_restore --exit-on-error --no-owner
   --no-privileges` into it, streamed from the backup disk.
4. The row count of every table in the restored database, printed. Every table the dump holds data for must be there.
   With `DRILL_SOURCE_DATABASE` the counts are compared table by table with that source, read only in read-only
   transactions (`PGOPTIONS=-c default_transaction_read_only=on`, handed to `docker exec` by name). Any difference is
   printed and fails the drill.
5. The timings (`list`, `checksums`, `restore`, `counts`, `total`), then the throwaway database is dropped
   (`WITH (FORCE)`). It is also dropped after a failure or an interruption (a trap). If the drop itself fails, the drill
   fails and prints the command to drop it by hand.

Exit codes: `0` restored and checked, `1` the drill failed (the dump does not read, does not match `SHA256SUMS`, does
not restore, a table is missing, the counts differ from the source, or the throwaway database could not be dropped),
`2` refused (nothing created or restored).

Settings (environment): `DRILL_PG_CONTAINER` (required), `DRILL_PG_USER` (`postgres`: a role that may create
databases, over the container's local socket; the rehearsal server's superuser), `DRILL_DATABASE` (`drill_<time>`),
`DRILL_SOURCE_DATABASE` (no default: no comparison), `DRILL_SOURCE_CONTAINER` (`DRILL_PG_CONTAINER`),
`DRILL_SOURCE_USER` (`DRILL_PG_USER`), `PG_CONTAINER` and `PG_DATABASE` (the live ones, for the refusals),
`META_LISTER_PILOT_DIR` (`~/meta-lister-pilot`).

**The source.** The counts only mean something against a database that has not changed since the dump: a copy made
from the same data (as in a rehearsal), or the live database while the cloud is stopped. Against the running cloud they
differ as soon as it writes, and counting every table of the live database is a full read of it (4.9 GB) during
business hours. Without a source the drill still proves the dump reads, matches its manifest, restores without an error
and holds every table it should.

**An isolated server for the drill.** Use the rehearsal's pattern: its own `--internal` network, no published port,
memory and CPU caps, data on the HDD. For example (the image pinned as in the rehearsal):

```bash
docker network create --internal ml-rehearsal-net
docker run -d --name ml-rehearsal-pg --network ml-rehearsal-net --memory 2g --cpus 2 \
  -e POSTGRES_PASSWORD_FILE=/run/secrets/pg -v /srv/data/meta-lister/rehearsal/pg:/var/lib/postgresql \
  -v /srv/data/meta-lister/rehearsal/pg-password:/run/secrets/pg:ro \
  postgres:18.6-trixie -c max_wal_size=4GB
```

`max_wal_size=4GB`: with the default 1 GB the bulk load of the restore logs checkpoint warnings (seen in the rehearsal).
They are harmless but slow the restore.

What a drill prints (STUB run on the dev PC with the stub `docker`; on cloudhost the table lines are the 73 real
tables and the times are minutes):

```text
2026-12-11T20:22:17-08:00 drill: backups/pg-20261212-060001 (database metalister, made 2026-12-12T06:00:01Z) into the throwaway database drill_20261211_202216 on ml-rehearsal-pg
2026-12-11T20:22:17-08:00 pg_restore --list: 3 tables with data (0 s)
2026-12-11T20:22:17-08:00 SHA256SUMS checked: 2 files (0 s)
2026-12-11T20:22:17-08:00 created drill_20261211_202216 in ml-rehearsal-pg
2026-12-11T20:22:18-08:00 restored backups/pg-20261212-060001 into drill_20261211_202216 (0 s)
  public.accounts 2
  public.schema_migrations 5
  public.vehicle_photos 4
2026-12-11T20:22:18-08:00 every table the dump holds data for is there: 3 tables, 11 rows (0 s)
2026-12-11T20:22:18-08:00 row counts match the source metalister_rehearsal in ml-rehearsal-pg: 3 tables
2026-12-11T20:22:19-08:00 timings: list 0 s, checksums 0 s, restore 0 s, counts 0 s, total 3 s
2026-12-11T20:22:19-08:00 dropped the throwaway database drill_20261211_202216
2026-12-11T20:22:19-08:00 drill backups/pg-20261212-060001 ok: it restores, 3 tables, 11 rows
```

Not built: the copy tool's `--verify-only` run against the restored database (the rehearsal did it by hand: 73/73
identical, 156 s). The per-table counts are the drill's own check.

## Rolling back with PostgreSQL

`upgrade-cloud.sh` and `rollback-cloud.sh` handle a cloud on PostgreSQL by themselves (#517, cutover B2). On PGlite the
rollback is the old image on the pre-upgrade copy of `data/`, under the same boundary since #531 (owner rule 2026-12-14):
the new image starts held on `--network none`, a failure while held restores by itself, and after the reopened record
nothing is restored (`docs/ops/PILOT_CLOUD.md`, "Upgrading the cloud on cloudhost"). The check is `cloud_postgres_settings` in
`cloud-db.sh`: the cloud is on PostgreSQL when `DATABASE_URL` has a value in `~/meta-lister-pilot/cloud.env`, in
`cloud-run.args` (`-e`, `--env`, `--env=`, `-e DATABASE_URL` set in the shell, another `--env-file`) or in the
environment of the `meta-lister-cloud` container.

### What the upgrade does on PostgreSQL

Before anything changes, as the cloud's role (the password from `DATABASE_URL` in `cloud.env`, handed to the database
container by name, never in an argument or a log), it compares two lists:

- the migration ids the new commit's `src/cloud/db/migrate.ts` lists (its `MIGRATIONS` array: the list
  `test/cloud.upgrade-compat.test.ts` upgrades a database with), and
- the ids in the database's `schema_migrations`.

**The new code brings no migration the database lacks:** no dump. The stop is as short as on PGlite (the copy of
`data/`). A rollback runs the old image on the same database.

**It brings one or more:** after the copy of `data/`, still with the cloud stopped, `pg_dump -Fc` of the database into
`backups/pre-upgrade-<time>-<old>-to-<new>-pg/<database>.dump` (about 270 s for 4.45 GB). `pg_restore --list` must read
it back, and it gets its own `SHA256SUMS`, checked. **A failed dump stops the upgrade before the switch**: the old
container starts again on the untouched database (exit 1), nothing is recorded as started.

The record in `upgrade-history.log` adds `database=<name>`, `dump=<path>` or `dump=none`, and `new_migrations=<ids>` or
`new_migrations=none`. The disk check adds the database's size when a dump is needed. When a dump is needed, the
PostgreSQL volume must also have room for its restore, checked before the old cloud stops (refused otherwise, exit 2):
the database's size plus the server's `max_wal_size`, the same check the rollback makes (below). Without it, a failure
while held could not restore, and the held cloud would be left without its database.

**With a dump, the new image first starts HELD** (owner rule 2026-12-14, "a strict rollback boundary"): no published
port, and only the `--internal` docker network `meta-lister-upgrade-hold`, which `meta-lister-postgres` joins for that
time. The held cloud can migrate its database but reach nothing else (no box, no buyer, no GHL), and nothing reaches it.
Held, it must log "cloud listening" with its migrations, leave no migration of the new `migrate.ts` missing in
`schema_migrations`, and answer `/healthz` inside its container (`docker exec`, its own node over loopback). **A
failure while held restores the dump by itself** (below): the new code has not acted yet.

When the held checks pass, `upgrade <record> reopened <time>` goes to `upgrade-history.log` **before** the cloud is
started again with its ports on its own network (the arguments in `cloud-run.args`). Then PostgreSQL is disconnected from
the hold network and the network is removed; a leftover one from an earlier run is removed before the next held start.
**From the `reopened` record on there is no automatic rollback**: a later failure (the start, `/healthz`, the testmarket
check, writing `cloud-run.args`) leaves the new cloud as it is, records
`result=failed-at-<step> reopened, no automatic rollback (owner rule 2026-12-14)` and exits 1. Fix it forward.

Without a dump (no new migration) the start is as before: no hold network, and a failure rolls back by itself to the old
image on the same database.

### What the rollback does on PostgreSQL

`rollback-cloud.sh` (by hand, or by itself when an upgrade fails before any `reopened` record) reads that record:

- `dump=none`: the old image on the same database. `cloud.env` is not changed. With `--to` an older record, it is
  refused when a later upgrade ran on that database (the old image would start on a database newer code may have
  migrated).
- a dump: **only with a founder's approval, and only for an upgrade that was never reopened.** With the cloud removed, it
  creates a temporary database `<name>_restore_<YYYYMMDD>_<HHMMSS>` as the superuser over the container's local socket,
  with the cutover's settings (owner the cloud's role, `TEMPLATE template0`, UTF8, collation `C`, ctype `C.UTF-8`), and
  restores the dump into it with `pg_restore --exit-on-error --no-owner --no-privileges` as the cloud's role. Then, with
  no other session on `<name>` (`pg_stat_activity`; refused otherwise), the superuser renames `<name>` to
  `<name>_failed_<YYYYMMDD>_<HHMMSS>` (kept, never dropped) and the restored database to `<name>`, both in one
  transaction. **The name stays `metalister`**: `cloud.env` is never rewritten, and `pg-backup.sh` (which backs up
  `metalister`) keeps backing up the live database. The old image starts on it.

On both paths `data/` as the new code left it goes to `data.failed-<time>/`, and the pre-upgrade copy of `data/` comes
back, as on PGlite. The record adds `database=<name>`, and `database_failed=<name>_failed_<time>` once a restore's
renames went through (also when a later step, such as the start of the old image, fails). If the
create, the restore, the session check or the renames fail, `<name>` is as the new code left it, `cloud.env` is
unchanged, the cloud stays removed (old code never runs on a database newer code migrated), the message says which
databases exist, and the restored or half-restored temporary database is kept: look at it, then drop it by hand. Exit 1.

**After `reopened`, a restore is refused** (exit 2, nothing changed), with no option to force it: the new cloud may have
posted, replied or sent messages (also through GHL), and that is recorded only in the database it left. Going back to
the pre-upgrade dump would be stale data and could repeat those actions; it needs a reconciliation of everything since
the reopen and a separate founder approval (owner rule 2026-12-14), and is not done by the script. The `ROLLBACK` prompt
of a restore says the same: actions recorded only in the kept database may be repeated.

**A restore runs once.** It is refused the same way (exit 2, nothing changed, no option to force it) when a rollback of
that record already restored the dump (its line in `upgrade-history.log` says `result=ok` or names `database_failed=`),
and when a later upgrade (`upgrade ... result=started`) ran on the same database. Example: an upgrade fails while held
and restores by itself, and the old cloud serves production for days. A hand-run `rollback-cloud.sh --yes-replace-data`
would default to that record and bring the days-old dump back; it is refused, by default and with `--to`.

PGlite has the same boundary since #531 (owner rule 2026-12-14): `rollback-cloud.sh` refuses a PGlite record that was
reopened, that ended `result=ok` (also records from before #531), that a rollback already restored, or that a later
upgrade followed. The way back is a fix forward, or a restore by hand after a reconciliation and a separate founder
approval.

It **refuses (exit 2, nothing changed)**, naming where `DATABASE_URL` was found but never the address, when:

- `DATABASE_URL` is set anywhere but `cloud.env` (and the container started with it): the upgrade and the rollback read
  the database from `cloud.env` only;
- the address in `cloud.env` is not `postgres://<role>:<password>@<container>:5432/<database>` with a lower-case role and
  database (for example in quotes);
- the cloud container runs with another `DATABASE_URL` than `cloud.env` names now;
- the upgrade was made on PGlite (its record names no database), or on PostgreSQL while the cloud is now on PGlite;
- `cloud.env` names another database than the upgrade ran on;
- the dump does not match its `SHA256SUMS`, or the PostgreSQL container (the host in `DATABASE_URL`) is not running;
- a restore after the upgrade's `reopened` record, after an earlier restore of the same dump, or after a later upgrade
  ran on that database; `--to` an older record with no dump after a later upgrade ran on that database;
- the PostgreSQL volume (measured inside its container: `SHOW data_directory`, then `df` there) has less free space
  than the database's size plus the server's `max_wal_size` (`SHOW max_wal_size`, as the superuser: the WAL a restore
  can write before a checkpoint recycles it; 4 GB with the cutover's settings).

The same refusals stop `upgrade-cloud.sh` before anything changes, together with a `schema_migrations` it cannot read
or a new source without `src/cloud/db/migrate.ts`.

Anything written after the upgrade (jobs, messages, sign-ins) is only in the database the new code left: reconcile every
job the dashboard shows as UNKNOWN afterwards.

### If the old image does not start

Every cloud takes the session advisory lock `(7314002, 0)` in its database (#459); the old image stops at once with exit
4 while another cloud holds it. On the same database, check that no cloud holds it:

```bash
docker exec meta-lister-postgres psql -U metalister -d metalister -c "SELECT l.pid, a.application_name, a.client_addr, a.backend_start FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND l.classid = 7314002 AND l.objid = 0 AND l.objsubid = 2 AND l.granted"
```

No row: free. A row: another cloud still runs (find it with `docker ps`), or a session from a dropped connection is
still open; end that session only once no cloud container runs. The exit codes are in the table below.

Going back from PostgreSQL to PGlite after the cutover is the cutover runbook's rollback (`POSTGRES_CUTOVER.md`, #480),
not this one.

## Cloud exit codes

What `rollback-cloud.sh` now adds to its "did not reach cloud listening" error (`cloud_exit_meaning` in `cloud-db.sh`;
the codes are set in `src/cloud/main.ts`, 4 and 5 for PostgreSQL by #459):

| Exit code | Meaning | What to do |
|---|---|---|
| 1 | An error before it was ready; with PostgreSQL also: the database could not be reached for the one-cloud lock | `docker logs meta-lister-cloud`; is PostgreSQL up? |
| 2 | A setting is wrong | The log names it; `docs/ops/CLOUD_SETTINGS.md` |
| 3 | `data/maintenance.lock` exists: a PGlite backup or restore is running | Wait for it |
| 4 | Another cloud runs: it holds the data folder (PGlite, `data/cloud.pid`) or the database's one-cloud lock (PostgreSQL advisory lock 7314002) | Stop the other cloud; with PostgreSQL see "If the old image does not start" above |
| 5 | It lost the database's one-cloud lock while running (PostgreSQL restarted, the connection dropped) and stopped | Docker starts it again and it takes the lock anew; if it keeps happening, check PostgreSQL and the network |
| 137 | Killed (out of memory, or `docker kill`) | Memory on cloudhost, `dmesg` |
| 143 | Stopped (SIGTERM) | Someone or something stopped it |
