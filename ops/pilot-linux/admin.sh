#!/usr/bin/env bash
# Usage: bash admin.sh <command> [options]   (for example: bash admin.sh devices)
# The admin tool (ops/tools/meta-lister-admin.mjs) against the Option 1b pilot cloud, as the platform admin. It signs
# in with the password from secrets.env inside the container; neither the password nor the token is printed. The
# password reaches the container by name, not as a value in docker's arguments (which ps would show).
set -euo pipefail
cd "$HOME/meta-lister-pilot"
LAN_IP="$(cat lan-ip)"
IMAGE="$(docker inspect -f '{{.Config.Image}}' meta-lister-cloud)"
set -a
# shellcheck source=/dev/null
. ./secrets.env
set +a
export META_LISTER_ADMIN_PASSWORD="$PILOT_ADMIN_PASSWORD"
exec docker run --rm --network host --user "$(id -u):$(id -g)" -v "$HOME/meta-lister-pilot/data/tls/ca.crt:/ca.crt:ro" \
  -e NODE_EXTRA_CA_CERTS=/ca.crt -e META_LISTER_CLOUD_URL="https://$LAN_IP:8443" \
  -e PILOT_ADMIN_EMAIL -e META_LISTER_ADMIN_PASSWORD \
  "$IMAGE" sh -c 'META_LISTER_ADMIN_TOKEN="$(node ops/tools/meta-lister-admin.mjs login --email "$PILOT_ADMIN_EMAIL" 2>/dev/null)" && export META_LISTER_ADMIN_TOKEN && exec node ops/tools/meta-lister-admin.mjs "$@"' admin "$@"
