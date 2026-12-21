# PostgreSQL cutover: the copy tool and the runbook

Issue #452 moves the pilot cloud from PGlite (the database inside the cloud's Node process, `CLOUD_DATA_DIR/pglite`)
to PostgreSQL (`DATABASE_URL`). This page has two parts:
- the tool that copies the database and proves the copy (deliverable 1, PR #456);
- [the cutover runbook](#the-cutover-runbook-480) (#480): preconditions, backup, the switch, verification, restore and
  rollback.

The rehearsal results are on #452. Online backups and the restore drill are in `POSTGRES_BACKUPS.md`.

**Status (2026-12-12):** the tool is in `main` (PR #456). Its tests pass with PGlite on both sides and on real
PostgreSQL 18.6 (CI's Postgres job, `npm run test:pg`).

On a copy of production data (the isolated rehearsal on cloudhost, 2026-12-12):
- exit 0, `match`, all 73 tables and 281,410 rows;
- 477 s in all;
- then `pg_dump`, `pg_restore` and a cloud start on the restored database (`migrations_applied: []`, `/healthz` 200).

Production cutover only with the owner's separate approval.

## What the tool does

`src/cloud/db/copy-to-postgres.ts`, with the command line in `src/cloud/db/copy-to-postgres-cli.ts`. In the cloud image
it runs as `node dist/cloud/db/copy-to-postgres-cli.js`.

1. **Checks the source.** Its `schema_migrations` ids must be exactly the migrations this build knows, and its tables
   and columns exactly what those migrations create. Otherwise it refuses and prints the difference. So run the tool
   from the **same image (commit) as the cloud that last wrote the source**.
2. **Checks the target.** It must be empty: no tables, or only the empty tables our migrations create (a cloud that
   started once against it). Any other table, view or sequence, any row, or an unknown migration id: it refuses and
   writes nothing. A different database encoding than the source's (UTF8) is also refused.
3. **Creates the schema with our own migration runner** (`runMigrations`), not from a dump, so the target is exactly
   what the cloud expects on PostgreSQL.
4. **Copies every table**, `schema_migrations` included (so `applied_at` is kept), in **one transaction** on the
   target: it locks the tables, checks again that they are empty, truncates them and copies. A failure part-way rolls
   everything back: the target is left with empty tables and the tool can simply run again.
   - Values travel as text (`col::text` out, `$n::text::<type>` in), with the same output settings on both sessions
     (`TimeZone UTC`, `DateStyle ISO, MDY`, `bytea_output hex`, `extra_float_digits 3`, `IntervalStyle postgres`).
     No JavaScript array, object, Date or byte array is ever re-encoded by a driver.
   - Each table streams by keyset pagination on its primary key (never OFFSET), in batches of at most 1000 rows and
     about 32 MB; a photo larger than that goes alone. `staff_login_failures` has no primary key: it is copied in
     physical (ctid) order, duplicates included.
   - With `session_replication_role = replica` (a superuser, or a role granted it, see below) the foreign-key checks
     are off during the copy. Without it the tool copies parents before children with the checks on and says so in
     the report; a row that points at a later row of its own table (`assistant_config_versions`, `ghl_credentials`)
     can then fail across a batch boundary.
   - Every sequence owned by a column is set to that column's maximum (the schema has none today).
5. **Verifies.** On both sides, after the copy, with the same settings and the same SQL, per table: the row count and
   `md5(string_agg(md5(row::text), '' ORDER BY <primary key>))` (text keys ordered `COLLATE "C"`, so the database
   collation does not matter; the table without a primary key is ordered by row hash). Every table must match.

The source is read in one `REPEATABLE READ, READ ONLY` transaction. The report and the progress lines never carry row
contents: an error keeps its SQLSTATE and the names of the table, column and constraint, with quoted values blanked;
the connection URL's user and password are never printed.

## Before you run it

- **The source is a copy.** Give `--from` the `pglite` folder (the one holding `PG_VERSION`) inside a **copy** of a
  backup's `data/` folder, never the live `data/` of a running cloud, and never the backup itself: PGlite writes to
  the folder it opens (recovery, checkpoint), so the copy may change and the backup must not.
- **Freeze for the real cutover.** The copy reflects the source at the moment it was taken. For the cutover the cloud
  is stopped, the final copy of `data/` is taken, and the tool runs on that (deliverable 5).
- **Disk.** The target holds about as much as the source (about 4.9 GB on 2026-12-11, 4 GB of it photos) plus its WAL
  during the one-transaction copy. Check free space for the source copy and the target first.
- **The target database.** Create it empty, UTF8, and with the same text sort order as PGlite (`C` collation,
  `C.UTF-8` character type), so the cloud's `ORDER BY` on text behaves as today:

  ```sql
  CREATE ROLE metalister LOGIN PASSWORD '<REDACTED:PASSWORD>';
  CREATE DATABASE metalister OWNER metalister TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C.UTF-8';
  -- PostgreSQL 15+: lets the cloud's own role turn the foreign-key checks off during the copy, without superuser.
  GRANT SET ON PARAMETER session_replication_role TO metalister;
  ```

  Run the tool as the role the cloud will use (here `metalister`): the migrations it runs then make that role the
  owner of every table. A different collation does not stop the copy or change the checksums; the report adds a note.
  (The `CREATE DATABASE` and `GRANT` lines are standard PostgreSQL 18 syntax; they have not been run on cloudhost yet.)

## Running it

Inside the cloud image, on a network that reaches the target and nothing else (the rehearsal's internal network).
Pass the URL through an environment variable, so the password stays out of the process list and the shell history:

```sh
# The URL comes from a file or prompt, never typed on the command line.
export COPY_TARGET_URL='postgres://metalister:<REDACTED:PASSWORD>@postgres:5432/metalister'
node dist/cloud/db/copy-to-postgres-cli.js --from /copy/data/pglite --to-env COPY_TARGET_URL > copy-report.json
echo "exit $?"
```

| Option | Meaning |
|---|---|
| `--from <folder>` | the PGlite folder of the source copy (must hold `PG_VERSION`; the tool never creates a database there) |
| `--to <url>` / `--to-env <VAR>` | the target PostgreSQL URL, or the name of the environment variable holding it |
| `--verify-only` | write nothing: compare an existing target with the source (for example right before the cloud starts on it) |
| `--batch-rows <n>`, `--batch-mb <n>` | batch limits (default 1000 rows, 32 MB) |

Progress goes to stderr: one line per copied and per verified table, and every 10 s inside a long table (rows and MB
so far). The JSON report goes to stdout.

## Reading the report

| Exit | `outcome` | Meaning | What to do |
|---|---|---|---|
| 0 | `match` | every table copied and its row count and checksum equal on both sides | the target is a faithful copy |
| 1 | `mismatch` | a table differs (listed in `reasons` and `total.mismatched`) | do not start the cloud on it; keep the report and investigate |
| 1 | `failed` | an error stopped it; during the copy the target transaction rolled back | fix the cause (in `reasons`), then run again on the same target |
| 2 | `refused` | a check failed before anything was written | read `reasons`: a different cloud version, a non-empty target, a wrong argument |

Per table: `rows_source`, `rows_target`, `checksum_source`, `checksum_target`, `match`, `batches`, `copy_bytes`,
`copy_ms`, `verify_ms`. `notes` lists what does not fail the run (the table without a primary key, a different
collation, the foreign-key checks left on). `replication_role` says whether the checks were off (`replica`).

A refused or failed run leaves the target as it was (refused) or with empty tables (failed). A target that already
holds a copy is refused: to copy again, drop and recreate the database.

## Tests

`npx vitest run test/cloud.db-copy-to-postgres.test.ts` (PGlite to PGlite); with `TEST_DATABASE_URL`
(`npm run test:pg`, `docs/ops/CI.md`) the same file runs on real PostgreSQL, including the command line into a fresh
database. It covers jsonb arrays and objects, bytea (empty, one NUL byte, 3 MB), timestamptz with microseconds and
infinity, bigint above 2^53, real and double, NULLs, unicode, `text[]`, a self-reference, duplicate rows without a
primary key, multi-batch tables by rows and by bytes, the refusals, a failure part-way and its retry, and
`--verify-only` finding a changed jsonb value, one changed photo byte and a missing row. The schema has no `numeric`
column; numbers inside jsonb are compared exactly.

## The cutover runbook (#480)

**Status (2026-12-12): a plan, not yet run.** Nothing below has touched production. Each step that changes cloudhost
needs a founder's approval for that step, and the cutover itself needs the owner's separate approval for one named
window. The figures come from the rehearsal on #452. Where a figure was computed rather than measured, the text says
so.

### What this plan decides, and why

| Choice | Why |
|---|---|
| PostgreSQL 18.6 in one container, `meta-lister-postgres`, on cloudhost, using the image digest CI uses (`postgres@sha256:edb0c08d…`, `.github/workflows/full-tests.yml`) | PGlite 0.5.11 bundles 18.6. The rehearsal ran on this image. It adds no new host and no managed service |
| Database files in the Docker volume `meta-lister-pg`, on the SSD; dumps on the backup disk (`backups/pg-*`) | The rehearsal ran on the HDD; the SSD is faster and has 120 GB free. Backups stay on the second disk (#451) |
| A user-defined bridge network, `ml-net`. PostgreSQL publishes no port. The cloud moves from the default `bridge` to `ml-net` and keeps its published ports (8443, and 8480 on loopback) | Only the cloud reaches the database. The boxes still reach only `:8443`, so nothing changes on a box |
| Server settings `max_wal_size=4GB`, `checkpoint_timeout=15min`, `shared_buffers=512MB`; `--memory 2g`; `--restart unless-stopped` | Rehearsal finding 3: "checkpoints are occurring too frequently" 14 times with the default 1 GB. PostgreSQL's peak heap there was 179 MB |
| Two random passwords made on cloudhost, each in a mode-600 file under `~/meta-lister-pilot/`: one for the superuser, and `postgres-password` for the cloud's role `metalister` (the file `pg-backup.sh` already reads). `DATABASE_URL` is written into `cloud.env` from that file | No password in an argument, a log, the history or the repo (AGENTS.md) |
| The cloud's role `metalister` is not a superuser and owns its tables; the database is UTF8 with collation `C` and ctype `C.UTF-8` (the SQL under "Before you run it") | It works as written (rehearsal, rc=0). The text sort order stays as it is on PGlite |
| After the copy, `data/pglite` is renamed `data/pglite.pre-cutover-<time>` and is never opened again | If someone later starts the cloud without `DATABASE_URL`, it comes up empty: visibly broken, with the boxes refused. Otherwise it would start on stale data, whose queued jobs could post a car or send a reply a second time |
| The pre-cutover backup goes to `/srv/data/meta-lister/cutover/pre-cutover-<time>`, outside `backups/` | `prune-backups.sh` removes other folders in `backups/` after 7 days. This one is the rollback's source and is kept until a founder deletes it |

### Preconditions (all done before the window)

1. **The image.** A cloud release from `main` that includes #456 (the copy tool in the image) and #461 (the one-cloud
   lock and the pool limits) runs on PGlite for at least 24 hours. It must show no new health warning, and posting
   and inbox reads must be verified. That release has its own deploy approval. The cutover then runs **that same
   image**, because the tool refuses a source written by other migrations. If #450 or #437 (migrations 0054 and 0053)
   merge first, the same rule applies to the release that carries them.
2. **Full regression on that commit:** typecheck, unit, e2e and build (locally), and the Postgres suite (`npm run
   test:pg`). The Postgres suite runs only in CI: the Full Linux tests, about 80 Actions minutes, run when a founder
   adds `full-ci` or starts the workflow by hand.
3. **Built, reviewed and merged** (below): B1, B2 and B3.
4. **The rehearsal again, with that image, on the newest backup**, using B3's dry run in the isolated
   `ml-rehearsal-pg`:
   - the end-to-end cloud-stop time is measured;
   - the cloud on the copy answers the dashboard pages and the admin API, not only `/healthz`;
   - the result goes on #480;
   - after it passes, a founder deletes `/srv/data/meta-lister/rehearsal` (20 GB of real data).
5. **PostgreSQL installed and empty** (step 1). This installs production infrastructure, so it needs a founder's
   approval. The live cloud is not touched.
6. **The window.** It is Chicago night, starts 10 minutes after an hourly inventory run, and stays clear of the 6-hourly
   backup (00, 06, 12 and 18Z). For example 07:10Z, which is 01:10 Chicago and 23:10 Pacific. At that hour no car
   posts, and buyers' messages wait for approval anyway (REVIEW).
7. **Disk.** SSD: at least 30 GB free (the database's 5 GB, 4 GB of WAL, and the copy of `data/`). Backup disk: at
   least 50 GB free.

### Step 1: install PostgreSQL (before the window)

B3 `install` does these, and prints each check:
1. Create the network `ml-net` and the volume `meta-lister-pg`.
2. Create the two password files.
3. Start `meta-lister-postgres` with the settings above.
4. Create the role and the database with the SQL under "Before you run it".

Checks:
- `SHOW max_wal_size` is `4GB`;
- the database's encoding, collation and ctype are `UTF8`, `C` and `C.UTF-8`;
- `metalister` is not a superuser and holds `SET` on `session_replication_role`;
- the database has no tables;
- `docker port meta-lister-postgres` prints nothing.

**Where B3 does it** (`ops/pilot-linux/pg-cutover.sh install`, function `do_install`):
- It refuses (exit 2, nothing made) when `meta-lister-postgres`, the volume `meta-lister-pg` or either password file
  already exists, or when `ml-net` exists as an `--internal` network.
- Passwords: 24 random bytes in hex each, written with `umask 077`, then `chmod 600`. The superuser's reaches the
  server as `POSTGRES_PASSWORD_FILE`, a read-only mount, so it is not in `docker inspect` either. The role's password
  reaches `psql` on standard input after `SET log_statement = 'none'`, never in an argument.
- It also checks the memory limit (2147483648 bytes) and a TCP login as `metalister` (`PGPASSWORD` handed over by
  name). Each check prints `check ok: ...` or `check FAILED: ...`; a failed check is exit 1 and nothing is removed.
- It never names `meta-lister-cloud`. `install --dry-run` makes `ml-rehearsal-pg` on the `--internal`
  `ml-rehearsal-net` with the volume `ml-rehearsal-pg-data`, and puts its password files in the rehearsal folder.

### Step 2: the cutover (in the window; the cloud is stopped for about 11 minutes, computed)

B3 `cutover`. It refuses, and changes nothing, unless every check in (a) passes.

| # | What | Check | Time (rehearsal) |
|---|---|---|---|
| a | Idle check, as for an upgrade: no job CLAIMED or SENDING, no inventory run RUNNING, no sign-in open. Then a baseline through the admin API: accounts with `reply_mode` and status; devices; listings by status; vehicles; jobs by kind and state; leads by state | Saved on cloudhost under `cutover/<time>/baseline/` | under 1 min |
| b | Pause the backup cron (`pause_backups`, as `upgrade-cloud.sh` does). Save `cloud.env` and `cloud-run.args` as `*.pre-cutover-<time>` | Both copies byte-identical | - |
| c | `docker stop -t 30 meta-lister-cloud`. **The cloud is down from here** | Exit code 0 or 143 | - |
| d | Copy `data/` to `/srv/data/meta-lister/cutover/pre-cutover-<time>`, with `SHA256SUMS`, and check it, the way `backup.sh` does | `sha256sum -c` passes | about 105 s (`backup.sh`'s measured stop) |
| e | A working copy of the backup's `pglite` for the tool (PGlite writes to the folder it opens; the backup must not change) | File count equals the manifest's | about 50 s (computed) |
| f | Run the copy tool from the live image on `ml-net`: `--from <working copy>/pglite --to-env COPY_TARGET_URL` | Exit 0, `outcome: match`, every table matched, the 1 expected note | 477 s on the HDD (copy 272 s, verify 201 s) |
| g | Rename `data/pglite` to `data/pglite.pre-cutover-<time>`. Write `DATABASE_URL` into `cloud.env` (from `postgres-password`, never printed). In `cloud-run.args`, change `--network bridge` to `--network ml-net` | `cloud_postgres_settings` names `cloud.env` | - |
| h | `docker rm`, then start the cloud with the new arguments (`run_cloud`) | Log: `cloud listening`, `db: "pg"`, `migrations_applied: []`. `/healthz` 200. One session holds advisory lock 7314002 | 3 s boot |
| i | Put the backup cron back in its PostgreSQL form (B1) and run one `pg-backup.sh` by hand | `backups/pg-<time> ok`, `cloud_stopped_seconds: 0` | 270 s, cloud running |
| j | Record it: `upgrade-history.log` gets a `cutover` line; `docs/ops/DEPLOYMENT.md` gets the database line and the commit (same day, hygiene rule) | - | - |

Computed stop, c to h: about 105 + 50 + 477 + 10 seconds, or 11 minutes. B3's dry run measures it.

**Where B3 does it** (`ops/pilot-linux/pg-cutover.sh cutover`, functions `cutover_checks` and `do_cutover`). Each
step prints `step <letter> <what>: <n> s`. The records go to `<backup disk>/meta-lister/cutover/<time>/`: `baseline/`,
`copy-report.json`, `copy.log`, `jobs-at-cutover.txt`, `pg-backup.out` and `timings.txt`. On cloudhost that is
`/srv/data/meta-lister/cutover/`, from `backup-drive`.
- **The options.** `--rehearsal-dir` and `--from-backup` work only with `--dry-run`; without it they are refused (exit 2)
  rather than run live. A flag that needs a value (`--rehearsal-dir`, `--from-backup`, `--to`) and has none is refused
  with `<flag> needs a value`.
- **The backup lock, first.** `backup.sh` takes `~/meta-lister-pilot/backup.lock` with `flock -n`. The cutover holds the
  same lock from its start: while a backup holds it, the cutover is refused (exit 2, nothing changed). So a 6-hourly
  backup cannot `docker start` the old cloud mid-cutover. It lets go of the lock just before step i, because
  `pg-backup.sh` takes it itself. A dry run takes no lock: it only reads the live folder.
- **a** (`cutover_checks`). Any failure is exit 2, with no container, file or crontab changed. The checks, in order:
  - `data/pglite/PG_VERSION` exists, and no `data/pglite.pre-cutover-*` does.
  - `cloud_postgres_settings` prints nothing.
  - The cloud runs. `cloud-run.args` passes `--env-file cloud.env` and `--network bridge` (or no network).
  - The running image ID equals that of the image in `cloud-run.args`, and that image holds the copy tool.
  - `meta-lister-postgres` runs the pinned digest on `ml-net` with no port.
  - A hold network `ml-hold-net` left from an interrupted run, if there is one, is `--internal`.
  - `postgres-password` is mode 600 or 400.
  - The database holds no rows (a rerun after a failed copy is allowed).
  - B1 is installed: `pg-backup.sh` is in `~/meta-lister-pilot` and `backup.sh` runs it. This depends on #516 (PR
    #520) and is skipped on a dry run.
  - The SSD has at least max(30 GB, 2 × data + 6 GB) free.
  - The backup disk passes `require_backup_disk` with max(50 GB, data + 1 GB).
  - The typed word `CUTOVER`, or `--yes`.
  - `check_idle`: no job CLAIMED or SENDING and no sign-in open.
  - The baseline: counts only, no personal data. It must show `inventory_runs_running 0`.
- **b**: `pause_backups`, then the `*.pre-cutover-<time>` copies, compared with `cmp`. Then the `cutover <time> ...
  result=started` line in `upgrade-history.log`.
- **c**: `docker stop -t 30`. Any exit code other than 0 or 143 stops the cutover.
- **d**: `write_manifest`, `cp -a` and `verify_manifest` into `cutover/pre-cutover-<time>`.
- **e**: the working copy is `~/meta-lister-pilot/cutover-work-<time>/pglite`, on the SSD. It is removed after f.
- **f**: the copy tool gets `COPY_TARGET_URL` by name, built from `postgres-password`. Its report must say `"outcome":
  "match"`, and passwords in URLs are redacted from `copy.log`. Then `jobs-at-cutover.txt` saves `job_id attempt_no`
  of every CREATE_LISTING, UPDATE_LISTING, RETIRE_LISTING and SEND_REPLY job: the rollback's point of no return is
  measured against it.
- **g**: the rename, then `DATABASE_URL` appended to a mode-600 copy of `cloud.env` (with `printf`, a shell builtin)
  and moved into place, then `--network ml-net` in `cloud-run.args`.
- **h**: the start, in two parts (owner decision of 2026-12-14, below under "Rolling back to PGlite").
  1. **Held.** The cloud starts on PostgreSQL **without its published ports and only on the hold network
     `ml-hold-net`**. That network is `docker network create --internal`, and `meta-lister-postgres` is connected to it
     (`docker network connect`) just before. **The held cloud can reach only PostgreSQL**:
     - no box can reach it or claim a job;
     - it reaches no GHL (so no salesperson text), no webhook and no dealer feed, because an `--internal` network has no
       route out.

     The live cloud runs GHL, the inventory sync and the listing planner from its start. On `ml-net`, which reaches
     the internet, the held cloud could send a salesperson text before any marker existed. A rollback would then send
     it a second time from PGlite. That is why the marker is the boundary: before it, nothing the cloud did reached
     anyone outside.

     The held cloud is checked through `docker exec`:
     - `"db":"pg"` and `"migrations_applied":[]`;
     - `/healthz`;
     - exactly one lock with `classid 7314002, objid 0, objsubid 2` (`SINGLE_CLOUD_LOCK`);
     - the baseline, fetched again. A difference is a warning, with the diff saved.

     A failure here stops and removes the held cloud, so nothing keeps running. It also takes PostgreSQL off the hold
     network and removes it. No marker is written, so a rollback stays allowed.
  2. **Reopened.** Only then does it stop and remove the held cloud. It writes the point-of-no-return marker
     `cutover/<time>/production-reopened` and a `cutover-reopened <time>` line in `upgrade-history.log`. Then it starts
     the cloud on `ml-net` with its published ports and checks the start, `/healthz` and the lock again. Last,
     `meta-lister-postgres` leaves the hold network and the hold network is removed. If that cleanup fails it is only
     a warning: the network is `--internal`, and the next run reuses it. It prints `cloud down (c to h): <n> s`.
  - A hold network left from an interrupted run is reused when it is `--internal`. Step a refuses one that is not.
  - A dry run does the same on `ml-rehearsal-hold-net`, to measure the time, but writes no marker: no box can reach the
    rehearsal cloud.
- **i**: the lock is let go of, then `resume_backups` (B1's `backup.sh` sees `DATABASE_URL` itself), then one
  `pg-backup.sh`. When that does not print `backup backups/pg-... ok`, the exit is 1 with a warning; the cloud stays on
  PostgreSQL.
  - A dry run skips step i and says so (`step i ... skipped on a dry run`). The rehearsal folder has no `backups/` on
    a backup disk, and `pg-backup.sh` wants `MIN_FREE_GB` (50 GB) free there. `pg-backup.sh` has its own rehearsal
    (#465: 4.45 GB in 270 s), and step i runs with the cloud up, so it is not part of the stop time.
- **j**: `cutover <time> ... result=ok stop_seconds=<n>`. Adding the line to `docs/ops/DEPLOYMENT.md` stays a founder's
  step.
- **A failure in c to f** starts the old cloud again (`docker start`, its `data/` untouched). It removes the working
  copy, and the backup only when it was not yet verified; the exit is 1.
- **A failure in g or h** changes nothing more, except that a held cloud (h, part 1) is stopped and removed. It
  prints the state and the exact `rollback --to <time>` command; the exit is 1. The crontab is put back on every exit.
- **`cutover --dry-run`** first starts `ml-rehearsal-cloud` from a copy of the newest live `backups/<time>` (or
  `--from-backup <name>`), checked against its `SHA256SUMS` before and after the copy.
  - Its arguments come from the live `cloud-run.args`, without `-p`, `--log-driver` or `--log-opt`, with
    `--restart no`, `--network none` and the rehearsal folder's `data/`, `status/` and an empty `cloud.env`. Any other
    mount of the live folder is refused.
  - The idle check, the baseline and `/healthz` reach it through `docker exec ... node` (it publishes no port).
  - Then the same steps run on `ml-rehearsal-pg`, `ml-rehearsal-net` and `ml-rehearsal-hold-net`. There is no
    crontab, no B1 check, no backup lock and no step i `pg-backup.sh`.
  - No docker call names a live container, network or volume, and the live folder is only read.

### Verification after the start

Before telling the dealership anything:
1. **Admin API counts equal the baseline** from (a): accounts and their reply modes (Founder B and Salesperson C REVIEW, Salesperson E
   AUTO), devices, listings by status, vehicles, and jobs by kind and state. The copy tool's checksums already prove
   the rows; this checks that the cloud reads them.
2. **All three boxes seen** within 60 s.
3. The health signals are the baseline's, and nothing new is added.
4. The `cloud features` line shows `db_pool_wait_s`, `db_statement_timeout_s`, `db_lock_timeout_s` and
   `db_idle_in_transaction_s`.
5. PostgreSQL's log has no `ERROR` or `FATAL` since the start.

**Within the first hour:**
1. A SYNC_INBOX is VERIFIED.
2. The hourly inventory run finishes with the same vehicle count.
3. A staff sign-in works on the dashboard, and the Replies page and the health page load.
4. `pg_stat_activity` shows at most 10 cloud connections.

**In the first Chicago morning:**
1. A CREATE_LISTING is VERIFIED.
2. An approved reply is VERIFIED, when a buyer writes.
3. The cloud has no restart with exit 5 (lost lock).
4. The next scheduled `pg-backup.sh` ran, and the restore drill (`pg-restore-drill.sh`) passed on it.

The live evidence goes on #480: that is the "production-verified" state.

### Backups and restore after the cutover

- **Every 6 hours, with no cloud stop** (B1).
  - `backup.sh` copies `data/` without `pglite*`: the TLS keys, `lease-signing-key.json`, `ghl-token.key`,
    `model-credentials/`. It keeps `SHA256SUMS` as now.
  - `pg-backup.sh` writes an online `pg_dump -Fc`: 270 s, 4.45 GB.
  - This ends the 105-second stop every 6 hours. As today, at most 6 hours of writes can be lost.
- **Restore** is the plan in `POSTGRES_BACKUPS.md`:
  1. drill the dump first;
  2. restore it into a **new** database, never over the one in use;
  3. point `DATABASE_URL` at it;
  4. start the cloud;
  5. reconcile what the dashboard shows UNKNOWN.
  The rehearsal measured `pg_restore` at 267 s and `--verify-only` at 156 s.
- **Upgrades after the cutover** use B2. `rollback-cloud.sh` already refuses on PostgreSQL (#466). So the first code
  upgrade after the cutover waits for B2.

### Rolling back to PGlite

**The point of no return is the first listing job or SEND_REPLY that a box claims on PostgreSQL.** That means
CREATE_LISTING, UPDATE_LISTING, RETIRE_LISTING or SEND_REPLY.

**Before that point**, a rollback loses only what is read again anyway: inbox reads, inventory runs and health samples.
The window is at night, when no car posts and replies wait for approval, so there is time to verify before that point.

**After that point**, PGlite does not know what was posted or sent. No tool copies PostgreSQL back to PGlite. Rolling
back would risk a car posted twice or a buyer answered twice. So after that point the answer is to roll forward: fix
the problem on PostgreSQL, or restore a PostgreSQL dump as above. Rolling back past that point needs every dealership
paused first and those jobs re-entered by hand. That is the owner's call.

**The rollback boundary (owner decision, 2026-12-14).** The owner approved the conservative policy. Unchanged attempt
counts alone do not prove that a rollback is safe, so the boundary is strict:
1. **Before production work reopens on PostgreSQL**, a rollback to the untouched PGlite database is allowed after
   verification. Production work reopens when the cloud starts on PostgreSQL with its published ports, so boxes can
   claim jobs.
2. **Once production writes or external actions resume on PostgreSQL**, the script never rolls back to stale data. It
   refuses, and the rollback needs a reconciliation and a separate founder approval.

In B3 that boundary is a durable marker. The cutover writes `cutover/<time>/production-reopened`, and a
`cutover-reopened <time>` line in `upgrade-history.log`, just before it restarts the cloud with its published ports
(step h, part 2). `rollback` checks in this order:
- **The marker is there** (either record): refused, exit 2, nothing changed. It says that a reconciliation and a
  separate founder approval are needed.
- **No marker:** the boundary was never crossed. The attempt check must also pass: no CREATE_LISTING, UPDATE_LISTING,
  RETIRE_LISTING or SEND_REPLY job has advanced since step f. If any has, or PostgreSQL cannot answer, it is refused
  the same way.

There is no override flag in the script. A founder decides separately whether one is ever needed.

The rollback (B3 `rollback`, with a founder's approval):
1. `docker stop -t 30 meta-lister-cloud`, then `docker rm`.
2. Put back `cloud.env.pre-cutover-<time>` and `cloud-run.args.pre-cutover-<time>`. After that, `cloud_postgres_settings`
   prints nothing.
3. Check `data/pglite.pre-cutover-<time>` against the pre-cutover backup's `SHA256SUMS` (its `pglite/` lines), then
   rename it back to `data/pglite`. If it does not match, copy `pglite/` from the backup instead.
4. Start the cloud with the old arguments. The log shows `db: "pglite"` and `migrations_applied: []`, and `/healthz`
   returns 200. The boxes are seen, and the counts equal the baseline.
5. Put back the old backup cron line. Leave `meta-lister-postgres` and its volume as they are, for the investigation.
   A founder removes them later.

Time: about 2 minutes, computed. The rehearsal did not run this rollback, so B3's dry run must run it.

**Where B3 does it** (`ops/pilot-linux/pg-cutover.sh rollback`, function `do_rollback`; it prints its total time):
- **The backup lock:** held with `flock -n` for the whole rollback, as in the cutover. While a backup holds it, the
  rollback is refused (exit 2, nothing changed).
- **The cutover:** `--to <time>`, or the last `cutover` line in `upgrade-history.log`. Both `*.pre-cutover-<time>`
  files must exist. The pre-cutover backup must pass `verify_manifest`, and the old image must still be on the host.
- **The boundary, first:** the records folder `cutover/<time>/` must be readable. The rollback is refused (exit 2,
  nothing changed) when any of these holds:
  - its `production-reopened` marker or the `cutover-reopened <time>` history line exists;
  - any `cutover-reopened` line in `upgrade-history.log` is later than `<time>`;
  - `<time>` is not the newest `cutover` in `upgrade-history.log`.

  So `rollback --to <an older time>` never goes back past a later cutover.
- **The attempt check, as well:** a CREATE_LISTING, UPDATE_LISTING, RETIRE_LISTING or SEND_REPLY job on PostgreSQL
  whose `attempt_no` is above its value in `jobs-at-cutover.txt` (a job made since then counts from 0).
  - A claim adds 1 to `attempt_no` (`src/cloud/services/jobs.ts`), and the jobs table has no claim time.
  - Any such job refuses the rollback (exit 2) and names the jobs.
  - When PostgreSQL does not answer, or `jobs-at-cutover.txt` is missing, it refuses as well. There is no override
    flag.
  - It checks again after the stop. If a box claimed a job in between, the cloud is started again on PostgreSQL
    (exit 1).
- **Confirmation:** the typed word `ROLLBACK`, or `--yes`. A dry run does not ask.
- **Step 1:** pause the backups, stop the cloud, check the claims again, then `docker rm`.
- **Step 2:** the current files are kept as `cloud.env.postgres-<time>` and `cloud-run.args.postgres-<time>`.
  `cloud_postgres_settings` must then print nothing.
- **Step 3:** `data/pglite.pre-cutover-<time>` is compared with the backup's `./pglite/` lines (the hashes and the
  file count).
  - On a match it is renamed back.
  - Otherwise it is moved to `data/pglite.mismatch-<time>` and `pglite/` is copied from the backup. A stray
    `data/pglite` is moved to `data/pglite.stray-<time>` first.
- **Step 4:** the cloud must show `"db":"pglite"`, `"migrations_applied":[]` and `/healthz`. The baseline is compared,
  and a difference is a warning.
- **Step 5:** `resume_backups` and `rollback-cutover <time> result=ok`. The script prints that `meta-lister-postgres`
  and its volume are left for a founder.
- **Known limits (PR #519, not built):**
  - After a failure in h, part 1 and a rollback, the database in `meta-lister-postgres` still holds the copy. The next
    `cutover` refuses (`holds <n> rows: the copy needs an empty one`), and the script gives no hint how to empty it.
    A founder empties it by hand (or runs `install` again on a fresh volume) before the next window.
  - A rollback that failed after its restore (step 3) but before the cloud started (step 4) leaves a consistent
    state: PGlite is back, and `cloud.env` has no `DATABASE_URL`. Run again, it says "nothing to roll back". Starting
    the cloud is left to a founder, from the restored `cloud-run.args`.

### To build before the cutover (one issue each, when started)

- **B1. `backup.sh` on PostgreSQL** (`ops/cloudhost/host-scripts/backup.sh`). **Built (#516, PR #520); tested with
  stub tools only** (`test/ops.backup-drive.test.ts`); not installed or run on cloudhost.
  - When `cloud_postgres_settings` finds `DATABASE_URL`: never stop the cloud; copy `data/` without `pglite*`, with
    `SHA256SUMS` as now; then run `pg-backup.sh`.
  - On PGlite it behaves as today.
  - Tested with stub `docker`, like `test/ops.pg-backup.test.ts`.
  - Install (part of step i, with its approval): `cloud-db.sh` and `pg-backup.sh` from `ops/pilot-linux/` beside
    `backup.sh` in `~/meta-lister-pilot/`. Without `cloud-db.sh` it refuses on either database (exit 2, nothing
    stopped); on PostgreSQL without `pg-backup.sh` it refuses too.
  - The crontab line stays the same (`0 */6 * * * .../backup.sh`). Add no separate `pg-backup.sh` line: it would dump
    the database a second time.
  - The `data/` copy logs `files backup backups/<time> checked`, never the `backup backups/<time> ok` line that
    `restore.sh` and `scan.sh` take for a PGlite backup. `status/backup.json` ends as `pg-backup.sh` wrote it; if
    `pg-backup.sh` stops before it writes one, `backup.sh` writes `refused` or `failed`. Retention (`prune-backups.sh`)
    runs only after the dump is ok.
- **B2. Upgrades and their rollback on PostgreSQL** (`upgrade-cloud.sh`, `rollback-cloud.sh`, `cloud-db.sh`).
  - When the new image brings no migration the database lacks, the rollback is the old image on the same database. No
    dump is needed, and the stop stays as short as today.
  - When it brings one, the upgrade takes a `pg_dump` with the cloud stopped (about 270 s more), and the rollback
    restores it into a new database. This is the "Rolling back with PostgreSQL" plan in `POSTGRES_BACKUPS.md`, made a
    script.
  - Built in #517 (STUB tests only, nothing run on cloudhost): "new migration" means an id the new commit's
    `src/cloud/db/migrate.ts` lists that `schema_migrations` lacks; a failed dump stops the upgrade before the switch;
    with a dump the new image is checked HELD (no port, an `--internal` network shared with PostgreSQL) and a failure there
    restores by itself; after the `reopened` record nothing restores by itself and a hand-run restore is refused (a
    reconciliation and a separate founder approval, owner rule 2026-12-14), as is a second restore of the same dump or
    one after a later upgrade on that database. Before it takes a dump, the upgrade checks that the PostgreSQL volume
    has room for its restore: the database's size plus `max_wal_size`, as the rollback checks. The restore goes into a
    temporary database that is renamed to `<database>` (the old one kept as `<database>_failed_<time>`); `cloud.env` is
    never rewritten. It works only with `DATABASE_URL` in `cloud.env` (as step g writes it) and refuses anything else.
    Details and refusals: `POSTGRES_BACKUPS.md`, "Rolling back with PostgreSQL".
- **B3. `pg-cutover.sh install | cutover | rollback`** (`ops/pilot-linux/`), with `--dry-run`.
  - It does steps 1 and 2 and the rollback above, and refuses unless the idle check passes.
  - Its dry run against `ml-rehearsal-pg` with the newest backup is precondition 4.
  - Tested with stub `docker`, like `test/ops.cloud-upgrade.test.ts`.
  - Built in #518 (PR #519): `ops/pilot-linux/pg-cutover.sh`, tested in `test/ops.pg-cutover.test.ts` (STUB). It has
    not run on cloudhost: its dry run there is approval 3 below.

### Approvals this plan needs (in order)

1. Deploy the `main` release on PGlite (precondition 1).
2. About 80 Actions minutes for the Full Linux tests on that commit (precondition 2).
3. Run B3's dry run on the rehearsal server, then delete the rehearsal data (precondition 4).
4. Install `meta-lister-postgres` on cloudhost (step 1).
5. The cutover, in one named window (step 2).
6. Later: delete the pre-cutover backup and, once nothing needs it, `data/pglite.pre-cutover-*`.
