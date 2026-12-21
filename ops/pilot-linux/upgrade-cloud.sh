#!/usr/bin/env bash
# Usage: bash upgrade-cloud.sh <commit> [--i-checked-idle]
# Upgrades only the pilot cloud (container meta-lister-cloud) on the Option 1b machine to <commit>
# (docs/ops/PILOT_CLOUD.md, "Upgrading the cloud on cloudhost"). meta-lister-testmarket is looked at, never touched:
# the TEST sellers stay signed in. Run it from ~/meta-lister-pilot/src-<sha7>/ops/pilot-linux, where src-<sha7> holds
# `git archive <commit>`.
#
# Checks first (nothing changes if one fails, exit 2): docker; free disk at least twice data/ plus 2 GB; both containers
# running; /healthz; and an idle cloud through the admin API (no job CLAIMED or SENDING, no sign-in open), logged in as
# the platform admin from secrets.env (the password and the session token go to curl on standard input, never shown).
# If the admin API cannot answer, check the dashboard pages /admin/jobs and /admin/accounts yourself and give
# --i-checked-idle. Then, with the backup cron paused (put back on every exit):
#   1. build meta-lister-pilot:<sha7> next to the old image (a build failure changes nothing),
#   2. stop the cloud, copy data/ to backups/pre-upgrade-<time>-<old>-to-<new>/ with a SHA256SUMS manifest and check it
#      (a failed copy starts the old cloud again on its untouched data),
#   3. remove the old container and start the new image HELD (#531, owner rule 2026-12-14): the arguments in
#      cloud-run.args (and cloud.env) without any published port or network, on --network none (PGlite is in data/, so
#      it needs no network: no route out, and nothing reaches it, no box, no buyer, no GHL),
#   4. held: wait for "cloud listening" with its migrations, /healthz inside the container (docker exec), testmarket not
#      restarted. Any failure in 3 or 4 runs rollback-cloud.sh at once: the old image on the pre-upgrade backup, the
#      data the new code left kept in data.failed-<time>/,
#   5. record "upgrade <record> reopened <time>", then start the new image again with its ports and check /healthz and
#      testmarket. From that record on there is no automatic rollback: a failure leaves the new cloud as it is, records
#      the step and exits 1, and rollback-cloud.sh refuses that record (the way back is a fix forward, or a restore by
#      hand after a reconciliation of everything since and a separate founder approval).
# Every step goes to ~/meta-lister-pilot/upgrade-history.log.
# On PostgreSQL (DATABASE_URL in cloud.env, #517; docs/ops/POSTGRES_BACKUPS.md, "Rolling back with PostgreSQL"): the checks
# also compare the migration ids the new commit's src/cloud/db/migrate.ts lists with schema_migrations (as the cloud's
# role, the password handed over by name). None missing: no dump, and the rollback is the old image on the same
# database (and the new image starts with its ports at once, as before #531). Some: after the copy of data/, still
# stopped, a pg_dump into backups/<record>-pg/ (read back, SHA256SUMS
# checked); a failed dump starts the old cloud again before the switch. DATABASE_URL anywhere but cloud.env is refused,
# and so is a dump when the PostgreSQL volume (measured inside its container) has less free space than a restore of it
# needs: the database's size plus the server's max_wal_size (pg_restore_room in cloud-db.sh, as rollback-cloud.sh checks).
# With a dump the new image first starts HELD: no published port, only on the --internal network meta-lister-upgrade-hold
# that the PostgreSQL container joins for that time, so it can migrate its database but can reach nothing else and
# nothing can reach it (no box, no buyer, no GHL). Held, it must log "cloud listening", leave no migration missing in
# schema_migrations and answer /healthz inside its container (docker exec); a failure there restores the dump by itself.
# Then "upgrade <record> reopened <time>" goes to upgrade-history.log BEFORE it is started again with its ports on its
# own network. From that record on there is no automatic rollback (owner rule 2026-12-14): a later failure leaves the
# new cloud running, records the step and exits 1, and rollback-cloud.sh refuses to restore that dump.
# Exit codes: 0 upgraded, 1 a step failed (the output says what was kept and whether the rollback worked), 2 refused.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=cloud-lib.sh
source "$DIR/cloud-lib.sh"
# shellcheck source=cloud-db.sh
source "$DIR/cloud-db.sh"
umask 077

USAGE="Usage: bash upgrade-cloud.sh <commit> [--i-checked-idle]
Upgrades only meta-lister-cloud to <commit> (its source in $P/src-<first 7 characters>); testmarket is not touched.
--i-checked-idle: the admin API could not answer, and you checked /admin/jobs and /admin/accounts yourself."

COMMIT=""
CHECKED_IDLE=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    --i-checked-idle)
      CHECKED_IDLE=1
      shift
      ;;
    -*) refuse "unknown option: $1 (see --help)" ;;
    *)
      [ -z "$COMMIT" ] || refuse "give one commit only (see --help)"
      COMMIT="$1"
      shift
      ;;
  esac
done
[ -n "$COMMIT" ] || refuse "give the commit to upgrade to: bash upgrade-cloud.sh <commit>"
[[ "$COMMIT" =~ ^[0-9a-f]{7,40}$ ]] || refuse "'$COMMIT' is not a commit id (7 to 40 characters 0-9a-f)"
SHA7="${COMMIT:0:7}"
SRC="src-$SHA7"
NEW="meta-lister-pilot:$SHA7"
[ -f "$P/$SRC/package.json" ] || refuse "no source for $SHA7: $P/$SRC/package.json is missing (git archive $COMMIT into $P/$SRC first)"

# --- Checks: read-only. ---
command -v docker >/dev/null || refuse "docker is not installed or not on PATH"
for f in lan-ip secrets.env data/tls/ca.crt; do [ -f "$P/$f" ] || refuse "$P/$f is missing: is this the pilot machine after deploy.sh?"; done
LAN_IP="$(cat "$P/lan-ip")"
cd "$P"
running "$CLOUD" || refuse "$CLOUD is not running: start it (docker start $CLOUD) and check it before an upgrade"
running "$TESTMARKET" || refuse "$TESTMARKET is not running: the upgrade checks it stays untouched, so start it first (docker start $TESTMARKET)"
OLD="$(docker inspect -f '{{.Config.Image}}' "$CLOUD")"
OLD_ID="$(docker inspect -f '{{.Image}}' "$CLOUD")"
TM_BEFORE="$(testmarket_state)"
[ -n "$TM_BEFORE" ] || refuse "cannot read $TESTMARKET's id and start time"
[ "$OLD" != "$NEW" ] || refuse "$CLOUD already runs $NEW: nothing to upgrade"
healthz >/dev/null 2>&1 || refuse "the cloud does not answer https://$LAN_IP:8443/healthz: fix it before an upgrade"

# PostgreSQL (#517): does the new commit bring a migration the database lacks? Read-only; refused when it cannot tell.
PG_WHERE="$(cloud_postgres_settings)"
DUMP=""
MIG_LIST=none
DB_KB=0
if [ -n "$PG_WHERE" ]; then
  pg_refuse() { refuse "the cloud is configured for PostgreSQL (DATABASE_URL in $PG_WHERE): $1. Nothing was changed. See docs/ops/POSTGRES_BACKUPS.md, \"Rolling back with PostgreSQL\""; }
  cloud_pg_load "$PG_WHERE" || pg_refuse "$PG_PROBLEM"
  MIGRATE_TS="$P/$SRC/src/cloud/db/migrate.ts"
  [ -n "$(cloud_migration_ids "$MIGRATE_TS" 2>/dev/null || true)" ] || pg_refuse "cannot tell which migrations $NEW brings: $MIGRATE_TS is missing or lists none"
  brings="$(cloud_pg_missing_migrations "$MIGRATE_TS")" || pg_refuse "cannot read which migrations the database $PG_DB has (schema_migrations, as $PG_ROLE in $PG_HOST): is PostgreSQL up and DATABASE_URL in cloud.env right?"
  if [ -n "$brings" ]; then
    DUMP=1
    MIG_LIST="$(printf '%s' "$brings" | tr '\n' ',')"
    db_bytes="$(pg_role psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$PG_DB" -c 'SELECT pg_database_size(current_database())' 2>/dev/null </dev/null | tr -d '\r' || true)"
    case "$db_bytes" in '' | *[!0-9]*) pg_refuse "cannot read the size of the database $PG_DB for the dump" ;; esac
    DB_KB=$((db_bytes / 1024))
    # A failure while held restores the dump into a new database in the PostgreSQL volume: without room there the
    # restore would refuse and leave the held cloud without its database. Checked as rollback-cloud.sh checks it.
    pg_restore_room "$db_bytes" || pg_refuse "$PG_PROBLEM. The upgrade takes a dump, and a failure while the new cloud is held restores it there: free space in that volume first"
    log "PostgreSQL: $NEW brings migrations the database $PG_DB lacks ($MIG_LIST): a pg_dump of it ($((DB_KB / 1024)) MB in the database) is taken with the cloud stopped, before the switch"
  else
    log "PostgreSQL: $NEW brings no migration the database lacks ($PG_DB): no dump; a rollback runs the old image on the same database"
  fi
fi

data_kb="$(du -sk data | awk '{ print $1 }')"
free_kb="$(df -Pk "$P" | awk 'NR == 2 { print $4 }')"
need_kb=$((2 * data_kb + DB_KB + 2 * 1024 * 1024))
[ "$free_kb" -ge "$need_kb" ] || refuse "not enough free disk: $((free_kb / 1024)) MB free, the build and the backup need $((need_kb / 1024)) MB"
require_backup_disk "$((data_kb + DB_KB + 1024 * 1024))"

# The idle check, through the admin API as the platform admin. Nothing secret is shown or put in an argument.
secret() { sed -n "s/^$1=//p" secrets.env | tail -n 1; }
json_str() {
  local s="${1//\\/\\\\}"
  printf '%s' "${s//\"/\\\"}"
}
API="https://$LAN_IP:8443"
api_get() { printf 'header = "authorization: Bearer %s"\n' "$TOKEN" | curl -fsS --max-time 10 --cacert data/tls/ca.crt -K - "$API$1" 2>/dev/null; }
count() { { grep -o "$1" || true; } | wc -l | tr -d ' '; }
plural() { if [ "$1" -eq 1 ]; then printf '%s %s' "$1" "$2"; else printf '%s %s' "$1" "$3"; fi; }
TOKEN=""
answered=""
if login="$(printf '{"email":"%s","password":"%s"}' "$(json_str "$(secret PILOT_ADMIN_EMAIL)")" "$(json_str "$(secret PILOT_ADMIN_PASSWORD)")" |
  curl -fsS --max-time 10 --cacert data/tls/ca.crt -H 'content-type: application/json' --data-binary @- "$API/v1/admin/login" 2>/dev/null)"; then
  TOKEN="$(printf '%s' "$login" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
fi
if [ -n "$TOKEN" ] && claimed="$(api_get '/v1/admin/jobs?state=CLAIMED')" && sending="$(api_get '/v1/admin/jobs?state=SENDING')" &&
  accounts="$(api_get /v1/admin/accounts)"; then
  case "$claimed$sending$accounts" in '['*']'*'['*']'*'['*']') answered=1 ;; esac
fi
TOKEN=""
if [ -n "$answered" ]; then
  busy=()
  n="$(printf '%s' "$sending" | count '"job_id":')"
  [ "$n" -eq 0 ] || busy+=("$(plural "$n" job jobs) SENDING")
  n="$(printf '%s' "$claimed" | count '"job_id":')"
  [ "$n" -eq 0 ] || busy+=("$(plural "$n" job jobs) CLAIMED")
  n="$(printf '%s' "$accounts" | count '"status":"ENROLLING"')"
  [ "$n" -eq 0 ] || busy+=("$(plural "$n" sign-in sign-ins) open")
  if [ "${#busy[@]}" -gt 0 ]; then
    refuse "the cloud is not idle: $(IFS=,; printf '%s' "${busy[*]}" | sed 's/,/, /g'). Wait until they finish (see $API/admin/jobs and $API/admin/accounts), then run this again"
  fi
  log "idle: no job CLAIMED or SENDING, no sign-in open"
elif [ -n "$CHECKED_IDLE" ]; then
  warn "the admin API did not answer the idle check; going on because of --i-checked-idle (you checked $API/admin/jobs and $API/admin/accounts)"
else
  refuse "the admin API did not answer the idle check. Open $API/admin/jobs (no job CLAIMED or SENDING) and $API/admin/accounts (no sign-in open) yourself, then run this again with --i-checked-idle"
fi

# The run arguments: cloud-run.args (deploy.sh writes it), or derived once from docker inspect and recorded first.
if [ -f "$RUN_ARGS" ]; then load_run_args; else derive_run_args; fi
ensure_env_file
ensure_log_and_status_args
log "checks passed: $CLOUD runs $OLD; upgrading it to $NEW (testmarket is not touched)"

# The held start (#517, PostgreSQL with a dump). HOLD_NET is an --internal docker network: no route out, and the cloud
# has no published port, so nothing outside reaches it; the PostgreSQL container joins it for the held phase only.
HOLD_NET=meta-lister-upgrade-hold
# hold_net_down: PostgreSQL disconnected from HOLD_NET and HOLD_NET removed; nothing to do when there is none (also a
# leftover from an earlier run). 1 when it cannot be removed (something else still uses it).
hold_net_down() {
  docker network inspect "$HOLD_NET" >/dev/null 2>&1 || return 0
  docker network disconnect -f "$HOLD_NET" "$PG_HOST" >/dev/null 2>&1 || true
  docker network rm "$HOLD_NET" >/dev/null
}
hold_net_up() {
  hold_net_down || return 1
  docker network create --internal "$HOLD_NET" >/dev/null || return 1
  docker network connect "$HOLD_NET" "$PG_HOST" >/dev/null
}
# run_cloud_held <image> <network>: the arguments in cloud-run.args without any published port or network, on <network>
# only: HOLD_NET on PostgreSQL with a dump, none on PGlite (#531).
run_cloud_held() {
  local a skip=""
  local -a held=()
  for a in "${RUN_ARGV[@]}"; do
    if [ -n "$skip" ]; then
      skip=""
      continue
    fi
    case "$a" in
      -p | --publish | --network | --net) skip=1 ;;
      -p?* | --publish=* | -P | --publish-all | --network=* | --net=*) ;;
      *) held+=("$a") ;;
    esac
  done
  docker run -d --name "$CLOUD" "${held[@]}" --network "$2" "$1" "${RUN_CMD[@]}" >/dev/null
}
# held_healthz: /healthz from inside the held cloud (it has no published port), with its own node over loopback on the
# port it listens on; like wait_healthz, up to 10 tries. Certificate checks are off for that loopback call only.
HELD_HEALTHZ_JS='const t=require(process.env.CLOUD_TLS_CERT_FILE?"https":"http");const q=t.get({host:"127.0.0.1",port:Number(process.env.CLOUD_PORT||8443),path:"/healthz",rejectUnauthorized:false,timeout:10000},(r)=>{r.resume();process.exitCode=r.statusCode>=200&&r.statusCode<300?0:1;});q.on("timeout",()=>q.destroy(new Error("timeout")));q.on("error",()=>{process.exitCode=1;});'
held_healthz() {
  local _
  for _ in $(seq 1 10); do
    if docker exec "$CLOUD" node -e "$HELD_HEALTHZ_JS" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}

# --- From here on something changes. ---
ID=""
DUMP_DIR=""
PHASE=paused
FIELDS=""
start_old_again() {
  PHASE=handled
  warn "$1"
  if [ -n "$ID" ]; then rm -rf -- "${P:?}/backups/$ID"; fi
  if [ -n "$DUMP_DIR" ]; then rm -rf -- "${P:?}/$DUMP_DIR"; fi
  if docker start "$CLOUD" >/dev/null && wait_healthz; then
    printf '[meta-lister] ERROR: %s: nothing was upgraded; the old cloud runs again on its untouched data\n' "$1" >&2
  else
    printf '[meta-lister] ERROR: %s: nothing was upgraded, but the old cloud did not start again: docker start %s, then docker logs %s\n' "$1" "$CLOUD" "$CLOUD" >&2
  fi
  exit 1
}
roll_back() {
  PHASE=handled
  printf '[meta-lister] ERROR: upgrade failed at %s; the last log lines of %s:\n' "$1" "$CLOUD" >&2
  docker logs --tail 30 "$CLOUD" >&2 2>&1 || true
  record "upgrade $ID $FIELDS result=failed-at-$1"
  printf '[meta-lister] rolling back: rollback-cloud.sh --to %s\n' "$ID" >&2
  if bash "$DIR/rollback-cloud.sh" --to "$ID" --yes-replace-data; then
    printf '[meta-lister] rolled back: %s runs %s again on the pre-upgrade backup; the data the new code left is kept in a data.failed-* folder\n' "$CLOUD" "$OLD" >&2
  else
    printf '[meta-lister] ERROR: the rollback failed too (see above and %s). The backup %s is kept; do not start %s on data/ by hand\n' "$HISTORY" "backups/$ID" "$OLD" >&2
  fi
  if [ -n "$DUMP" ]; then hold_net_down || warn "could not remove the network $HOLD_NET (docker network rm $HOLD_NET once nothing uses it)"; fi
  exit 1
}
# After the reopened record (#517 PostgreSQL with a dump, #531 PGlite): the new cloud has had its ports open on the
# database or data/ it migrated, so it may have posted, replied or sent. No automatic rollback to the pre-upgrade dump
# or backup (owner rule 2026-12-14): record the step, leave the new cloud as it is, exit 1.
reopened_fail() {
  PHASE=handled
  printf '[meta-lister] ERROR: upgrade failed at %s, after %s was reopened; the last log lines of %s:\n' "$1" "$NEW" "$CLOUD" >&2
  docker logs --tail 30 "$CLOUD" >&2 2>&1 || true
  record "upgrade $ID $FIELDS result=failed-at-$1 reopened, no automatic rollback (owner rule 2026-12-14)"
  local state
  state="$(if running "$CLOUD"; then printf ' (running)'; else printf ' (NOT running: docker start %s)' "$CLOUD"; fi)"
  if [ -n "$DUMP" ]; then
    printf '[meta-lister] ERROR: no automatic rollback: %s was reopened on the database %s, which it migrated, so it may already have posted, replied or sent messages. %s is left as it is%s. Fix it forward (docker logs %s). Going back to the pre-upgrade dump backups/%s-pg needs a reconciliation of what happened since and a separate founder approval (docs/ops/POSTGRES_BACKUPS.md, "Rolling back with PostgreSQL"); rollback-cloud.sh refuses it.\n' \
      "$NEW" "$PG_DB" "$CLOUD" "$state" "$CLOUD" "$ID" >&2
  else
    # PGlite (#531): the pre-upgrade copy of data/ is stale as soon as the new cloud could act.
    printf '[meta-lister] ERROR: no automatic rollback: %s was reopened on data/, which it migrated, so it may already have posted, replied or sent messages. %s is left as it is%s. Fix it forward (docker logs %s). Going back to the pre-upgrade backup backups/%s needs a reconciliation of what happened since and a separate founder approval (docs/ops/PILOT_CLOUD.md, "Upgrading the cloud on cloudhost"); rollback-cloud.sh refuses it.\n' \
      "$NEW" "$CLOUD" "$state" "$CLOUD" "$ID" >&2
  fi
  exit 1
}
on_exit() {
  local code=$?
  trap - EXIT
  case "$PHASE" in
    stopped) [ "$code" -eq 0 ] || (start_old_again "the backup stopped unexpectedly") || true ;;
    upgrading) [ "$code" -eq 0 ] || (roll_back unexpected-error) || true ;;
    reopened) [ "$code" -eq 0 ] || (reopened_fail unexpected-error) || true ;;
  esac
  resume_backups
  exit "$code"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pause_backups upgrade

write_dockerfile
log "building $NEW from $SRC (the old image $OLD stays)"
if ! docker build -q -t "$NEW" -f Dockerfile "$SRC" >/dev/null; then
  PHASE=handled
  printf '[meta-lister] ERROR: the build of %s failed (see above): nothing was stopped or changed\n' "$NEW" >&2
  exit 1
fi
NEW_ID="$(docker image inspect -f '{{.Id}}' "$NEW")"
log "image $NEW built ($NEW_ID)"

log "stopping $CLOUD for the backup"
docker stop -t 30 "$CLOUD" >/dev/null
PHASE=stopped
ID="pre-upgrade-$(stamp)-$(printf '%s' "${OLD##*:}" | tr -c 'A-Za-z0-9._-' '_')-to-$SHA7"
FIELDS="old=$OLD old_id=$OLD_ID new=$NEW new_id=$NEW_ID backup=backups/$ID"
if [ -n "$DUMP" ]; then
  FIELDS="$FIELDS database=$PG_DB dump=backups/$ID-pg/$PG_DB.dump new_migrations=$MIG_LIST"
elif [ -n "$PG_WHERE" ]; then
  FIELDS="$FIELDS database=$PG_DB dump=none new_migrations=none"
fi
mkdir -p backups
mkdir "backups/$ID" || start_old_again "cannot make backups/$ID"
write_manifest data "backups/$ID/SHA256SUMS" || start_old_again "cannot write the backup manifest"
cp -a data/. "backups/$ID/" || start_old_again "the backup copy failed"
verify_manifest "backups/$ID" || start_old_again "the backup does not match its SHA256SUMS manifest"
log "backup backups/$ID: $(count_files "backups/$ID") files, $(count_bytes "backups/$ID") bytes, SHA256SUMS checked"
if [ -n "$DUMP" ]; then
  # The dump the rollback restores into a new database: taken with the cloud stopped, so it is the last state.
  DUMP_DIR="backups/$ID-pg"
  dump_file="$DUMP_DIR/$PG_DB.dump"
  mkdir "$DUMP_DIR" || start_old_again "cannot make $DUMP_DIR"
  log "pg_dump of $PG_DB with the cloud stopped (about 270 s for 4.45 GB)"
  t0="$(date +%s)"
  pg_role pg_dump -Fc -d "$PG_DB" >"$dump_file" </dev/null || start_old_again "the pg_dump of the database $PG_DB failed (see above)"
  [ -s "$dump_file" ] || start_old_again "the pg_dump of the database $PG_DB wrote nothing"
  docker exec -i "$PG_HOST" pg_restore --list <"$dump_file" >/dev/null || start_old_again "the pg_dump of $PG_DB does not read back (pg_restore --list)"
  write_manifest "$DUMP_DIR" "$DUMP_DIR/SHA256SUMS" || start_old_again "cannot write the dump's SHA256SUMS manifest"
  verify_manifest "$DUMP_DIR" || start_old_again "the pg_dump of $PG_DB does not match its SHA256SUMS manifest"
  log "dump $dump_file: $(wc -c <"$dump_file" | tr -d ' ') bytes in $(($(date +%s) - t0)) s, read back, SHA256SUMS checked"
fi
record "upgrade $ID $FIELDS result=started"
PHASE=upgrading

docker rm "$CLOUD" >/dev/null || roll_back remove
if [ -n "$DUMP" ] || [ -z "$PG_WHERE" ]; then
  # HELD (#517 PostgreSQL with a dump, #531 PGlite): it migrates its database, but has no port and no route out; a
  # failure here restores the pre-upgrade state by itself. PostgreSQL without a dump starts with its ports (below).
  # PGlite is in data/ (a bind mount), so the held cloud needs no network at all: --network none (loopback only; nothing
  # to create or remove). PostgreSQL needs the --internal HOLD_NET to reach its database container.
  if [ -n "$DUMP" ]; then
    hold_net_up || roll_back hold-network
    held_on="$HOLD_NET"
  else
    held_on=none
  fi
  since="$(now)"
  if [ -n "$DUMP" ]; then
    log "starting $NEW held: no published port, only on the internal network $HOLD_NET with $PG_HOST"
  else
    log "starting $NEW held: no published port and no network (--network none); its data is data/ (PGlite)"
  fi
  run_cloud_held "$NEW" "$held_on" || roll_back start
  wait_listening "$since" || roll_back migrations
  line="$(listening_line "$since")"
  case "$line" in *'"migrations_applied":'*) ;; *) roll_back migrations ;; esac
  log "held cloud listening; migrations applied: $(printf '%s' "$line" | sed -n 's/.*"migrations_applied":\(\[[^]]*\]\).*/\1/p')"
  if [ -n "$DUMP" ]; then
    missing="$(cloud_pg_missing_migrations "$MIGRATE_TS")" || roll_back migrations
    [ -z "$missing" ] || roll_back migrations
    log "held: schema_migrations in $PG_DB has every migration $NEW lists"
  fi
  held_healthz || roll_back healthz
  log "held: /healthz answers inside $CLOUD"
  [ "$(testmarket_state)" = "$TM_BEFORE" ] || roll_back testmarket-check

  # Reopen. The record comes first: from here on the new cloud can act, and nothing restores the dump or the
  # pre-upgrade copy of data/ by itself (owner rule 2026-12-14).
  record "upgrade $ID reopened $(now)"
  PHASE=reopened
  log "reopening: $NEW starts again with its ports on its own network (recorded in $HISTORY; no automatic rollback from here on)"
  docker stop -t 30 "$CLOUD" >/dev/null || reopened_fail stop-held
  docker rm "$CLOUD" >/dev/null || reopened_fail remove-held
  since="$(now)"
  run_cloud "$NEW" || reopened_fail start
  if [ -n "$DUMP" ]; then
    hold_net_down || warn "could not remove the network $HOLD_NET (the next upgrade removes it, or: docker network disconnect $HOLD_NET $PG_HOST; docker network rm $HOLD_NET)"
  fi
  wait_listening "$since" || reopened_fail listening
  wait_healthz || reopened_fail healthz
  [ "$(testmarket_state)" = "$TM_BEFORE" ] || reopened_fail testmarket-check
  log "cloud: $(healthz)"
  log "$TESTMARKET untouched (same container, same start time)"
  RUN_IMAGE="$NEW"
  write_run_args "upgraded to $NEW" || reopened_fail write-run-args
  record "upgrade $ID $FIELDS result=ok" || reopened_fail record
else
  # PostgreSQL without a dump: the new commit adds no migration, so the old image can run on the same database; started
  # with its ports at once, as before #531.
  since="$(now)"
  log "starting $NEW"
  run_cloud "$NEW" || roll_back start
  wait_listening "$since" || roll_back migrations
  line="$(listening_line "$since")"
  case "$line" in *'"migrations_applied":'*) ;; *) roll_back migrations ;; esac
  log "cloud listening; migrations applied: $(printf '%s' "$line" | sed -n 's/.*"migrations_applied":\(\[[^]]*\]\).*/\1/p')"
  wait_healthz || roll_back healthz
  [ "$(testmarket_state)" = "$TM_BEFORE" ] || roll_back testmarket-check
  log "cloud: $(healthz)"
  log "$TESTMARKET untouched (same container, same start time)"

  RUN_IMAGE="$NEW"
  write_run_args "upgraded to $NEW"
  record "upgrade $ID $FIELDS result=ok"
fi
PHASE=done
log "upgraded $CLOUD from $OLD to $NEW. The pre-upgrade backup is backups/$ID; the old image is kept."
if [ -n "$DUMP" ]; then
  log "no automatic way back from here: $NEW was reopened and may have acted. Going back to the dump backups/$ID-pg needs a reconciliation and a separate founder approval (docs/ops/POSTGRES_BACKUPS.md, \"Rolling back with PostgreSQL\")"
elif [ -n "$PG_WHERE" ]; then
  log "to go back: bash rollback-cloud.sh --to $ID (the old image on the same database $PG_DB, which $NEW did not migrate; the newer data/ is set aside)"
else
  log "no automatic way back from here: $NEW was reopened and may have acted. Fix it forward; going back to the pre-upgrade backup backups/$ID needs a reconciliation of everything since and a separate founder approval (owner rule 2026-12-14; docs/ops/PILOT_CLOUD.md, \"Upgrading the cloud on cloudhost\"); rollback-cloud.sh refuses it"
fi
