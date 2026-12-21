#!/usr/bin/env bash
# Usage: bash seed.sh [--new-pairing-code]
# The pilot seed (docs/ops/PILOT_CLOUD.md Step 7) on the Option 1b machine, in a one-off container of the running cloud's
# image. Safe to run again. Passwords come from secrets.env and are never printed. Test users can be changed with
# PILOT_TESTMARKET_USERS (username:Display Name, comma-separated).
set -euo pipefail
cd "$HOME/meta-lister-pilot"
LAN_IP="$(cat lan-ip)"
IMAGE="$(docker inspect -f '{{.Config.Image}}' meta-lister-cloud)"
USERS="${PILOT_TESTMARKET_USERS:-sam.seller:Sam Seller,riley.lot:Riley Lot}"
set -a
# shellcheck source=/dev/null
. ./secrets.env
set +a
exec docker run --rm --network host --user "$(id -u):$(id -g)" -v "$HOME/meta-lister-pilot/data:/data" \
  -e PILOT_CLOUD_URL="https://$LAN_IP:8443" -e NODE_EXTRA_CA_CERTS=/data/tls/ca.crt \
  -e PILOT_ADMIN_EMAIL -e PILOT_ADMIN_PASSWORD -e PILOT_TENANT_ADMIN_EMAIL -e PILOT_TENANT_ADMIN_PASSWORD \
  -e TESTMARKET_URL="http://$LAN_IP:4100" -e TESTMARKET_CONTROL_TOKEN \
  -e "PILOT_TESTMARKET_USERS=$USERS" -e PILOT_TESTMARKET_PASSWORD \
  -e PILOT_STATE_FILE=/data/pilot-seed.json -e PILOT_DEVICE_NAME=g10-lot-box-1 \
  "$IMAGE" node --import tsx scripts/pilot-seed.ts "$@"
