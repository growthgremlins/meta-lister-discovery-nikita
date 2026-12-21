#!/usr/bin/env bash
# Usage: sudo bash setup-inventory-agent.sh install [--release /opt/meta-lister-platform/releases/NAME]
#        sudo bash setup-inventory-agent.sh start
#        sudo bash setup-inventory-agent.sh remove
# The inventory agent's unit beside the worker (meta-lister-inventory.service, docs/ops/INVENTORY_BOX_COLLECTION.md).
# install-worker.sh, pair-worker.sh and rollback-worker.sh run this; run it by hand after the worker's cloud address changed.
#   install  its system user, state folder, settings file, unit and the worker's drop-in, from the release (default: the
#            current one). Safe to repeat. Starts nothing. A box that is not paired gets the unit disabled.
#   start    restarts the unit when it is set up and the box is paired. Run it after the worker restarted.
#   remove   stops, disables and removes the unit and the worker's drop-in. The user, its key and the settings file stay.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

# Stub tests only (test/ops.install-worker.test.ts): every file path below sits under this folder instead of /.
# Never set on a real box (sudo clears it anyway).
FS_ROOT="${META_LISTER_TEST_FS_ROOT:-}"
if [ -n "$FS_ROOT" ]; then
  [ -d "$FS_ROOT" ] || die "META_LISTER_TEST_FS_ROOT is not a folder: $FS_ROOT"
  FS_ROOT="$(cd "$FS_ROOT" && pwd -P)"
fi

INV_USER="meta-lister-inventory"
INV_UNIT="meta-lister-inventory.service"
WORKER_USER="meta-lister-worker"
NODE="$FS_ROOT/usr/local/bin/node"
APP_ROOT="$FS_ROOT/opt/meta-lister-platform"
BROWSERS_DIR="$FS_ROOT/opt/meta-lister-platform/ms-playwright"
WORKER_DATA="$FS_ROOT/var/lib/meta-lister-worker"
STATE_DIR="$FS_ROOT/var/lib/meta-lister-inventory"
ENV_DIR="$FS_ROOT/etc/meta-lister-inventory"
ENV_FILE="$ENV_DIR/agent.env"
PILOT_CA="$FS_ROOT/etc/meta-lister/pilot-ca.crt"
SYSTEMD_DIR="$FS_ROOT/etc/systemd/system"
UNIT_FILE="$SYSTEMD_DIR/$INV_UNIT"
# The worker learns which browser is not its own from this drop-in (src/worker/profile_guard.ts).
WORKER_DROPIN="$SYSTEMD_DIR/meta-lister-worker.service.d/40-inventory.conf"

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; }
cmd="${1:-}"
[ $# -eq 0 ] || shift
RELEASE_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --release) RELEASE_DIR="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
case "$cmd" in
  -h | --help) usage; exit 0 ;;
  install | start | remove) ;;
  '') die "say what to do: install, start or remove (see --help)" ;;
  *) die "unknown command: $cmd (see --help)" ;;
esac
require_root

# paired: the worker is paired and the settings file names a device. Only then may the unit be enabled or started.
paired() { [ -f "$WORKER_DATA/identity.json" ] && [ -f "$ENV_FILE" ] && grep -q '^META_LISTER_INVENTORY_DEVICE_ID=.' "$ENV_FILE"; }

remove_agent() {
  systemctl disable --now "$INV_UNIT" >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE" "$WORKER_DROPIN"
  systemctl daemon-reload
  log "   inventory agent: unit and worker drop-in removed; its user, key and $ENV_FILE are kept"
}

# write_env <cloud url> <device id>: the settings the agent takes from the worker's pairing. Lines for any other
# setting (an operator's META_LISTER_INVENTORY_MIN_AVAILABLE_MIB or META_LISTER_INVENTORY_DISPLAY) are kept as they are.
write_env() {
  local tmp="$ENV_FILE.new"
  install -d -o root -g root -m 0755 "$ENV_DIR"
  {
    echo "# Written by ops/vm/setup-inventory-agent.sh from the worker's pairing. The first lines are rewritten on every"
    echo "# install; lines for other settings are kept."
    echo "META_LISTER_INVENTORY_CLOUD_URL=$1"
    echo "META_LISTER_INVENTORY_DEVICE_ID=$2"
    echo "META_LISTER_INVENTORY_STATE_DIR=/var/lib/meta-lister-inventory"
    if [ -f "$PILOT_CA" ]; then echo "META_LISTER_INVENTORY_CA_FILE=/etc/meta-lister/pilot-ca.crt"; fi
    if [ -f "$ENV_FILE" ]; then
      grep -vE '^(# Written by ops/vm/setup-inventory-agent\.sh|# install; lines for other settings are kept\.|META_LISTER_INVENTORY_(CLOUD_URL|DEVICE_ID|STATE_DIR|CA_FILE)=)' "$ENV_FILE" || true
    fi
  } >"$tmp"
  chown "root:$INV_USER" "$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" "$ENV_FILE"
}

install_agent() {
  [ -n "$RELEASE_DIR" ] || RELEASE_DIR="$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)"
  [ -n "$RELEASE_DIR" ] && [ -d "$RELEASE_DIR" ] || die "no release to install the inventory agent from (--release <folder>)"
  [ -f "$RELEASE_DIR/ops/vm/$INV_UNIT" ] && [ -f "$RELEASE_DIR/dist/inventory-agent/main.js" ] ||
    die "$(basename "$RELEASE_DIR") carries no inventory agent (ops/vm/$INV_UNIT and dist/inventory-agent/main.js)"

  # 1. Its own system user and group: no login shell and no home folder of its own (its state folder stands in).
  if ! id -u "$INV_USER" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/meta-lister-inventory --no-create-home --shell /usr/sbin/nologin "$INV_USER"
    log "   inventory agent: created the system user $INV_USER"
  fi
  local uid
  uid="$(id -u "$INV_USER")"
  case "$uid" in
    '' | 0 | *[!0-9]*) die "the user $INV_USER has no usable uid (found '${uid:-none}'): it must be an ordinary system user, never root" ;;
  esac

  # 2. Its state folder: the agent's key lives here. 0755 so the worker can read agent.pub; the agent writes the
  #    private half 0600 itself.
  install -d -m 0755 -o "$INV_USER" -g "$INV_USER" "$STATE_DIR"
  chown "$INV_USER:$INV_USER" "$STATE_DIR"
  chmod 0755 "$STATE_DIR"

  # 3. The agent never reads the worker's folder (0700, the device key is in it). Root asks the worker's own identity
  #    for the two public facts the agent needs, read with node as the worker user so the key never enters this shell.
  local facts="" cloud="" device=""
  if [ -f "$WORKER_DATA/identity.json" ]; then
    facts="$(runuser -u "$WORKER_USER" -- "$NODE" -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(typeof j.cloud_url!=='string'||typeof j.device_id!=='string')process.exit(3);process.stdout.write(j.cloud_url+'\n'+j.device_id+'\n')" "$WORKER_DATA/identity.json")" ||
      die "cannot read the cloud address and the device id from $WORKER_DATA/identity.json"
    cloud="$(printf '%s\n' "$facts" | sed -n 1p)"
    device="$(printf '%s\n' "$facts" | sed -n 2p)"
    # They go into a systemd EnvironmentFile: plain values only.
    [[ "$cloud" =~ ^https?://[A-Za-z0-9._:-]+(/[A-Za-z0-9._~/-]*)?$ ]] || die "the worker's cloud address is not a plain http(s) address: not written to $ENV_FILE"
    [[ "$device" =~ ^[A-Za-z0-9_-]{1,100}$ ]] || die "the worker's device id is not a plain id: not written to $ENV_FILE"
    write_env "$cloud" "$device"
    log "   inventory agent: $ENV_FILE written (root:$INV_USER 0640) for device $device"
    case "$(host_of "$cloud")" in
      10.* | 192.168.* | 169.254.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*)
        warn "the cloud address is on the local network, which the inventory unit may not reach (IPAddressDeny): the agent will not connect until the worker uses the tailnet address (ops/net/set-worker-cloud-url.sh), then run this again"
        ;;
    esac
  fi

  # 4. The browsers the worker's install put there must be usable by this user as well (install-worker.sh: go=rX).
  runuser -u "$INV_USER" -- test -r "$BROWSERS_DIR" -a -x "$BROWSERS_DIR" ||
    die "$INV_USER cannot read $BROWSERS_DIR: chmod -R u=rwX,go=rX it (install-worker.sh does), then run this again"
  local chrome
  chrome="$(find "$BROWSERS_DIR" -maxdepth 3 -type f -name chrome -path '*chrome-linux*' 2>/dev/null | head -n 1 || true)"
  if [ -n "$chrome" ]; then
    runuser -u "$INV_USER" -- test -x "$chrome" || die "$INV_USER cannot run $chrome: chmod -R u=rwX,go=rX $BROWSERS_DIR, then run this again"
  fi

  # 5. The unit, and the worker's drop-in that names this user's uid. The drop-in comes first and the worker restarts
  #    before this unit starts (the caller's order): the worker must know the uid before the agent's browser exists.
  install -d -o root -g root -m 0755 "$(dirname "$WORKER_DROPIN")"
  printf '%s\n' \
    "# Written by ops/vm/setup-inventory-agent.sh. The worker's process scan leaves the browser of this user in this" \
    "# unit alone (src/worker/profile_guard.ts); without it the worker refuses every browser launch while that browser runs." \
    '[Service]' \
    "Environment=META_LISTER_INVENTORY_UID=$uid" \
    "Environment=META_LISTER_INVENTORY_UNIT=$INV_UNIT" >"$WORKER_DROPIN.new"
  chmod 0644 "$WORKER_DROPIN.new"
  mv -f "$WORKER_DROPIN.new" "$WORKER_DROPIN"
  install -m 0644 "$RELEASE_DIR/ops/vm/$INV_UNIT" "$UNIT_FILE"
  systemctl daemon-reload
  if paired; then
    systemctl enable --quiet "$INV_UNIT"
    log "   inventory agent: unit installed and enabled (uid $uid); it starts after the worker"
  else
    systemctl disable --now "$INV_UNIT" >/dev/null 2>&1 || true
    log "   inventory agent: unit installed but left DISABLED: this box is not paired, so there is no device id for it. pair-worker.sh enables it"
  fi
}

start_agent() {
  [ -f "$UNIT_FILE" ] || { log "   inventory agent: not installed on this box, nothing to start"; return 0; }
  paired || { log "   inventory agent: not paired (no device id in $ENV_FILE), left disabled and stopped"; return 0; }
  [ -f "$WORKER_DROPIN" ] || die "$WORKER_DROPIN is missing: the worker would refuse every browser launch while the agent's browser runs. Run: sudo bash $0 install"
  systemctl reset-failed "$INV_UNIT" 2>/dev/null || true
  systemctl restart "$INV_UNIT"
  sleep 3
  systemctl is-active --quiet "$INV_UNIT" || die "the inventory agent did not stay running: journalctl -u $INV_UNIT -n 50 -o cat"
  log "   inventory agent running. Logs: journalctl -u $INV_UNIT -f -o cat"
}

case "$cmd" in
  install) install_agent ;;
  start) start_agent ;;
  remove) remove_agent ;;
esac
