#!/usr/bin/env bash
# Usage: bash rollback-cloud.sh [--to <record>] [--yes-replace-data]
# Puts the pilot cloud back as it was before an upgrade (docs/ops/PILOT_CLOUD.md, "Upgrading the cloud on cloudhost"):
# the old image on the pre-upgrade backup. Old code never runs on data a newer version migrated, so data/ as it is now
# is moved aside to ~/meta-lister-pilot/data.failed-<time>/ (never deleted) and the backup is copied in.
# <record> is an upgrade record from upgrade-history.log (pre-upgrade-<time>-<old>-to-<new>, or backups/<that>);
# default: the latest upgrade. upgrade-cloud.sh runs this by itself when an upgrade fails while the new image is held.
# On PGlite (#531, owner rule 2026-12-14) a restore is only for an upgrade that failed while held (no published port, no
# network), and only once. Refused with no option to force it: a record with "upgrade <record> reopened" (the new cloud
# had its ports open and may have acted), an upgrade that ended result=ok (also older records with no reopened line), a
# record a rollback already restored (result=ok: the old cloud may have served production since), and a record with a
# later upgrade started after it. The way back from there is a fix forward, or a restore by hand after a reconciliation
# of everything since and a separate founder approval.
#
# On PostgreSQL (DATABASE_URL in cloud.env, #517; docs/ops/POSTGRES_BACKUPS.md, "Rolling back with PostgreSQL"), the
# upgrade record says what to do: dump=none (the new code brought no migration the database lacked) starts the old image
# on the same database; a dump is restored, as the cloud's role, into a temporary database <name>_restore_<time> (made by
# the superuser with the cutover's owner and collation). Then, with no other session on the database, the superuser
# renames it to <name>_failed_<time> (kept, never dropped) and the restored one to <name>, in one transaction: the name
# stays the one cloud.env and pg-backup.sh use, and cloud.env is never rewritten. data/ is swapped as on PGlite.
# A restore is only for an upgrade the new cloud was never reopened from (owner rule 2026-12-14): once upgrade-cloud.sh
# has recorded "upgrade <record> reopened", the new code may have acted, and going back to stale data needs a
# reconciliation and a separate founder approval; this script refuses it, with no option to force it. The same holds
# for a second restore of a dump a rollback already restored (its record says result=ok or names database_failed=: the
# old cloud may have served production since) and for a restore after a later upgrade ran on that database.
# Refused (exit 2, nothing changed): on PostgreSQL, DATABASE_URL anywhere but cloud.env, an address it cannot read, a
# cloud container started with another DATABASE_URL, a record made on the other database (PGlite or PostgreSQL), another
# database than the upgrade ran on, a restore after the reopen, after an earlier restore of the same dump or after a
# later upgrade on that database, an older record with no dump when a later upgrade ran on that database, a dump that
# does not verify, a PostgreSQL container that is not running, too little free space in the PostgreSQL volume
# (measured inside its container) for the database's size plus the server's max_wal_size;
# a backup whose SHA256SUMS manifest does not verify, a missing backup, an unknown
# record, an old image that is gone, or no confirmation (type ROLLBACK, or give --yes-replace-data). Then, with the
# backup cron paused: stop and remove only meta-lister-cloud, move data/ aside, copy the backup in and check it, start
# the old image with the arguments in cloud-run.args, wait for "cloud listening", check /healthz and that testmarket was
# not restarted, and record the result in upgrade-history.log. meta-lister-testmarket is looked at, never touched.
# Data written after the backup (jobs, messages, sign-ins) is only in the data.failed-* folder: reconcile any job the
# dashboard shows as UNKNOWN afterwards.
# Exit codes: 0 rolled back, 1 a step failed (the output says what was kept), 2 refused or not confirmed.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=cloud-lib.sh
source "$DIR/cloud-lib.sh"
# shellcheck source=cloud-db.sh
source "$DIR/cloud-db.sh"
umask 077

USAGE="Usage: bash rollback-cloud.sh [--to <record>] [--yes-replace-data]
Starts the old image of an upgrade on its pre-upgrade backup; data/ as it is now is kept in data.failed-<time>/.
<record>: pre-upgrade-<time>-<old>-to-<new> from $HISTORY (default: the latest upgrade)."

TO=""
CONFIRMED=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    --to)
      { [ $# -ge 2 ] && [ -n "$2" ]; } || refuse "--to needs a record (see --help)"
      TO="$2"
      shift 2
      ;;
    --yes-replace-data)
      CONFIRMED=1
      shift
      ;;
    *) refuse "unknown option: $1 (see --help)" ;;
  esac
done

PG_WHERE="$(cloud_postgres_settings)"
pg_refuse() { refuse "the cloud is configured for PostgreSQL (DATABASE_URL in $PG_WHERE): $1. Nothing was changed. See docs/ops/POSTGRES_BACKUPS.md, \"Rolling back with PostgreSQL\""; }

[ -f "$HISTORY" ] || refuse "nothing to roll back: there is no $HISTORY"
if [ -n "$TO" ]; then
  ID="$(basename -- "${TO%/}")"
  [[ "$ID" =~ ^pre-upgrade-[0-9]{8}-[0-9]{6}-[A-Za-z0-9._-]+-to-[0-9a-f]{7}$ ]] || refuse "'$TO' is not an upgrade record (pre-upgrade-<time>-<old>-to-<new>)"
else
  ID="$(awk '$2 == "upgrade" { id = $3 } END { print id }' "$HISTORY")"
  [ -n "$ID" ] || refuse "nothing to roll back: no upgrade in $HISTORY"
fi
REC="$(awk -v id="$ID" '$2 == "upgrade" && $3 == id && / result=started$/ { line = $0 } END { print line }' "$HISTORY")"
[ -n "$REC" ] || refuse "no upgrade record $ID in $HISTORY"
field() { printf '%s\n' "$REC" | tr ' ' '\n' | sed -n "s/^$1=//p" | head -n 1; }
OLD="$(field old)"
OLD_ID="$(field old_id)"
[ -n "$OLD" ] && [ -n "$OLD_ID" ] || refuse "the upgrade record $ID has no old image"

# The database (#517): the record says which one the upgrade ran on and whether it took a dump.
REC_DB="$(field database)"
REC_DUMP="$(field dump)"
MODE=pglite
if [ -n "$PG_WHERE" ]; then
  [ -n "$REC_DB" ] || pg_refuse "the upgrade $ID was made on PGlite (its record names no database): its backup holds a PGlite database, not this one"
  cloud_pg_load "$PG_WHERE" || pg_refuse "$PG_PROBLEM"
  [ "$PG_DB" = "$REC_DB" ] || pg_refuse "the upgrade $ID ran on the database $REC_DB, but $CLOUD_ENV names $PG_DB now"
  case "$REC_DUMP" in
    none) MODE=same ;;
    "backups/$ID-pg/$REC_DB.dump") MODE=restore ;;
    *) pg_refuse "the upgrade record $ID names no dump it took (dump=${REC_DUMP:-missing})" ;;
  esac
  # A later upgrade that ran on the same database after this one (its "result=started" record).
  later="$(awk -v id="$ID" -v db="database=$REC_DB" '
    $2 == "upgrade" && $3 == id { seen = 1; next }
    seen && $2 == "upgrade" && / result=started$/ { for (i = 4; i <= NF; i++) if ($i == db) l = $3 }
    END { print l }' "$HISTORY")"
  if [ "$MODE" = restore ]; then
    # The strict rollback boundary (owner rule 2026-12-14): no restore of stale data once the new cloud was reopened.
    reopened_at="$(awk -v id="$ID" '$2 == "upgrade" && $3 == id && $4 == "reopened" { t = $5 } END { print t }' "$HISTORY")"
    [ -z "$reopened_at" ] || pg_refuse "the upgrade $ID reopened the new cloud on the database $PG_DB at $reopened_at. Since then it may have posted, replied or sent messages, and that is recorded only in $PG_DB: restoring the pre-upgrade dump would go back to stale data and could repeat those actions. That needs a reconciliation of everything since $reopened_at and a separate founder approval (owner rule 2026-12-14); this script does not do it"
    # Nor a second restore of the same dump: once a rollback of this record renamed the restored dump to $PG_DB (its
    # record then names database_failed=, also when the old image did not start afterwards), the old cloud may have
    # served production on it, and restoring the dump again would throw that away.
    restored_at="$(awk -v id="$ID" '$2 == "rollback" && $3 == id && (/ result=ok$/ || / database_failed=/) { t = $1 } END { print t }' "$HISTORY")"
    [ -z "$restored_at" ] || pg_refuse "the pre-upgrade dump of $ID was already restored as the database $PG_DB at $restored_at (a rollback recorded in $HISTORY). Since then the old cloud may have posted, replied or sent messages, and that is recorded only in $PG_DB: restoring the dump again would go back to stale data and could repeat those actions. That needs a reconciliation of everything since $restored_at and a separate founder approval (owner rule 2026-12-14); this script does not do it"
    [ -z "$later" ] || pg_refuse "a later upgrade $later ran on the database $PG_DB after $ID: restoring the dump of $ID would go back to stale data from before it and could repeat what was done since. That needs a reconciliation of everything since $ID and a separate founder approval (owner rule 2026-12-14); this script does not do it"
  else
    # dump=none: the old image on the same database is safe only if no newer code ran on it after this upgrade.
    [ -z "$later" ] || pg_refuse "a later upgrade $later ran on the database $REC_DB after $ID: $OLD would start on a database newer code may have migrated. Roll back the latest upgrade instead (bash rollback-cloud.sh), or ask a founder"
  fi
elif [ -n "$REC_DB" ]; then
  refuse "the upgrade $ID ran on PostgreSQL (database $REC_DB), but the cloud is not configured for PostgreSQL now (no DATABASE_URL in $CLOUD_ENV, $RUN_ARGS or the container $CLOUD): its rollback would start the old image on PGlite. Nothing was changed. See docs/ops/POSTGRES_BACKUPS.md, \"Rolling back with PostgreSQL\""
fi

# PGlite (#531, owner rule 2026-12-14): a restore of the pre-upgrade copy of data/ only for an upgrade that failed while
# held, and only once. Every check matches the record id as a whole field ($3 == id), so a record whose id begins with
# this one is never taken for it.
if [ "$MODE" = pglite ]; then
  pglite_refuse() { refuse "$1. Nothing was changed. See docs/ops/PILOT_CLOUD.md, \"Upgrading the cloud on cloudhost\""; }
  stale="restoring the pre-upgrade backup backups/$ID would go back to stale data and could repeat those actions"
  reopened_at="$(awk -v id="$ID" '$2 == "upgrade" && $3 == id && $4 == "reopened" { t = $5 } END { print t }' "$HISTORY")"
  [ -z "$reopened_at" ] || pglite_refuse "the upgrade $ID reopened the new cloud on data/ at $reopened_at. Since then it may have posted, replied or sent messages, and that is recorded only in data/: $stale. Fix it forward; going back needs a reconciliation of everything since $reopened_at and a separate founder approval (owner rule 2026-12-14); this script does not do it"
  # An older record (before #531) that ended result=ok: its new cloud ran with its ports from its start.
  ok_at="$(awk -v id="$ID" '$2 == "upgrade" && $3 == id && / result=ok$/ { t = $1 } END { print t }' "$HISTORY")"
  [ -z "$ok_at" ] || pglite_refuse "the upgrade $ID ended result=ok at $ok_at: its new cloud ran with its ports on data/ since ${REC%% *}, so it may have posted, replied or sent messages, and that is recorded only in data/: $stale. Fix it forward; going back needs a reconciliation of everything since ${REC%% *} and a separate founder approval (owner rule 2026-12-14); this script does not do it"
  # Nor a second restore: once a rollback of this record succeeded, the old cloud may have served production on it.
  restored_at="$(awk -v id="$ID" '$2 == "rollback" && $3 == id && / result=ok$/ { t = $1 } END { print t }' "$HISTORY")"
  [ -z "$restored_at" ] || pglite_refuse "the pre-upgrade backup of $ID was already restored at $restored_at (a rollback recorded in $HISTORY). Since then the old cloud may have posted, replied or sent messages, and that is recorded only in data/: restoring the backup again would go back to stale data and could repeat those actions. That needs a reconciliation of everything since $restored_at and a separate founder approval (owner rule 2026-12-14); this script does not do it"
  later="$(awk -v id="$ID" '$2 == "upgrade" && $3 == id { seen = 1; next } seen && $2 == "upgrade" && / result=started$/ { l = $3 } END { print l }' "$HISTORY")"
  [ -z "$later" ] || pglite_refuse "a later upgrade $later started after $ID: $stale from before it. That needs a reconciliation of everything since $ID and a separate founder approval (owner rule 2026-12-14); this script does not do it"
fi

cd "$P"
BACKUP="backups/$ID"
[ -d "$BACKUP" ] || refuse "the backup $P/$BACKUP is missing: nothing to roll back to"
verify_manifest "$BACKUP" || refuse "$P/$BACKUP does not match its SHA256SUMS manifest (a file was changed, removed or added, or there is no manifest): not using it"
# On PostgreSQL the database is not in data/ (data/pglite was renamed at the cutover).
required="lease-signing-key.json tls/ca.crt tls/server.crt tls/server.key"
[ "$MODE" != pglite ] || required="pglite/PG_VERSION $required"
for f in $required; do
  [ -f "$BACKUP/$f" ] || refuse "$P/$BACKUP is not a complete backup: no $f"
done
TMP_DB=""
FAILED_DB=""
DUMP_FILE=""
if [ "$MODE" = restore ]; then
  DUMP_FILE="$REC_DUMP"
  [ -s "$DUMP_FILE" ] || pg_refuse "the pre-upgrade dump $P/$DUMP_FILE is missing or empty"
  verify_manifest "backups/$ID-pg" || pg_refuse "$P/backups/$ID-pg does not match its SHA256SUMS manifest (a file was changed, removed or added, or there is no manifest): not using it"
  # The temporary database the dump goes into, and the name the database the newer code left is kept under: both new.
  dbs="$(pg_super_value 'SELECT datname FROM pg_database ORDER BY datname')" || pg_refuse "cannot list the databases in $PG_HOST (as the superuser postgres)"
  t="$(date -u +%Y%m%d_%H%M%S)"
  sfx=""
  n=2
  taken() { case $'\n'"$dbs"$'\n' in *$'\n'"$1"$'\n'*) return 0 ;; *) return 1 ;; esac; }
  while taken "${PG_DB}_restore_$t$sfx" || taken "${PG_DB}_failed_$t$sfx"; do
    sfx="_$n"
    n=$((n + 1))
  done
  TMP_DB="${PG_DB}_restore_$t$sfx"
  FAILED_DB="${PG_DB}_failed_$t$sfx"
  [ "${#TMP_DB}" -le 63 ] || pg_refuse "the temporary database's name $TMP_DB would be longer than PostgreSQL's 63 characters"
  # Room for the restored copy in the PostgreSQL volume, measured inside its container: the database's size plus the
  # server's max_wal_size (pg_restore_room in cloud-db.sh, the same check the upgrade makes before it takes a dump).
  db_bytes="$(pg_role psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$PG_DB" -c 'SELECT pg_database_size(current_database())' 2>/dev/null </dev/null | tr -d '\r' || true)"
  case "$db_bytes" in '' | *[!0-9]*) pg_refuse "cannot read the size of the database $PG_DB" ;; esac
  pg_restore_room "$db_bytes" || pg_refuse "$PG_PROBLEM"
fi
LAN_IP="$(cat "$P/lan-ip")"

# The old image: by its tag if the tag still names it, else by its id.
if [ "$(docker image inspect -f '{{.Id}}' "$OLD" 2>/dev/null || true)" = "$OLD_ID" ]; then
  IMAGE="$OLD"
elif docker image inspect -f '{{.Id}}' "$OLD_ID" >/dev/null 2>&1; then
  IMAGE="$OLD_ID"
  warn "the tag $OLD now names another image; using the old image by its id $OLD_ID"
else
  refuse "the old image $OLD ($OLD_ID) is gone: it cannot be started again"
fi
load_run_args

backup_kb="$(du -sk "$BACKUP" | awk '{ print $1 }')"
free_kb="$(df -Pk "$P" | awk 'NR == 2 { print $4 }')"
[ "$free_kb" -ge $((backup_kb + 1024 * 1024)) ] || refuse "not enough free disk: $((free_kb / 1024)) MB free, the copy of the backup needs $((backup_kb / 1024 + 1024)) MB"

if [ -z "$CONFIRMED" ]; then
  echo "This stops and removes $CLOUD, moves $P/data to data.failed-<time>/ (kept), copies $P/$BACKUP into data/ and starts $IMAGE." >&2
  echo "Anything written after that backup stays only in data.failed-<time>/." >&2
  case "$MODE" in
    same) echo "PostgreSQL: $IMAGE starts on the same database $PG_DB (the upgrade brought no migration it lacked); cloud.env is not changed." >&2 ;;
    restore)
      echo "PostgreSQL: $P/$DUMP_FILE is restored into a new database $TMP_DB; then $PG_DB, as the newer code left it, is renamed to $FAILED_DB (kept) and $TMP_DB to $PG_DB. cloud.env is not changed." >&2
      echo "WARNING: whatever the newer code did after that dump (listings posted, replies and messages sent, GHL bookings and texts, jobs run) is recorded only in $FAILED_DB. The old code on the restored database does not know of it, so those actions may be repeated. Reconcile them, and go on only with a founder's approval." >&2
      ;;
  esac
  printf 'Type ROLLBACK to go on: ' >&2
  answer=""
  read -r answer || true
  [ "$answer" = ROLLBACK ] || refuse "not confirmed: nothing was changed"
fi

TM_BEFORE="$(testmarket_state)"
FAILED=""
PHASE=paused
DB_FIELDS=""
fail() {
  PHASE=handled
  # DB_FIELDS is set once the database is settled (after the renames of a restore): a later failure still records that
  # the dump is now the database, so a second restore of it is refused.
  record "rollback $ID image=$IMAGE failed_data=${FAILED:-none} backup=$BACKUP$DB_FIELDS result=failed-at-$1"
  printf '[meta-lister] ERROR: rollback failed at %s: %s\n' "$1" "$2" >&2
  exit 1
}
on_exit() {
  local code=$?
  trap - EXIT
  if [ "$code" -ne 0 ] && [ "$PHASE" = changing ]; then
    (fail unexpected-error "stopped part way; $CLOUD may be stopped or removed. data.failed-* and $BACKUP are kept") || true
  fi
  resume_backups
  exit "$code"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pause_backups rollback
PHASE=changing

if docker inspect -f '{{.Id}}' "$CLOUD" >/dev/null 2>&1; then
  log "stopping and removing $CLOUD"
  docker stop -t 30 "$CLOUD" >/dev/null || fail stop "docker stop $CLOUD failed; data/ is unchanged"
  docker rm "$CLOUD" >/dev/null || fail remove "docker rm $CLOUD failed; data/ is unchanged"
fi
FAILED="data.failed-$(stamp)"
n=2
while [ -e "$FAILED" ]; do
  FAILED="data.failed-$(stamp)-$n"
  n=$((n + 1))
done
if [ -d data ]; then
  mv data "$FAILED" || fail move-aside "could not move data/ aside; $CLOUD stays removed"
  log "data/ as the newer code left it is kept in $P/$FAILED"
else
  FAILED=""
fi
copy_failed() {
  rm -rf -- "${P:?}/data"
  fail copy "the copy of $BACKUP into data/ failed: $CLOUD stays removed (old code must not run on newer data); ${FAILED:+$P/$FAILED and }$P/$BACKUP are kept"
}
mkdir data || copy_failed
cp -a "$BACKUP/." data/ || copy_failed
verify_manifest data || copy_failed
rm -f data/SHA256SUMS
chmod 700 data
log "copied $BACKUP into data/ (SHA256SUMS checked)"

DB_NOTE=""
case "$MODE" in
  same)
    DB_FIELDS=" database=$PG_DB"
    DB_NOTE="; the database is $PG_DB, as before (the upgrade brought no migration it lacked)"
    log "PostgreSQL: $IMAGE starts on the same database $PG_DB (the upgrade brought no migration it lacked)"
    ;;
  restore)
    # Where things are while the canonical name is untouched (every failure below says it; cloud.env is never changed).
    where="$PG_DB is as the newer code left it, cloud.env is unchanged and $CLOUD stays removed (old code must not run on the database newer code migrated)"
    log "PostgreSQL: creating the temporary database $TMP_DB in $PG_HOST (owner $PG_ROLE, collation C, ctype C.UTF-8)"
    pg_super_sql "CREATE DATABASE $TMP_DB OWNER $PG_ROLE TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C.UTF-8';" >/dev/null ||
      fail create-database "could not create the database $TMP_DB; $where"
    log "restoring $DUMP_FILE into $TMP_DB as $PG_ROLE (about 270 s for 4.45 GB)"
    pg_role_in pg_restore --exit-on-error --no-owner --no-privileges -d "$TMP_DB" <"$DUMP_FILE" ||
      fail restore "pg_restore of $DUMP_FILE into $TMP_DB failed; the half-restored database $TMP_DB is kept (look at it, then drop it by hand); $where"
    # The renames need the database to themselves: no cloud and no other session on it (the cloud is removed above).
    sessions=""
    for _ in 1 2 3 4 5; do
      sessions="$(pg_super_value "SELECT count(*) FROM pg_stat_activity WHERE datname = '$PG_DB' AND backend_type = 'client backend'")" || sessions=""
      [ "$sessions" != 0 ] || break
      sleep 2
    done
    [ "$sessions" = 0 ] ||
      fail sessions "$PG_DB has ${sessions:-an unknown number of} other session(s) connected (pg_stat_activity), so nothing was renamed: $TMP_DB holds the restored dump and $where. See who: docker exec $PG_HOST psql -U postgres -c \"SELECT pid, application_name, client_addr, backend_start FROM pg_stat_activity WHERE datname = '$PG_DB'\"; stop them, then run this again"
    log "PostgreSQL: renaming $PG_DB to $FAILED_DB (kept) and $TMP_DB to $PG_DB, in one transaction, as the superuser"
    if ! pg_super_sql "BEGIN;
ALTER DATABASE $PG_DB RENAME TO $FAILED_DB;
ALTER DATABASE $TMP_DB RENAME TO $PG_DB;
COMMIT;" >/dev/null; then
      now_dbs="$(pg_super_value "SELECT datname FROM pg_database WHERE datname IN ('$PG_DB', '$TMP_DB', '$FAILED_DB') ORDER BY datname" 2>/dev/null | tr '\n' ' ' || true)"
      fail rename "the renames failed (one transaction: neither should have taken place): $TMP_DB holds the restored dump and $where. The databases of these names in $PG_HOST now: ${now_dbs:-could not be read}"
    fi
    DB_FIELDS=" database=$PG_DB database_failed=$FAILED_DB"
    DB_NOTE="; the database $PG_DB is the pre-upgrade dump $DUMP_FILE (same name, cloud.env unchanged); as the newer code left it, it is kept as $FAILED_DB"
    log "PostgreSQL: $PG_DB now holds the pre-upgrade dump; the database the newer code left is kept as $FAILED_DB; cloud.env is unchanged"
    ;;
esac

RUN_IMAGE="$IMAGE"
since="$(now)"
log "starting $IMAGE"
run_cloud "$IMAGE" || fail start "$IMAGE did not start; data/ holds the restored backup$DB_NOTE"
wait_listening "$since" || fail start "$IMAGE did not reach \"cloud listening\"$(cloud_exit_note); see docker logs $CLOUD$DB_NOTE"
wait_healthz || fail healthz "the cloud does not answer https://$LAN_IP:8443/healthz; see docker logs $CLOUD$DB_NOTE"
[ "$(testmarket_state)" = "$TM_BEFORE" ] || fail testmarket-check "$TESTMARKET was restarted or replaced during the rollback"
write_run_args "rolled back to $IMAGE"
record "rollback $ID image=$IMAGE failed_data=${FAILED:-none} backup=$BACKUP$DB_FIELDS result=ok"
PHASE=done
log "cloud: $(healthz)"
log "rolled back: $CLOUD runs $IMAGE on $BACKUP${FAILED:+; the newer data is kept in $P/$FAILED}$DB_NOTE. Next: reconcile any UNKNOWN job in the dashboard"
