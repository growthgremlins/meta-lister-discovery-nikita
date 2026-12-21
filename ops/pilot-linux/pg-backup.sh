#!/usr/bin/env bash
# Usage: bash pg-backup.sh
# Online backup of the cloud's PostgreSQL database to the backup disk (issue #465, docs/ops/POSTGRES_BACKUPS.md). The
# cloud keeps running: pg_dump reads one consistent snapshot while the cloud writes (rehearsal on cloudhost,
# 2026-12-12: 4.45 GB in 270 s). Installed as ~/meta-lister-pilot/pg-backup.sh with backup-drive.sh (#455) beside it;
# crontab, for example: 30 */6 * * * ~/meta-lister-pilot/pg-backup.sh >> ~/meta-lister-pilot/pg-backup.log 2>&1
#   1. Checks, nothing written if one fails (exit 2): no other backup holds backup.lock (the one backup.sh takes); no
#      upgrade-cloud.sh, rollback-cloud.sh or compact-cloud-db.sh is running (a migration waits for pg_dump's locks);
#      the backup disk ($P/backup-drive, backup-drive.sh) is mounted and backups/ is the link to it; the PostgreSQL
#      container runs and answers; the backup disk has room for the database plus MIN_FREE_GB.
#   2. pg_dump -Fc inside the PostgreSQL container (its own pg_dump, the server's version) into
#      backups/.incoming-pg-<time>/pg-<time>.dump on the backup disk; pg_restore --list must read it back.
#   3. INFO (versions, sizes, times; no secret) and SHA256SUMS; sync; SHA256SUMS checked; renamed to backups/pg-<time>.
#   4. Only then "<date> backup backups/pg-<time> ok" and status/backup.json (the shape backup.sh writes, #455/#453,
#      with cloud_stopped_seconds 0). A failure removes the half-written folder and writes result "failed".
#   5. Retention of the pg-* folders only: the KEEP_PG_NEWEST newest (4), every one younger than KEEP_PG_HOURS (24) and
#      the newest of each day for KEEP_PG_DAYS (7) days. A failed removal is logged and does not undo the backup.
# Settings (environment, all optional): META_LISTER_PILOT_DIR (default ~/meta-lister-pilot; a rehearsal gives its own
# folder so the live status/backup.json is not touched), PG_CONTAINER (meta-lister-postgres), PG_DATABASE (metalister),
# PG_USER (metalister), PG_PASSWORD_FILE (default $P/postgres-password, mode 600 or 400; only when the container does
# not let its local socket in without one), MIN_FREE_GB (50), PG_LOCK_WAIT_SECONDS (60), KEEP_PG_*; NOW (seconds) for
# tests. The password goes to the container by name (docker exec -e PGPASSWORD), never in an argument or a log.
# Exit 0 done, 1 failed, 2 refused.
set -euo pipefail
umask 077
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
P="${META_LISTER_PILOT_DIR:-$HOME/meta-lister-pilot}"
# shellcheck source=backup-drive.sh
source "$DIR/backup-drive.sh"

PG_CONTAINER="${PG_CONTAINER:-meta-lister-postgres}"
PG_DATABASE="${PG_DATABASE:-metalister}"
PG_USER="${PG_USER:-metalister}"
PG_PASSWORD_FILE="${PG_PASSWORD_FILE:-$P/postgres-password}"
MIN_FREE_GB="${MIN_FREE_GB:-50}"
PG_LOCK_WAIT_SECONDS="${PG_LOCK_WAIT_SECONDS:-60}"
KEEP_PG_NEWEST="${KEEP_PG_NEWEST:-4}"
KEEP_PG_HOURS="${KEEP_PG_HOURS:-24}"
KEEP_PG_DAYS="${KEEP_PG_DAYS:-7}"

ts="$(date +%Y%m%d-%H%M%S)"
NAME="pg-$ts"
STATUS="$P/status/backup.json"
INCOMING="$P/backups/.incoming-$NAME"
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ERR=""
PHASE=checks
mkdir -p "$P/status"

json_str() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  printf '%s' "${s//$'\t'/ }"
}
# status <result> <detail> [bytes]: status/backup.json, written whole then renamed.
status() {
  local tmp="$STATUS.tmp"
  printf '{"result":"%s","backup":"backups/%s","started_at":"%s","finished_at":"%s","cloud_stopped_seconds":0,"bytes":%s,"backup_disk_free_kb":%s,"detail":"%s"}\n' \
    "$1" "$NAME" "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${3:-null}" "$(backup_drive_free_kb 2>/dev/null || echo null)" "$(json_str "$2")" >"$tmp"
  mv -f "$tmp" "$STATUS"
}
refuse() {
  echo "$(date -Is) pg-backup REFUSED: $1 (nothing was written; the cloud was not touched)"
  status refused "$1"
  exit 2
}
fail() {
  PHASE=handled
  rm -rf -- "$INCOMING"
  echo "$(date -Is) pg-backup FAILED: $1 (the half-written backup was removed; the cloud was not touched)"
  status failed "$1"
  exit 1
}
# The last lines of what a tool said on stderr (pg_dump and psql never print the password).
said() { if [ -n "$ERR" ] && [ -s "$ERR" ]; then printf ': %s' "$(tail -n 3 "$ERR" | tr '\n' ' ')"; fi; }
on_exit() {
  local code=$?
  trap - EXIT
  if [ "$code" -ne 0 ] && [ "$PHASE" = writing ]; then
    rm -rf -- "$INCOMING"
    echo "$(date -Is) pg-backup FAILED: stopped part way (exit $code); the half-written backup was removed"
    status failed "stopped part way (exit $code)" || true
  fi
  if [ -n "$ERR" ]; then rm -f -- "$ERR"; fi
  exit "$code"
}
trap on_exit EXIT

exec 9>"$P/backup.lock"
if ! flock -n 9; then
  echo "$(date -Is) pg-backup REFUSED: another backup is still running (backup.lock)"
  exit 2
fi

for n in "$MIN_FREE_GB" "$PG_LOCK_WAIT_SECONDS" "$KEEP_PG_NEWEST" "$KEEP_PG_HOURS" "$KEEP_PG_DAYS"; do
  case "$n" in "" | *[!0-9]*) refuse "MIN_FREE_GB, PG_LOCK_WAIT_SECONDS and KEEP_PG_* must be whole numbers" ;; esac
done
[ "$KEEP_PG_NEWEST" -ge 1 ] || refuse "KEEP_PG_NEWEST must be at least 1"
command -v pgrep >/dev/null || refuse "pgrep is missing: cannot tell whether an upgrade is running"
if busy="$(pgrep -f -a -- '(upgrade-cloud|rollback-cloud|compact-cloud-db)\.sh' 2>/dev/null)"; then
  script="an upgrade, rollback or compaction"
  if [[ "$busy" =~ (upgrade-cloud|rollback-cloud|compact-cloud-db)\.sh ]]; then script="${BASH_REMATCH[0]}"; fi
  refuse "$script is running (a migration would wait for the dump's locks): run this again after it ends"
fi
if why="$(backup_drive_problem)"; then refuse "$why"; fi
command -v docker >/dev/null || refuse "docker is not installed or not on PATH"
[ "$(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null || true)" = true ] || refuse "the PostgreSQL container $PG_CONTAINER is not running"

EXEC_ENV=()
if [ -e "$PG_PASSWORD_FILE" ]; then
  mode="$(stat -c %a "$PG_PASSWORD_FILE")"
  case "$mode" in 600 | 400) ;; *) refuse "$PG_PASSWORD_FILE must be mode 600 or 400, it is $mode: chmod 600 it" ;; esac
  PGPASSWORD=""
  IFS= read -r PGPASSWORD <"$PG_PASSWORD_FILE" || true
  [ -n "$PGPASSWORD" ] || refuse "$PG_PASSWORD_FILE is empty"
  export PGPASSWORD
  EXEC_ENV=(-e PGPASSWORD)
fi
pg() { docker exec ${EXEC_ENV[@]+"${EXEC_ENV[@]}"} "$PG_CONTAINER" "$@"; }

ERR="$(mktemp "${TMPDIR:-/tmp}/pg-backup.XXXXXX")"
answer="$(pg psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DATABASE" -c "SELECT pg_database_size(current_database()), current_setting('server_version_num')" 2>"$ERR")" ||
  refuse "cannot read the size of the database $PG_DATABASE in $PG_CONTAINER as $PG_USER$(said)"
db_bytes="${answer%%|*}"
server_version="${answer#*|}"
case "$db_bytes" in "" | *[!0-9]*) refuse "cannot read the size of the database $PG_DATABASE (psql answered something else)" ;; esac
pg_dump_version="$(pg pg_dump --version 2>/dev/null || echo unknown)"
need_kb=$((db_bytes / 1024 + MIN_FREE_GB * 1024 * 1024))
free_kb="$(backup_drive_free_kb)"
[ "$free_kb" -ge "$need_kb" ] || refuse "not enough free space on the backup disk: $((free_kb / 1024)) MB free, need $((need_kb / 1024)) MB (the database is $((db_bytes / 1024 / 1024)) MB, plus MIN_FREE_GB $MIN_FREE_GB)"

# Leftovers of an interrupted run (backup.sh also clears them; the shared lock keeps the two apart).
find "$P/backups/" -mindepth 1 -maxdepth 1 -type d -name '.incoming-pg-*' -exec rm -rf -- {} +

# --- The dump, with the cloud running. ---
PHASE=writing
mkdir "$INCOMING"
t0="$(date +%s)"
pg pg_dump -Fc "--lock-wait-timeout=${PG_LOCK_WAIT_SECONDS}s" -U "$PG_USER" -d "$PG_DATABASE" >"$INCOMING/$NAME.dump" 2>"$ERR" ||
  fail "pg_dump failed (exit $?)$(said)"
dump_s=$(($(date +%s) - t0))
if [ -s "$ERR" ]; then echo "$(date -Is) pg_dump said$(said)"; fi
[ -s "$INCOMING/$NAME.dump" ] || fail "pg_dump wrote nothing"
toc="$(docker exec -i "$PG_CONTAINER" pg_restore --list <"$INCOMING/$NAME.dump" 2>"$ERR")" ||
  fail "the dump cannot be read back (pg_restore --list)$(said)"
tables="$(printf '%s\n' "$toc" | awk '/ TABLE DATA / { n++ } END { print n + 0 }')"
[ "$tables" -gt 0 ] || fail "the dump holds no table data (pg_restore --list)"
bytes="$(stat -c %s "$INCOMING/$NAME.dump")"
{
  echo "database=$PG_DATABASE"
  echo "container=$PG_CONTAINER"
  echo "server_version_num=$server_version"
  echo "pg_dump=$pg_dump_version"
  echo "database_bytes=$db_bytes"
  echo "dump_bytes=$bytes"
  echo "table_data_entries=$tables"
  echo "started_at=$started"
  echo "dump_seconds=$dump_s"
} >"$INCOMING/INFO"
(cd "$INCOMING" && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) >"$INCOMING/SHA256SUMS" ||
  fail "cannot write the SHA256SUMS manifest"
sync -f "$INCOMING/$NAME.dump" 2>/dev/null || sync
(cd "$INCOMING" && sha256sum -c --strict --quiet SHA256SUMS >/dev/null 2>&1) || fail "the dump on the backup disk does not match its SHA256SUMS manifest"
listed="$(wc -l <"$INCOMING/SHA256SUMS")"
files="$(cd "$INCOMING" && find . -type f ! -path ./SHA256SUMS | wc -l)"
[ "$((listed))" -eq "$((files))" ] || fail "the backup folder has $files files, its manifest lists $listed"
mv -- "$INCOMING" "$P/backups/$NAME"
PHASE=done
sync -f "$P/backups/$NAME" 2>/dev/null || sync

echo "$(date -Is) backup backups/$NAME ok"
echo "$(date -Is) pg_dump of $PG_DATABASE in ${dump_s}s with the cloud running; $bytes bytes, $tables tables with data, SHA256SUMS checked; $(($(backup_drive_free_kb) / 1024 / 1024)) GB free there"
status ok "pg_dump checked against SHA256SUMS on the backup disk; the cloud was not stopped" "$bytes"

# --- Retention of the pg-* folders (newest first; the time is read from the name, local time). ---
now="${NOW:-$(date +%s)}"
declare -A day_kept=()
i=0
while IFS= read -r name; do
  i=$((i + 1))
  d="${name:3:8}"
  t="$(date -d "${d:0:4}-${d:4:2}-${d:6:2} ${name:12:2}:${name:14:2}:${name:16:2}" +%s 2>/dev/null)" || continue
  age=$((now - t))
  if [ "$i" -le "$KEEP_PG_NEWEST" ] || [ "$age" -lt $((KEEP_PG_HOURS * 3600)) ]; then
    day_kept[$d]=1
    continue
  fi
  if [ "$age" -lt $((KEEP_PG_DAYS * 86400)) ] && [ -z "${day_kept[$d]:-}" ]; then
    day_kept[$d]=1
    continue
  fi
  if rm -rf -- "${P:?}/backups/$name"; then
    echo "$(date -Is) removed backups/$name ($((age / 3600)) h old)"
  else
    echo "$(date -Is) could not remove backups/$name"
  fi
done < <(find "$P/backups/" -mindepth 1 -maxdepth 1 -type d -name 'pg-*' -printf '%f\n' | grep -E '^pg-[0-9]{8}-[0-9]{6}$' | LC_ALL=C sort -r || true)
