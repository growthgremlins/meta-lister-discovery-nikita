#!/usr/bin/env bash
# Read-only preflight for the pilot cloud on cloudhost (Option 1b Docker), before and after a cloud upgrade
# (docs/ops/PILOT_RELEASE.md). On cloudhost, as the user that runs the pilot:
#   bash preflight-cloudhost.sh [--release <sha7 you are about to install>]
# It only reads: `docker version/inspect/image ls/logs`, files under ~/meta-lister-pilot, `du`, `df`, `crontab -l`,
# the latest backup's SHA256SUMS (`sha256sum -c`) and the cloud's /healthz. It never builds, starts, stops or removes a
# container, never edits the crontab and writes nothing.
# One PASS/WARN/FAIL row per check; exit 1 on any FAIL, 0 otherwise, 2 on a usage error.
set -euo pipefail

P="${META_LISTER_PILOT_DIR:-$HOME/meta-lister-pilot}"
CLOUD=meta-lister-cloud
TESTMARKET=meta-lister-testmarket
GB=$((1024 * 1024)) # kB
BACKUP_MAX_AGE_H=7  # backups run every 6 hours

usage() {
  echo "usage: bash preflight-cloudhost.sh [--release <sha7>]" >&2
  exit 2
}
RELEASE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --release)
      [ $# -ge 2 ] || usage
      RELEASE="${2:0:7}"
      shift 2
      ;;
    *) usage ;;
  esac
done

N_PASS=0
N_WARN=0
N_FAIL=0
row() {
  printf '%-5s %-22s %s\n' "$1" "$2" "$3"
  case "$1" in
    PASS) N_PASS=$((N_PASS + 1)) ;;
    WARN) N_WARN=$((N_WARN + 1)) ;;
    *) N_FAIL=$((N_FAIL + 1)) ;;
  esac
}
gb() { awk -v k="$1" 'BEGIN { printf "%.1f GB", k / 1048576 }'; }

printf '%-5s %-22s %s\n' RESULT CHECK DETAIL

# 1. Docker, the containers and the images.
if v="$(docker version --format '{{.Server.Version}}' 2>/dev/null)" && [ -n "$v" ]; then
  row PASS docker "server $v"
else
  row FAIL docker "the docker server does not answer"
fi
CLOUD_IMAGE=""
for c in "$CLOUD" "$TESTMARKET"; do
  info="$(docker inspect --format '{{.Id}} {{.State.Running}} {{.State.StartedAt}} {{.Config.Image}}' "$c" 2>/dev/null)" || info=""
  set -- $info
  id="${1:-}" running="${2:-}" started="${3:-}" image="${4:-}"
  if [ -z "${id:-}" ]; then
    row FAIL "$c" "no such container"
  elif [ "$running" = true ]; then
    row PASS "$c" "id ${id:0:12}, started $started, image $image"
  else
    row FAIL "$c" "id ${id:0:12} is not running (image $image)"
  fi
  if [ "$c" = "$CLOUD" ]; then CLOUD_IMAGE="${image:-}"; fi
done
images="$(docker image ls meta-lister-pilot --format '{{.Tag}}' 2>/dev/null | tr '\n' ' ' | sed 's/ $//')" || images=""
if [ -n "$images" ]; then row PASS images "meta-lister-pilot: $images"; else row WARN images "no meta-lister-pilot image"; fi

# 2. The files upgrade-cloud.sh needs.
missing=""
for f in lan-ip secrets.env data/tls/ca.crt; do [ -f "$P/$f" ] || missing="$missing $f"; done
if [ -z "$missing" ]; then row PASS files "lan-ip, secrets.env, data/tls/ca.crt"; else row FAIL files "missing in $P:$missing"; fi
if [ -f "$P/cloud-run.args" ]; then
  row PASS run-args "cloud-run.args present"
else
  row WARN run-args "no cloud-run.args: upgrade-cloud.sh derives it once from docker inspect"
fi

# 3. Disk: upgrade-cloud.sh wants twice the data folder plus 2 GB free.
data_kb="$(du -sk "$P/data" 2>/dev/null | awk '{ print $1 }')" || true
avail_kb="$(df -Pk "$P" 2>/dev/null | awk 'NR == 2 { print $4 }')" || true
if [[ ! "$data_kb" =~ ^[0-9]+$ || ! "$avail_kb" =~ ^[0-9]+$ ]]; then
  row FAIL disk "cannot read the data folder size or the free space in $P"
else
  need=$((2 * data_kb + 2 * GB))
  if [ "$avail_kb" -ge "$need" ]; then row PASS disk "$(gb "$avail_kb") free, data $(gb "$data_kb"), needs $(gb "$need")"
  else row FAIL disk "$(gb "$avail_kb") free, needs $(gb "$need") (twice data $(gb "$data_kb") plus 2 GB)"
  fi
fi

# 4. The latest backup: its age, its manifest, and the log (the log is $P/backup.log, not backups/backup.log).
latest="$(ls -1td "$P"/backups/*/ 2>/dev/null | head -n1)" || true
latest="${latest%/}"
if [ -z "$latest" ]; then
  row FAIL backup "no backup in $P/backups"
else
  mtime="$(stat -c %Y "$latest" 2>/dev/null)" || mtime=""
  [[ "$mtime" =~ ^[0-9]+$ ]] && age_h=$((($(date +%s) - mtime) / 3600)) || age_h=""
  if [ -z "$age_h" ]; then row WARN backup-age "cannot read the age of $(basename "$latest")"
  elif [ "$age_h" -le "$BACKUP_MAX_AGE_H" ]; then row PASS backup-age "$(basename "$latest"), ${age_h} h old"
  else row WARN backup-age "$(basename "$latest") is ${age_h} h old (backups run every 6 h)"
  fi
  if [ ! -f "$latest/SHA256SUMS" ]; then
    row WARN backup-manifest "$(basename "$latest") has no SHA256SUMS (made before the checked backups)"
  elif (cd "$latest" && sha256sum -c --quiet SHA256SUMS >/dev/null 2>&1); then
    row PASS backup-manifest "$(basename "$latest") matches its SHA256SUMS"
  else
    row FAIL backup-manifest "$(basename "$latest") does NOT match its SHA256SUMS"
  fi
fi
last_log="$(tail -n1 "$P/backup.log" 2>/dev/null)" || last_log=""
case "$last_log" in
  *' ok') row PASS backup-log "$last_log" ;;
  '') row WARN backup-log "no $P/backup.log" ;;
  *) row WARN backup-log "last line: $last_log" ;;
esac

# 5. The backup cron, and no crontab left paused by an interrupted upgrade.
if crontab -l 2>/dev/null | grep 'meta-lister-pilot/backup\.sh' >/dev/null; then
  row PASS cron "backup.sh in the crontab"
else
  row WARN cron "backup.sh is not in the crontab"
fi
leftover="$(ls -1 "$P"/crontab.before-* 2>/dev/null | head -n1)" || true
[ -z "$leftover" ] || row WARN cron-paused "$leftover exists: an upgrade may have stopped before putting the crontab back"

# 6. Health, through the pilot CA.
LAN_IP="$(cat "$P/lan-ip" 2>/dev/null)" || LAN_IP=""
if [ -n "$LAN_IP" ] && h="$(curl -fsS --max-time 10 --cacert "$P/data/tls/ca.crt" "https://$LAN_IP:8443/healthz" 2>&1)"; then
  row PASS healthz "https://$LAN_IP:8443/healthz $h"
else
  row FAIL healthz "https://${LAN_IP:-?}:8443/healthz did not answer: ${h:-no lan-ip}"
fi

# 7. The migrations the cloud applied at its last start (its "cloud listening" log line).
listening="$(docker logs "$CLOUD" 2>&1 | grep '"cloud listening"' | tail -n1)" || listening=""
if [ -n "$listening" ]; then
  applied="$(printf '%s\n' "$listening" | sed -n 's/.*"migrations_applied":\(\[[^]]*\]\).*/\1/p')"
  row PASS migrations "at the last start: ${applied:-(not logged)}"
else
  row WARN migrations "no \"cloud listening\" line in docker logs $CLOUD"
fi

# 8. The release about to be installed.
if [ -n "$RELEASE" ]; then
  if [ -f "$P/src-$RELEASE/package.json" ]; then row PASS release "src-$RELEASE extracted"
  else row FAIL release "no $P/src-$RELEASE/package.json: extract the cloud bundle first"
  fi
  if [ "$CLOUD_IMAGE" = "meta-lister-pilot:$RELEASE" ]; then row FAIL release "the cloud already runs meta-lister-pilot:$RELEASE"; fi
fi

echo "preflight-cloudhost: $N_PASS PASS, $N_WARN WARN, $N_FAIL FAIL"
[ "$N_FAIL" -eq 0 ]
