#!/usr/bin/env bash
# Usage: bash apply-cloud-settings.sh [--i-checked-idle]
# After you edited ~/meta-lister-pilot/cloud.env (settings in docs/ops/CLOUD_SETTINGS.md), recreates ONLY the pilot cloud
# (container meta-lister-cloud) on the image it already runs, with the arguments in cloud-run.args and the edited
# cloud.env (Docker reads --env-file only when a container is created). No new image, no migration: there is no backup
# copy of data/ and data/ is never touched. meta-lister-testmarket is looked at, never touched.
# Checks first (nothing changes if one fails, exit 2): docker; both containers running; /healthz; the image named in
# cloud-run.args is the image running; an earlier cloud.env to go back to (cloud.env.applied, written by this script
# after each success, else the newest cloud.env.before-* file); and an idle cloud (no job CLAIMED or SENDING, no sign-in
# open) through the admin API. If the admin API cannot answer, check /admin/jobs and /admin/accounts yourself and give
# --i-checked-idle. Then, with the backup cron paused (put back on every exit):
#   1. keep the cloud.env the running container was created with as cloud.env.before-settings-<time>. The script cannot
#      read that from Docker, so it takes the last known copy (see above); if you changed cloud.env twice without this
#      script in between, the copy is the older one,
#   2. stop and remove the cloud, start the same image with cloud-run.args and the edited cloud.env,
#   3. wait for "cloud listening" and /healthz, check testmarket was not restarted, print the "cloud features" line.
# A failure in 3 puts the saved cloud.env back, recreates the cloud with it, and exits 1 (the edited file is kept as
# cloud.env.rejected). Every step goes to ~/meta-lister-pilot/upgrade-history.log.
# Exit codes: 0 applied, 1 failed (the output says what was put back), 2 refused.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=cloud-lib.sh
source "$DIR/cloud-lib.sh"
umask 077

USAGE="Usage: bash apply-cloud-settings.sh [--i-checked-idle]
Recreates only meta-lister-cloud on the image it runs, with the cloud.env you edited and cloud-run.args.
No new image, no migration: no backup copy of data/ is made and data/ is not touched; testmarket is not touched.
--i-checked-idle: the admin API could not answer, and you checked /admin/jobs and /admin/accounts yourself."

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
    *) refuse "unknown argument: $1 (see --help)" ;;
  esac
done

# --- Checks: read-only. ---
command -v docker >/dev/null || refuse "docker is not installed or not on PATH"
for f in lan-ip secrets.env data/tls/ca.crt; do [ -f "$P/$f" ] || refuse "$P/$f is missing: is this the pilot machine after deploy.sh?"; done
LAN_IP="$(cat "$P/lan-ip")"
cd "$P"
running "$CLOUD" || refuse "$CLOUD is not running: start it (docker start $CLOUD) and check it first"
running "$TESTMARKET" || refuse "$TESTMARKET is not running: this checks it stays untouched, so start it first (docker start $TESTMARKET)"
CURRENT="$(docker inspect -f '{{.Config.Image}}' "$CLOUD")"
TM_BEFORE="$(testmarket_state)"
[ -n "$TM_BEFORE" ] || refuse "cannot read $TESTMARKET's id and start time"
healthz >/dev/null 2>&1 || refuse "the cloud does not answer https://$LAN_IP:8443/healthz: fix it first"
if [ -f "$RUN_ARGS" ]; then load_run_args; else derive_run_args; fi
ensure_env_file
[ "$RUN_IMAGE" = "$CURRENT" ] || refuse "the image in $RUN_ARGS ($RUN_IMAGE) differs from the running image ($CURRENT): this script never changes the image (upgrade-cloud.sh does)"

# The cloud.env to go back to: the one applied last, else the newest earlier copy.
PREVIOUS=""
if [ -f "$P/cloud.env.applied" ]; then
  PREVIOUS="$P/cloud.env.applied"
else
  # shellcheck disable=SC2012
  PREVIOUS="$(ls -1t "$P"/cloud.env.before-* 2>/dev/null | head -n 1 || true)"
fi
[ -n "$PREVIOUS" ] || refuse "no earlier copy of cloud.env to go back to: copy the cloud.env the running cloud was created with to $P/cloud.env.applied first"
check_idle "$CHECKED_IDLE"
log "checks passed: recreating $CLOUD on $CURRENT with the edited cloud.env (testmarket is not touched; no backup copy of data/, no migration)"

# --- From here on something changes. ---
SAVED="$P/cloud.env.before-settings-$(stamp)"
EDITED="$P/cloud.env.rejected"
PHASE=paused
FIELDS="image=$CURRENT saved_env=$(basename "$SAVED")"
recreate() {
  docker stop -t 30 "$CLOUD" >/dev/null 2>&1 || true
  docker rm "$CLOUD" >/dev/null 2>&1 || true
  run_cloud "$CURRENT"
}
put_back() {
  PHASE=handled
  printf '[meta-lister] ERROR: applying the settings failed at %s; the last log lines of %s:\n' "$1" "$CLOUD" >&2
  docker logs --tail 30 "$CLOUD" >&2 2>&1 || true
  record "apply-settings $FIELDS result=failed-at-$1"
  cp -f "$SAVED" "$CLOUD_ENV"
  if recreate && wait_healthz; then
    printf '[meta-lister] the earlier cloud.env was put back (the edited one is %s) and %s runs again on %s\n' "$EDITED" "$CLOUD" "$CURRENT" >&2
  else
    printf '[meta-lister] ERROR: the cloud did not start again with the earlier cloud.env either: docker logs %s; data/ was not touched\n' "$CLOUD" >&2
  fi
  exit 1
}
on_exit() {
  local code=$?
  trap - EXIT
  if [ "$PHASE" = recreating ] && [ "$code" -ne 0 ]; then (put_back unexpected-error) || true; fi
  resume_backups
  exit "$code"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
pause_backups settings

cp -f "$PREVIOUS" "$SAVED"
chmod 600 "$SAVED"
cp -f "$CLOUD_ENV" "$EDITED"
chmod 600 "$EDITED"
log "kept the cloud.env the cloud was created with as $SAVED (taken from $(basename "$PREVIOUS"))"
record "apply-settings $FIELDS result=started"
PHASE=recreating

since="$(now)"
log "recreating $CLOUD on $CURRENT"
recreate || put_back start
wait_listening "$since" || put_back listening
wait_healthz || put_back healthz
[ "$(testmarket_state)" = "$TM_BEFORE" ] || put_back testmarket-check
rm -f "$EDITED"
cp -f "$CLOUD_ENV" "$P/cloud.env.applied"
chmod 600 "$P/cloud.env.applied"
log "$(docker logs --since "$since" "$CLOUD" 2>&1 | grep '"msg":"cloud features"' | tail -n 1 || true)"
log "$TESTMARKET untouched (same container, same start time)"
record "apply-settings $FIELDS result=ok"
PHASE=done
log "applied: $CLOUD recreated on $CURRENT with the edited cloud.env. Undo: put $SAVED back as cloud.env and run this script again."
