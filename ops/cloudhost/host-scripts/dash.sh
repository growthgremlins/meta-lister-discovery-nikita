#!/usr/bin/env bash
# copied from cloudhost:~/meta-lister-pilot/dash.sh 2026-12-04, sanitized; review before running
# Usage: bash dash.sh <script.mjs> [args]. Runs a script in the cloud image with a platform-admin token in $T.
set -euo pipefail
cd "$HOME/meta-lister-pilot"
IMAGE="$(docker inspect -f "{{.Config.Image}}" meta-lister-cloud)"
set -a; . ./secrets.env; set +a
export META_LISTER_ADMIN_PASSWORD="$PILOT_ADMIN_PASSWORD"
S="$1"; shift
exec docker run --rm --network host --user "$(id -u):$(id -g)" -v "$PWD/data/tls/ca.crt:/ca.crt:ro" -v "$PWD/$S:/s.mjs:ro" \
  -e NODE_EXTRA_CA_CERTS=/ca.crt -e META_LISTER_CLOUD_URL="https://$(cat lan-ip):8443" -e PILOT_ADMIN_EMAIL -e META_LISTER_ADMIN_PASSWORD \
  "$IMAGE" sh -c 'T="$(node ops/tools/meta-lister-admin.mjs login --email "$PILOT_ADMIN_EMAIL" 2>/dev/null)" && export T && exec node /s.mjs "$@"' s "$@"
