#!/usr/bin/env bash
# Usage: sudo bash setup-host.sh [--grow-root]
# Prepares the GMKtec G10 host (Ubuntu Server 24.04 LTS) to run ONE Dreidas worker VM with KVM/libvirt.
#   --grow-root  grow the root volume into the free disk space the Ubuntu installer leaves unused (LVM only)
# Safe to run again: every step checks before it changes anything.
# Exit 3 (REBOOT_NEEDED_EXIT): every step is done, but a newer kernel was installed: reboot, then run it again.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

GROW_ROOT=0
for arg in "$@"; do
  case "$arg" in
    --grow-root) GROW_ROOT=1 ;;
    -h | --help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $arg (see --help)" ;;
  esac
done

grow_root() {
  local root_dev vg free
  root_dev="$(findmnt -n -o SOURCE /)"
  case "$root_dev" in
    /dev/mapper/*)
      vg="$(lvs --noheadings -o vg_name "$root_dev" | tr -d ' ')"
      free="$(vgs --noheadings --units g --nosuffix -o vg_free "$vg" | tr -d ' ')"
      free="${free%%.*}"
      if [ "${free:-0}" -ge 1 ]; then
        log "   growing $root_dev by about ${free} GB (all free space in $vg)"
        lvextend -r -l +100%FREE "$root_dev"
      else
        log "   the root volume already uses all of $vg"
      fi
      ;;
    *) log "   root is not on LVM ($root_dev): nothing to grow" ;;
  esac
}

require_root
require_ubuntu_2404

log "1/9 CPU virtualization"
VIRT_THREADS="$(grep -c -E 'svm|vmx' /proc/cpuinfo || true)"
[ "${VIRT_THREADS:-0}" -ge 1 ] || die "the CPU does not show virtualization (svm). Turn on 'SVM Mode' in the BIOS, then run this again."
log "   $VIRT_THREADS CPU threads report svm/vmx"

log "2/9 memory"
MEM_MIB=$(($(awk '/^MemTotal:/ {print $2}' /proc/meminfo) / 1024))
log "   Linux sees ${MEM_MIB} MiB"
if [ "$MEM_MIB" -lt 15000 ]; then
  warn "under 15000 MiB visible: the BIOS may reserve memory for graphics. Set 'UMA Frame Buffer Size' to the smallest value."
fi

log "3/9 network"
# virbr0 is libvirt's own VM network (192.168.122.1 from the first run on); only the box's real network may not use it.
if ip -4 -o addr show scope global | awk '$2 != "virbr0" {print $4}' | grep '^192\.168\.122\.' >/dev/null; then
  die "the box's own network uses 192.168.122.x, the range of the VM network, so the VM address 192.168.122.10 would clash. Stop and report it: the VM network range has to move first (libvirt's default network and ops/host/create-vm.sh)."
fi
log "   $(ip -4 -o addr show scope global | awk '{print $2 " " $4}' | tr '\n' ' ')"

log "4/9 disk"
if [ "$GROW_ROOT" -eq 1 ]; then grow_root; fi
ROOT_FREE_GB="$(df -BG --output=avail / | tail -1 | tr -dc '0-9')"
log "   ${ROOT_FREE_GB} GB free on /"
[ "$ROOT_FREE_GB" -ge 150 ] || die "the VM needs at least 150 GB free on /. Run again with --grow-root."

log "5/9 packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends qemu-system-x86 qemu-utils libvirt-daemon-system libvirt-clients virtinst osinfo-db dnsmasq-base xorriso dmidecode ethtool pciutils curl ca-certificates jq

log "6/9 kernel for the built-in Ethernet port"
# The G10's built-in port is an RTL8125D (r8169 XID 689). Ubuntu 24.04's 6.8 kernel does not know that chip ("unknown
# chip XID 689", no interface), so the cable cannot work on it; the HWE kernel (7.0) drives it (docs/ops/G10_NETWORK.md,
# run on the G10 on 2026-11-29). Every G10 gets the HWE kernel, so all boxes run the same kernel. The 6.8 kernel stays
# in the boot menu as the fallback. The wired netplan file is ship-network.sh's job, not this step's.
if dpkg-query -W -f='${Status}' "$HWE_KERNEL_PACKAGE" 2>/dev/null | grep 'install ok installed' >/dev/null; then
  log "   $HWE_KERNEL_PACKAGE already installed"
else
  apt-get install -y -q "$HWE_KERNEL_PACKAGE"
fi
RUNNING_KERNEL="$(uname -r)"
NEWEST_KERNEL="$(newest_installed_kernel)"
REBOOT_FOR_KERNEL=0
if [ -n "$NEWEST_KERNEL" ] && [ "$NEWEST_KERNEL" != "$RUNNING_KERNEL" ]; then
  REBOOT_FOR_KERNEL=1
  warn "running kernel $RUNNING_KERNEL, newest installed $NEWEST_KERNEL: the built-in Ethernet port works only after a reboot"
else
  log "   running kernel $RUNNING_KERNEL (the newest installed)"
fi

log "7/9 KVM and libvirt"
[ -e /dev/kvm ] || die "/dev/kvm is missing: SVM is off in the BIOS or the kvm_amd module did not load (check: lsmod | grep kvm)"
systemctl enable --now libvirtd.service >/dev/null
VALIDATE="$(virt-host-validate qemu 2>&1 || true)"
printf '%s\n' "$VALIDATE"
if printf '%s\n' "$VALIDATE" | grep ': FAIL' >/dev/null; then
  die "virt-host-validate reported FAIL above (WARN lines are fine)"
fi

log "8/9 VM network and clean VM shutdown"
virsh net-info default >/dev/null 2>&1 || die "libvirt's default network is missing (package libvirt-daemon-config-network)"
virsh net-autostart default >/dev/null
# grep reads all of virsh's output: `| grep -q` under pipefail fails whenever grep stops early (test/ops.scripts.test.ts).
if ! virsh net-info default | grep -E '^Active:[[:space:]]+yes' >/dev/null; then virsh net-start default >/dev/null; fi
cat >/etc/default/libvirt-guests <<'EOF'
# Written by Dreidas ops/host/setup-host.sh. The VM starts through its own autostart flag.
# On host shutdown, shut the VM down cleanly. Never save its memory to disk: a restored VM's clock
# would not have moved, so the worker could act on a lease the cloud already gave up on.
ON_BOOT=ignore
ON_SHUTDOWN=shutdown
SHUTDOWN_TIMEOUT=120
PARALLEL_SHUTDOWN=0
EOF
systemctl enable libvirt-guests.service >/dev/null

log "9/9 SSH: keys only"
ADMIN_USER="${SUDO_USER:-}"
ADMIN_HOME=""
if [ -n "$ADMIN_USER" ]; then ADMIN_HOME="$(getent passwd "$ADMIN_USER" | cut -d: -f6)"; fi
if [ -n "$ADMIN_HOME" ] && [ -s "$ADMIN_HOME/.ssh/authorized_keys" ]; then
  cat >/etc/ssh/sshd_config.d/10-meta-lister.conf <<'EOF'
# Written by Dreidas ops/host/setup-host.sh: SSH keys only, no root login.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
  if ! sshd -t; then
    rm -f /etc/ssh/sshd_config.d/10-meta-lister.conf
    die "sshd -t rejected the new SSH settings; they were removed and SSH is unchanged"
  fi
  systemctl try-reload-or-restart ssh.service
  log "   password login over SSH is off; the key in $ADMIN_HOME/.ssh/authorized_keys still works"
else
  warn "no key in ~/.ssh/authorized_keys for ${ADMIN_USER:-the admin user}: SSH still accepts passwords. Add your key (runbook step 5) and run this again."
fi

if [ "$REBOOT_FOR_KERNEL" -eq 1 ]; then
  log "host set up, but kernel $NEWEST_KERNEL starts only after a reboot: sudo reboot, then run this again"
  exit "$REBOOT_NEEDED_EXIT"
fi
log "host ready: KVM on ${VIRT_THREADS} threads, ${MEM_MIB} MiB RAM, ${ROOT_FREE_GB} GB free on /, kernel ${RUNNING_KERNEL}"
log "next: sudo bash $SCRIPT_DIR/create-vm.sh --ssh-key-file ~/.ssh/authorized_keys"
