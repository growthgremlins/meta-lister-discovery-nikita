#!/usr/bin/env bash
# Usage: sudo bash pair-worker.sh --cloud http://192.168.1.50:8080 [--name g10-pilot-1] [--code ABCD-EFGH-JKLM]
# One-time pairing of this VM's worker with the Dreidas cloud, then starts the worker service.
# Without --code it asks for the code. An operator makes the code in the cloud; it works once, for 15 minutes.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

DATA_DIR="/var/lib/meta-lister-worker"
APP="/opt/meta-lister-platform/current"
CLOUD=""
CODE=""
NAME="$(hostname)"
while [ $# -gt 0 ]; do
  case "$1" in
    --cloud) CLOUD="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --code) CODE="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --name) NAME="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[ -n "$CLOUD" ] || die "give the cloud address, for example: --cloud http://192.168.1.50:8080"
require_root
[ ! -f "$DATA_DIR/identity.json" ] || die "already paired ($DATA_DIR/identity.json exists). To pair again on purpose, follow docs/ops/RESCUE.md 'Pair again or replace the box'."
[ -x /usr/local/bin/node ] && [ -f "$APP/dist/worker/main.js" ] || die "install the worker first: sudo bash install-worker.sh <release>.tar.gz"
# An HTTPS pilot cloud with its own certificate authority (pilot-cloud plan): its pilot-vm-trust.sh installs the CA at
# this path and gives the service NODE_EXTRA_CA_CERTS through a systemd drop-in. Trust it here too, for the check and
# for pairing. Without that file nothing changes.
PILOT_CA="/etc/meta-lister/pilot-ca.crt"
CURL_CA=()
NODE_CA=()
if [ -f "$PILOT_CA" ]; then
  CURL_CA=(--cacert "$PILOT_CA")
  NODE_CA=("NODE_EXTRA_CA_CERTS=$PILOT_CA")
fi
curl -fsS --max-time 10 "${CURL_CA[@]}" "$CLOUD/healthz" >/dev/null || die "this VM cannot reach $CLOUD/healthz (check the address, the cloud window and the dev PC firewall rule)"
if [ -z "$CODE" ]; then read -r -p "Pairing code: " CODE; fi
[ -n "$CODE" ] || die "no pairing code given"

runuser -u meta-lister-worker -- env "${NODE_CA[@]}" /usr/local/bin/node --disable-warning=ExperimentalWarning "$APP/dist/worker/main.js" pair --cloud "$CLOUD" --code "$CODE" --name "$NAME" --data-dir "$DATA_DIR"
# Profile locks (docs/ops/PROFILE_LOCKS.md): root pins this pairing's device ids and cloud key, the only thing it checks
# a new profile's grant against. A fresh pairing replaces an older pin on purpose.
ANCHOR_TOOL=(/usr/local/bin/node "$APP/dist/ops/profile-anchor.js")
"${ANCHOR_TOOL[@]}" pin-trust --identity "$DATA_DIR/identity.json" --replace || die "could not pin the device trust (see above); the worker was not started"
"${ANCHOR_TOOL[@]}" check || die "profile lock preflight failed (see above); the worker was not started"
runuser -u meta-lister-worker -- env DREIDAS_LOCK_ROOT=/var/lib/meta-lister-profile-locks META_LISTER_PROFILE_ANCHOR_SOCKET=/run/meta-lister-profile-anchor.sock \
  /usr/local/bin/node --disable-warning=ExperimentalWarning "$APP/dist/worker/main.js" preflight --data-dir "$DATA_DIR" || die "the worker's preflight failed (see above); the worker was not started"
# The inventory agent (docs/ops/INVENTORY_BOX_COLLECTION.md), when this release carries it: the install left its unit
# disabled because there was no device id. Now there is one: write its settings and enable it, before the worker starts.
# It is a second service, so a failure here is a warning and the pairing goes on.
INVENTORY=no
if [ -f "$APP/ops/vm/meta-lister-inventory.service" ] && [ -f "$APP/dist/inventory-agent/main.js" ]; then
  if bash "$APP/ops/vm/setup-inventory-agent.sh" install --release "$(readlink -f "$APP")"; then
    INVENTORY=yes
  else
    warn "the inventory agent was not set up (see above); the worker is paired and starts without it"
    systemctl disable --now meta-lister-inventory.service >/dev/null 2>&1 || true
  fi
fi
systemctl enable meta-lister-worker.service >/dev/null
systemctl reset-failed meta-lister-worker.service 2>/dev/null || true
systemctl restart meta-lister-worker.service
sleep 5
systemctl is-active --quiet meta-lister-worker.service || die "the worker did not stay running: journalctl -u meta-lister-worker -n 50 -o cat"
log "paired and running. Logs: journalctl -u meta-lister-worker -f -o cat"
if [ "$INVENTORY" = yes ]; then
  bash "$APP/ops/vm/setup-inventory-agent.sh" start ||
    warn "the inventory agent did not start (see above). The worker runs; look at: journalctl -u meta-lister-inventory -n 50 -o cat"
fi
