#!/usr/bin/env bash
# Usage: sudo bash enroll-host.sh --hostname dreidas-<box>-host (--auth-key-file FILE | --auth-key-stdin)
# Joins the G10 host (not the VM) to the Dreidas tailnet under its own name with tag:dreidas-box, for administration
# only: ssh from the owner's devices, and a way in when the VM's own tailscale is broken (docs/ops/G10_OFFSITE.md).
# The host is a separate identity, revocable on its own. Same rules as enroll-vm.sh: key from a file or standard
# input, never printed; tailscaled enabled at boot; no exit node and no routes, ever. Prints `tailscale status`.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=net-lib.sh
source "$SCRIPT_DIR/net-lib.sh"

case "${1:-}" in
  -h | --help)
    sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac
enroll_main host "$@"
