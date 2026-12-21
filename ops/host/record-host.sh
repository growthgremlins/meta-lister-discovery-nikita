#!/usr/bin/env bash
# Usage: sudo bash record-host.sh [--label "after first job"]
# Prints the G10 host's hardware facts and current numbers as a Markdown table for the day-1 results file.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

LABEL="now"
while [ $# -gt 0 ]; do
  case "$1" in
    --label)
      LABEL="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    -h | --help)
      sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
require_root

row() { printf '| %s | %s |\n' "$1" "$2"; }
dmi() { cat "/sys/class/dmi/id/$1" 2>/dev/null || echo unknown; }
# Whether the firmware TPM is on: an encrypted disk that unlocks by itself after a power cut needs one (owner decision 5).
tpm() {
  if [ -e /sys/class/tpm/tpm0 ]; then
    echo "present, version $(cat /sys/class/tpm/tpm0/tpm_version_major 2>/dev/null || echo unknown)"
  else
    echo "none found (off in the BIOS, or not built in)"
  fi
}

echo "### G10 host: $LABEL ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
echo
echo "| What | Value |"
echo "|---|---|"
row "Maker / model" "$(dmi sys_vendor) / $(dmi product_name)"
row "BIOS" "$(dmi bios_vendor) $(dmi bios_version) ($(dmi bios_date))"
row "CPU" "$(lscpu | awk -F': +' '/^Model name/ {print $2; exit}')"
row "Cores per socket / threads" "$(lscpu | awk -F': +' '/^Core\(s\) per socket/ {c = $2} /^CPU\(s\):/ {t = $2} END {print c " / " t}')"
row "Threads with svm/vmx" "$(grep -c -E 'svm|vmx' /proc/cpuinfo || true)"
row "Memory seen by Linux (MiB)" "$(free -m | awk '/^Mem:/ {print $2}')"
row "Memory modules" "$(dmidecode -t memory | awk -F': ' '/^[ \t]*Size: [0-9]/ {printf "%s%s", sep, $2; sep = " + "}')"
row "Max memory (BIOS says)" "$(dmidecode -t memory | awk -F': ' '/Maximum Capacity/ {print $2; exit}')"
row "Disks" "$(lsblk -d -n -e 7 -o NAME,SIZE,MODEL | awk '{$1 = $1; printf "%s%s", sep, $0; sep = "; "}')"
for nic in /sys/class/net/en* /sys/class/net/eth*; do
  [ -e "$nic" ] || continue
  name="$(basename "$nic")"
  row "Network $name" "$(ethtool "$name" 2>/dev/null | awk -F': ' '/Speed:/ {print $2}') link, driver $(ethtool -i "$name" 2>/dev/null | awk -F': ' '/^driver:/ {print $2}'), address $(ip -4 -o addr show "$name" | awk '{print $4}')"
done
row "Ethernet controller" "$(lspci | grep -i ethernet | cut -d: -f3- | sed 's/^ *//')"
row "TPM (for the disk encryption decision)" "$(tpm)"
row "Host memory available now (MiB)" "$(free -m | awk '/^Mem:/ {print $7}')"
row "Host load (1 / 5 / 15 min)" "$(cut -d' ' -f1-3 /proc/loadavg)"
row "Free on /" "$(df -h --output=avail / | tail -1 | tr -d ' ')"
if virsh dominfo meta-lister-vm >/dev/null 2>&1; then
  row "VM state / autostart" "$(virsh domstate meta-lister-vm) / $(virsh dominfo meta-lister-vm | awk -F': +' '/^Autostart/ {print $2}')"
  row "VM memory in use on the host (MiB)" "$(virsh dommemstat meta-lister-vm 2>/dev/null | awk '/^rss/ {printf "%d", $2 / 1024}')"
  row "VM disk file on the host" "$(du -h /var/lib/libvirt/images/meta-lister-vm.qcow2 | cut -f1)"
  row "VM snapshots" "$(virsh snapshot-list meta-lister-vm --name 2>/dev/null | sed '/^$/d' | tr '\n' ' ')"
fi
