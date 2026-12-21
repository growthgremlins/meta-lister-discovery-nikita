#!/usr/bin/env bash
# Run on the G10's Linux VM as root (Option 1): trust the pilot CA for the worker's HTTPS connection to the cloud.
#
#   sudo bash scripts/pilot-vm-trust.sh <ca.crt copied from the pilot PC> <cloud URL> [worker systemd unit]
#
# Installs the CA as /etc/meta-lister/pilot-ca.crt, gives the worker service NODE_EXTRA_CA_CERTS through a systemd drop-in
# (the unit file itself is not edited), and checks that Node's fetch reaches <cloud URL>/healthz with that CA.
# The CA certificate is public; its private key never leaves the pilot PC.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: sudo $0 <ca.crt> <cloud-url> [worker-unit, default meta-lister-worker.service]" >&2
  exit 2
fi
CA_SRC="$1"
CLOUD_URL="${2%/}"
UNIT="${3:-meta-lister-worker.service}"
CA_DEST=/etc/meta-lister/pilot-ca.crt

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this as root (sudo)." >&2
  exit 2
fi
case "$CLOUD_URL" in
  https://*) ;;
  *)
    echo "The cloud URL must start with https://" >&2
    exit 2
    ;;
esac
if ! openssl x509 -in "$CA_SRC" -noout >/dev/null 2>&1; then
  echo "$CA_SRC is not a PEM certificate." >&2
  exit 2
fi
if ! command -v node >/dev/null 2>&1; then
  echo "node is not on root's PATH. Install the worker first (G10 setup)." >&2
  exit 2
fi
NODE_BIN="$(readlink -f "$(command -v node)")"
if command -v getcap >/dev/null 2>&1 && [ -n "$(getcap "$NODE_BIN" 2>/dev/null)" ]; then
  echo "WARNING: $NODE_BIN has Linux file capabilities; Node then ignores NODE_EXTRA_CA_CERTS." >&2
fi

install -d -m 0755 /etc/meta-lister
install -m 0644 "$CA_SRC" "$CA_DEST"
echo "Installed $CA_DEST. Fingerprint (must match the one pilot-ca.sh printed on the PC):"
openssl x509 -in "$CA_DEST" -noout -fingerprint -sha256

if systemctl cat "$UNIT" >/dev/null 2>&1; then
  install -d -m 0755 "/etc/systemd/system/$UNIT.d"
  printf '[Service]\nEnvironment=NODE_EXTRA_CA_CERTS=%s\n' "$CA_DEST" >"/etc/systemd/system/$UNIT.d/pilot-ca.conf"
  systemctl daemon-reload
  echo "$UNIT will start with NODE_EXTRA_CA_CERTS=$CA_DEST (apply it with: systemctl restart $UNIT)."
else
  echo "There is no systemd unit called $UNIT yet. Units found:" >&2
  systemctl list-unit-files 'meta-lister*' >&2 || true
  echo "Run this script again with the right unit name as the third argument once the worker service exists." >&2
fi

NODE_EXTRA_CA_CERTS="$CA_DEST" node -e '
fetch(process.argv[1] + "/healthz").then(
  async (r) => { console.log("cloud health: HTTP " + r.status + " " + (await r.text())); process.exit(r.ok ? 0 : 1); },
  (e) => { console.error("cloud health FAILED: " + ((e.cause && e.cause.code) || e.message)); process.exit(1); },
);' "$CLOUD_URL"
