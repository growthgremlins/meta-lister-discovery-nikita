#!/usr/bin/env bash
# Read-only preflight for the G10 host, before the VM snapshot and the worker install (docs/ops/PILOT_RELEASE.md).
# On the G10 host:
#   bash preflight-host.sh [--snapshot <name you are about to take>]
# It only reads: `virsh list`, `virsh snapshot-list`, /proc/meminfo, `df` and /var/run/reboot-required. It never
# starts, stops, snapshots or reverts a VM and writes nothing.
# One PASS/WARN/FAIL row per check; exit 1 on any FAIL, 0 otherwise, 2 on a usage error.
set -euo pipefail

VM="${META_LISTER_VM:-meta-lister-vm}"
VIRSH_URI="${META_LISTER_VIRSH_URI:-qemu:///system}"
PROC="${META_LISTER_PROC:-/proc}"
IMAGES="${META_LISTER_IMAGES_DIR:-/var/lib/libvirt/images}"
REBOOT_FLAG="${META_LISTER_REBOOT_FLAG:-/var/run/reboot-required}"
GB=$((1024 * 1024)) # kB

usage() {
  echo "usage: bash preflight-host.sh [--snapshot <name>]" >&2
  exit 2
}
SNAPSHOT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --snapshot)
      [ $# -ge 2 ] || usage
      SNAPSHOT="$2"
      shift 2
      ;;
    *) usage ;;
  esac
done

N_PASS=0
N_WARN=0
N_FAIL=0
row() {
  printf '%-5s %-22s %s\n' "$1" "$2" "$3"
  case "$1" in
    PASS) N_PASS=$((N_PASS + 1)) ;;
    WARN) N_WARN=$((N_WARN + 1)) ;;
    *) N_FAIL=$((N_FAIL + 1)) ;;
  esac
}
gb() { awk -v k="$1" 'BEGIN { printf "%.1f GB", k / 1048576 }'; }

printf '%-5s %-22s %s\n' RESULT CHECK DETAIL

# 1. The VM.
rc=0
list="$(virsh -c "$VIRSH_URI" list --all 2>&1)" || rc=$?
state="$(printf '%s\n' "$list" | awk -v vm="$VM" '$2 == vm { $1 = ""; $2 = ""; sub(/^ +/, ""); print; exit }')"
if [ "$rc" != 0 ]; then
  row FAIL vm "virsh list failed: $(printf '%s\n' "$list" | tail -n1)"
elif [ "$state" = running ]; then
  row PASS vm "$VM running"
elif [ -n "$state" ]; then
  row FAIL vm "$VM is '$state', not running"
else
  row FAIL vm "$VM is not defined on this host"
fi

# 2. Its snapshots.
snaps="$(virsh -c "$VIRSH_URI" snapshot-list "$VM" --name 2>/dev/null | sed '/^[[:space:]]*$/d')" || snaps=""
if [ -z "$snaps" ]; then
  row WARN snapshots "$VM has no snapshot: take one before the install (approval A1)"
else
  row PASS snapshots "$(printf '%s\n' "$snaps" | tr '\n' ' ' | sed 's/ $//')"
fi
if [ -n "$SNAPSHOT" ]; then
  if printf '%s\n' "$snaps" | grep -xF "$SNAPSHOT" >/dev/null; then
    row FAIL snapshot-name "$SNAPSHOT already exists: choose another name"
  else
    row PASS snapshot-name "$SNAPSHOT is free"
  fi
fi

# 3. Host memory and disk.
mem_kb="$(awk '/^MemAvailable:/ { print $2 }' "$PROC/meminfo" 2>/dev/null)" || mem_kb=""
case "$mem_kb" in
  '' | *[!0-9]*) row WARN memory "cannot read MemAvailable" ;;
  *)
    if [ "$mem_kb" -ge $((2 * GB)) ]; then row PASS memory "$(gb "$mem_kb") available on the host"
    elif [ "$mem_kb" -ge "$GB" ]; then row WARN memory "only $(gb "$mem_kb") available on the host"
    else row FAIL memory "only $(gb "$mem_kb") available on the host"
    fi
    ;;
esac
avail_kb="$(df -Pk "$IMAGES" 2>/dev/null | awk 'NR == 2 { print $4 }')" || avail_kb=""
case "$avail_kb" in
  '' | *[!0-9]*) row FAIL disk "cannot read free space on $IMAGES" ;;
  *)
    if [ "$avail_kb" -ge $((10 * GB)) ]; then row PASS disk "$(gb "$avail_kb") free on $IMAGES"
    elif [ "$avail_kb" -ge $((5 * GB)) ]; then row WARN disk "only $(gb "$avail_kb") free on $IMAGES: a snapshot grows the disk image"
    else row FAIL disk "only $(gb "$avail_kb") free on $IMAGES: too little for a snapshot"
    fi
    ;;
esac

# 4. A pending host reboot is its own approval (C), never part of this checkpoint.
if [ -e "$REBOOT_FLAG" ]; then
  row WARN reboot "the host wants a reboot ($REBOOT_FLAG): that is approval C, not part of this release"
else
  row PASS reboot "no reboot pending"
fi

echo "preflight-host: $N_PASS PASS, $N_WARN WARN, $N_FAIL FAIL"
[ "$N_FAIL" -eq 0 ]
