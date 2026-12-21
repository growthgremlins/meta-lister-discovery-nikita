#!/usr/bin/env bash
# Usage: sudo bash create-vm.sh --ssh-key-file ~/.ssh/authorized_keys [--memory-mib 12288] [--vcpus 6] [--disk-gb 100]
#        bash create-vm.sh --ssh-key-file FILE --render-only DIR   (writes the first-boot files, prints the command, changes nothing)
# Creates the ONE Dreidas worker VM from the official Ubuntu 24.04 cloud image (checksum verified), with NAT networking
# (the dealership opens no inbound port), the fixed address 192.168.122.10 and autostart.
# Login is by SSH key only: the files hold public keys, never passwords.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

NAME="meta-lister-vm"
MAC="52:54:00:d2:e1:01"
IP="192.168.122.10"
MEMORY_MIB=12288
VCPUS=6
DISK_GB=100
HOST_RESERVE_MIB=1536
SSH_KEY_FILE=""
RENDER_ONLY=""
IMAGE="ubuntu-24.04-server-cloudimg-amd64.img"
IMAGE_BASE_URL="https://cloud-images.ubuntu.com/releases/noble/release"
BASE_DIR="/var/lib/libvirt/images/base"
DISK="/var/lib/libvirt/images/$NAME.qcow2"
WORK="/var/lib/libvirt/meta-lister/$NAME"

while [ $# -gt 0 ]; do
  case "$1" in
    --ssh-key-file) SSH_KEY_FILE="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --memory-mib) MEMORY_MIB="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --vcpus) VCPUS="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --disk-gb) DISK_GB="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --render-only) RENDER_ONLY="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[ -n "$SSH_KEY_FILE" ] || die "give the public key file that may log in: --ssh-key-file ~/.ssh/authorized_keys"
for number in "$MEMORY_MIB" "$VCPUS" "$DISK_GB"; do
  [[ "$number" =~ ^[0-9]+$ ]] || die "not a whole number: $number"
done
KEY_COUNT="$(validate_ssh_keys "$SSH_KEY_FILE")"

render_first_boot() {
  local out="$1" template="$SCRIPT_DIR/../vm/cloud-init/user-data.template" q="'" keys="" line escaped
  [ -f "$template" ] || die "missing $template"
  mkdir -p "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in '' | '#'*) continue ;; esac
    escaped="${line//$q/$q$q}"
    keys+="      - $q$escaped$q"$'\n'
  done <"$SSH_KEY_FILE"
  : >"$out/user-data"
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "$line" = "__SSH_AUTHORIZED_KEYS__" ]; then
      printf '%s' "$keys" >>"$out/user-data"
    else
      printf '%s\n' "${line//__HOSTNAME__/$NAME}" >>"$out/user-data"
    fi
  done <"$template"
  printf 'instance-id: %s-01\nlocal-hostname: %s\n' "$NAME" "$NAME" >"$out/meta-data"
}

virt_install_args() {
  local work="$1" osinfo="$2"
  VIRT_INSTALL=(virt-install
    --name "$NAME"
    --memory "$MEMORY_MIB"
    --vcpus "$VCPUS"
    --cpu host-passthrough
    --osinfo "$osinfo"
    --import
    --disk "path=$DISK,format=qcow2,bus=virtio,cache=none,discard=unmap"
    --network "network=default,model=virtio,mac=$MAC"
    --cloud-init "user-data=$work/user-data,meta-data=$work/meta-data"
    --channel "unix,target.type=virtio,target.name=org.qemu.guest_agent.0"
    --graphics none
    --autostart
    --noautoconsole)
}

if [ -n "$RENDER_ONLY" ]; then
  render_first_boot "$RENDER_ONLY"
  virt_install_args "$RENDER_ONLY" "ubuntu24.04"
  log "rendered first-boot files for $KEY_COUNT SSH key(s) in $RENDER_ONLY; on the host this runs:"
  printf '%s\n' "${VIRT_INSTALL[*]}"
  exit 0
fi

require_root
require_ubuntu_2404
command -v virt-install >/dev/null || die "virt-install is missing: run setup-host.sh first"
if virsh dominfo "$NAME" >/dev/null 2>&1; then
  die "a VM named $NAME already exists. To rebuild it on purpose, follow docs/ops/RESCUE.md 'Rebuild the VM from scratch'."
fi
HOST_MIB=$(($(awk '/^MemTotal:/ {print $2}' /proc/meminfo) / 1024))
LEFT_MIB=$((HOST_MIB - MEMORY_MIB))
[ "$LEFT_MIB" -ge "$HOST_RESERVE_MIB" ] || die "a ${MEMORY_MIB} MiB VM leaves the host only ${LEFT_MIB} MiB (it needs ${HOST_RESERVE_MIB}). Use --memory-mib $((HOST_MIB - HOST_RESERVE_MIB)) or lower the BIOS graphics memory (UMA Frame Buffer)."
[ "$VCPUS" -lt "$(nproc)" ] || die "leave the host at least one CPU thread: use --vcpus $(($(nproc) - 2))"

log "1/5 Ubuntu 24.04 cloud image"
mkdir -p "$BASE_DIR"
download "$IMAGE_BASE_URL/SHA256SUMS" "$BASE_DIR/SHA256SUMS"
if [ -f "$BASE_DIR/$IMAGE" ] && (verify_sha256 "$BASE_DIR/SHA256SUMS" "$BASE_DIR/$IMAGE") >/dev/null 2>&1; then
  log "   already downloaded and still current"
else
  download "$IMAGE_BASE_URL/$IMAGE" "$BASE_DIR/$IMAGE"
fi
verify_sha256 "$BASE_DIR/SHA256SUMS" "$BASE_DIR/$IMAGE"

log "2/5 VM disk (${DISK_GB} GB, grows as it is used)"
[ ! -e "$DISK" ] || die "$DISK already exists. Move it away first (docs/ops/RESCUE.md 'Rebuild the VM from scratch')."
qemu-img convert -f qcow2 -O qcow2 "$BASE_DIR/$IMAGE" "$DISK"
qemu-img resize "$DISK" "${DISK_GB}G" >/dev/null
chmod 0600 "$DISK"

log "3/5 first-boot settings (cloud-init) with $KEY_COUNT SSH key(s)"
install -d -m 0700 "$WORK"
render_first_boot "$WORK"

log "4/5 fixed address $IP on the NAT network"
if ! virsh net-dumpxml default | grep "mac='$MAC'" >/dev/null; then
  virsh net-update default add ip-dhcp-host "<host mac='$MAC' name='$NAME' ip='$IP'/>" --live --config >/dev/null
fi

log "5/5 creating and starting the VM"
OSINFO="ubuntu24.04"
# Read the whole list first: under pipefail, `virt-install ... | grep -q` fails when grep stops reading early.
OS_LIST="$(virt-install --osinfo list 2>/dev/null || true)"
if ! grep -qF "ubuntu24.04" <<<"$OS_LIST"; then
  OSINFO="ubuntu22.04"
  warn "this host's OS list has no ubuntu24.04 entry; using the ubuntu22.04 settings (same virtual hardware)"
fi
virt_install_args "$WORK" "$OSINFO"
"${VIRT_INSTALL[@]}"
virsh autostart "$NAME" >/dev/null
{
  echo "created_at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "image: $IMAGE_BASE_URL/$IMAGE"
  echo "image_sha256: $(sha256sum "$BASE_DIR/$IMAGE" | cut -d' ' -f1)"
  echo "memory_mib: $MEMORY_MIB"
  echo "vcpus: $VCPUS"
  echo "disk_gb: $DISK_GB"
  echo "mac: $MAC"
  echo "ip: $IP"
  echo "osinfo: $OSINFO"
} >"$WORK/build.txt"

# virt-install runs the first boot in its install mode, where a reboot ends the VM instead of restarting it. The
# first-boot settings switch the VM off once they are done (power_state in ops/vm/cloud-init/user-data.template); it is
# started again here, with its final settings, so that later reboots restart it (seen on the G10 on 2026-11-07).
log "first boot: updates and settings inside the VM (usually 5 to 15 minutes); it switches itself off when done"
FIRST_BOOT_DONE=0
for _ in $(seq 1 180); do
  if [ "$(virsh domstate "$NAME" 2>/dev/null || true)" = "shut off" ]; then FIRST_BOOT_DONE=1; break; fi
  sleep 10
done
[ "$FIRST_BOOT_DONE" -eq 1 ] || die "the VM's first boot did not finish within 30 minutes: see docs/ops/RESCUE.md 'The VM will not boot'"
# The first-boot disk (cloud-init's settings) is not needed again. awk reads the whole list (no early exit under pipefail).
SEED="$(virsh domblklist "$NAME" --details | awk '$2 == "cdrom" && !found {print $3; found = 1}')"
if [ -n "$SEED" ]; then virsh detach-disk "$NAME" "$SEED" --config >/dev/null; fi
virsh start "$NAME" >/dev/null
log "first boot finished; the VM starts again with its final settings"

log "waiting for the VM to come up"
for _ in $(seq 1 60); do
  if virsh domifaddr "$NAME" --source lease 2>/dev/null | grep -F "$IP/" >/dev/null; then break; fi
  sleep 5
done
virsh domifaddr "$NAME" --source lease 2>/dev/null | grep -F "$IP/" >/dev/null || die "the VM did not get $IP within 5 minutes: see docs/ops/RESCUE.md 'The VM will not boot'"
for _ in $(seq 1 60); do
  if timeout 3 bash -c "</dev/tcp/$IP/22" 2>/dev/null; then break; fi
  sleep 5
done
timeout 3 bash -c "</dev/tcp/$IP/22" 2>/dev/null || die "the VM has $IP but SSH does not answer: see docs/ops/RESCUE.md 'No SSH access to the VM'"
log "VM $NAME is up at $IP"
log "from the dev PC: ssh -J ${SUDO_USER:-metalister}@<HOST_IP> metalister@$IP   then: cloud-init status --wait"
