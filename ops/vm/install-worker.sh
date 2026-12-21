#!/usr/bin/env bash
# Usage: sudo bash install-worker.sh ~/meta-lister-platform-0.1.0-1a2b3c4.tar.gz
# Installs or upgrades the Meta Lister worker inside the Dreidas VM from a release made with `npm run release` on the dev PC.
# The .sha256 file must sit next to the tarball. It checks the download hosts before it changes anything. Install when no job runs.
# Also sets up profile locks (docs/ops/PROFILE_LOCKS.md): the root-owned lock root, an anchor for every existing profile
# (profiles themselves are never changed) and the socket through which root provisions the anchors of new sign-ins.
# A release that carries the inventory agent also gets its unit set up beside the worker (setup-inventory-agent.sh,
# docs/ops/INVENTORY_BOX_COLLECTION.md): the worker restarts first, then the agent.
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

NODE_VERSION="22.23.4"
NODE_DIST="https://nodejs.org/dist/v$NODE_VERSION"
NODE_TAR="node-v$NODE_VERSION-linux-x64.tar.xz"
APP_ROOT="/opt/meta-lister-platform"
BROWSERS_DIR="/opt/meta-lister-platform/ms-playwright"
DATA_DIR="/var/lib/meta-lister-worker"
SERVICE_USER="meta-lister-worker"
UNIT="/etc/systemd/system/meta-lister-worker.service"
LOCK_ROOT="/var/lib/meta-lister-profile-locks"
ANCHOR_SOCKET="/run/meta-lister-profile-anchor.sock"
BIN="$FS_ROOT/usr/local/bin"
APP_ROOT="$FS_ROOT$APP_ROOT" BROWSERS_DIR="$FS_ROOT$BROWSERS_DIR" DATA_DIR="$FS_ROOT$DATA_DIR" UNIT="$FS_ROOT$UNIT"
LOCK_ROOT="$FS_ROOT$LOCK_ROOT" ANCHOR_SOCKET="$FS_ROOT$ANCHOR_SOCKET"
SYSTEMD_DIR="$(dirname "$UNIT")"
ANCHOR_UNITS=(meta-lister-profile-anchor.socket meta-lister-profile-anchor@.service)
# The inventory agent's unit (ops/vm/meta-lister-inventory.service), set up by setup-inventory-agent.sh from a release
# that carries it. Its drop-in for the worker (40-inventory.conf) is the one drop-in an install writes by itself.
INVENTORY_UNIT="meta-lister-inventory.service"
# Drop-ins the operator installs by hand, each only with the owner's approval for that device (docs/ops/HEADED_WORKER.md).
# This script never creates or removes them; it checks the release against the ones it finds.
# (40-inventory.conf is not one of them: setup-inventory-agent.sh writes it, see above.)
DROPIN_DIR="$SYSTEMD_DIR/meta-lister-worker.service.d"
HEADED_CONF="$DROPIN_DIR/10-headed.conf"
PILOT_CONF="$DROPIN_DIR/20-pilot-facebook.conf"
HEADED_RELEASE_FILE="ops/vm/meta-lister-worker.service.d/10-headed.conf"

case "${1:-}" in
  -h | --help)
    sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  '') die "give the release file: sudo bash $0 ~/meta-lister-platform-VERSION-COMMIT.tar.gz" ;;
esac
TARBALL="$(readlink -f "$1")"
RELEASE="$(basename "$TARBALL" .tar.gz)"
case "$RELEASE" in
  meta-lister-platform-*) ;;
  *) die "not a Meta Lister Platform release file: $(basename "$TARBALL")" ;;
esac
require_root
require_ubuntu_2404 "$FS_ROOT/etc/os-release"

# The lock root, checked before anything changes: one that is not a plain root:root 0755 directory is a finding to look
# at, never something this script repairs, so the install stops while the running worker is still untouched.
check_lock_root() {
  if [ -L "$LOCK_ROOT" ] || { [ -e "$LOCK_ROOT" ] && [ ! -d "$LOCK_ROOT" ]; }; then
    die "$LOCK_ROOT exists but is not a plain directory: check what it is and remove it by hand (docs/ops/PROFILE_LOCKS.md)"
  fi
  if [ -d "$LOCK_ROOT" ] && [ "$(stat -c '%u:%g %a' "$LOCK_ROOT")" != "0:0 755" ]; then
    die "$LOCK_ROOT must be root:root with mode 0755 (found $(stat -c '%U:%G %a' "$LOCK_ROOT")); see docs/ops/PROFILE_LOCKS.md"
  fi
  return 0
}
check_lock_root

# The folder of the release that runs, or nothing on a first install (readlink -f alone would answer the link's own path).
running_release() {
  if [ -L "$APP_ROOT/current" ]; then readlink -f "$APP_ROOT/current" 2>/dev/null || true; fi
}

# remove_dir <folder>: rm -rf, but never the folder the current link points to (the release that runs).
remove_dir() {
  local running
  running="$(running_release)"
  if [ -n "$running" ] && [ "$(readlink -f "$1" 2>/dev/null || true)" = "$running" ]; then
    die "refusing to delete $1: it is the release that runs now"
  fi
  rm -rf "$1"
}

# Until the switch (step 8) the running worker is the old release. If this install had to stop it early (reinstalling
# the release that is running), any failure before the switch, including one that stops the script by itself (npm ci,
# Chromium), starts it again on the way out.
STOPPED_EARLY=no
SWITCHED=no
restart_after_failure() {
  local code=$?
  [ "$code" -ne 0 ] && [ "$SWITCHED" = no ] && [ "$STOPPED_EARLY" = yes ] || return 0
  if [ -f "$DATA_DIR/identity.json" ]; then
    if systemctl start meta-lister-worker.service; then
      log "the worker runs again on the release that was running; nothing was switched"
    else
      warn "could not start the worker again: systemctl start meta-lister-worker"
    fi
  fi
}
trap restart_after_failure EXIT
fail_before_switch() { die "$1"; }

node_ok() { [ -x "$BIN/node" ] && [ "$("$BIN/node" --version)" = "v$NODE_VERSION" ]; }

install_node() {
  if node_ok; then
    log "   Node.js v$NODE_VERSION is already installed"
    return
  fi
  local work
  work="$(mktemp -d)"
  download "$NODE_DIST/SHASUMS256.txt" "$work/SHASUMS256.txt"
  download "$NODE_DIST/$NODE_TAR" "$work/$NODE_TAR"
  verify_sha256 "$work/SHASUMS256.txt" "$work/$NODE_TAR"
  mkdir -p "$FS_ROOT/opt/node" "$BIN"
  tar -xJf "$work/$NODE_TAR" -C "$FS_ROOT/opt/node" --no-same-owner
  for bin in node npm npx; do ln -sfn "$FS_ROOT/opt/node/node-v$NODE_VERSION-linux-x64/bin/$bin" "$BIN/$bin"; done
  rm -rf "$work"
  log "   installed $("$BIN/node" --version)"
}

# The registry npm ci will use: root's npm configuration when Node is already installed, else npm's default.
npm_registry() {
  local registry=""
  if node_ok && [ -x "$BIN/npm" ]; then registry="$(HOME=/root "$BIN/npm" config get registry 2>/dev/null || true)"; fi
  case "$registry" in
    http://* | https://*) printf '%s' "$registry" ;;
    *) printf '%s' "https://registry.npmjs.org/" ;;
  esac
}

# The Ubuntu package mirrors apt uses (playwright install --with-deps runs apt-get), from both source formats.
ubuntu_mirrors() {
  local f
  {
    for f in "$FS_ROOT"/etc/apt/sources.list.d/*.sources; do
      [ -f "$f" ] && awk 'tolower($1) == "uris:" { for (i = 2; i <= NF; i++) print $i }' "$f"
    done
    for f in "$FS_ROOT/etc/apt/sources.list" "$FS_ROOT"/etc/apt/sources.list.d/*.list; do
      [ -f "$f" ] && awk '$1 == "deb" { for (i = 2; i <= NF; i++) if ($i ~ /^https?:\/\//) { print $i; break } }' "$f"
    done
  } | grep -E '^https?://[^/]+/ubuntu(-ports)?/?$' | sort -u || true
}

# tree_sha256 <folder>: computeTreeSha256 (src/worker/extension/spec.ts) in bash. Every file, sorted by its relative path
# in byte order, is fed in as path NUL length NUL bytes NUL; the worker checks the same hash again before each launch.
tree_sha256() {
  (cd "$1" && find . -type f -print0 | sed -z 's|^\./||' | LC_ALL=C sort -z | while IFS= read -r -d '' rel; do
    printf '%s\0%s\0' "$rel" "$(wc -c <"$rel" | tr -d ' ')"
    cat -- "$rel"
    printf '\0'
  done) | sha256sum | cut -d' ' -f1
}

# headed_self_check_problem <output>: prints why the headed self-check did not pass, nothing when it passed. Every
# browser it started must be headed, on an X display, the pinned Playwright Chromium, without --headless or a CDP port.
headed_self_check_problem() {
  local ids l
  ids="$(printf '%s\n' "$1" | grep '^{"test":"identity"' || true)"
  [ -n "$ids" ] || { echo "no headed browser started (no identity record)"; return 0; }
  while IFS= read -r l; do
    case "$l" in *'"headless":false'*) ;; *) echo "a browser ran headless: $l"; return 0 ;; esac
    case "$l" in *'"display":":'[0-9]*) ;; *) echo "a browser had no X display: $l"; return 0 ;; esac
    case "$l" in *'/chrome-linux64/chrome"'*) ;; *) echo "not the pinned Chromium (chrome-linux64/chrome): $l"; return 0 ;; esac
    case "$l" in *'"argv_headless":false'*) ;; *) echo "--headless in the browser's argv: $l"; return 0 ;; esac
    case "$l" in *'"argv_remote_debugging_port":false'*) ;; *) echo "a DevTools debugging-port flag in the browser's argv: $l"; return 0 ;; esac
  done <<<"$ids"
  grep -q '^{"test":"summary","overall":"PASS"' <<<"$1" || echo "the measurement's summary is not PASS"
  return 0
}

log "1/9 checking the release file and the hosts this install downloads from"
verify_sha256 "$TARBALL.sha256" "$TARBALL"
DOWNLOADS=()
node_ok || DOWNLOADS+=("Node.js download" "$NODE_DIST/SHASUMS256.txt")
DOWNLOADS+=("npm registry" "$(npm_registry)")
# Playwright tries its mirrors in turn, so any one of them is enough (PLAYWRIGHT_DOWNLOAD_HOST replaces them all).
DOWNLOADS+=("Chromium download for Playwright" "${PLAYWRIGHT_DOWNLOAD_HOST:-https://cdn.playwright.dev https://playwright.download.prss.microsoft.com}")
MIRRORS="$(ubuntu_mirrors)"
if [ -n "$MIRRORS" ]; then
  while IFS= read -r mirror; do DOWNLOADS+=("Ubuntu package mirror for Chromium's libraries" "$mirror"); done <<<"$MIRRORS"
else
  warn "no Ubuntu package mirror found under /etc/apt: Chromium's system libraries may not install"
fi
check_downloads "${DOWNLOADS[@]}"

log "2/9 Node.js $NODE_VERSION (official nodejs.org build, checksum verified)"
install_node

log "3/9 service user $SERVICE_USER and data folder $DATA_DIR"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
chmod 0700 "$DATA_DIR"

log "4/9 unpacking $RELEASE"
STAGE="$APP_ROOT/releases/.$RELEASE.partial"
FINAL="$APP_ROOT/releases/$RELEASE"
KEPT="$APP_ROOT/releases/.$RELEASE.replaced"
remove_dir "$STAGE"
mkdir -p "$STAGE"
tar -xzf "$TARBALL" -C "$STAGE" --no-same-owner --no-same-permissions --warning=no-unknown-keyword
chown -R root:root "$STAGE"
chmod -R u=rwX,go=rX "$STAGE"
[ -f "$STAGE/dist/worker/main.js" ] || die "the release has no dist/worker/main.js"
[ -f "$STAGE/dist/ops/profile-anchor.js" ] || die "the release has no dist/ops/profile-anchor.js (profile lock provisioning)"
if grep -q '"test_fixtures": true' "$STAGE/RELEASE.json" 2>/dev/null; then
  warn "this release includes TEST FIXTURES (the testmarket sign-in helper in ops/testing): for test boxes only"
fi
# The pinned bridge extension (RELEASE.json's extension block), if the release carries one: plain folders 0755 and
# files 0644 whatever the umask or the tarball said, and exactly the tree RELEASE.json pins.
EXT_DIR="$STAGE/extension"
EXT_SHA=""
if [ -e "$EXT_DIR" ] || [ -L "$EXT_DIR" ]; then
  { [ -d "$EXT_DIR" ] && [ ! -L "$EXT_DIR" ]; } || die "the release's extension is not a plain folder"
  BAD="$(find "$EXT_DIR" ! -type f ! -type d -print -quit)"
  [ -z "$BAD" ] || die "the release's extension tree holds something that is not a plain file or folder: ${BAD#"$STAGE"/}"
  find "$EXT_DIR" -type d -exec chmod 0755 {} +
  find "$EXT_DIR" -type f -exec chmod 0644 {} +
  WANT="$(sed -n 's/^ *"tree_sha256": *"\([0-9a-f]\{64\}\)".*/\1/p' "$STAGE/RELEASE.json")"
  [ "$(printf '%s\n' "$WANT" | grep -c .)" = 1 ] || die "the release carries an extension tree but RELEASE.json pins no single tree_sha256"
  EXT_SHA="$(tree_sha256 "$EXT_DIR")"
  [ "$EXT_SHA" = "$WANT" ] || die "the extension tree's sha256 $EXT_SHA is not RELEASE.json's $WANT: the release was changed after it was made"
  log "   extension tree $EXT_SHA matches RELEASE.json (folders 0755, files 0644)"
fi
# The pilot drop-in points the worker at current/extension: a release without that exact tree would stop the pilot.
if [ -f "$PILOT_CONF" ]; then
  [ -n "$EXT_SHA" ] || die "$PILOT_CONF is installed but $RELEASE carries no extension: install a release made with --extension, or roll the pilot drop-in back first (docs/ops/HEADED_WORKER.md)"
  PILOT_SHA="$(sed -n 's/^Environment=META_LISTER_EXTENSION_TREE_SHA256=//p' "$PILOT_CONF")"
  [ "$PILOT_SHA" = "$EXT_SHA" ] || die "$PILOT_CONF pins extension tree ${PILOT_SHA:-none} but $RELEASE carries $EXT_SHA: install the pilot drop-in from this release's RELEASE.json (docs/ops/HEADED_WORKER.md)"
fi
REINSTALL=no
if [ "$(running_release)" = "$FINAL" ]; then
  REINSTALL=yes
  if systemctl is-active --quiet meta-lister-worker.service; then
    log "   $RELEASE is the release running now: stopping the worker to install it again"
    systemctl stop meta-lister-worker.service
    STOPPED_EARLY=yes
  fi
fi
if [ "$REINSTALL" = yes ]; then
  # The running release stays exactly as it is: the new copy is installed in $STAGE and takes its place only at the
  # switch (step 8). Playwright already knows the folder $FINAL from the first install of this release, so the browsers
  # it refers to are kept (see the next comment).
  INSTALL_DIR="$STAGE"
  log "   installing the new copy beside it; the running copy is replaced only at the switch"
else
  # The release goes to its final folder BEFORE Chromium is installed. Playwright remembers the folder it installs from
  # (ms-playwright/.links) and, on every later install, deletes each browser that no existing folder still refers to.
  # Installed from a folder that is renamed afterwards, the next upgrade would delete the Chromium of the release still
  # running and of every release kept for a rollback.
  remove_dir "$FINAL"
  mv "$STAGE" "$FINAL"
  INSTALL_DIR="$FINAL"
fi

log "5/9 runtime packages only (npm ci --omit=dev)"
(cd "$INSTALL_DIR" && HOME=/root PATH="$BIN:$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

log "6/9 Chromium for Playwright, with the system libraries it needs"
mkdir -p "$BROWSERS_DIR"
(cd "$INSTALL_DIR" && HOME=/root PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR" ./node_modules/.bin/playwright install --with-deps chromium)
chmod -R u=rwX,go=rX "$BROWSERS_DIR"
if [ -f "$HEADED_CONF" ]; then
  # Headed mode (docs/ops/HEADED_WORKER.md): one Xvfb per running account, so up to META_LISTER_MAX_CONCURRENT of them.
  log "   headed drop-in $HEADED_CONF: checking it, Xvfb and the fonts"
  cmp -s "$HEADED_CONF" "$INSTALL_DIR/$HEADED_RELEASE_FILE" ||
    fail_before_switch "$HEADED_CONF differs from this release's $HEADED_RELEASE_FILE: install that file with install -m 0644 (an empty META_LISTER_HEADLESS= stops the worker with BROWSER_MODE_CONFLICT, exit 2; docs/ops/HEADED_WORKER.md)"
  dpkg -s xvfb >/dev/null 2>&1 || fail_before_switch "xvfb is not installed (needed for headed mode)"
  command -v Xvfb >/dev/null || fail_before_switch "Xvfb binary not found"
  FONTS="$( (fc-list 2>/dev/null || true) | wc -l | tr -d ' ')"
  [ "${FONTS:-0}" -ge 1 ] ||
    fail_before_switch "fc-list lists 0 fonts: headed Chromium would draw no text. fonts-dejavu-core is the owner-approved package; install it only with that approval (apt-get install fonts-dejavu-core). This script never installs it"
  log "   xvfb installed, Xvfb at $(command -v Xvfb), $FONTS font(s)"
fi

# Root's own tool from the new release: it only looks at profiles, and writes only the lock root and the device trust.
ANCHOR_TOOL=("$BIN/node" "$INSTALL_DIR/dist/ops/profile-anchor.js")
log "7/9 profile locks and checks, while the running worker is still untouched"
check_lock_root
if [ ! -d "$LOCK_ROOT" ]; then
  install -d -o root -g root -m 0755 "$LOCK_ROOT"
  log "   created $LOCK_ROOT (root:root, 0755)"
fi
check_lock_root
PAIRED=no
if [ -f "$DATA_DIR/identity.json" ]; then
  PAIRED=yes
  # A box paired before profile locks: pin what root trusts from the identity it has. A different existing pin stops here.
  "${ANCHOR_TOOL[@]}" pin-trust --identity "$DATA_DIR/identity.json" || fail_before_switch "could not pin the device trust (see above); nothing was switched"
fi
"${ANCHOR_TOOL[@]}" provision-existing || fail_before_switch "could not provision the anchors of the existing profiles (see above); nothing was switched"
CLI_OUT="$(cd "$INSTALL_DIR" && runuser -u "$SERVICE_USER" -- "$BIN/node" --disable-warning=ExperimentalWarning dist/worker/main.js 2>&1 || true)"
case "$CLI_OUT" in
  *"Usage: worker pair"*) log "   worker CLI starts" ;;
  *) fail_before_switch "the worker CLI did not start: $CLI_OUT" ;;
esac
BROWSER_OUT="$(cd "$INSTALL_DIR" && runuser -u "$SERVICE_USER" -- env HOME="$DATA_DIR" PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR" "$BIN/node" --input-type=module -e "const { chromium } = await import('playwright'); const b = await chromium.launch(); console.log('browser ok ' + b.version()); await b.close();" 2>&1)" ||
  fail_before_switch "Chromium did not start as $SERVICE_USER: $BROWSER_OUT"
log "   $BROWSER_OUT"
if [ -f "$HEADED_CONF" ]; then
  # The headed self-check, under the unit's own hardening: one synthetic temporary profile on the owned TestMarket at
  # 127.0.0.1 (testmarket only). It never touches a real profile, the cloud or Facebook.
  [ -f "$INSTALL_DIR/scripts/measure-headed-browser.mjs" ] || fail_before_switch "this release has no scripts/measure-headed-browser.mjs (the headed self-check)"
  log "   headed self-check: one temporary profile on the local TestMarket, as $SERVICE_USER"
  SELF_CODE=0
  SELF_OUT="$(systemd-run --wait --pipe --quiet --collect --uid="$SERVICE_USER" \
    -p PrivateTmp=yes -p ProtectSystem=strict -p ProtectHome=yes -p NoNewPrivileges=yes -p UMask=0077 \
    -p ReadWritePaths="$DATA_DIR" --working-directory="$INSTALL_DIR" --setenv=PLAYWRIGHT_BROWSERS_PATH="$BROWSERS_DIR" \
    "$BIN/node" "$INSTALL_DIR/scripts/measure-headed-browser.mjs" --accounts 1 --settle 5 --fixture local \
    --out /tmp/meta-lister-headed-self-check 2>&1)" || SELF_CODE=$?
  if [ "$SELF_CODE" -ne 0 ]; then
    SELF_PROBLEM="it exited $SELF_CODE"
  else
    SELF_PROBLEM="$(headed_self_check_problem "$SELF_OUT")"
  fi
  if [ -n "$SELF_PROBLEM" ]; then
    printf '%s\n' "$SELF_OUT" | tail -n 30 | sed 's/^/   /' >&2
    fail_before_switch "headed self-check failed: $SELF_PROBLEM; nothing was switched (docs/ops/HEADED_WORKER.md)"
  fi
  # Here-strings, not pipes: under pipefail a grep that stops at its first match can fail the writer (exit 141).
  SELF_ID="$(grep -m1 '^{"test":"identity"' <<<"$SELF_OUT")"
  SELF_DISPLAY="$(printf '%s' "$SELF_ID" | sed -n 's/.*"display":"\(:[0-9]*\)".*/\1/p')"
  SELF_EXE="$(printf '%s' "$SELF_ID" | sed -n 's/.*"executable":"\([^"]*\)".*/\1/p')"
  SELF_FONTS="$( (grep -m1 '^{"test":"meta"' <<<"$SELF_OUT" || true) | sed -n 's/.*"fonts":\([0-9]*\).*/\1/p')"
  log "   headed self-check passed: display $SELF_DISPLAY, $SELF_EXE, no --headless, no CDP port, ${SELF_FONTS:-?} font(s) seen"
fi
if [ "$PAIRED" = yes ]; then
  "${ANCHOR_TOOL[@]}" check || fail_before_switch "profile lock preflight failed (see above); nothing was switched"
fi

log "8/9 switching to $RELEASE and installing the services"
PREVIOUS="$(running_release)"
if systemctl is-active --quiet meta-lister-worker.service; then
  log "   stopping the running worker for the switch"
  systemctl stop meta-lister-worker.service
  STOPPED_EARLY=yes
fi
# A sign-in that finished on the old release while step 7 ran made a profile without an anchor: anchor it now. Every
# profile gets its own line (CREATED, EXISTS or FAILED with the reason).
"${ANCHOR_TOOL[@]}" provision-existing || fail_before_switch "could not provision the anchors of the existing profiles (see above); nothing was switched"

# From the switch on, any failure goes back to the release that was running: for a reinstall the copy that ran, put back
# in its place; for an upgrade rollback-worker.sh, if there was a release before.
fail_after_switch() {
  warn "$1"
  if [ "$REINSTALL" = yes ] && [ -d "$KEPT" ]; then
    warn "putting back the copy of $RELEASE that was running"
    remove_dir "$STAGE"
    mv -T "$FINAL" "$STAGE" && mv -T "$KEPT" "$FINAL" || die "$1. Putting back the copy that ran failed as well: docs/ops/PROFILE_LOCKS.md, Rollback"
    if [ -f "$DATA_DIR/identity.json" ]; then
      systemctl reset-failed meta-lister-worker.service 2>/dev/null || true
      systemctl restart meta-lister-worker.service || true
      sleep 5
      systemctl is-active --quiet meta-lister-worker.service ||
        die "$1. The copy that ran is back in place but the worker did not start: journalctl -u meta-lister-worker -n 50 -o cat"
    fi
    die "$1. The copy of $RELEASE that was running is back in place; fix the cause and run this again"
  fi
  if [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$FINAL" ] && [ -d "$PREVIOUS" ]; then
    warn "going back to $(basename "$PREVIOUS")"
    if bash "$FINAL/ops/vm/rollback-worker.sh" --to "$(basename "$PREVIOUS")"; then
      die "$1. Rolled back to $(basename "$PREVIOUS"); fix the cause and run this again"
    fi
    die "$1. The automatic rollback failed as well: docs/ops/PROFILE_LOCKS.md, Rollback"
  fi
  die "$1. The worker stays stopped: fix the cause and run this again (docs/ops/PROFILE_LOCKS.md)"
}
after_switch() { "$@" || fail_after_switch "failed: $*"; }

if [ "$REINSTALL" = yes ]; then
  # The copy that ran moves aside (never deleted while it is current) and the complete new copy takes its folder.
  remove_dir "$KEPT"
  mv -T "$FINAL" "$KEPT"
  mv -T "$STAGE" "$FINAL"
  log "   the copy that ran is kept as $KEPT until the new copy runs"
elif [ -n "$PREVIOUS" ] && [ "$PREVIOUS" != "$FINAL" ] && [ -d "$PREVIOUS" ]; then
  ln -sfn "releases/$(basename "$PREVIOUS")" "$APP_ROOT/previous.new"
  mv -T "$APP_ROOT/previous.new" "$APP_ROOT/previous"
  log "   kept for a rollback: $(basename "$PREVIOUS") ($APP_ROOT/previous)"
fi
ln -sfn "releases/$RELEASE" "$APP_ROOT/current.new"
mv -T "$APP_ROOT/current.new" "$APP_ROOT/current"
SWITCHED=yes
after_switch install -m 0644 "$FINAL/ops/vm/meta-lister-worker.service" "$UNIT"
for unit in "${ANCHOR_UNITS[@]}"; do after_switch install -m 0644 "$FINAL/ops/vm/$unit" "$SYSTEMD_DIR/$unit"; done
after_switch systemctl daemon-reload
after_switch systemctl enable --quiet meta-lister-worker.service
after_switch systemctl enable --quiet meta-lister-profile-anchor.socket
after_switch systemctl restart meta-lister-profile-anchor.socket
SOCKET_FACTS="$(stat -c '%F|%U:%G %a' "$ANCHOR_SOCKET" 2>/dev/null || true)"
[ "${SOCKET_FACTS%%|*}" = socket ] || fail_after_switch "the provisioning socket $ANCHOR_SOCKET did not appear (journalctl -u meta-lister-profile-anchor.socket)"
[ "${SOCKET_FACTS#*|}" = "root:$SERVICE_USER 660" ] ||
  fail_after_switch "the provisioning socket has the wrong owner or mode: ${SOCKET_FACTS#*|}"

# The inventory agent, when this release carries it: its user, state folder, settings, unit and the worker's drop-in
# with that user's uid, all before the worker starts (the worker must know the uid before the agent's browser exists).
# The agent itself starts in step 9, after the worker. It is a second service: when its setup fails the worker install
# goes on, and the agent is left stopped so that its browser can never block the worker's.
INVENTORY_SETUP="$FINAL/ops/vm/setup-inventory-agent.sh"
INVENTORY=no
if [ -f "$FINAL/ops/vm/$INVENTORY_UNIT" ] && [ -f "$FINAL/dist/inventory-agent/main.js" ]; then
  if bash "$INVENTORY_SETUP" install --release "$FINAL"; then
    INVENTORY=yes
  else
    warn "the inventory agent was not set up (see above). The worker install goes on without it; the agent is stopped and disabled"
    systemctl disable --now "$INVENTORY_UNIT" >/dev/null 2>&1 || true
  fi
elif [ -f "$SYSTEMD_DIR/$INVENTORY_UNIT" ]; then
  # This release has no agent, so its worker does not know the agent's browser: the unit from an earlier release goes.
  bash "$INVENTORY_SETUP" remove || warn "could not remove the inventory agent's unit: systemctl disable --now $INVENTORY_UNIT"
fi

log "9/9 the worker's own preflight, then the start"
if [ "$PAIRED" = yes ]; then
  PREFLIGHT_OUT="$(cd "$FINAL" && runuser -u "$SERVICE_USER" -- env DREIDAS_LOCK_ROOT="$LOCK_ROOT" META_LISTER_PROFILE_ANCHOR_SOCKET="$ANCHOR_SOCKET" "$BIN/node" --disable-warning=ExperimentalWarning dist/worker/main.js preflight --data-dir "$DATA_DIR" 2>&1)" ||
    fail_after_switch "the worker's preflight failed:
$PREFLIGHT_OUT"
  printf '%s\n' "$PREFLIGHT_OUT" | sed 's/^/   /'
  systemctl reset-failed meta-lister-worker.service 2>/dev/null || true
  after_switch systemctl restart meta-lister-worker.service
  sleep 5
  systemctl is-active --quiet meta-lister-worker.service ||
    fail_after_switch "the worker did not stay running on $RELEASE (journalctl -u meta-lister-worker -n 50 -o cat)"
  log "worker restarted on $RELEASE"
  if [ "$INVENTORY" = yes ]; then
    bash "$INVENTORY_SETUP" start ||
      warn "the inventory agent did not start (see above). The worker runs; look at: journalctl -u $INVENTORY_UNIT -n 50 -o cat"
  fi
else
  log "Not paired yet. Next: sudo bash /opt/meta-lister-platform/current/ops/vm/pair-worker.sh --cloud <cloud URL>"
fi
if [ "$REINSTALL" = yes ]; then
  rm -rf "$KEPT"
  log "   removed the copy that ran before ($KEPT)"
fi
