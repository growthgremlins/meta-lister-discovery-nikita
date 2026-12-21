#!/usr/bin/env bash
# Usage: bash demo.sh <command> [options]   (for example: bash demo.sh status)
# The Day-2 demo tool (scripts/pilot-demo.ts, docs/ops/DEMO_RUNBOOK.md) against the Option 1b pilot cloud and testmarket,
# as the dealership admin, in a one-off container of the running cloud's image. Commands and options are pilot-demo.ts's
# own and are passed on unchanged. Passwords and the testmarket token come from secrets.env and reach the container by
# name, never in its arguments; none of them is printed.
# Files: the container sees one folder of yours, ~/meta-lister-pilot/demo, as /demo. So --photos, --out and
# --screenshots take container paths under /demo (= ~/meta-lister-pilot/demo): put the photos in
# ~/meta-lister-pilot/demo/photos and give --photos /demo/photos; `evidence --out /demo/evidence` writes to
# ~/meta-lister-pilot/demo/evidence. The pilot CA and pilot-seed.json are mounted read-only.
# Needs the cloud running (backup.sh stops it for about a minute every 6 hours) and the seed done (seed.sh).
set -euo pipefail
cd "$HOME/meta-lister-pilot"
[ -f data/tls/ca.crt ] || { echo "no data/tls/ca.crt in $PWD: deploy.sh makes it" >&2; exit 1; }
# Docker would create a missing mount source as a root-owned folder, which would then block seed.sh.
[ -f data/pilot-seed.json ] || { echo "no data/pilot-seed.json in $PWD: run seed.sh first" >&2; exit 1; }
LAN_IP="$(cat lan-ip)"
IMAGE="$(docker inspect -f '{{.Config.Image}}' meta-lister-cloud)"
if [ "$(docker inspect -f '{{.State.Running}}' meta-lister-cloud)" != "true" ]; then
  echo "meta-lister-cloud is not running (a backup stops it for about a minute every 6 hours; 'docker ps -a' shows its state): try again when it is up" >&2
  exit 1
fi
(umask 077 && mkdir -p demo)
set -a
# shellcheck source=/dev/null
. ./secrets.env
set +a
# --init: Ctrl-C then stops a --wait (Node as a container's first process ignores it).
exec docker run --rm --init --network host --user "$(id -u):$(id -g)" \
  -v "$HOME/meta-lister-pilot/data/tls/ca.crt:/ca.crt:ro" -v "$HOME/meta-lister-pilot/data/pilot-seed.json:/pilot-seed.json:ro" \
  -v "$HOME/meta-lister-pilot/demo:/demo" \
  -e NODE_EXTRA_CA_CERTS=/ca.crt -e PILOT_CLOUD_URL="https://$LAN_IP:8443" -e TESTMARKET_URL="http://$LAN_IP:4100" \
  -e PILOT_STATE_FILE=/pilot-seed.json -e TESTMARKET_CONTROL_TOKEN -e PILOT_TENANT_ADMIN_EMAIL -e PILOT_TENANT_ADMIN_PASSWORD \
  "$IMAGE" node --import tsx scripts/pilot-demo.ts "$@"
