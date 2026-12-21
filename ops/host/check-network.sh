#!/usr/bin/env bash
# Usage: bash check-network.sh [--since "6 hours ago"] [--cloud https://<cloud host>:8443] [--ping-count 5] [--ca FILE]
# Read-only network report for the G10 host or the worker VM; prints a summary to attach to a support case.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

# This script only reads: it never brings an interface up or down, never touches NetworkManager, netplan, a kernel
# module or a service, and writes no file. test/ops.check-network.test.ts runs it against stub commands to prove that.
# Root is not needed; without root or the systemd-journal group the journal parts say they could not read it.

SINCE="6 hours ago"
CLOUD=""
PING_COUNT=5
CA=""
while [ $# -gt 0 ]; do
  case "$1" in
    --since)
      SINCE="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    --cloud)
      CLOUD="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    --ping-count)
      PING_COUNT="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    --ca)
      CA="$(need_value "$1" "${2:-}")"
      shift 2
      ;;
    -h | --help)
      sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[[ "$PING_COUNT" =~ ^[0-9]+$ ]] && [ "$PING_COUNT" -ge 1 ] || die "--ping-count needs a whole number of 1 or more"
CLOUD="${CLOUD%/}"
# The pilot cloud uses its own certificate authority; the VM keeps it here (ops/vm/pair-worker.sh).
if [ -z "$CA" ] && [ -f /etc/meta-lister/pilot-ca.crt ]; then CA=/etc/meta-lister/pilot-ca.crt; fi

SUMMARY=()
note() { SUMMARY+=("$*"); }
have() { command -v "$1" >/dev/null 2>&1; }
# Removes secrets and shortens MAC addresses (aa:bb:cc:dd:ee:ff becomes xx:xx:xx:xx:ee:ff) in anything printed.
scrub() {
  sed -E 's/(psk|password|passwd|pass|secret|token|key)=[^[:space:]]*/\1=[redacted]/Ig; s/([0-9a-fA-F]{2}:){4}([0-9a-fA-F]{2}:[0-9a-fA-F]{2})/xx:xx:xx:xx:\2/g'
}
# Journal lines without the "-- No entries --" style markers.
entries() { grep -v '^-- ' || true; }
count() { grep -c . || true; }
field() { sed -n "s/^[[:space:]]*$1:[[:space:]]*//p" | head -n 1; }

section() {
  echo
  echo "## $1"
}

HOST_NAME="$(hostname 2>/dev/null || echo unknown)"
KERNEL="$(uname -r 2>/dev/null || echo unknown)"
VIRT="$(systemd-detect-virt 2>/dev/null || true)"
echo "# Network check: $HOST_NAME ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
echo "Kernel $KERNEL, virtualization ${VIRT:-none}. Logs since: $SINCE. Read-only report."
note "Machine: $HOST_NAME, kernel $KERNEL, virtualization ${VIRT:-none}"

section "Network controllers (lspci -nnk)"
if have lspci; then
  PCI="$(lspci -nnk 2>/dev/null || true)"
  # Each Ethernet or Network controller with its lines; a controller with "Kernel modules" but no "Kernel driver in
  # use" has no driver bound (the G10's RTL8125 on the 6.8 kernel, Day 1).
  printf '%s\n' "$PCI" | awk '/^[^\t ]/ { show = ($0 ~ /(Ethernet|Network) controller/) } show' | scrub
  NODRIVER="$(printf '%s\n' "$PCI" | awk '
    function flush() { if (dev != "" && drv == "") print "NO DRIVER BOUND: " dev " (kernel modules: " (mods == "" ? "none" : mods) ")" }
    /^[^\t ]/ {
      flush(); dev = ""; drv = ""; mods = ""
      if ($0 ~ /(Ethernet|Network) controller/) {
        id = ""; rev = ""
        if (match($0, /\[[0-9a-f][0-9a-f][0-9a-f][0-9a-f]:[0-9a-f][0-9a-f][0-9a-f][0-9a-f]\]/)) id = substr($0, RSTART, RLENGTH)
        if (match($0, /\(rev [0-9a-f]+\)/)) rev = " " substr($0, RSTART, RLENGTH)
        dev = $1 " " id rev
      }
      next
    }
    /Kernel driver in use:/ { drv = $NF }
    /Kernel modules:/ { sub(/.*Kernel modules:[ \t]*/, ""); mods = $0 }
    END { flush() }')"
  if [ -n "$NODRIVER" ]; then
    while IFS= read -r line; do note "$line"; done <<<"$NODRIVER"
  else
    note "Network controllers: every one has a driver bound"
  fi
else
  echo "lspci not found (Ubuntu package pciutils)"
  note "Network controllers: lspci not found"
fi

section "Interfaces"
LINKS="$(ip -o link show 2>/dev/null | awk '{ name = $2; sub(/:$/, "", name); sub(/@.*/, "", name); st = "?"; for (i = 1; i <= NF; i++) if ($i == "state") st = $(i + 1); print name, st }' || true)"
if [ -z "$LINKS" ]; then
  echo "could not list interfaces (ip -o link show)"
  note "Interfaces: could not list them"
fi
USB_NICS=()
while read -r ifname state; do
  [ -n "${ifname:-}" ] && [ "$ifname" != "lo" ] || continue
  info="$(ethtool -i "$ifname" 2>/dev/null || true)"
  settings="$(ethtool "$ifname" 2>/dev/null || true)"
  driver="$(printf '%s\n' "$info" | field driver)"
  bus="$(printf '%s\n' "$info" | field bus-info)"
  speed="$(printf '%s\n' "$settings" | field Speed)"
  detected="$(printf '%s\n' "$settings" | field 'Link detected')"
  if [[ "$bus" =~ ^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f]$ ]]; then
    id="$(lspci -nn -s "$bus" 2>/dev/null | grep -o '\[[0-9a-f]\{4\}:[0-9a-f]\{4\}\]' | tail -n 1 | tr -d '[]' || true)"
    where="PCI ${id:-id unknown} at $bus"
  elif [[ "$bus" == usb-* ]] || [[ " r8152 ax88179_178a cdc_ncm cdc_ether " == *" ${driver:-none} "* ]]; then
    # A USB Ethernet adapter (docs/ops/BOX_PREP.md lists the chips with an in-kernel driver on 6.8).
    where="USB at ${bus:-unknown}"
    USB_NICS+=("$ifname|${driver:-unknown}|${detected:-unknown}|${speed:-n/a}")
  elif [ -z "$bus" ]; then
    where="PCI id unknown"
  else
    where="virtual (no PCI device)"
  fi
  line="$ifname (state $state, driver ${driver:-unknown}, $where, speed ${speed:-n/a}, link detected ${detected:-unknown})"
  echo "- $line"
  note "$line"
done <<<"$LINKS"
echo
ip -brief addr show 2>/dev/null || echo "could not list addresses (ip -brief addr show)"

section "Wi-Fi (iw)"
WIFI=""
if have iw; then
  WIFI="$(iw dev 2>/dev/null | awk '$1 == "Interface" { print $2 }' || true)"
fi
if [ -z "$WIFI" ]; then
  echo "no Wi-Fi interface"
  note "Wi-Fi: none on this machine"
fi
for w in $WIFI; do
  link="$(iw dev "$w" link 2>/dev/null || true)"
  if [ -z "$link" ] || printf '%s\n' "$link" | grep '^Not connected' >/dev/null; then
    echo "$w: not connected"
    note "$w Wi-Fi: not connected"
    continue
  fi
  dump="$(iw dev "$w" station dump 2>/dev/null || true)"
  freq="$(printf '%s\n' "$link" | field freq)"
  signal="$(printf '%s\n' "$link" | field signal)"
  tx="$(printf '%s\n' "$link" | field 'tx bitrate' | awk '{ print $1, $2 }')"
  rx="$(printf '%s\n' "$link" | field 'rx bitrate' | awk '{ print $1, $2 }')"
  avg="$(printf '%s\n' "$dump" | field 'signal avg')"
  retries="$(printf '%s\n' "$dump" | field 'tx retries')"
  failed="$(printf '%s\n' "$dump" | field 'tx failed')"
  beacon="$(printf '%s\n' "$dump" | field 'beacon loss')"
  connected="$(printf '%s\n' "$dump" | field 'connected time')"
  a="$w Wi-Fi: signal ${signal:-unknown} (avg ${avg:-unknown}), ${freq:-unknown} MHz, tx ${tx:-unknown}, rx ${rx:-unknown}"
  b="$w Wi-Fi counters: tx retries ${retries:-unknown}, tx failed ${failed:-unknown}, beacon loss ${beacon:-unknown}, connected ${connected:-unknown}"
  printf '%s\n%s\n' "$a" "$b"
  note "$a"
  note "$b"
done

section "Network service log since $SINCE (NetworkManager, systemd-networkd, wpa_supplicant, netplan-wpa-* Wi-Fi)"
if NETLOG="$(journalctl --no-pager -o short-iso --since "$SINCE" -u NetworkManager -u systemd-networkd -u wpa_supplicant -u 'netplan-wpa-*' 2>/dev/null)"; then
  NETLOG="$(printf '%s\n' "$NETLOG" | entries)"
  total="$(printf '%s\n' "$NETLOG" | count)"
  drops="$(printf '%s\n' "$NETLOG" | grep -Eic 'CTRL-EVENT-DISCONNECTED|disconnected|deauthenticat|disassociat|lost carrier|link is down|beacon loss' || true)"
  printf '%s\n' "$NETLOG" | tail -n 40 | scrub
  note "Network log lines since $SINCE: $total (disconnects $drops)"
else
  echo "could not read the journal (run it as root, or as a user in the systemd-journal group)"
  note "Network log lines since $SINCE: could not read the journal"
fi

section "Kernel network messages since $SINCE"
KPATTERN='r8169|r8125|rtw|wlp|enp|eth[0-9]|firmware|link is (up|down)|deauth|carrier|AER:|NETDEV WATCHDOG'
if KLOG="$(journalctl --no-pager -o short-iso --since "$SINCE" -k 2>/dev/null)"; then
  KLOG="$(printf '%s\n' "$KLOG" | entries | grep -Ei "$KPATTERN" || true)"
  printf '%s\n' "$KLOG" | tail -n 40 | scrub
  note "Kernel network lines since $SINCE: $(printf '%s\n' "$KLOG" | count)"
else
  echo "could not read the kernel log"
  note "Kernel network lines since $SINCE: could not read the journal"
fi
# The Ethernet driver's probe result is logged once at boot, usually before --since: read it from the whole boot.
# r8169 prints "unknown chip XID <xid>" when it does not know the chip, or "<chip name>, <mac>, XID <xid>" when it does.
BOOT="$(journalctl --no-pager -o short-iso -k 2>/dev/null | grep -Ei 'r8169|r8125' || true)"
if [ -n "$BOOT" ]; then
  echo
  echo "Ethernet driver messages this boot:"
  printf '%s\n' "$BOOT" | tail -n 10 | scrub
  note "Ethernet driver this boot: $(printf '%s\n' "$BOOT" | tail -n 1 | scrub)"
else
  note "Ethernet driver this boot: no r8169 or r8125 kernel message"
fi

section "Worker cloud connection since $SINCE (meta-lister-worker)"
if WLOG="$(journalctl --no-pager -o short-iso --since "$SINCE" -u meta-lister-worker 2>/dev/null)"; then
  # Only the time and the error: never the device id or any other field of the worker's log line.
  FAILS="$(printf '%s\n' "$WLOG" | grep 'worker tick failed' | sed -nE 's/^([^ ]+) .*"error":"([^"]*)".*/\1 \2/p' || true)"
  n="$(printf '%s\n' "$FAILS" | count)"
  if [ "$n" -gt 0 ]; then
    echo "Last failures (time, error):"
    printf '%s\n' "$FAILS" | tail -n 20 | scrub
    echo "Per hour:"
    printf '%s\n' "$FAILS" | cut -c1-13 | sort | uniq -c
  else
    echo "no worker tick failure (or no worker on this machine)"
  fi
  note "Worker tick failures since $SINCE: $n"
else
  echo "could not read the journal"
  note "Worker tick failures since $SINCE: could not read the journal"
fi

section "Failed units"
if FAILED="$(systemctl --failed --no-pager --plain --no-legend 2>/dev/null)"; then
  printf '%s\n' "$FAILED"
  units="$(printf '%s\n' "$FAILED" | awk 'NF { print $1 }' | paste -sd, - | sed 's/,/, /g')"
  note "Failed units: ${units:-none}"
else
  echo "could not ask systemd"
  note "Failed units: could not ask systemd"
fi
if have networkctl; then
  echo
  networkctl list --no-pager --no-legend 2>/dev/null || true
fi

section "Route and cloud"
ROUTES="$(ip route show default 2>/dev/null || true)"
printf '%s\n' "${ROUTES:-no default route}"
route="$(printf '%s\n' "$ROUTES" | awk 'NF {
  out = ""
  for (i = 1; i <= NF; i++) if ($i == "via" || $i == "dev" || $i == "metric") out = out (out == "" ? "" : " ") $i " " $(i + 1)
  print out }' | paste -sd ';' - | sed 's/;/; /g')"
note "Default route: ${route:-none}"
# The USB Ethernet adapter, and whether it carries the default route (the netplan snippet gives it metric 100, below
# the Wi-Fi fallback at 600: ops/host/netplan-usb-ethernet.yaml).
if [ "${#USB_NICS[@]}" -eq 0 ]; then
  note "USB Ethernet: none (see docs/ops/BOX_PREP.md for the adapter list)"
fi
for nic in "${USB_NICS[@]}"; do
  IFS="|" read -r ifname driver detected speed <<<"$nic"
  metric="$(printf '%s\n' "$ROUTES" | awk -v dev="$ifname" '{ d = ""; m = "none"; for (i = 1; i <= NF; i++) { if ($i == "dev") d = $(i + 1); if ($i == "metric") m = $(i + 1) } if (d == dev) { print m; exit } }')"
  if [ -n "$metric" ]; then carries="carries the default route (metric $metric)"; else carries="carries no default route"; fi
  note "USB Ethernet: $ifname driver $driver, link $detected, speed $speed, $carries"
done

if [ -z "$CLOUD" ]; then
  echo "cloud not checked: give --cloud https://CLOUD_HOST:PORT"
  note "Cloud: not checked (give --cloud https://CLOUD_HOST:PORT)"
else
  CLOUD_HOST="${CLOUD#*://}"
  CLOUD_HOST="${CLOUD_HOST%%/*}"
  CLOUD_HOST="${CLOUD_HOST%:*}"
  if [[ "$CLOUD_HOST" =~ ^[0-9.]+$ ]]; then
    note "DNS $CLOUD_HOST: an IP address, no lookup needed"
  else
    addrs="$(getent ahosts "$CLOUD_HOST" 2>/dev/null | awk '{ print $1 }' | sort -u | paste -sd, - | sed 's/,/, /g' || true)"
    note "DNS $CLOUD_HOST: ${addrs:-FAILED (no address)}"
  fi
  echo "ping -c $PING_COUNT $CLOUD_HOST:"
  if PING="$(ping -c "$PING_COUNT" -W 2 "$CLOUD_HOST" 2>&1)"; then ok=""; else ok="FAILED "; fi
  printf '%s\n' "$PING" | tail -n 3
  stats="$(printf '%s\n' "$PING" | grep -E 'packets transmitted|^rtt|^round-trip' | paste -sd ';' - | sed 's/;/; /g' || true)"
  note "Ping $CLOUD_HOST: $ok${stats:-no statistics}"
  CURL_CA=()
  if [ -n "$CA" ]; then CURL_CA=(--cacert "$CA"); fi
  if HEALTH="$(curl -sS -o /dev/null -w '%{http_code} %{time_total}s' --max-time 10 "${CURL_CA[@]}" "$CLOUD/healthz" 2>&1)" && [ "${HEALTH%% *}" = "200" ]; then
    note "Cloud $CLOUD/healthz: HTTP ${HEALTH%% *} in ${HEALTH#* }"
  else
    note "Cloud $CLOUD/healthz: FAILED ($(printf '%s' "$HEALTH" | tr '\n' ' ' | scrub))"
  fi
fi

section "Summary"
for line in "${SUMMARY[@]}"; do printf -- '- %s\n' "$line"; done | scrub
echo
echo "Read-only: this report changed no setting."
