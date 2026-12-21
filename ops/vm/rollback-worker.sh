#!/usr/bin/env bash
# Usage: sudo bash rollback-worker.sh [--to meta-lister-platform-VERSION-COMMIT]
# Switches the worker back to a release kept under /opt/meta-lister-platform/releases (default: the one install-worker.sh
# recorded as /opt/meta-lister-platform/previous). Profiles, the lock root, its anchors and the device trust stay as they
# are: an older worker without profile locks ignores them, and the next upgrade reuses them. See docs/ops/PROFILE_LOCKS.md.
# The inventory agent's unit follows the release: reinstalled from a release that carries it, otherwise stopped, disabled
# and removed with the worker's drop-in (its user, key and settings file stay). See docs/ops/INVENTORY_BOX_COLLECTION.md.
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
APP_ROOT="$FS_ROOT/opt/meta-lister-platform"
DATA_DIR="$FS_ROOT/var/lib/meta-lister-worker"
SYSTEMD_DIR="$FS_ROOT/etc/systemd/system"
UNIT="$SYSTEMD_DIR/meta-lister-worker.service"
NODE="$FS_ROOT/usr/local/bin/node"
LOCK_ROOT="$FS_ROOT/var/lib/meta-lister-profile-locks"
ANCHOR_SOCKET="$FS_ROOT/run/meta-lister-profile-anchor.sock"
ANCHOR_UNITS=(meta-lister-profile-anchor.socket meta-lister-profile-anchor@.service)
INVENTORY_UNIT="meta-lister-inventory.service"
INVENTORY_DROPIN="$SYSTEMD_DIR/meta-lister-worker.service.d/40-inventory.conf"
TARGET_NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --to) TARGET_NAME="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
if [ -n "$TARGET_NAME" ]; then
  case "$TARGET_NAME" in
    meta-lister-platform-* ) ;;
    *) die "not a release name: $TARGET_NAME (ls -1 $APP_ROOT/releases/)" ;;
  esac
  [[ "$TARGET_NAME" != */* ]] || die "give the release name only, not a path: $TARGET_NAME"
fi
require_root

CURRENT="$(readlink -f "$APP_ROOT/current" 2>/dev/null || true)"
if [ -n "$TARGET_NAME" ]; then
  TARGET="$APP_ROOT/releases/$TARGET_NAME"
else
  [ -L "$APP_ROOT/previous" ] || die "no previous release recorded ($APP_ROOT/previous); name one: --to <release> (ls -1 $APP_ROOT/releases/)"
  TARGET="$(readlink -f "$APP_ROOT/previous")"
fi
[ -d "$TARGET" ] && [ -f "$TARGET/dist/worker/main.js" ] || die "not an installed release: $TARGET"
[ "$TARGET" != "$CURRENT" ] || die "$(basename "$TARGET") is already the current release"
log "rolling back from $(basename "${CURRENT:-none}") to $(basename "$TARGET")"

log "1/3 stopping the worker"
systemctl stop meta-lister-worker.service 2>/dev/null || true

log "2/3 switching to $(basename "$TARGET") and its own service files"
ln -sfn "releases/$(basename "$TARGET")" "$APP_ROOT/current.new"
mv -T "$APP_ROOT/current.new" "$APP_ROOT/current"
if [ -n "$CURRENT" ] && [ -d "$CURRENT" ]; then
  ln -sfn "releases/$(basename "$CURRENT")" "$APP_ROOT/previous.new"
  mv -T "$APP_ROOT/previous.new" "$APP_ROOT/previous"
fi
install -m 0644 "$TARGET/ops/vm/meta-lister-worker.service" "$UNIT"
if [ -f "$TARGET/dist/ops/profile-anchor.js" ] && [ -f "$TARGET/ops/vm/meta-lister-profile-anchor.socket" ]; then
  for unit in "${ANCHOR_UNITS[@]}"; do install -m 0644 "$TARGET/ops/vm/$unit" "$SYSTEMD_DIR/$unit"; done
  systemctl daemon-reload
  systemctl enable --quiet meta-lister-profile-anchor.socket
  systemctl restart meta-lister-profile-anchor.socket
  log "   that release has profile locks: provisioning socket installed"
  # Profiles made while a release without locks ran have no anchor yet; the same checks as an install, before the start.
  ANCHOR_TOOL=("$NODE" "$TARGET/dist/ops/profile-anchor.js")
  "${ANCHOR_TOOL[@]}" provision-existing || die "could not provision the anchors of the existing profiles (see above); the worker was not started"
  if [ -f "$DATA_DIR/identity.json" ]; then
    "${ANCHOR_TOOL[@]}" pin-trust --identity "$DATA_DIR/identity.json" || die "could not pin the device trust (see above); the worker was not started"
    "${ANCHOR_TOOL[@]}" check || die "profile lock preflight failed (see above); the worker was not started"
    (cd "$TARGET" && runuser -u meta-lister-worker -- env DREIDAS_LOCK_ROOT="$LOCK_ROOT" META_LISTER_PROFILE_ANCHOR_SOCKET="$ANCHOR_SOCKET" \
      "$NODE" --disable-warning=ExperimentalWarning dist/worker/main.js preflight --data-dir "$DATA_DIR") | sed 's/^/   /' ||
      die "the worker's preflight failed (see above); the worker was not started"
  fi
else
  # An older release has no provisioning tool, so its socket would answer nothing. Its worker uses no profile locks.
  systemctl disable --now meta-lister-profile-anchor.socket >/dev/null 2>&1 || true
  for unit in "${ANCHOR_UNITS[@]}"; do rm -f "$SYSTEMD_DIR/$unit"; done
  systemctl daemon-reload
  log "   that release has no profile locks: provisioning socket removed; lock root, anchors and trust kept unchanged"
fi
# The inventory agent, before the worker starts. A release that carries it sets it up again from its own files. An older
# release has no agent, and its worker does not know the agent's browser: left running, that browser would make the
# old worker refuse every browser launch, so the unit and the worker's drop-in go.
INVENTORY=no
if [ -f "$TARGET/ops/vm/$INVENTORY_UNIT" ] && [ -f "$TARGET/dist/inventory-agent/main.js" ] && [ -f "$TARGET/ops/vm/setup-inventory-agent.sh" ]; then
  if bash "$TARGET/ops/vm/setup-inventory-agent.sh" install --release "$TARGET"; then
    INVENTORY=yes
  else
    warn "the inventory agent was not set up (see above). The rollback goes on without it; the agent is stopped and disabled"
    systemctl disable --now "$INVENTORY_UNIT" >/dev/null 2>&1 || true
  fi
elif [ -f "$SYSTEMD_DIR/$INVENTORY_UNIT" ] || [ -f "$INVENTORY_DROPIN" ]; then
  systemctl disable --now "$INVENTORY_UNIT" >/dev/null 2>&1 || true
  rm -f "$SYSTEMD_DIR/$INVENTORY_UNIT" "$INVENTORY_DROPIN"
  systemctl daemon-reload
  log "   that release has no inventory agent: its unit and the worker's drop-in removed; its user, key and settings kept unchanged"
fi

log "3/3 starting the worker"
if [ -f "$DATA_DIR/identity.json" ]; then
  systemctl reset-failed meta-lister-worker.service 2>/dev/null || true
  systemctl restart meta-lister-worker.service
  sleep 5
  systemctl is-active --quiet meta-lister-worker.service || die "the worker did not stay running on $(basename "$TARGET"): journalctl -u meta-lister-worker -n 50 -o cat"
  log "worker running on $(basename "$TARGET")"
  if [ "$INVENTORY" = yes ]; then
    bash "$TARGET/ops/vm/setup-inventory-agent.sh" start ||
      warn "the inventory agent did not start (see above). The worker runs; look at: journalctl -u $INVENTORY_UNIT -n 50 -o cat"
  fi
else
  log "not paired: the worker was not started"
fi
