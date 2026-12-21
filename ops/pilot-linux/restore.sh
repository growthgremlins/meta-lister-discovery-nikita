#!/usr/bin/env bash
# Usage: bash restore.sh [--from <backup folder>]
#        bash restore.sh --real --from <backup folder> [--yes-replace-data]
# Restore for the Option 1b pilot cloud on this machine (docs/ops/PILOT_CLOUD.md, "Restore drill" and "Real restore").
#
# The restore drill (the default) never touches the running cloud, its data folder or its container. It copies a backup
# to ~/meta-lister-pilot/restore-drill-<time> (mode 700), starts a second cloud on that copy (container
# meta-lister-restore-drill, plain HTTP on 127.0.0.1:18443 only, no published port) and runs `pilot-demo.ts status`
# against it as the dealership admin, with the copy's pilot-seed.json mounted read-only. Expected: "Cloud ok" and the
# box and accounts as they were at the backup (the box's "last seen" is old: the box only talks to the real cloud).
# Status also looks at testmarket (GET /login, read-only). Afterwards, also after a failure, the drill container and the
# drill folder are removed (the copy holds ca.key). Default backup: the newest one backup.log marks "ok"; a newer folder
# without that line is skipped, as backup.sh may still be copying it. --from takes any backup folder.
#
# The real restore (--real, only when data/ is lost or broken) stops meta-lister-cloud, moves data/ aside to
# data-replaced-<time> (kept; it holds ca.key), copies the backup into data/, starts the cloud and checks
# https://<lan-ip>:8443/healthz. It asks you to type RESTORE unless --yes-replace-data is given. If the copy fails, the
# old data goes back and the cloud starts on it again. Restore only a backup taken after the box was paired. Run it away
# from the backup times in the crontab (every 6 hours on the hour), since a backup starting during the copy would start
# the cloud on half-copied data. Afterwards: `bash demo.sh status`, and reconcile any UNKNOWN job.
#
# Passwords and the testmarket token come from secrets.env and reach the status container by name; none is printed.
# Exit codes: 0 done, 1 a step failed (the output says what and what was kept), 2 usage, bad backup or not confirmed.
set -euo pipefail
umask 077
P="$HOME/meta-lister-pilot"
DRILL_NAME=meta-lister-restore-drill
DRILL_PORT=18443
USAGE="Usage: bash restore.sh [--from <backup folder>]
       bash restore.sh --real --from <backup folder> [--yes-replace-data]
The first form is the restore drill (the running cloud is not touched); --real replaces data/ with the backup."
usage() {
  echo "$1" >&2
  echo "$USAGE" >&2
  exit 2
}
say() { echo "[meta-lister] $*"; }

MODE=drill
FROM=""
CONFIRMED=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    --real)
      MODE=real
      shift
      ;;
    --from)
      { [ $# -ge 2 ] && [ -n "$2" ]; } || usage "--from needs a folder"
      FROM="$2"
      shift 2
      ;;
    --from=*)
      FROM="${1#--from=}"
      [ -n "$FROM" ] || usage "--from needs a folder"
      shift
      ;;
    --yes-replace-data)
      CONFIRMED=1
      shift
      ;;
    *) usage "unknown argument: $1" ;;
  esac
done
[ "$MODE" = real ] || [ -z "$CONFIRMED" ] || usage "--yes-replace-data only goes with --real"
[ "$MODE" = drill ] || [ -n "$FROM" ] || usage "--real needs --from <backup folder>: name the backup to put back"

abs_dir() { (cd -- "$1" && pwd -P); }

# The backup: --from (relative to the folder this was started in), or the newest one backup.log marks "ok".
if [ -z "$FROM" ]; then
  # backup.sh logs "<date> backup backups/<YYYYmmdd-HHMMSS> ok" only once the copy is complete.
  latest=""
  if [ -f "$P/backup.log" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in *" backup backups/"*" ok") ;; *) continue ;; esac
      ts="${line##* backup backups/}"
      ts="${ts% ok}"
      [[ "$ts" =~ ^[0-9]{8}-[0-9]{6}$ ]] || continue
      [ -d "$P/backups/$ts" ] || continue
      if [ -z "$latest" ] || [ "${ts//-/}" -gt "${latest//-/}" ]; then latest="$ts"; fi
    done <"$P/backup.log"
  fi
  [ -n "$latest" ] || usage "no finished backup in $P/backup.log: give --from <backup folder>"
  FROM="$P/backups/$latest"
fi
[ -d "$FROM" ] || usage "no such backup folder: $FROM"
FROM="$(abs_dir "$FROM")" || usage "cannot open backup folder: $FROM"

# Without these the restored cloud would start empty or with a new lease-signing key the box does not trust.
NEEDED=(pglite/PG_VERSION lease-signing-key.json)
if [ "$MODE" = drill ]; then NEEDED+=(pilot-seed.json); else NEEDED+=(tls/ca.crt tls/server.crt tls/server.key); fi
for f in "${NEEDED[@]}"; do
  [ -f "$FROM/$f" ] || usage "not a complete backup: no $f in $FROM"
done
# backup.sh and upgrade-cloud.sh write a SHA256SUMS manifest: every file listed, and every file must match.
if [ -f "$FROM/SHA256SUMS" ]; then
  listed="$(wc -l <"$FROM/SHA256SUMS")"
  files="$(cd "$FROM" && find . -type f ! -path ./SHA256SUMS | wc -l)"
  if ! (cd "$FROM" && sha256sum -c --strict SHA256SUMS >/dev/null 2>&1) || [ "$((listed))" -ne "$((files))" ]; then
    usage "$FROM does not match its SHA256SUMS manifest (a file was changed, removed or added): nothing was changed"
  fi
fi
LAN_IP="$(cat "$P/lan-ip")"
cd "$P"

# grep reads the whole log (no early exit: under pipefail that could count a match as a failure).
# Waits up to 90 s for the container's "cloud listening" line since $2; gives up early once the container has stopped.
wait_listening() {
  local name="$1" since="$2" _
  for _ in $(seq 1 90); do
    if docker logs --since "$since" "$name" 2>&1 | grep '"msg":"cloud listening"' >/dev/null; then return 0; fi
    [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" = "true" ] || return 1
    sleep 1
  done
  return 1
}
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

if [ "$MODE" = drill ]; then
  for old in "$P"/restore-drill-*; do
    if [ -e "$old" ]; then echo "[meta-lister] warning: an earlier drill left $old behind (it holds ca.key): rm -rf it" >&2; fi
  done
  IMAGE="$(docker inspect -f '{{.Config.Image}}' meta-lister-cloud)"
  set -a
  # shellcheck source=/dev/null
  . ./secrets.env
  set +a

  DRILL=""
  STARTED=""
  cleanup() {
    local code=$?
    trap - EXIT
    if [ -n "$STARTED" ]; then
      docker stop -t 30 "$DRILL_NAME" >/dev/null 2>&1 || true
      docker rm "$DRILL_NAME" >/dev/null 2>&1 || true
    fi
    if [ -n "$DRILL" ]; then
      if rm -rf -- "$DRILL"; then say "drill container and drill folder removed"; else echo "could not remove $DRILL (it holds ca.key): rm -rf it" >&2; fi
    fi
    exit "$code"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  say "backup $FROM"
  d="$P/restore-drill-$(date +%Y%m%d-%H%M%S)"
  mkdir "$d"
  DRILL="$d"
  cp -a "$FROM/." "$DRILL/"
  chmod 700 "$DRILL"
  say "copied to $DRILL"

  # A drill container left by a killed earlier drill would block the name and the port.
  docker rm -f "$DRILL_NAME" >/dev/null 2>&1 || true
  STARTED=1
  since="$(now)"
  docker run -d --name "$DRILL_NAME" --init --network host --user "$(id -u):$(id -g)" -v "$DRILL:/data" \
    -e CLOUD_DATA_DIR=/data -e CLOUD_HOST=127.0.0.1 -e CLOUD_PORT="$DRILL_PORT" \
    "$IMAGE" node --disable-warning=ExperimentalWarning --enable-source-maps dist/cloud/main.js >/dev/null
  if ! wait_listening "$DRILL_NAME" "$since"; then
    echo "[meta-lister] the drill cloud did not start on the copy; its last log lines:" >&2
    docker logs --tail 30 "$DRILL_NAME" >&2 2>&1 || true
    exit 1
  fi
  say "drill cloud listening on http://127.0.0.1:$DRILL_PORT (this machine only); pilot-demo.ts status against it:"
  if docker run --rm --init --network host --user "$(id -u):$(id -g)" -v "$DRILL/pilot-seed.json:/pilot-seed.json:ro" \
    -e PILOT_CLOUD_URL="http://127.0.0.1:$DRILL_PORT" -e TESTMARKET_URL="http://$LAN_IP:4100" -e PILOT_STATE_FILE=/pilot-seed.json \
    -e TESTMARKET_CONTROL_TOKEN -e PILOT_TENANT_ADMIN_EMAIL -e PILOT_TENANT_ADMIN_PASSWORD \
    "$IMAGE" node --import tsx scripts/pilot-demo.ts status; then
    say "restore drill passed: $FROM starts and answers (the running cloud was not touched)"
  else
    echo "[meta-lister] restore drill FAILED: status on the copy of $FROM did not succeed (see above)" >&2
    exit 1
  fi
  exit 0
fi

# The real restore.
DATA="$P/data"
if [ -d "$DATA" ]; then
  case "$FROM/" in "$(abs_dir "$DATA")/"*) usage "--from is the data folder itself or inside it: give a backup folder" ;; esac
fi
REPLACED="data-replaced-$(date +%Y%m%d-%H%M%S)"
if [ -z "$CONFIRMED" ]; then
  echo "This stops meta-lister-cloud and replaces $DATA with $FROM; the current data is kept in $P/$REPLACED." >&2
  printf 'Type RESTORE to go on: ' >&2
  answer=""
  read -r answer || true
  [ "$answer" = RESTORE ] || usage "not confirmed: nothing was changed"
fi
[ ! -e "$REPLACED" ] || usage "$P/$REPLACED already exists: try again in a second"

MOVED=""
MADE=""
# Until the copy is complete, any failure (or Ctrl-C) puts the old data back and starts the cloud on it again.
put_back() {
  trap - EXIT
  echo "[meta-lister] restore failed before the copy was complete: putting the old data back" >&2
  if [ -n "$MADE" ]; then rm -rf -- "$DATA"; fi
  if [ -n "$MOVED" ]; then mv "$REPLACED" data; fi
  if [ -d "$DATA" ]; then
    if docker start meta-lister-cloud >/dev/null; then
      echo "[meta-lister] meta-lister-cloud started again on the old data; nothing was restored" >&2
    else
      echo "[meta-lister] could not start meta-lister-cloud: 'docker start meta-lister-cloud' once the cause is fixed" >&2
    fi
  else
    echo "[meta-lister] there was no data folder before, so meta-lister-cloud stays stopped" >&2
  fi
  exit 1
}
trap put_back EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
say "stopping meta-lister-cloud"
docker stop -t 30 meta-lister-cloud >/dev/null
if [ -d data ]; then
  mv data "$REPLACED"
  MOVED=1
  say "the replaced data is kept in $P/$REPLACED"
fi
mkdir data
MADE=1
cp -a "$FROM/." data/
rm -f data/SHA256SUMS
chmod 700 data
trap - EXIT INT TERM
say "copied $FROM to $DATA"

since="$(now)"
docker start meta-lister-cloud >/dev/null
kept="the replaced data is in $P/$REPLACED"
[ -n "$MOVED" ] || kept="there was no data folder before"
if ! wait_listening meta-lister-cloud "$since"; then
  echo "[meta-lister] meta-lister-cloud did not start on the restored data ($kept); its last log lines:" >&2
  docker logs --tail 30 meta-lister-cloud >&2 2>&1 || true
  exit 1
fi
if ! health="$(curl -fsS --cacert data/tls/ca.crt "https://$LAN_IP:8443/healthz")"; then
  echo "[meta-lister] the restored cloud does not answer https://$LAN_IP:8443/healthz ($kept)" >&2
  exit 1
fi
say "cloud: $health"
say "restored $FROM; $kept. Next: bash demo.sh status, and reconcile any UNKNOWN job"
