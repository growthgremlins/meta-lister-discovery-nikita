#!/usr/bin/env bash
# Usage: sudo bash enroll-vm.sh --hostname dreidas-<box>-vm (--auth-key-file FILE | --auth-key-stdin)
# Joins the worker VM to the Dreidas tailnet under its own name with tag:dreidas-box, so the worker can reach the cloud
# on cloudhost over the tailnet (docs/ops/G10_OFFSITE.md). The auth key comes from a file or standard input, never the
# command line, and is never printed. Enables tailscaled at boot. Refuses every exit-node and route option and stops
# if the device already uses or offers an exit node or routes. Prints `tailscale status` at the end (keys redacted).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=net-lib.sh
source "$SCRIPT_DIR/net-lib.sh"

case "${1:-}" in
  -h | --help)
    sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac
enroll_main vm "$@"
