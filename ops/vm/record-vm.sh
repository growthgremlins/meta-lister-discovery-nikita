#!/usr/bin/env bash
# Usage: sudo bash record-vm.sh [--cloud http://192.168.1.50:8080] [--label "after first job"]
# Prints this VM's CPU, memory, disk and network numbers as a Markdown table for the day-1 results file.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

CLOUD=""
LABEL="now"
while [ $# -gt 0 ]; do
  case "$1" in
    --cloud) CLOUD="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --label) LABEL="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
require_root

row() { printf '| %s | %s |\n' "$1" "$2"; }
mib() { case "$1" in '' | *[!0-9]*) echo "n/a" ;; *) echo $(($1 / 1048576)) ;; esac; }

echo "### Worker VM: $LABEL ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
echo
echo "| What | Value |"
echo "|---|---|"
row "vCPUs" "$(nproc)"
row "Load (1 / 5 / 15 min)" "$(cut -d' ' -f1-3 /proc/loadavg)"
row "Memory total / available (MiB)" "$(free -m | awk '/^Mem:/ {print $2 " / " $7}')"
row "Worker service memory now / peak (MiB)" "$(mib "$(systemctl show -p MemoryCurrent --value meta-lister-worker.service)") / $(mib "$(systemctl show -p MemoryPeak --value meta-lister-worker.service)")"
row "Worker state / restarts" "$(systemctl is-active meta-lister-worker.service || true) / $(systemctl show -p NRestarts --value meta-lister-worker.service)"
row "Worker browser processes" "$(pgrep -c -u meta-lister-worker -f -- '--user-data-dir' || true)"
row "Disk size / used / free" "$(df -h --output=size,used,avail / | tail -1 | awk '{print $1 " / " $2 " / " $3}')"
row "Worker data size" "$(du -sh /var/lib/meta-lister-worker 2>/dev/null | cut -f1)"
row "Disk write, 256 MiB direct" "$(dd if=/dev/zero of=/var/tmp/meta-lister-dd bs=1M count=256 oflag=direct 2>&1 | awk -F', ' '/copied/ {print $NF}')"
row "Synced 4 KiB writes (ms each, 1000 writes)" "$(dd if=/dev/zero of=/var/tmp/meta-lister-dd bs=4k count=1000 oflag=dsync 2>&1 | awk -F', ' '/copied/ {split($(NF-1), t, " "); printf "%.2f", t[1]}')"
rm -f /var/tmp/meta-lister-dd
NODE_V="$(/usr/local/bin/node --version 2>/dev/null || echo v22.23.4)"
row "Download from nodejs.org (MB/s)" "$(curl -o /dev/null -sS --max-time 60 -w '%{speed_download}' "https://nodejs.org/dist/$NODE_V/node-$NODE_V-linux-x64.tar.xz" | awk '{printf "%.1f", $1 / 1000000}')"
if [ -n "$CLOUD" ]; then
  CURL_CA=()
  if [ -f /etc/meta-lister/pilot-ca.crt ]; then CURL_CA=(--cacert /etc/meta-lister/pilot-ca.crt); fi
  row "Cloud /healthz round trip (ms)" "$(curl -o /dev/null -sS --max-time 10 "${CURL_CA[@]}" -w '%{time_total}' "$CLOUD/healthz" | awk '{printf "%.0f", $1 * 1000}')"
fi
