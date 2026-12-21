#!/usr/bin/env bash
# Usage: DRILL_PG_CONTAINER=<isolated PostgreSQL container> bash pg-restore-drill.sh [pg-<time> | backups/pg-<time>[/pg-<time>.dump]]
# The restore drill for pg-backup.sh's backups (issue #465, docs/ops/POSTGRES_BACKUPS.md, "The restore drill"): proves
# that a backup restores, on a PostgreSQL server that is not the live one, into a throwaway database it removes again.
# Default: the newest backups/pg-<time>. It never stops, starts or changes a container, and never writes to the live
# database or to the source.
#   1. Checks, nothing created if one fails (exit 2): DRILL_PG_CONTAINER names a running container that is not the live
#      PostgreSQL container (PG_CONTAINER, by name or id), not the cloud's own container (CLOUD_CONTAINER, default
#      meta-lister-cloud, by name or id), runs a postgres image, and is not the server the cloud's DATABASE_URL names (cloud.env);
#      the throwaway database has a plain name that is not the live database (PG_DATABASE), the source, postgres or a
#      template; the backup exists. A network that is not --internal, or a published port, is warned about.
#   2. pg_restore --list must read the dump, then the folder must match its SHA256SUMS (exit 1 if not; nothing created).
#   3. CREATE DATABASE <throwaway> TEMPLATE template0 (exit 2 if it cannot be made: a database that already exists is
#      never used and never dropped), then pg_restore --exit-on-error --no-owner --no-privileges into it.
#   4. The row count of every table in it; every table the dump holds data for must be there. With
#      DRILL_SOURCE_DATABASE (a database that has not changed since the dump: a copy, or the live one with the cloud
#      stopped) the counts are compared table by table. The source is read only through read-only transactions
#      (PGOPTIONS default_transaction_read_only=on, handed over by name). Any difference: exit 1.
#   5. The timings, then the throwaway database is dropped (WITH (FORCE)); on a failure or an interruption too.
# Settings (environment): DRILL_PG_CONTAINER (required), DRILL_PG_USER (postgres: a role that may create databases,
# reached over the container's local socket, as docker exec psql does), DRILL_DATABASE (drill_<time>),
# DRILL_SOURCE_DATABASE, DRILL_SOURCE_CONTAINER (DRILL_PG_CONTAINER), DRILL_SOURCE_USER (DRILL_PG_USER); PG_CONTAINER
# (meta-lister-postgres) and PG_DATABASE (metalister) name the live ones; META_LISTER_PILOT_DIR (~/meta-lister-pilot).
# Exit 0 restored and checked, 1 the drill failed (the backup, the restore or the counts), 2 refused.
set -euo pipefail
umask 077
P="${META_LISTER_PILOT_DIR:-$HOME/meta-lister-pilot}"
DRILL="${DRILL_PG_CONTAINER:-}"
DRILL_USER="${DRILL_PG_USER:-postgres}"
PG_CONTAINER="${PG_CONTAINER:-meta-lister-postgres}"
CLOUD_CONTAINER="${CLOUD_CONTAINER:-meta-lister-cloud}"
PG_DATABASE="${PG_DATABASE:-metalister}"
DB="${DRILL_DATABASE:-drill_$(date +%Y%m%d_%H%M%S)}"
SRC_DB="${DRILL_SOURCE_DATABASE:-}"
SRC="${DRILL_SOURCE_CONTAINER:-$DRILL}"
SRC_USER="${DRILL_SOURCE_USER:-$DRILL_USER}"
# The rows of every ordinary table, "<schema>.<table>|<rows>", without the system schemas.
COUNT_SQL="SELECT n.nspname || '.' || c.relname || '|' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1"

started="$(date +%s)"
CREATED=""
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pg-drill.XXXXXX")"
say() { echo "$(date -Is) $*"; }
refuse() {
  say "drill REFUSED: $1 (nothing was created or restored)"
  exit 2
}
fail() {
  say "drill FAILED: $1"
  exit 1
}
# The last lines a tool said on stderr.
said() { if [ -s "$WORK/err" ]; then printf ': %s' "$(tail -n 3 "$WORK/err" | tr '\n' ' ')"; fi; }
psql_drill() { docker exec "$DRILL" psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$DRILL_USER" "$@"; }
since() { echo $(($(date +%s) - $1)); }
drop_throwaway() {
  CREATED=""
  if psql_drill -d postgres -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null 2>"$WORK/err"; then
    say "dropped the throwaway database $DB"
    return 0
  fi
  say "drill FAILED: could not drop the throwaway database $DB in $DRILL$(said). Drop it by hand: docker exec $DRILL psql -U $DRILL_USER -d postgres -c 'DROP DATABASE $DB WITH (FORCE)'"
  return 1
}
on_exit() {
  local code=$?
  trap - EXIT
  if [ -n "$CREATED" ] && ! drop_throwaway && [ "$code" -eq 0 ]; then code=1; fi
  rm -rf -- "$WORK"
  exit "$code"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- 1. Checks: nothing is created if one fails. ---
[ $# -le 1 ] || refuse "one backup at most: pg-<time>, backups/pg-<time> or its .dump file"
[ -n "$DRILL" ] || refuse "name the isolated PostgreSQL container to restore into: DRILL_PG_CONTAINER=<container> (never the live $PG_CONTAINER)"
[[ "$DB" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || refuse "'$DB' is not a plain database name (lower-case letters, digits and _)"
case "$DB" in postgres | template0 | template1) refuse "$DB is one of PostgreSQL's own databases: name a throwaway one" ;; esac
[ "$DB" != "$PG_DATABASE" ] || refuse "$DB is the live database's name: the drill restores into a throwaway database only"
[ -z "$SRC_DB" ] || [ "$DB" != "$SRC_DB" ] || refuse "$DB is the source database: the drill restores into a throwaway database only"
command -v docker >/dev/null || refuse "docker is not installed or not on PATH"
drill_id="$(docker inspect -f '{{.Id}}' "$DRILL" 2>/dev/null || true)"
[ -n "$drill_id" ] || refuse "there is no container $DRILL"
live_id="$(docker inspect -f '{{.Id}}' "$PG_CONTAINER" 2>/dev/null || true)"
if [ "$DRILL" = "$PG_CONTAINER" ] || { [ -n "$live_id" ] && [ "$drill_id" = "$live_id" ]; }; then
  refuse "$DRILL is the live PostgreSQL container ($PG_CONTAINER): restore into an isolated one"
fi
# Never the cloud's own container (seen 2026-12-12: it only drew warnings, then pg_restore ran inside it), and only a
# postgres image: the drill writes into whatever server it is given.
cloud_id="$(docker inspect -f '{{.Id}}' "$CLOUD_CONTAINER" 2>/dev/null || true)"
if [ "$DRILL" = "$CLOUD_CONTAINER" ] || { [ -n "$cloud_id" ] && [ "$drill_id" = "$cloud_id" ]; }; then
  refuse "$DRILL is the cloud's own container ($CLOUD_CONTAINER): restore into an isolated PostgreSQL container"
fi
image="$(docker inspect -f '{{.Config.Image}}' "$DRILL" 2>/dev/null || true)"
case "${image##*/}" in
  postgres | postgres:* | postgres@*) ;;
  *) refuse "$DRILL runs ${image:-an unknown image}, not a postgres image: restore into an isolated PostgreSQL container" ;;
esac
# The server in the cloud's DATABASE_URL (its host part only; the address and its password are never printed).
url_host=""
if [ -f "$P/cloud.env" ]; then
  url="$(sed -n 's/^[[:space:]]*DATABASE_URL=//p' "$P/cloud.env" | tail -n 1)"
  url="${url%$'\r'}"
  url="${url#\"}"
  url="${url%\"}"
  url="${url#\'}"
  url="${url%\'}"
  if [ -n "$url" ]; then
    url_host="${url#*://}"
    url_host="${url_host%%/*}"
    url_host="${url_host##*@}"
    url_host="${url_host%%[:?]*}"
  fi
  url=""
fi
if [ -n "$url_host" ] && { [ "$url_host" = "$DRILL" ] || [ "$(docker inspect -f '{{.Id}}' "$url_host" 2>/dev/null || true)" = "$drill_id" ]; }; then
  refuse "the cloud's DATABASE_URL points at $DRILL ($P/cloud.env): that is the live server; restore into an isolated one"
fi
[ "$(docker inspect -f '{{.State.Running}}' "$DRILL" 2>/dev/null || true)" = true ] || refuse "$DRILL is not running"
if [ -n "$SRC_DB" ]; then
  [ "$(docker inspect -f '{{.State.Running}}' "$SRC" 2>/dev/null || true)" = true ] || refuse "the source container $SRC is not running"
fi
# The restored copy holds the dealership's data: say so when the server can be reached from outside its own network.
for net in $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$DRILL" 2>/dev/null || true); do
  if [ "$(docker network inspect -f '{{.Internal}}' "$net" 2>/dev/null || true)" != true ]; then
    say "WARNING: $net is not an internal network (docker network create --internal); $DRILL is on it and will hold a copy of the live data"
  fi
done
ports="$(docker inspect -f '{{json .HostConfig.PortBindings}}' "$DRILL" 2>/dev/null || true)"
case "$ports" in '' | '{}' | null) ;; *) say "WARNING: $DRILL publishes a port ($ports); whoever reaches it can try the restored copy of the live data" ;; esac

# The backup: the newest backups/pg-<time>, or the one named.
if [ $# -eq 0 ]; then
  NAME="$(find "$P/backups/" -mindepth 1 -maxdepth 1 -type d -name 'pg-*' -printf '%f\n' 2>/dev/null | grep -E '^pg-[0-9]{8}-[0-9]{6}$' | LC_ALL=C sort | tail -n 1 || true)"
  [ -n "$NAME" ] || refuse "no backup to restore: no backups/pg-<time> folder in $P/backups"
  FOLDER="$P/backups/$NAME"
else
  if [ -d "$1" ]; then
    FOLDER="${1%/}"
  elif [ -f "$1" ] && [[ "$1" == *.dump ]]; then
    FOLDER="$(dirname -- "$1")"
  else
    FOLDER="$(basename -- "${1%/}")"
    FOLDER="$P/backups/${FOLDER%.dump}"
  fi
  NAME="$(basename -- "$FOLDER")"
  [ -d "$FOLDER" ] || refuse "no backup $NAME in $P/backups"
fi
[[ "$NAME" =~ ^pg-[0-9]{8}-[0-9]{6}$ ]] || refuse "$FOLDER is not a pg-backup.sh backup (backups/pg-<time>)"
DUMP="$FOLDER/$NAME.dump"
[ -f "$DUMP" ] || refuse "$FOLDER has no $NAME.dump"
LABEL="$FOLDER"
if [ "$FOLDER" -ef "$P/backups/$NAME" ]; then LABEL="backups/$NAME"; fi
info() { awk -v k="$1" 'index($0, k "=") == 1 { print substr($0, length(k) + 2); exit }' "$FOLDER/INFO" 2>/dev/null || true; }
say "drill: $LABEL (database $(info database), made $(info started_at)) into the throwaway database $DB on $DRILL"

# --- 2. The dump reads back and matches its manifest. ---
t0="$(date +%s)"
toc="$(docker exec -i "$DRILL" pg_restore --list <"$DUMP" 2>"$WORK/err")" || fail "pg_restore --list cannot read $LABEL/$NAME.dump$(said)"
t_list="$(since "$t0")"
printf '%s\n' "$toc" | awk '$4 == "TABLE" && $5 == "DATA" { print $6 "." $7 }' | LC_ALL=C sort -u >"$WORK/toc"
toc=""
n_toc="$(wc -l <"$WORK/toc" | tr -d ' ')"
[ "$n_toc" -gt 0 ] || fail "the dump holds no table data (pg_restore --list)"
say "pg_restore --list: $n_toc tables with data (${t_list} s)"
t0="$(date +%s)"
[ -s "$FOLDER/SHA256SUMS" ] || fail "$LABEL has no SHA256SUMS manifest: it cannot be checked"
(cd "$FOLDER" && sha256sum -c --strict --quiet SHA256SUMS >/dev/null 2>&1) || fail "$LABEL does not match its SHA256SUMS manifest: it changed after it was written"
listed="$(wc -l <"$FOLDER/SHA256SUMS" | tr -d ' ')"
files="$(cd "$FOLDER" && find . -type f ! -path ./SHA256SUMS | wc -l | tr -d ' ')"
[ "$listed" -eq "$files" ] || fail "$LABEL has $files files, its SHA256SUMS lists $listed"
t_sums="$(since "$t0")"
say "SHA256SUMS checked: $files files (${t_sums} s)"

# --- 3. The restore, into a database only this drill made. ---
psql_drill -d postgres -c "CREATE DATABASE $DB TEMPLATE template0" >/dev/null 2>"$WORK/err" ||
  refuse "cannot create the throwaway database $DB in $DRILL$(said)"
CREATED=1
say "created $DB in $DRILL"
t0="$(date +%s)"
docker exec -i "$DRILL" pg_restore --exit-on-error --no-owner --no-privileges -U "$DRILL_USER" -d "$DB" <"$DUMP" 2>"$WORK/err" ||
  fail "pg_restore failed (exit $?) restoring $LABEL into $DB$(said)"
t_restore="$(since "$t0")"
if [ -s "$WORK/err" ]; then say "pg_restore said$(said)"; fi
say "restored $LABEL into $DB (${t_restore} s)"

# --- 4. Counts: every table of the dump is there; the same rows as the source, when one is given. ---
t0="$(date +%s)"
psql_drill -d "$DB" -c "$COUNT_SQL" >"$WORK/restored.raw" 2>"$WORK/err" || fail "cannot count the rows in $DB$(said)"
LC_ALL=C sort "$WORK/restored.raw" >"$WORK/restored"
awk -F'|' '{ print "  " $1 " " $2 }' "$WORK/restored"
cut -d'|' -f1 "$WORK/restored" | LC_ALL=C sort >"$WORK/restored.tables"
missing="$(LC_ALL=C comm -23 "$WORK/toc" "$WORK/restored.tables" | tr '\n' ' ')"
[ -z "${missing// /}" ] || fail "missing after the restore: ${missing% }"
n_tables="$(wc -l <"$WORK/restored" | tr -d ' ')"
rows="$(awk -F'|' '{ s += $2 } END { printf "%.0f\n", s }' "$WORK/restored")"
if [ -n "$SRC_DB" ]; then
  PGOPTIONS='-c default_transaction_read_only=on' docker exec -e PGOPTIONS "$SRC" psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$SRC_USER" -d "$SRC_DB" -c "$COUNT_SQL" >"$WORK/source" 2>"$WORK/err" ||
    fail "cannot count the rows of the source $SRC_DB in $SRC$(said)"
  [ -s "$WORK/source" ] || fail "the source $SRC_DB in $SRC has no tables"
  differences="$(awk -F'|' '
    NR == FNR { src[$1] = $2; next }
    { seen[$1] = 1
      if (!($1 in src)) print $1 ": " $2 " restored, not in the source"
      else if (src[$1] != $2) print $1 ": " $2 " restored, " src[$1] " in the source" }
    END { for (t in src) if (!(t in seen)) print t ": not restored, " src[t] " in the source" }' "$WORK/source" "$WORK/restored")"
  if [ -n "$differences" ]; then
    printf '%s\n' "$differences" | while IFS= read -r line; do say "  $line"; done
    fail "the row counts differ from the source $SRC_DB in $SRC ($(printf '%s\n' "$differences" | wc -l | tr -d ' ') tables)"
  fi
  compared="row counts match the source $SRC_DB in $SRC: $n_tables tables"
else
  compared="row counts not compared with a source (DRILL_SOURCE_DATABASE: a database that has not changed since the dump)"
fi
t_counts="$(since "$t0")"
say "every table the dump holds data for is there: $n_tables tables, $rows rows (${t_counts} s)"
say "$compared"
say "timings: list ${t_list} s, checksums ${t_sums} s, restore ${t_restore} s, counts ${t_counts} s, total $(since "$started") s"

# --- 5. The throwaway database goes; only then is the drill a success. ---
drop_throwaway || exit 1
say "drill $LABEL ok: it restores, $n_tables tables, $rows rows"
