#!/usr/bin/env bash
# copied from cloudhost:~/meta-lister-pilot/api.sh 2026-12-04, sanitized; review before running
# Usage: bash api.sh METHOD PATH [JSON body]. One admin API call as the platform admin; like admin.sh, the password and
# token stay inside the container and are never printed.
set -euo pipefail
cd "$HOME/meta-lister-pilot"
LAN_IP="$(cat lan-ip)"
IMAGE="$(docker inspect -f "{{.Config.Image}}" meta-lister-cloud)"
set -a
. ./secrets.env
set +a
export META_LISTER_ADMIN_PASSWORD="$PILOT_ADMIN_PASSWORD"
exec docker run --rm --network host --user "$(id -u):$(id -g)" -v "$HOME/meta-lister-pilot/data/tls/ca.crt:/ca.crt:ro" \
  -e NODE_EXTRA_CA_CERTS=/ca.crt -e META_LISTER_CLOUD_URL="https://$LAN_IP:8443" \
  -e PILOT_ADMIN_EMAIL -e META_LISTER_ADMIN_PASSWORD -e API_METHOD="$1" -e API_PATH="$2" -e API_BODY="${3:-}" \
  "$IMAGE" sh -c 'T="$(node ops/tools/meta-lister-admin.mjs login --email "$PILOT_ADMIN_EMAIL" 2>/dev/null)" && export T && exec node -e "
const b=process.env.API_BODY;
fetch(process.env.META_LISTER_CLOUD_URL+process.env.API_PATH,{method:process.env.API_METHOD,headers:{accept:\"application/json\",authorization:\"Bearer \"+process.env.T,...(b?{\"content-type\":\"application/json\"}:{})},body:b||undefined}).then(async r=>{console.log(r.status);console.log(await r.text())})"'
