#!/usr/bin/env bash
# The PostgreSQL cutover of the pilot cloud on cloudhost (#518, B3 of the runbook in docs/ops/POSTGRES_CUTOVER.md,
# "The cutover runbook"). Each command needs a founder's approval for that run; the cutover needs the owner's approval
# for one named window.
#
#   pg-cutover.sh install  [--dry-run [--rehearsal-dir DIR]]
#       Step 1: meta-lister-postgres on the ml-net bridge (no published port), two random passwords in mode-600 files,
#       the metalister role (not a superuser) and an empty UTF8 database (collation C, ctype C.UTF-8). Prints each
#       check. Never names the cloud container.
#   pg-cutover.sh cutover  [--yes] [--i-checked-idle] [--dry-run [--rehearsal-dir DIR] [--from-backup NAME]]
#       Step 2, a to j. Refuses (exit 2) and changes nothing unless every check in (a) passes. Prints the measured time
#       of each step and the cloud's stop time (c to h). In h the cloud is first held on the --internal network
#       ml-hold-net, where it reaches only PostgreSQL (no box, GHL, webhook or dealer feed), then reopened on ml-net.
#   pg-cutover.sh rollback [--to TIME] [--yes] [--dry-run [--rehearsal-dir DIR]]
#       "Rolling back to PGlite", only before production work reopened on PostgreSQL (owner decision 2026-12-14): it
#       refuses when the cutover's production-reopened marker exists, when a later cutover or reopen is recorded, or
#       when a listing or reply job advanced since f.
#   cutover and rollback hold backup.lock (flock -n, as backup.sh does) and refuse while a backup holds it.
#
# --dry-run touches only the rehearsal names: the cloud ml-rehearsal-cloud (no published port, network none, then the
# --internal ml-rehearsal-net and ml-rehearsal-hold-net), ml-rehearsal-pg with the volume ml-rehearsal-pg-data, and the
# folder --rehearsal-dir (default /srv/data/meta-lister/rehearsal). The rehearsal cloud starts from a copy of the newest
# live backup (or --from-backup); the live folder, the live containers and the crontab are only read, and step i's
# pg-backup.sh is skipped. --rehearsal-dir and --from-backup are refused without --dry-run.
#
# Passwords: made on this host into mode-600 files and never put in an argument, the output or a log. The SQL that
# sets the role's password reaches psql on standard input with statement logging off; the PostgreSQL container reads
# the superuser's from its file (POSTGRES_PASSWORD_FILE, mounted read-only); the copy tool and psql get theirs by name
# (-e NAME); DATABASE_URL is written into cloud.env from the file.
# Exit codes: 0 done; 1 failed (what was done is printed); 2 refused (nothing was changed).
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=cloud-lib.sh
source "$DIR/cloud-lib.sh"
# shellcheck source=cloud-db.sh
source "$DIR/cloud-db.sh"

usage() {
  sed -n '6,/^#$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
}

CMD="${1:-}"
[ $# -eq 0 ] || shift
case "$CMD" in install | cutover | rollback) ;; *)
  usage
  refuse "the first argument must be install, cutover or rollback"
  ;;
esac
DRY="" REHEARSAL_DIR=/srv/data/meta-lister/rehearsal REHEARSAL_GIVEN="" FROM_BACKUP="" YES="" TO="" CHECKED_IDLE=""
# need_value <flag> [<value>]: a flag that takes a value must have one (not missing because the flag came last, and not
# the next flag).
need_value() {
  case "${2-}" in '' | -*)
    usage
    refuse "$1 needs a value. Nothing was changed"
    ;;
  esac
}
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 && shift ;;
    --rehearsal-dir) need_value "$@" && REHEARSAL_DIR="$2" REHEARSAL_GIVEN=1 && shift 2 ;;
    --from-backup) need_value "$@" && FROM_BACKUP="$2" && shift 2 ;;
    --to) need_value "$@" && TO="$2" && shift 2 ;;
    --yes) YES=1 && shift ;;
    --i-checked-idle) CHECKED_IDLE=1 && shift ;;
    *)
      usage
      refuse "unknown argument '$1'"
      ;;
  esac
done
# A rehearsal option without --dry-run would run live: refused.
if [ -z "$DRY" ]; then
  [ -z "$REHEARSAL_GIVEN" ] || refuse "--rehearsal-dir works only with --dry-run (without it this would run live). Nothing was changed"
  [ -z "$FROM_BACKUP" ] || refuse "--from-backup works only with --dry-run (without it this would run live). Nothing was changed"
fi

# --- Names --------------------------------------------------------------------------------------------------------
LIVE_P="$P"
PG_IMAGE=postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6
ROLE=metalister
DBNAME=metalister
if [ -n "$DRY" ]; then
  case "$REHEARSAL_DIR" in /?*) ;; *) refuse "--rehearsal-dir must be an absolute path" ;; esac
  REHEARSAL_DIR="${REHEARSAL_DIR%/}"
  case "$REHEARSAL_DIR/" in "$LIVE_P/"*) refuse "--rehearsal-dir $REHEARSAL_DIR is inside the live folder $LIVE_P" ;; esac
  case "$LIVE_P/" in "$REHEARSAL_DIR/"*) refuse "--rehearsal-dir $REHEARSAL_DIR holds the live folder $LIVE_P" ;; esac
  P="$REHEARSAL_DIR"
  CLOUD=ml-rehearsal-cloud
  PG=ml-rehearsal-pg
  NET=ml-rehearsal-net
  HOLD_NET=ml-rehearsal-hold-net
  VOL=ml-rehearsal-pg-data
  OLD_NET=none
  RESTART=no
  CUTOVER_ROOT="$P/cutover"
  LAN_IP=127.0.0.1
else
  PG=meta-lister-postgres
  NET=ml-net
  # h, part 1: the --internal network where the held cloud reaches only PostgreSQL.
  HOLD_NET=ml-hold-net
  VOL=meta-lister-pg
  OLD_NET=bridge
  RESTART=unless-stopped
  CUTOVER_ROOT=""
  PG_BACKUP_SCRIPT="${PG_BACKUP_SCRIPT:-$P/pg-backup.sh}"
  LAN_IP=""
fi
RUN_ARGS="$P/cloud-run.args"
CLOUD_ENV="$P/cloud.env"
HISTORY="$P/upgrade-history.log"
PW_FILE="$P/postgres-password"
SUPER_FILE="$P/postgres-superuser-password"
LISTING_KINDS="'CREATE_LISTING', 'UPDATE_LISTING', 'RETIRE_LISTING', 'SEND_REPLY'"
JOBS_SQL="SELECT job_id, attempt_no FROM jobs WHERE kind IN ($LISTING_KINDS) ORDER BY job_id"
ROWS_SQL="SELECT coalesce(sum((xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')"
LOCK_SQL="SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 7314002 AND objid = 0 AND objsubid = 2 AND granted"

# --- The admin API, from inside the cloud container -----------------------------------------------------------------
# One script for node in the cloud's image, to https://127.0.0.1:8443 with the cloud's own CA (deploy.sh puts 127.0.0.1
# in the certificate's names). Modes: none (GET), json (POST, the body on stdin), config (GET with curl's -K header line
# on stdin), baseline (log in with the credentials JSON on stdin, then print the counts: no names, no personal data).
CLOUD_HTTPS_JS="$(
  cat <<'JS'
const https = require("https"), fs = require("fs");
const [mode, path] = process.argv.slice(1);
const ca = fs.readFileSync("/data/tls/ca.crt");
const req = (method, p, headers, body) => new Promise((ok, no) => {
  const r = https.request({ host: "127.0.0.1", port: 8443, path: p, method, headers, ca, timeout: 15000 }, (res) => {
    let d = ""; res.setEncoding("utf8"); res.on("data", (c) => { d += c; });
    res.on("end", () => (res.statusCode < 400 ? ok(d) : no(new Error("HTTP " + res.statusCode + " " + p))));
  });
  r.on("timeout", () => r.destroy(new Error("timeout " + p))); r.on("error", no); r.end(body);
});
const input = () => new Promise((ok) => { let d = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => { d += c; }); process.stdin.on("end", () => ok(d)); });
const list = (x) => (Array.isArray(x) ? x : (Object.values(x || {}).find(Array.isArray) || []));
(async () => {
  if (mode === "none") return process.stdout.write(await req("GET", path, {}));
  if (mode === "json") return process.stdout.write(await req("POST", path, { "content-type": "application/json" }, await input()));
  if (mode === "config") {
    const m = /authorization: Bearer ([^"\s]+)/i.exec(await input());
    return process.stdout.write(await req("GET", path, { authorization: "Bearer " + (m ? m[1] : "") }));
  }
  const login = JSON.parse(await req("POST", "/v1/admin/login", { "content-type": "application/json" }, await input()));
  const h = { authorization: "Bearer " + login.token };
  const get = async (p) => list(JSON.parse(await req("GET", p, h)));
  const lines = [];
  const count = (name, rows, key) => { const n = {}; for (const r of rows) { const k = key(r); n[k] = (n[k] || 0) + 1; } for (const k of Object.keys(n)) lines.push(name + " " + k + " " + n[k]); };
  for (const a of await get("/v1/admin/accounts")) lines.push("account " + a.account_id + " reply_mode=" + a.reply_mode + " status=" + a.status);
  count("devices", await get("/v1/admin/devices"), (r) => r.status);
  count("listings", await get("/v1/admin/listings"), (r) => r.status);
  count("vehicles", await get("/v1/admin/vehicles"), (r) => r.status);
  count("jobs", await get("/v1/admin/jobs"), (r) => r.kind + " " + r.state);
  count("leads", await get("/v1/admin/leads"), (r) => r.status);
  lines.sort();
  lines.push("inventory_runs_running " + (await get("/v1/admin/inventory/runs")).filter((r) => r.status === "RUNNING").length);
  process.stdout.write(lines.join("\n") + "\n");
})().catch((e) => { process.stderr.write(String(e && e.message) + "\n"); process.exit(22); });
JS
)"
if [ -n "$DRY" ]; then
  # The rehearsal cloud publishes no port: cloud-lib.sh's check_idle and healthz reach it through docker exec instead.
  curl() {
    local a prev="" mode=none url=""
    for a in "$@"; do
      case "$a" in
        -) if [ "$prev" = -K ]; then mode=config; fi ;;
        @-) mode=json ;;
      esac
      prev="$a"
      url="$a"
    done
    if [ "$mode" = none ]; then
      docker exec "$CLOUD" node -e "$CLOUD_HTTPS_JS" none "/${url#*://*/}"
    else
      docker exec -i "$CLOUD" node -e "$CLOUD_HTTPS_JS" "$mode" "/${url#*://*/}"
    fi
  }
fi

json_text() {
  local s="${1//\\/\\\\}"
  printf '%s' "${s//\"/\\\"}"
}
# baseline: the counts through the admin API as the platform admin (secrets.env of the live folder; the credentials go
# to node on standard input).
baseline() {
  local email pw
  email="$(sed -n 's/^PILOT_ADMIN_EMAIL=//p' "$LIVE_P/secrets.env" | tail -n 1)"
  pw="$(sed -n 's/^PILOT_ADMIN_PASSWORD=//p' "$LIVE_P/secrets.env" | tail -n 1)"
  printf '{"email":"%s","password":"%s"}' "$(json_text "$email")" "$(json_text "$pw")" |
    docker exec -i "$CLOUD" node -e "$CLOUD_HTTPS_JS" baseline
}

# --- PostgreSQL -------------------------------------------------------------------------------------------------------
psql_super() { docker exec "$PG" psql -U postgres -d postgres -At -c "$1" 2>/dev/null || true; }
# psql_role <sql>: as metalister over TCP, the password from the file and handed over by name.
psql_role() {
  (
    PGPASSWORD="$(cat "$PW_FILE")"
    export PGPASSWORD
    docker exec -e PGPASSWORD "$PG" psql -h 127.0.0.1 -U "$ROLE" -d "$DBNAME" -At -F ' ' -c "$1"
  )
}
redact_urls() { sed -E 's#(postgres(ql)?://[^:/@ ]*:)[^@ ]*@#\1<REDACTED:PASSWORD>@#g'; }

# claimed_since <saved jobs file>: reads "job_id attempt_no" from PostgreSQL on stdin; prints the listing and reply jobs
# whose attempt_no is above the one saved at step f (a job made since then counts from 0).
claimed_since() {
  awk -v saved="$1" 'BEGIN { while ((getline l < saved) > 0) { if (split(l, f, " ") == 2) seen[f[1]] = f[2] + 0 } }
       NF == 2 { before = ($1 in seen) ? seen[$1] : 0; if ($2 + 0 > before) printf "%s%s", (n++ ? "," : ""), $1 }
       END { if (n) print "" }'
}

# --- Steps and their times --------------------------------------------------------------------------------------------
STEP="" STEP_T0=0
TIMINGS=()
step() {
  step_done
  STEP="$1 $2"
  STEP_T0="$(date +%s)"
  log "step $1: $2"
}
step_done() {
  [ -n "$STEP" ] || return 0
  local s=$(($(date +%s) - STEP_T0))
  log "step ${STEP%% *} ${STEP#* }: $s s"
  TIMINGS+=("${STEP%% *} ${STEP#* }: $s")
  STEP=""
}

check_failed=""
check() {
  if [ "$2" = "$3" ]; then
    log "check ok: $1"
  else
    printf '[meta-lister] check FAILED: %s (found "%s")\n' "$1" "$2" >&2
    check_failed=1
  fi
}

# cutover_root: the pre-cutover backups and the records go to <backup disk>/meta-lister/cutover, outside backups/
# (prune-backups.sh never removes them). A dry run keeps them in the rehearsal folder.
cutover_root() {
  local line mnt
  [ -z "$DRY" ] || return 0
  backup_drive_configured || refuse "no backup disk is configured ($P/backup-drive): the pre-cutover backup goes to the backup disk"
  IFS= read -r line <"$P/backup-drive" || true
  line="${line%"${line##*[![:space:]]}"}"
  mnt="${line% *}"
  CUTOVER_ROOT="${mnt%/}/meta-lister/cutover"
}

# backup.sh's lock: backup.sh (and pg-backup.sh) take $P/backup.lock with flock -n on fd 9. cutover and rollback hold it
# from their start, so a 6-hourly backup cannot start in the middle (backup.sh on PGlite stops and starts the cloud).
# The cutover lets go of it before step i, whose pg-backup.sh takes it itself. A dry run takes none: it only reads the
# live folder.
BACKUP_LOCKED=""
hold_backup_lock() {
  [ -z "$DRY" ] || return 0
  exec 9>>"$LIVE_P/backup.lock" || refuse "cannot open $LIVE_P/backup.lock. Nothing was changed"
  flock -n 9 || refuse "a backup holds $LIVE_P/backup.lock (backup.sh or pg-backup.sh is running): run this again after it ends. Nothing was changed"
  BACKUP_LOCKED=1
  log "holding $LIVE_P/backup.lock: no backup starts until this lets go of it"
}
release_backup_lock() {
  [ -n "$BACKUP_LOCKED" ] || return 0
  flock -u 9 || true
  exec 9>&-
  BACKUP_LOCKED=""
  log "let go of backup.lock"
}

# The hold network of h, part 1: --internal, so it has no route out; PostgreSQL is the held cloud's one peer there.
pg_nets() { docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$PG" 2>/dev/null || true; }
HOLD_UP=""
# hold_net_up: makes the hold network (one left from an interrupted run is reused; step a refused one that is not
# --internal) and connects PostgreSQL to it.
hold_net_up() {
  local internal
  if internal="$(docker network inspect -f '{{.Internal}}' "$HOLD_NET" 2>/dev/null)"; then
    [ "$internal" = true ] || die "the network $HOLD_NET exists but is not --internal"
    log "the hold network $HOLD_NET (--internal) is left from an earlier run: reused"
  else
    docker network create --internal "$HOLD_NET" >/dev/null
  fi
  HOLD_UP=1
  case " $(pg_nets) " in *" $HOLD_NET "*) ;; *) docker network connect "$HOLD_NET" "$PG" >/dev/null ;; esac
  case " $(pg_nets) " in *" $HOLD_NET "*) ;; *) die "$PG is not on the hold network $HOLD_NET after docker network connect" ;; esac
}
# hold_net_down: PostgreSQL leaves the hold network, which is removed. Returns 1 when that fails.
hold_net_down() {
  [ -n "$HOLD_UP" ] || return 0
  case " $(pg_nets) " in *" $HOLD_NET "*) docker network disconnect "$HOLD_NET" "$PG" >/dev/null || return 1 ;; esac
  docker network rm "$HOLD_NET" >/dev/null || return 1
  HOLD_UP=""
}

PHASE="" T="" WORK="" BK="" BACKUP_OK="" BASE_TMP="" RECORDS=""
on_exit() {
  local rc=$?
  trap - EXIT
  set +e
  if [ "$rc" -ne 0 ]; then
    case "$PHASE" in
      stopped)
        warn "the cutover failed before the switch: starting the old cloud again on its untouched data/"
        if docker start "$CLOUD" >/dev/null; then log "$CLOUD runs again on PGlite"; else printf '[meta-lister] ERROR: docker start %s failed: start it by hand\n' "$CLOUD" >&2; fi
        if [ -z "$BACKUP_OK" ] && [ -n "$BK" ]; then rm -rf -- "$BK"; fi
        record "cutover $T result=failed-cloud-restarted"
        ;;
      held | switched)
        # h, part 1 failed: the held cloud is stopped and removed, so nothing keeps running (it reached only PostgreSQL).
        if [ "$PHASE" = held ] && docker inspect -f '{{.State.Running}}' "$CLOUD" >/dev/null 2>&1; then
          if running "$CLOUD"; then docker stop -t 30 "$CLOUD" >/dev/null; fi
          if docker rm "$CLOUD" >/dev/null; then
            printf '[meta-lister] the held cloud (on %s, where it reached only PostgreSQL) is stopped and removed: nothing keeps running.\n' "$HOLD_NET" >&2
          else
            printf '[meta-lister] ERROR: could not remove the held cloud: docker rm -f %s by hand (it is on %s and reaches only PostgreSQL)\n' "$CLOUD" "$HOLD_NET" >&2
          fi
        fi
        hold_net_down || printf '[meta-lister] WARNING: could not remove the hold network %s (docker network disconnect %s %s; docker network rm %s): it is --internal, and the next run reuses it\n' "$HOLD_NET" "$HOLD_NET" "$PG" "$HOLD_NET" >&2
        printf '[meta-lister] ERROR: the cutover failed after the switch (step g or h). Nothing else was undone automatically.\n' >&2
        printf '[meta-lister]   data/pglite is %s; cloud.env %s; the cloud: %s.\n' \
          "$([ -d "$P/data/pglite.pre-cutover-$T" ] && echo "renamed data/pglite.pre-cutover-$T" || echo "not renamed")" \
          "$([ -n "$(cloud_postgres_settings)" ] && echo "holds DATABASE_URL" || echo "has no DATABASE_URL")" \
          "$(running "$CLOUD" && echo running || echo "not running$(cloud_exit_note)")" >&2
        if [ -n "$RECORDS" ] && [ -e "$RECORDS/production-reopened" ]; then
          printf '[meta-lister]   Production work was reopened on PostgreSQL: a rollback now needs a reconciliation and a separate founder approval.\n' >&2
        else
          printf '[meta-lister]   To go back to PGlite: bash %s/pg-cutover.sh rollback --to %s%s\n' "$DIR" "$T" "${DRY:+ --dry-run --rehearsal-dir $P}" >&2
        fi
        if [ "$PHASE" = held ]; then record "cutover $T result=failed-held-cloud-removed"; else record "cutover $T result=failed-after-switch"; fi
        ;;
      rollback)
        printf '[meta-lister] ERROR: the rollback stopped halfway; see the lines above. Run it again with --to %s once the cause is fixed.\n' "$T" >&2
        record "rollback-cutover $T result=failed"
        ;;
    esac
  fi
  if [ -n "$WORK" ]; then rm -rf -- "$WORK"; fi
  if [ -n "$BASE_TMP" ]; then rm -f -- "$BASE_TMP"; fi
  resume_backups
  exit "$rc"
}
trap on_exit EXIT

# === install (step 1) ==================================================================================================
new_password() {
  local pw
  pw="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
  [ "${#pw}" -eq 48 ] || die "could not make a random password"
  (umask 077 && printf '%s\n' "$pw" >"$1")
  chmod 600 "$1"
  pw=""
}

do_install() {
  local internal want=false new_net=1 ok="" out nets _
  [ -z "$DRY" ] || want=true
  [ -n "$DRY" ] || [ -d "$P" ] || refuse "$P is missing"
  if docker inspect -f '{{.State.Running}}' "$PG" >/dev/null 2>&1; then refuse "the container $PG already exists: step 1 ran before"; fi
  if docker volume inspect -f '{{.Name}}' "$VOL" >/dev/null 2>&1; then refuse "the volume $VOL already exists: step 1 ran before"; fi
  for f in "$PW_FILE" "$SUPER_FILE"; do [ ! -e "$f" ] || refuse "$f already exists: step 1 ran before, or the file is from elsewhere"; done
  if internal="$(docker network inspect -f '{{.Internal}}' "$NET" 2>/dev/null)"; then
    [ "$internal" = "$want" ] || refuse "the network $NET exists with internal=$internal; it must be $want"
    new_net=""
  fi

  step 1 "install $PG"
  mkdir -p "$P"
  if [ -n "$new_net" ]; then
    if [ -n "$DRY" ]; then docker network create --internal "$NET" >/dev/null; else docker network create "$NET" >/dev/null; fi
  fi
  docker volume create "$VOL" >/dev/null
  new_password "$SUPER_FILE"
  new_password "$PW_FILE"
  log "made the network $NET, the volume $VOL and the password files $SUPER_FILE and $PW_FILE (mode 600)"
  # The superuser password reaches the server as a read-only file (the image's entrypoint reads *_FILE as root before
  # it drops to the postgres user), so it is not in the container's settings either.
  docker run -d --name "$PG" --network "$NET" --restart "$RESTART" --memory 2g \
    -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres-superuser-password -v "$SUPER_FILE:/run/secrets/postgres-superuser-password:ro" \
    -v "$VOL:/var/lib/postgresql" "$PG_IMAGE" -c max_wal_size=4GB -c checkpoint_timeout=15min -c shared_buffers=512MB >/dev/null
  for _ in $(seq 1 180); do
    if docker logs "$PG" 2>&1 | grep 'PostgreSQL init process complete' >/dev/null && docker exec "$PG" pg_isready -U postgres >/dev/null 2>&1; then
      ok=1
      break
    fi
    running "$PG" || break
    sleep 1
  done
  [ -n "$ok" ] || die "$PG did not finish its first start (docker logs $PG). Nothing was removed"
  if ! out="$(
    {
      printf "SET log_statement = 'none';\nSET log_min_error_statement = 'panic';\n"
      printf "CREATE ROLE %s LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '%s';\n" "$ROLE" "$(cat "$PW_FILE")"
      printf "CREATE DATABASE %s OWNER %s TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C.UTF-8';\n" "$DBNAME" "$ROLE"
      printf 'GRANT SET ON PARAMETER session_replication_role TO %s;\n' "$ROLE"
    } | docker exec -i "$PG" psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres -f - 2>&1 >/dev/null
  )"; then
    printf '%s\n' "$out" | sed "s/'[0-9a-f]\{48\}'/'<REDACTED:PASSWORD>'/g" >&2
    die "creating the role and the database failed. Nothing was removed"
  fi
  step_done

  check "server settings 4GB 15min 512MB" "$(psql_super "SELECT current_setting('max_wal_size') || ' ' || current_setting('checkpoint_timeout') || ' ' || current_setting('shared_buffers')")" "4GB 15min 512MB"
  check "memory limit 2147483648" "$(docker inspect -f '{{.HostConfig.Memory}}' "$PG")" 2147483648
  check "database UTF8 C C.UTF-8" "$(psql_super "SELECT pg_encoding_to_char(encoding) || ' ' || datcollate || ' ' || datctype FROM pg_database WHERE datname = '$DBNAME'")" "UTF8 C C.UTF-8"
  check "$ROLE is not a superuser and holds SET on session_replication_role" "$(psql_super "SELECT rolsuper::text || ' ' || has_parameter_privilege('$ROLE', 'session_replication_role', 'SET')::text FROM pg_roles WHERE rolname = '$ROLE'")" "false true"
  check "TCP login as $ROLE: 0 tables" "$(psql_role "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')" 2>/dev/null || echo "login failed")" 0
  check "no published port" "$(docker port "$PG" 2>&1)" ""
  nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$PG")"
  case " $nets " in *" $NET "*) check "on the network $NET" "$NET" "$NET" ;; *) check "on the network $NET" "$nets" "$NET" ;; esac
  [ -z "$check_failed" ] || die "step 1 ran, but a check failed (above). Nothing was removed: a founder looks at $PG first"
  log "step 1 done: $PG runs $PG_IMAGE on $NET, empty, no published port. The passwords are only in $SUPER_FILE and $PW_FILE"
}

# started_on_pg <since> <how>: the cloud's start on PostgreSQL, with nothing left to migrate.
started_on_pg() {
  local line
  wait_listening "$1" || die "the cloud did not start on PostgreSQL ($2)$(cloud_exit_note)"
  line="$(listening_line "$1")"
  case "$line" in *'"db":"pg"'*) ;; *) die "the cloud did not start on PostgreSQL ($2): $line" ;; esac
  case "$line" in *'"migrations_applied":[]'*) ;; *) die "the cloud applied migrations at its start, so the copy did not bring them all: $line" ;; esac
}
lock_held() { [ "$(psql_role "$LOCK_SQL" | tr -d '[:space:]')" = 1 ] || die "no single session holds the one-cloud lock (advisory 7314002) in $PG"; }

# === cutover (step 2) ==================================================================================================
# prepare_rehearsal: the rehearsal cloud ml-rehearsal-cloud on a copy of the newest live backup, started with the live
# cloud-run.args minus published ports and log settings, on network none, with its own empty cloud.env.
prepare_rehearsal() {
  local src="" a v i n since
  local -a argv=()
  if docker inspect -f '{{.State.Running}}' "$CLOUD" >/dev/null 2>&1; then
    running "$CLOUD" && [ -f "$RUN_ARGS" ] || refuse "$CLOUD exists but is not running from $RUN_ARGS: remove it first (docker rm -f $CLOUD)"
    log "the rehearsal cloud $CLOUD is running: reused"
    return 0
  fi
  [ ! -e "$P/data" ] || refuse "$P/data exists but $CLOUD does not: a founder removes the old rehearsal data first"
  if [ -n "$FROM_BACKUP" ]; then
    src="$LIVE_P/backups/$FROM_BACKUP"
  else
    for a in "$LIVE_P"/backups/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]; do [ ! -d "$a" ] || src="$a"; done
  fi
  [ -n "$src" ] && [ -d "$src" ] || refuse "no backup to rehearse on in $LIVE_P/backups"
  verify_manifest "$src" || refuse "the backup $src does not match its SHA256SUMS"
  [ -f "$src/pglite/PG_VERSION" ] || refuse "the backup $src has no pglite/"

  P="$LIVE_P" RUN_ARGS="$LIVE_P/cloud-run.args" load_run_args
  i=0
  n="${#RUN_ARGV[@]}"
  while [ "$i" -lt "$n" ]; do
    a="${RUN_ARGV[$i]}"
    v="${RUN_ARGV[$((i + 1))]:-}"
    case "$a" in
      -p | --publish | --log-driver | --log-opt | --restart | --network | --env-file)
        i=$((i + 2))
        continue
        ;;
      -p?* | --publish=* | --log-driver=* | --log-opt=* | --restart=* | --network=* | --env-file=*)
        i=$((i + 1))
        continue
        ;;
      -v | --volume)
        case "$v" in
          "$LIVE_P/data:/data" | "$LIVE_P/data:/data:"*) argv+=(-v "$P/data:/data${v#"$LIVE_P/data:/data"}") ;;
          "$LIVE_P/status:/status" | "$LIVE_P/status:/status:"*) argv+=(-v "$P/status:/status${v#"$LIVE_P/status:/status"}") ;;
          "$LIVE_P" | "$LIVE_P:"* | "$LIVE_P/"*) refuse "the live cloud-run.args mounts $v: a rehearsal must not reach the live folder" ;;
          *) argv+=(-v "$v") ;;
        esac
        i=$((i + 2))
        continue
        ;;
    esac
    argv+=("$a")
    i=$((i + 1))
  done
  RUN_ARGV=(--restart no --network "$OLD_NET" ${argv[@]+"${argv[@]}"} --env-file "$CLOUD_ENV")

  log "the rehearsal cloud: a copy of the live backup ${src##*/} in $P/data (the live folder is only read)"
  mkdir -p "$P/status"
  cp -a "$src" "$P/data"
  rm -f "$P/data/SHA256SUMS"
  verify_manifest "$src" || die "the live backup $src changed while it was copied"
  (umask 077 && : >"$CLOUD_ENV")
  write_run_args "the rehearsal cloud, from the live cloud-run.args (pg-cutover.sh --dry-run)"
  since="$(now)"
  run_cloud "$RUN_IMAGE"
  wait_listening "$since" || die "the rehearsal cloud $CLOUD did not start$(cloud_exit_note)"
  case "$(listening_line "$since")" in *'"db":"pglite"'*) ;; *) die "the rehearsal cloud did not start on PGlite" ;; esac
  wait_healthz || die "the rehearsal cloud does not answer /healthz"
  log "the rehearsal cloud $CLOUD runs on PGlite (no published port, network $OLD_NET)"
}

cutover_checks() {
  local a prev="" net_arg="" envfile="" settings id want mode rows data_kb need free answer f nets runs internal
  [ -f "$P/data/pglite/PG_VERSION" ] || refuse "$P/data/pglite/PG_VERSION is missing: the cloud is not on PGlite here, so there is nothing to copy"
  for f in "$P"/data/pglite.pre-cutover-*; do
    [ ! -e "$f" ] || refuse "$f exists: a cutover ran here before (upgrade-history.log); roll it back or clean up first"
  done
  settings="$(cloud_postgres_settings)"
  [ -z "$settings" ] || refuse "the cloud is already configured for PostgreSQL ($settings)"
  running "$CLOUD" || refuse "$CLOUD is not running$(cloud_exit_note): it must run on PGlite before the cutover"
  load_run_args
  for a in "${RUN_ARGV[@]}"; do
    case "$prev" in --network) net_arg="$a" ;; --env-file) envfile="$a" ;; esac
    case "$a" in --network=*) net_arg="${a#*=}" ;; --env-file=*) envfile="${a#*=}" ;; esac
    prev="$a"
  done
  [ "$envfile" = "$CLOUD_ENV" ] || refuse "$RUN_ARGS does not pass --env-file $CLOUD_ENV (upgrade-cloud.sh adds it)"
  case "$net_arg" in '' | "$OLD_NET") ;; *) refuse "$RUN_ARGS starts the cloud with --network $net_arg, not $OLD_NET: the plan does not cover that" ;; esac

  id="$(docker inspect -f '{{.Image}}' "$CLOUD")"
  want="$(docker image inspect -f '{{.Id}}' "$RUN_IMAGE" 2>/dev/null || true)"
  [ -n "$want" ] && [ "$id" = "$want" ] || refuse "$CLOUD runs the image $id, but $RUN_ARGS names $RUN_IMAGE (${want:-not on this host}): the copy tool must come from the image that wrote the data"
  docker exec "$CLOUD" test -f dist/cloud/db/copy-to-postgres-cli.js || refuse "the image $RUN_IMAGE has no copy tool (dist/cloud/db/copy-to-postgres-cli.js, #456)"

  running "$PG" || refuse "$PG is not running: step 1 first (pg-cutover.sh install)"
  [ "$(docker inspect -f '{{.Config.Image}}' "$PG")" = "$PG_IMAGE" ] || refuse "$PG does not run $PG_IMAGE"
  nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$PG")"
  case " $nets " in *" $NET "*) ;; *) refuse "$PG is not on the network $NET (it is on: $nets)" ;; esac
  [ -z "$(docker port "$PG")" ] || refuse "$PG publishes a port: it must publish none"
  if internal="$(docker network inspect -f '{{.Internal}}' "$HOLD_NET" 2>/dev/null)"; then
    [ "$internal" = true ] || refuse "the network $HOLD_NET exists but is not --internal: the held cloud of step h must reach only PostgreSQL (a founder removes it first: docker network rm $HOLD_NET)"
  fi
  [ -f "$PW_FILE" ] || refuse "$PW_FILE is missing"
  mode="$(stat -c %a "$PW_FILE")"
  case "$mode" in 600 | 400) ;; *) refuse "$PW_FILE has mode $mode: it must be 600 or 400 (chmod 600)" ;; esac
  rows="$(psql_role "$ROWS_SQL" 2>/dev/null | tr -d '[:space:]')" || refuse "cannot log in to $PG as $ROLE with $PW_FILE"
  [ "$rows" = 0 ] || refuse "the database $DBNAME in $PG holds ${rows:-an unknown number of} rows: the copy needs an empty one"
  if [ -z "$DRY" ]; then
    # B1 (#516): backup.sh on PostgreSQL runs pg-backup.sh. Without it the 6-hourly backup would stop the cloud and copy
    # data/ without the database.
    [ -f "$P/pg-backup.sh" ] && grep 'pg-backup\.sh' "$P/backup.sh" >/dev/null 2>&1 ||
      refuse "B1 is not installed: $P/backup.sh does not run pg-backup.sh (#516), so the backups would miss the database after the cutover"
  fi

  data_kb="$(du -sk "$P/data" | awk '{ print $1 }')"
  need=$((2 * data_kb + 6291456))
  [ "$need" -ge 31457280 ] || need=31457280
  free="$(df -Pk "$P" | awk 'NR == 2 { print $4 }')"
  [ "$free" -ge "$need" ] || refuse "not enough free space on the SSD ($P): $((free / 1024)) MB free, the cutover needs $((need / 1024)) MB"
  if [ -z "$DRY" ]; then
    need=$((data_kb + 1048576))
    [ "$need" -ge 52428800 ] || need=52428800
    require_backup_disk "$need"
    [ -d "$(dirname "$CUTOVER_ROOT")" ] || refuse "$(dirname "$CUTOVER_ROOT") is missing on the backup disk"
  fi

  if [ -z "$YES" ] && [ -z "$DRY" ]; then
    printf 'This stops the cloud for about 11 minutes and moves it to PostgreSQL. Type CUTOVER to go on: '
    answer=""
    IFS= read -r answer || true
    [ "$answer" = CUTOVER ] || refuse "not confirmed: nothing was changed"
  fi
  (cd "$LIVE_P" && check_idle "$CHECKED_IDLE") || exit $?
  BASE_TMP="$(mktemp)"
  if ! baseline >"$BASE_TMP" 2>/dev/null; then
    [ -n "$CHECKED_IDLE" ] || refuse "the admin API did not answer the baseline: run again, or with --i-checked-idle after checking the jobs and the inventory runs yourself"
    warn "no baseline (the admin API did not answer); going on because of --i-checked-idle"
    echo 'inventory_runs_running 0' >"$BASE_TMP"
  fi
  runs="$(sed -n 's/^inventory_runs_running //p' "$BASE_TMP")"
  [ "$runs" = 0 ] || refuse "an inventory run is RUNNING (${runs:-unknown}): wait until it finishes, then run this again"
}

do_cutover() {
  local code listed files since stop_t0 stop_s settings prev found out rc=0 a skip held_ok _
  local -a user_args=() nargv=() full_argv=() held_argv=()
  hold_backup_lock
  if [ -z "$DRY" ]; then
    [ -f "$P/lan-ip" ] || refuse "$P/lan-ip is missing"
    LAN_IP="$(cat "$P/lan-ip")"
  fi
  cutover_root
  if [ -n "$DRY" ]; then prepare_rehearsal; fi

  step a "checks: data, settings, image, PostgreSQL, disks, idle, baseline"
  cutover_checks
  T="$(stamp)"
  RECORDS="$CUTOVER_ROOT/$T"
  BK="$CUTOVER_ROOT/pre-cutover-$T"

  step b "pause the backups, save cloud.env and cloud-run.args"
  [ -n "$DRY" ] || pause_backups cutover
  mkdir -p "$RECORDS/baseline"
  cp "$BASE_TMP" "$RECORDS/baseline/summary.txt"
  rm -f "$BASE_TMP"
  BASE_TMP=""
  cp -p "$CLOUD_ENV" "$CLOUD_ENV.pre-cutover-$T"
  cp -p "$RUN_ARGS" "$RUN_ARGS.pre-cutover-$T"
  cmp -s "$CLOUD_ENV" "$CLOUD_ENV.pre-cutover-$T" && cmp -s "$RUN_ARGS" "$RUN_ARGS.pre-cutover-$T" || die "the saved copies of cloud.env and cloud-run.args differ from them"
  record "cutover $T image=$RUN_IMAGE result=started"

  step c "stop the cloud"
  stop_t0="$(date +%s)"
  PHASE=stopped
  docker stop -t 30 "$CLOUD" >/dev/null
  code="$(docker inspect -f '{{.State.ExitCode}}' "$CLOUD")"
  case "$code" in 0 | 143) ;; *) die "the cloud exited with code $code when stopped: $(cloud_exit_meaning "$code")" ;; esac

  step d "back up data/ to $BK"
  mkdir -p "$BK"
  write_manifest "$P/data" "$BK/SHA256SUMS"
  cp -a "$P/data/." "$BK/"
  verify_manifest "$BK" || die "the pre-cutover backup $BK does not match its SHA256SUMS"
  BACKUP_OK=1

  step e "a working copy of the backup's pglite for the copy tool"
  WORK="$P/cutover-work-$T"
  mkdir -p "$WORK"
  cp -a "$BK/pglite" "$WORK/pglite"
  listed="$(grep -cE '^[0-9a-f]+ [ *]\./pglite/' "$BK/SHA256SUMS" || true)"
  files="$(find "$WORK/pglite" -type f | wc -l | tr -d ' ')"
  [ "$listed" = "$files" ] || die "the working copy has $files files, the backup's manifest lists $listed under pglite/"

  step f "copy PGlite to PostgreSQL ($RUN_IMAGE on $NET)"
  prev=""
  for a in "${RUN_ARGV[@]}"; do
    if [ "$prev" = --user ]; then user_args=(--user "$a"); fi
    case "$a" in --user=*) user_args=("$a") ;; esac
    prev="$a"
  done
  (
    COPY_TARGET_URL="postgres://$ROLE:$(cat "$PW_FILE")@$PG:5432/$DBNAME"
    export COPY_TARGET_URL
    docker run --rm --network "$NET" ${user_args[@]+"${user_args[@]}"} -e COPY_TARGET_URL -v "$WORK:/copy" "$RUN_IMAGE" \
      node dist/cloud/db/copy-to-postgres-cli.js --from /copy/pglite --to-env COPY_TARGET_URL
  ) >"$RECORDS/copy-report.json" 2>"$RECORDS/copy.log" || rc=$?
  redact_urls <"$RECORDS/copy.log" >"$RECORDS/copy.log.new" && mv -f "$RECORDS/copy.log.new" "$RECORDS/copy.log"
  if [ "$rc" -ne 0 ]; then
    tail -n 20 "$RECORDS/copy.log" >&2
    die "the copy tool failed (exit $rc; report $RECORDS/copy-report.json)"
  fi
  grep -E '"outcome": ?"match"' "$RECORDS/copy-report.json" >/dev/null || die "the copy report does not say outcome match ($RECORDS/copy-report.json)"
  psql_role "$JOBS_SQL" >"$RECORDS/jobs-at-cutover.txt" || die "cannot read the listing and reply jobs from PostgreSQL after the copy"
  rm -rf -- "$WORK"
  WORK=""

  step g "switch: rename data/pglite, DATABASE_URL into cloud.env, --network $NET"
  PHASE=switched
  mv "$P/data/pglite" "$P/data/pglite.pre-cutover-$T"
  (
    umask 077
    {
      cat "$CLOUD_ENV"
      if [ -s "$CLOUD_ENV" ] && [ -n "$(tail -c 1 "$CLOUD_ENV")" ]; then echo; fi
      printf 'DATABASE_URL=postgres://%s:%s@%s:5432/%s\n' "$ROLE" "$(cat "$PW_FILE")" "$PG" "$DBNAME"
    } >"$CLOUD_ENV.new"
  )
  chmod 600 "$CLOUD_ENV.new"
  mv -f "$CLOUD_ENV.new" "$CLOUD_ENV"
  prev="" found=""
  for a in "${RUN_ARGV[@]}"; do
    if [ "$prev" = --network ]; then
      nargv+=("$NET")
      found=1
    elif [[ "$a" == --network=* ]]; then
      nargv+=("--network=$NET")
      found=1
    else
      nargv+=("$a")
    fi
    prev="$a"
  done
  [ -n "$found" ] || nargv+=(--network "$NET")
  RUN_ARGV=("${nargv[@]}")
  write_run_args "pg-cutover.sh cutover $T: --network $NET"
  settings="$(cloud_postgres_settings)"
  [ "$settings" = "$CLOUD_ENV" ] || die "after the switch, cloud_postgres_settings says '${settings}', not $CLOUD_ENV"

  # h, part 1 (owner decision 2026-12-14): held. The cloud starts on PostgreSQL without its published ports and only on
  # the --internal hold network, where PostgreSQL is its one peer: no box can reach it or claim a job, and it reaches no
  # GHL, webhook or dealer feed (on ml-net it could text a salesperson, and a rollback would then send that text again
  # from PGlite). It is checked through docker exec. A failure here stops and removes it (on_exit) and leaves no
  # marker: a rollback stays allowed.
  step h "start the cloud on PostgreSQL: held on $HOLD_NET (it reaches only $PG), checked, then reopened on $NET"
  docker rm "$CLOUD" >/dev/null
  hold_net_up
  full_argv=("${RUN_ARGV[@]}")
  skip="" found=""
  for a in "${full_argv[@]}"; do
    case "$skip" in
      port)
        skip=""
        continue
        ;;
      net)
        held_argv+=("$HOLD_NET")
        skip=""
        continue
        ;;
    esac
    case "$a" in
      -p | --publish) skip=port && continue ;;
      -p?* | --publish=* | -P | --publish-all | --publish-all=*) continue ;;
      --network | --net)
        held_argv+=(--network)
        skip=net found=1
        continue
        ;;
      --network=* | --net=*)
        held_argv+=("--network=$HOLD_NET")
        found=1
        continue
        ;;
    esac
    held_argv+=("$a")
  done
  [ -n "$found" ] && [ -z "$skip" ] || die "the cloud's arguments after the switch name no network: the held cloud must run on $HOLD_NET"
  PHASE=held
  RUN_ARGV=("${held_argv[@]}")
  since="$(now)"
  run_cloud "$RUN_IMAGE"
  RUN_ARGV=("${full_argv[@]}")
  started_on_pg "$since" "held on $HOLD_NET, no published port"
  held_ok=""
  for _ in $(seq 1 10); do
    if docker exec "$CLOUD" node -e "$CLOUD_HTTPS_JS" none /healthz >/dev/null 2>&1; then
      held_ok=1
      break
    fi
    sleep 2
  done
  [ -n "$held_ok" ] || die "the held cloud does not answer /healthz"
  lock_held
  log "held: the cloud runs on PostgreSQL on $HOLD_NET, unreachable for the boxes and with no route out; checks passed"
  if baseline >"$RECORDS/baseline/after.txt" 2>/dev/null; then
    if diff -u "$RECORDS/baseline/summary.txt" "$RECORDS/baseline/after.txt" >"$RECORDS/baseline/diff.txt"; then
      log "baseline: the admin API counts equal the ones before the stop"
    else
      warn "the admin API counts differ from the baseline ($RECORDS/baseline/diff.txt): check them before telling the dealership"
      cat "$RECORDS/baseline/diff.txt" >&2
    fi
  else
    warn "the admin API did not answer the baseline after the start: compare by hand ($RECORDS/baseline/summary.txt)"
  fi
  # h, part 2: reopened. The held cloud goes, then the point-of-no-return marker (durable, two records), then the cloud
  # on $NET with its ports; last, PostgreSQL leaves the hold network, which is removed.
  docker stop -t 30 "$CLOUD" >/dev/null
  docker rm "$CLOUD" >/dev/null
  PHASE=switched
  if [ -z "$DRY" ]; then
    printf '%s production work reopened on PostgreSQL (%s, image %s). From here a rollback needs a reconciliation and a separate founder approval.\n' "$(now)" "$PG" "$RUN_IMAGE" >"$RECORDS/production-reopened"
    record "cutover-reopened $T"
    log "the point-of-no-return marker is written ($RECORDS/production-reopened): from here no rollback to PGlite without a reconciliation"
  fi
  since="$(now)"
  run_cloud "$RUN_IMAGE"
  started_on_pg "$since" "on $NET with its published ports"
  wait_healthz || die "the cloud does not answer /healthz"
  lock_held
  stop_s=$(($(date +%s) - stop_t0))
  PHASE=""
  step_done
  log "cloud down (c to h): $stop_s s"
  if hold_net_down; then
    log "$PG left the hold network $HOLD_NET, which is removed"
  else
    warn "could not remove the hold network $HOLD_NET (docker network disconnect $HOLD_NET $PG; docker network rm $HOLD_NET): it is --internal, and the next run reuses it"
  fi

  if [ -n "$DRY" ]; then
    # A rehearsal folder has no backups/ on a backup disk, and pg-backup.sh wants MIN_FREE_GB (50 GB) free there.
    step i "pg-backup.sh skipped on a dry run"
    log "step i is skipped on a dry run: pg-backup.sh has its own rehearsal (#465) and runs with the cloud up, outside the stop time (c to h)"
  else
    step i "backups back on; one pg-backup.sh now"
    # pg-backup.sh takes backup.lock itself: let go of it first, or the backup refuses.
    release_backup_lock
    resume_backups
    out="$(bash "$PG_BACKUP_SCRIPT" 2>&1)" || rc=$?
    printf '%s\n' "$out" | tee "$RECORDS/pg-backup.out"
    if ! grep -E ' backup backups/pg-[^ ]+ ok' "$RECORDS/pg-backup.out" >/dev/null; then
      warn "pg-backup.sh did not report a backup (exit $rc): run it again by hand before the next window closes; the cloud runs on PostgreSQL"
      rc=1
    fi
  fi

  step j "record"
  step_done
  record "cutover $T image=$RUN_IMAGE result=ok stop_seconds=$stop_s"
  {
    printf '%s\n' "${TIMINGS[@]}"
    echo "stop c to h: $stop_s"
  } >"$RECORDS/timings.txt"
  log "the cutover is done: the cloud runs on PostgreSQL ($PG). Stop time c to h: $stop_s s. Records: $RECORDS"
  [ -n "$DRY" ] || log "next: the verification in docs/ops/POSTGRES_CUTOVER.md, and the database line in docs/ops/DEPLOYMENT.md"
  [ -z "$DRY" ] || log "rehearsal: the times above go on #480; a founder removes the rehearsal (docker rm -f $CLOUD $PG; docker volume rm $VOL; docker network rm $NET; $P)"
  return "$rc"
}

# === rollback ==========================================================================================================
pglite_matches() {
  local bk="$1" dir="$2" sums listed files ok=1
  sums="$(mktemp)"
  { grep -E '^[0-9a-f]+ [ *]\./pglite/' "$bk/SHA256SUMS" || true; } | sed -E 's#^([0-9a-f]+) ([ *])\./pglite/#\1 \2./#' >"$sums"
  listed="$(wc -l <"$sums" | tr -d ' ')"
  files="$(find "$dir" -type f | wc -l | tr -d ' ')"
  if [ "$listed" -gt 0 ] && [ "$listed" = "$files" ] && (cd "$dir" && sha256sum -c --strict "$sums" >/dev/null 2>&1); then ok=0; fi
  rm -f "$sums"
  return "$ok"
}

do_rollback() {
  local pre_env pre_args old plan saved jobs past answer since line t0 cur newest later
  hold_backup_lock
  if [ -z "$DRY" ]; then
    [ -f "$P/lan-ip" ] || refuse "$P/lan-ip is missing"
    LAN_IP="$(cat "$P/lan-ip")"
  fi
  T="$TO"
  [ -n "$T" ] || T="$({ grep -E '^[^ ]+ cutover [0-9]{8}-[0-9]{6} ' "$HISTORY" 2>/dev/null || true; } | tail -n 1 | awk '{ print $3 }')"
  [ -n "$T" ] || refuse "no cutover is recorded in $HISTORY: nothing to roll back (name one with --to <time>)"
  # The rollback boundary across cutovers: never back to an older cutover's PGlite past a later reopen or cutover.
  later="$({ grep -E '^[^ ]+ cutover-reopened [0-9]{8}-[0-9]{6}$' "$HISTORY" 2>/dev/null || true; } | awk -v t="$T" '$3 > t { print $3 }' | sort | tail -n 1)"
  [ -z "$later" ] || refuse "production work reopened on PostgreSQL after a later cutover $later (cutover-reopened in $HISTORY): rolling back to $T would return to stale data. It needs a reconciliation of what ran on PostgreSQL and a separate founder approval (docs/ops/POSTGRES_CUTOVER.md, \"Rolling back to PGlite\"). Nothing was changed"
  newest="$({ grep -E '^[^ ]+ cutover [0-9]{8}-[0-9]{6} ' "$HISTORY" 2>/dev/null || true; } | awk '{ print $3 }' | sort | tail -n 1)"
  [ "$T" = "$newest" ] || refuse "rollback --to $T: $T is not the newest cutover in $HISTORY (the newest is ${newest:-none recorded}): rolling back past a later cutover would return to stale data. It needs a reconciliation and a separate founder approval. Nothing was changed"
  pre_env="$CLOUD_ENV.pre-cutover-$T"
  pre_args="$RUN_ARGS.pre-cutover-$T"
  [ -f "$pre_env" ] && [ -f "$pre_args" ] || refuse "$pre_env or $pre_args is missing: not a cutover this script made"
  old="$P/data/pglite.pre-cutover-$T"
  [ -d "$old" ] || [ -n "$(cloud_postgres_settings)" ] || refuse "nothing to roll back: no $old and no DATABASE_URL"
  cutover_root
  # The rollback boundary (owner decision 2026-12-14), checked first: once production work reopened on PostgreSQL, a
  # rollback would return to stale data. There is no flag that skips this.
  RECORDS="$CUTOVER_ROOT/$T"
  [ -d "$RECORDS" ] || refuse "the cutover records $RECORDS cannot be read, so no one can tell whether production work reopened on PostgreSQL. Nothing was changed"
  if [ -e "$RECORDS/production-reopened" ] || grep -E "^[^ ]+ cutover-reopened $T\$" "$HISTORY" >/dev/null 2>&1; then
    refuse "production work reopened on PostgreSQL after the cutover $T ($RECORDS/production-reopened): rolling back now would return to stale data. It needs a reconciliation of what ran on PostgreSQL and a separate founder approval (docs/ops/POSTGRES_CUTOVER.md, \"Rolling back to PGlite\"). Nothing was changed"
  fi
  BK="$CUTOVER_ROOT/pre-cutover-$T"
  verify_manifest "$BK" || refuse "the pre-cutover backup $BK is missing or does not match its SHA256SUMS"
  if [ -d "$old" ] && pglite_matches "$BK" "$old"; then
    plan=rename
    log "data/pglite.pre-cutover-$T matches the pre-cutover backup: it is renamed back"
  else
    plan=copy
    log "data/pglite.pre-cutover-$T does not match the pre-cutover backup (or is gone): pglite/ is copied from $BK"
  fi
  cur="$RUN_ARGS"
  RUN_ARGS="$pre_args" load_run_args
  RUN_ARGS="$cur"
  docker image inspect -f '{{.Id}}' "$RUN_IMAGE" >/dev/null 2>&1 || refuse "the old image $RUN_IMAGE is not on this host"

  # The point of no return (docs/ops/POSTGRES_CUTOVER.md, "Rolling back to PGlite").
  saved="$CUTOVER_ROOT/$T/jobs-at-cutover.txt"
  [ -f "$saved" ] || refuse "$saved is missing, so no one can tell whether a listing or reply job advanced since the cutover. A rollback needs a reconciliation and a separate founder approval. Nothing was changed"
  jobs="$(psql_role "$JOBS_SQL" 2>/dev/null)" || refuse "PostgreSQL does not answer, so no one can tell whether a box claimed a listing or reply job since the cutover. A rollback needs a reconciliation and a separate founder approval. Nothing was changed"
  past="$(printf '%s\n' "$jobs" | claimed_since "$saved")"
  [ -z "$past" ] || refuse "past the point of no return: listing or reply jobs advanced on PostgreSQL since the cutover: $past. PGlite does not know what was posted or sent; this needs a reconciliation and a separate founder approval (docs/ops/POSTGRES_CUTOVER.md). Nothing was changed"
  log "no listing or reply job advanced on PostgreSQL since the cutover, and production work never reopened there"
  if [ -z "$YES" ] && [ -z "$DRY" ]; then
    printf 'This stops the cloud and starts it on PGlite as it was at %s. Type ROLLBACK to go on: ' "$T"
    answer=""
    IFS= read -r answer || true
    [ "$answer" = ROLLBACK ] || refuse "not confirmed: nothing was changed"
  fi

  t0="$(date +%s)"
  PHASE=rollback
  [ -n "$DRY" ] || pause_backups rollback-cutover
  if docker inspect -f '{{.State.Running}}' "$CLOUD" >/dev/null 2>&1; then
    if running "$CLOUD"; then docker stop -t 30 "$CLOUD" >/dev/null; fi
    if jobs="$(psql_role "$JOBS_SQL" 2>/dev/null)"; then
      past="$(printf '%s\n' "$jobs" | claimed_since "$saved")"
      if [ -n "$past" ]; then
        docker start "$CLOUD" >/dev/null || true
        PHASE=""
        die "a box claimed $past while the cloud was stopping: the cloud runs on PostgreSQL again; roll forward"
      fi
    fi
    docker rm "$CLOUD" >/dev/null
  fi
  mv -f "$CLOUD_ENV" "$CLOUD_ENV.postgres-$T"
  mv -f "$RUN_ARGS" "$RUN_ARGS.postgres-$T"
  cp -p "$pre_env" "$CLOUD_ENV"
  cp -p "$pre_args" "$RUN_ARGS"
  [ -z "$(cloud_postgres_settings)" ] || die "the cloud is still configured for PostgreSQL after putting the settings back: $(cloud_postgres_settings)"
  if [ -e "$P/data/pglite" ]; then
    mv "$P/data/pglite" "$P/data/pglite.stray-$T"
    warn "a data/pglite made since the cutover was moved to data/pglite.stray-$T"
  fi
  if [ "$plan" = rename ]; then
    mv "$old" "$P/data/pglite"
  else
    if [ -d "$old" ]; then mv "$old" "$P/data/pglite.mismatch-$T"; fi
    cp -a "$BK/pglite" "$P/data/pglite"
  fi
  load_run_args
  since="$(now)"
  run_cloud "$RUN_IMAGE"
  wait_listening "$since" || die "the cloud did not start on PGlite$(cloud_exit_note)"
  line="$(listening_line "$since")"
  case "$line" in *'"db":"pglite"'*'"migrations_applied":[]'* | *'"migrations_applied":[]'*'"db":"pglite"'*) ;; *) die "the cloud did not start on the old PGlite data: $line" ;; esac
  wait_healthz || die "the cloud does not answer /healthz"
  PHASE=""
  if [ -f "$CUTOVER_ROOT/$T/baseline/summary.txt" ] && baseline >"$CUTOVER_ROOT/$T/baseline/after-rollback.txt" 2>/dev/null; then
    if diff -u "$CUTOVER_ROOT/$T/baseline/summary.txt" "$CUTOVER_ROOT/$T/baseline/after-rollback.txt" >"$CUTOVER_ROOT/$T/baseline/diff-rollback.txt"; then
      log "baseline: the admin API counts equal the ones before the cutover"
    else
      warn "the admin API counts differ from the baseline ($CUTOVER_ROOT/$T/baseline/diff-rollback.txt)"
    fi
  else
    warn "no baseline comparison after the rollback: check the dashboard by hand"
  fi
  resume_backups
  record "rollback-cutover $T result=ok"
  log "rollback to PGlite ($T): $(($(date +%s) - t0)) s"
  log "$PG and its volume $VOL are left as they are, for the investigation; a founder removes them later"
  [ -z "$DRY" ] || log "rehearsal names to remove when done: $CLOUD $PG (docker rm -f), the volume $VOL, the network $NET, and $P"
}

case "$CMD" in
  install) do_install ;;
  cutover) do_cutover ;;
  rollback) do_rollback ;;
esac
