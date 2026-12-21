#!/usr/bin/env bash
# Usage: bash compact-cloud-db.sh [--yes]
# Compacts the Option 1b pilot cloud's PGlite database now (docs/ops/PILOT_CLOUD.md, "Compacting the cloud database on
# cloudhost"). PGlite has no autovacuum: rows that were updated, deleted or rolled back stay in its files as dead space
# (2026-12-03: the jobs table at 892 MB for 59 rows, and every scan of it froze the cloud). The cloud's own hourly
# VACUUM (ANALYZE) makes that space reusable but never gives it back; this gives it back, with the cloud stopped.
# Run it from ~/meta-lister-pilot/src-<sha7>/ops/pilot-linux, like upgrade-cloud.sh.
#
# Checks first (nothing changes if one fails, exit 2): docker; data/pglite; the cloud running; free disk at least twice
# data/ plus 1 GB. Then you type COMPACT (--yes skips the question). Then, with the backup cron paused (put back on
# every exit):
#   1. stop meta-lister-cloud (docker stop -t 30; the boxes reconnect afterwards, a live remote sign-in ends),
#   2. copy data/ to backups/pre-compact-<time>/ with a SHA256SUMS manifest and check it (a failed copy is removed and
#      the cloud starts again on its untouched data),
#   3. VACUUM (FULL, ANALYZE) in a one-off container of the cloud's own image (no network, data/ mounted), printing the
#      table sizes before and after,
#   4. start the cloud, wait for "cloud listening", check /healthz.
# A failed VACUUM FULL leaves every table it did not finish as it was (each table is rewritten in its own transaction):
# the cloud starts again and the backup is kept (restore.sh --real --from <that backup> puts it back). backup.sh
# removes pre-compact-* backups after 7 days like its own. meta-lister-testmarket is not touched. Each run is a line in
# ~/meta-lister-pilot/upgrade-history.log.
# Exit codes: 0 compacted, 1 a step failed (the output says what and what was kept), 2 refused or not confirmed.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=cloud-lib.sh
source "$DIR/cloud-lib.sh"
umask 077

USAGE="Usage: bash compact-cloud-db.sh [--yes]
Stops meta-lister-cloud for about a minute, backs up data/ to backups/pre-compact-<time>, runs VACUUM (FULL, ANALYZE)
on its database and starts it again; testmarket is not touched. --yes: do not ask to type COMPACT."

CONFIRMED=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    --yes)
      CONFIRMED=1
      shift
      ;;
    *) refuse "unknown argument: $1 (see --help)" ;;
  esac
done

# --- Checks: read-only. ---
for f in lan-ip data/pglite/PG_VERSION data/tls/ca.crt; do [ -f "$P/$f" ] || refuse "$P/$f is missing: is this the pilot machine after deploy.sh?"; done
command -v docker >/dev/null || refuse "docker is not installed or not on PATH"
LAN_IP="$(cat "$P/lan-ip")"
cd "$P"
running "$CLOUD" || refuse "$CLOUD is not running: start it (docker start $CLOUD) and check it first"
IMAGE="$(docker inspect -f '{{.Config.Image}}' "$CLOUD")"
[ -n "$IMAGE" ] || refuse "cannot read the image of $CLOUD"
data_kb="$(du -sk data | awk '{ print $1 }')"
free_kb="$(df -Pk "$P" | awk 'NR == 2 { print $4 }')"
need_kb=$((2 * data_kb + 1024 * 1024))
[ "$free_kb" -ge "$need_kb" ] || refuse "not enough free disk: $((free_kb / 1024)) MB free, the backup and the rewrite need $((need_kb / 1024)) MB"
require_backup_disk "$((data_kb + 1024 * 1024))"
pglite_kb() { du -sk data/pglite | awk '{ print $1 }'; }
BEFORE_KB="$(pglite_kb)"
log "checks passed: meta-lister-cloud runs $IMAGE; data/pglite is $BEFORE_KB KB"
if [ -z "$CONFIRMED" ]; then
  printf '[meta-lister] This stops %s for about a minute (the boxes reconnect afterwards; a live remote sign-in ends). Type COMPACT to go on: ' "$CLOUD"
  answer=""
  read -r answer || true
  [ "$answer" = COMPACT ] || refuse "not confirmed: nothing was changed"
fi

# --- From here on something changes. ---
ID=""
PHASE=paused
# start_again <what happened>: start the cloud on data/ as it is now, say whether it runs, exit 1. A backup that was
# not finished is removed (it holds ca.key and is no use); a finished one is kept.
start_again() {
  local phase="$PHASE"
  PHASE=handled
  if [ "$phase" = stopped ] && [ -n "$ID" ]; then rm -rf -- "${P:?}/backups/$ID"; fi
  record "compact ${ID:-none} image=$IMAGE result=failed"
  if docker start "$CLOUD" >/dev/null && wait_healthz; then
    printf '[meta-lister] ERROR: %s; the cloud runs again\n' "$1" >&2
  else
    printf '[meta-lister] ERROR: %s, and the cloud did not start again: docker start %s, then docker logs %s\n' "$1" "$CLOUD" "$CLOUD" >&2
  fi
  exit 1
}
on_exit() {
  local code=$?
  trap - EXIT
  case "$PHASE" in
    stopped | compacted) [ "$code" -eq 0 ] || (start_again "compact-cloud-db.sh stopped unexpectedly") || true ;;
  esac
  resume_backups
  exit "$code"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pause_backups compact

log "stopping meta-lister-cloud"
docker stop -t 30 "$CLOUD" >/dev/null
PHASE=stopped
ID="pre-compact-$(stamp)"
mkdir -p backups
mkdir "backups/$ID" || start_again "cannot make backups/$ID: nothing was compacted"
write_manifest data "backups/$ID/SHA256SUMS" || start_again "cannot write the backup manifest: nothing was compacted"
cp -a data/. "backups/$ID/" || start_again "the backup copy failed: nothing was compacted"
verify_manifest "backups/$ID" || start_again "the backup does not match its SHA256SUMS manifest: nothing was compacted"
# cp -a gave the folder data/'s own time; date it now so backup.sh's 7-day cleanup counts from today.
touch "backups/$ID"
log "backup backups/$ID: $(count_files "backups/$ID") files, $(count_bytes "backups/$ID") bytes, SHA256SUMS checked"
PHASE=compacted
RESTORE="bash restore.sh --real --from $P/backups/$ID"

log "VACUUM (FULL, ANALYZE) of data/pglite in a one-off container of $IMAGE (no network)"
# The program comes on standard input; @electric-sql/pglite is the cloud's own, from /app/node_modules.
if ! docker run --rm -i --init --network none --user "$(id -u):$(id -g)" -v "$P/data:/data" "$IMAGE" node --input-type=module - <<'EOF'; then
import { PGlite } from '@electric-sql/pglite';
const db = await PGlite.create('/data/pglite');
const sizes = async () =>
  (
    await db.query(
      `SELECT c.relname AS t, pg_total_relation_size(c.oid)::bigint AS b FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname = current_schema() ORDER BY b DESC, t`,
    )
  ).rows.map((r) => ({ t: r.t, b: Number(r.b) }));
const total = (s) => s.reduce((n, r) => n + r.b, 0);
const top = (s) => s.slice(0, 5).map((r) => `${r.t} ${r.b}`).join(', ');
const before = await sizes();
console.log(`[meta-lister] tables before: ${total(before)} bytes (largest: ${top(before)})`);
const started = Date.now();
await db.exec('VACUUM (FULL, ANALYZE)');
await db.exec('CHECKPOINT');
const after = await sizes();
console.log(`[meta-lister] VACUUM (FULL, ANALYZE) took ${Date.now() - started} ms; tables after: ${total(after)} bytes (largest: ${top(after)})`);
await db.close();
EOF
  start_again "VACUUM (FULL, ANALYZE) failed (see above); the backup backups/$ID is kept, to put it back: $RESTORE"
fi

since="$(now)"
log "starting meta-lister-cloud"
docker start "$CLOUD" >/dev/null || start_again "$CLOUD did not start after the compaction; the backup backups/$ID is kept: $RESTORE"
wait_listening "$since" || start_again "$CLOUD did not reach \"cloud listening\" after the compaction; the backup backups/$ID is kept: $RESTORE"
wait_healthz || start_again "$CLOUD does not answer /healthz after the compaction; the backup backups/$ID is kept: $RESTORE"
PHASE=done
AFTER_KB="$(pglite_kb)"
log "cloud: $(healthz)"
record "compact $ID image=$IMAGE pglite_kb_before=$BEFORE_KB pglite_kb_after=$AFTER_KB result=ok"
log "compacted: data/pglite $BEFORE_KB KB -> $AFTER_KB KB; the backup backups/$ID is kept (backup.sh removes it after 7 days)"
