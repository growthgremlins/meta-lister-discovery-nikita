#!/usr/bin/env bash
# Source: ops/cloudhost/host-scripts/backup.sh in DREIDAS/meta-lister-platform (issues #314, #451, #516). Installed as
# ~/meta-lister-pilot/backup.sh with backup-drive.sh, cloud-db.sh, pg-backup.sh and prune-backups.sh (ops/pilot-linux/)
# beside it. The same crontab line on either database; cloud_postgres_settings (cloud-db.sh) tells which (#516): the
# cloud runs on PostgreSQL when DATABASE_URL has a value in cloud.env, cloud-run.args or the cloud container.
# Every 6 hours (crontab 0 */6):
#   1. Checks, nothing changed if one fails (exit 2): the backup disk ($P/backup-drive, see backup-drive.sh) is mounted
#      and backups/ is the link to it; cloud-db.sh is beside this script (without it PGlite and PostgreSQL cannot be told
#      apart); on PostgreSQL, pg-backup.sh is beside it too; the SSD has room for one copy of what is copied plus 2 GB;
#      the backup disk has room for one copy plus MIN_FREE_GB (default 50). A missing disk can never fill the SSD.
#   2. PGlite: stop the cloud, copy data/ to staging/<time> on the SSD (the same short copy as before, so the stop is no
#      longer than it was), start the cloud again.
#      PostgreSQL: no stop. Copy data/ without its top-level pglite* entries (data/pglite, data/pglite.pre-cutover-*:
#      the database is in PostgreSQL) to staging/<time>: the keys, certificates and credentials the cloud keeps there.
#   3. With the cloud running: SHA256SUMS of the staging copy; copy it to backups/.incoming-<time> on the backup disk;
#      check that copy against SHA256SUMS; rename it to backups/<time>; delete the staging copy.
#   4. PGlite: only then log "<date> backup backups/<time> ok", the line restore.sh and scan.sh look for, and write
#      status/backup.json (what the cloud's health report reads, #453).
#      PostgreSQL: log "<date> files backup backups/<time> checked: ..." (never the "ok" line above: that folder has no
#      pglite/ for restore.sh or scan.sh), let go of backup.lock and run pg-backup.sh, which takes the lock again, dumps
#      the database with the cloud running (backups/pg-<time>) and writes status/backup.json itself. When it stops
#      before it writes one (another backup took the lock in between, or it was killed), this script writes "refused"
#      or "failed" there, so the health report never shows an older "ok".
#   5. Retention: prune-backups.sh, with KEEP_* below. A failed prune is logged and does not undo the backup. On
#      PostgreSQL only after pg-backup.sh's dump is ok, so no older dump is pruned while new ones fail.
# A failure after step 2 leaves the cloud running and says so in the log and in status/backup.json (result "failed").
# Exit 0 done, 1 failed, 2 refused. On PostgreSQL, once the files are copied, pg-backup.sh's exit code: 1 failed or
# 2 refused means the database was not backed up (the files backup is kept).
set -euo pipefail
umask 077
P="$HOME/meta-lister-pilot"
cd "$P"
# shellcheck source=../../pilot-linux/backup-drive.sh
source "$P/backup-drive.sh"

CLOUD=meta-lister-cloud
# Where cloud_postgres_settings (cloud-db.sh) looks for DATABASE_URL; the same names cloud-lib.sh gives them.
CLOUD_ENV="$P/cloud.env"
RUN_ARGS="$P/cloud-run.args"
MIN_FREE_GB="${MIN_FREE_GB:-50}"
# Retention on the backup disk (prune-backups.sh): 6-hourly 24 h, the midnight one 7 days, pre-upgrade-* and other
# folders 10 days. About 4 + 7 + 30 copies of data/ (~5 GB each today) = ~200 GB of the 916 GB disk.
export KEEP_SIX_HOURLY_HOURS="${KEEP_SIX_HOURLY_HOURS:-24}" KEEP_MIDNIGHT_DAYS="${KEEP_MIDNIGHT_DAYS:-7}" KEEP_OTHER_DAYS="${KEEP_OTHER_DAYS:-10}"

ts="$(date +%Y%m%d-%H%M%S)"
STATUS="$P/status/backup.json"
mkdir -p "$P/status" "$P/staging"
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# json_text <text>: the text as the inside of a JSON string (backslash, quote and control characters escaped).
json_text() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037'
}

# status <result> <detail> [stopped seconds] [bytes]: status/backup.json, written whole then renamed.
status() {
  local tmp="$STATUS.tmp"
  printf '{"result":"%s","backup":"backups/%s","started_at":"%s","finished_at":"%s","cloud_stopped_seconds":%s,"bytes":%s,"backup_disk_free_kb":%s,"detail":"%s"}\n' \
    "$1" "$ts" "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${3:-null}" "${4:-null}" "$(backup_drive_free_kb 2>/dev/null || echo null)" "$(json_text "$2")" >"$tmp"
  mv -f "$tmp" "$STATUS"
}
refuse() {
  echo "$(date -Is) backup REFUSED: $1 (the cloud was not stopped)"
  status refused "$1"
  exit 2
}
fail() {
  echo "$(date -Is) backup FAILED: $1"
  status failed "$1" "${stopped_s:-null}"
  exit 1
}

exec 9>"$P/backup.lock"
if ! flock -n 9; then
  echo "$(date -Is) backup REFUSED: another backup.sh is still running"
  exit 2
fi

if why="$(backup_drive_problem)"; then refuse "$why"; fi

# PGlite or PostgreSQL (#516): PG_WHERE names the places DATABASE_URL is set (never the address, which holds the role's
# password), and is empty on PGlite.
[ -f "$P/cloud-db.sh" ] || refuse "$P/cloud-db.sh is missing: install it beside backup.sh from ops/pilot-linux/ (without it PGlite and PostgreSQL cannot be told apart)"
# shellcheck source=../../pilot-linux/cloud-db.sh
source "$P/cloud-db.sh"
PG_WHERE="$(cloud_postgres_settings)"
if [ -n "$PG_WHERE" ]; then
  [ -f "$P/pg-backup.sh" ] || refuse "the cloud runs on PostgreSQL ($PG_WHERE) but $P/pg-backup.sh is missing: install it beside backup.sh from ops/pilot-linux/, or the database would not be backed up"
  [ -d data ] || refuse "there is no data/ folder in $P"
  # What is copied on PostgreSQL: every top-level entry of data/, dot files included, but pglite*.
  COPY=()
  shopt -s nullglob dotglob
  for e in data/*; do
    case "${e#data/}" in pglite*) ;; *) COPY+=("$e") ;; esac
  done
  shopt -u nullglob dotglob
  data_kb=0
  if [ "${#COPY[@]}" -gt 0 ]; then data_kb="$(du -skc -- "${COPY[@]}" | awk 'END { print $1 }')"; fi
else
  data_kb="$(du -sk data | awk '{ print $1 }')"
fi
ssd_free_kb="$(df -Pk "$P/staging" | awk 'NR == 2 { print $4 }')"
[ "$ssd_free_kb" -ge $((data_kb + 2 * 1024 * 1024)) ] || refuse "not enough free space on the SSD for the short copy: $((ssd_free_kb / 1024)) MB free, need $((data_kb / 1024 + 2048)) MB"
disk_free_kb="$(backup_drive_free_kb)"
! backup_drive_configured || [ "$disk_free_kb" -ge $((data_kb + MIN_FREE_GB * 1024 * 1024)) ] || refuse "not enough free space on the backup disk: $((disk_free_kb / 1024)) MB free, need $((data_kb / 1024 + MIN_FREE_GB * 1024)) MB"

# Leftovers of an interrupted run: staging copies on the SSD and half-copied folders on the backup disk.
find "$P/staging" -mindepth 1 -maxdepth 1 -type d -exec rm -rf -- {} +
find "$P/backups/" -mindepth 1 -maxdepth 1 -type d -name '.incoming-*' -exec rm -rf -- {} +

if [ -n "$PG_WHERE" ]; then
  # --- PostgreSQL: no stop. What the cloud keeps in data/ changes seldom, and the manifest below is made from the
  # staging copy, so it always matches what was copied. ---
  stopped_s=0
  copy_ok=1
  { mkdir "staging/$ts" && { [ "${#COPY[@]}" -eq 0 ] || cp -a -- "${COPY[@]}" "staging/$ts/"; }; } 2>/dev/null || copy_ok=0
  [ "$copy_ok" = 1 ] || fail "the copy of data/ (without pglite*) to the SSD staging folder failed; the cloud was not stopped"
else
  # --- PGlite, the stop: as short as before. ---
  t0="$(date +%s)"
  docker stop -t 30 "$CLOUD" >/dev/null
  trap 'docker start "$CLOUD" >/dev/null' EXIT
  copy_ok=1
  { mkdir "staging/$ts" && cp -a data/. "staging/$ts/"; } 2>/dev/null || copy_ok=0
  docker start "$CLOUD" >/dev/null
  trap - EXIT
  stopped_s=$(($(date +%s) - t0))
  [ "$copy_ok" = 1 ] || fail "the copy of data/ to the SSD staging folder failed; the cloud runs again"
fi

# --- With the cloud running: manifest, copy to the backup disk, check there. ---
(cd "staging/$ts" && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) >"staging/$ts.SHA256SUMS" ||
  fail "cannot write the manifest of the staging copy"
mv "staging/$ts.SHA256SUMS" "staging/$ts/SHA256SUMS"
incoming="backups/.incoming-$ts"
{ mkdir "$incoming" && cp -a "staging/$ts/." "$incoming/"; } || fail "the copy to the backup disk failed"
sync -f "$incoming" 2>/dev/null || sync
(cd "$incoming" && sha256sum -c --strict --quiet SHA256SUMS >/dev/null 2>&1) || fail "the copy on the backup disk does not match its SHA256SUMS manifest"
listed="$(wc -l <"$incoming/SHA256SUMS")"
files="$(cd "$incoming" && find . -type f ! -path ./SHA256SUMS | wc -l)"
[ "$((listed))" -eq "$((files))" ] || fail "the copy on the backup disk has $files files, its manifest lists $listed"
mv -- "$incoming" "backups/$ts"
rm -rf -- "${P:?}/staging/$ts"
bytes="$(find "backups/$ts" -type f ! -path "backups/$ts/SHA256SUMS" -printf '%s\n' | awk '{ s += $1 } END { print s + 0 }')"

if [ -z "$PG_WHERE" ]; then
  echo "$(date -Is) backup backups/$ts ok"
  echo "$(date -Is) cloud stopped ${stopped_s}s; $files files, $bytes bytes on the backup disk, SHA256SUMS checked; $(( $(backup_drive_free_kb) / 1024 / 1024 )) GB free there"
  status ok "checked against SHA256SUMS on the backup disk" "$stopped_s" "$bytes"
  bash "$P/prune-backups.sh" backups || echo "$(date -Is) prune-backups failed (exit $?)"
  exit 0
fi

# --- PostgreSQL: then the database, online, by pg-backup.sh. ---
echo "$(date -Is) files backup backups/$ts checked: data/ without pglite*, $files files, $bytes bytes, SHA256SUMS checked on the backup disk; the cloud was not stopped (it runs on PostgreSQL: $PG_WHERE)"
# pg-backup.sh takes backup.lock itself (it can also run alone), so let go of it here. Only in this moment can another
# backup take it; pg-backup.sh then refuses, and the status below says so.
exec 9>&-
before="$(cat "$STATUS" 2>/dev/null || true)"
code=0
META_LISTER_PILOT_DIR="$P" bash "$P/pg-backup.sh" || code=$?
if [ "$code" -ne 0 ]; then
  if [ "$code" -eq 2 ]; then what=refused; else what=failed; fi
  # pg-backup.sh writes status/backup.json on each refusal and failure it reaches, but not when the lock was taken.
  if [ "$(cat "$STATUS" 2>/dev/null || true)" = "$before" ]; then
    status "$what" "pg-backup.sh $what (exit $code) before it wrote its status: the database was not backed up; the files of data/ are in backups/$ts" 0
  fi
  echo "$(date -Is) backup ${what^^}: pg-backup.sh $what (exit $code): the database was not backed up; the files of data/ are kept in backups/$ts"
  exit "$code"
fi
bash "$P/prune-backups.sh" backups || echo "$(date -Is) prune-backups failed (exit $?)"
