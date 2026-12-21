#!/usr/bin/env bash
# Ship prep for the G10 HOST (not the VM). The owner runs it once, with the host's sudo password:
#   sudo bash ~/ship-network.sh
# 1. Wired: any Ethernet port, including a USB Ethernet adapter plugged in later, gets an address by DHCP and is
#    preferred over Wi-Fi. Wi-Fi stays as it is (the backup).
# 2. Optional: adds the dealership's Wi-Fi NEXT TO the current one (asks; Enter skips). The password is read
#    hidden and written only to a root-only netplan file, never printed.
# 3. Tailscale on the host (administration only, D39: no exit node, no routes); prints the login link.
# Undo: the netplan backup folder printed below (copy it back, then `sudo netplan generate && sudo networkctl reload`);
#       `sudo tailscale logout` for the host.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run it with sudo: sudo bash ~/ship-network.sh"; exit 2; }
WIFI_IF=wlp1s0
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup=/var/backups/netplan-before-ship-$stamp
install -d -m 0700 "$backup"
cp -a /etc/netplan/. "$backup/"
echo "1/3 netplan backup: $backup"

restore() {
  echo "Something failed: putting the network files back from $backup"
  rm -f /etc/netplan/70-dreidas-wired.yaml /etc/netplan/61-dreidas-dealer-wifi.yaml
  cp -a "$backup/." /etc/netplan/
  netplan generate || true
}

# --- 1. Wired ---------------------------------------------------------------------------------------------------
cat > /etc/netplan/70-dreidas-wired.yaml <<'YAML'
# Dreidas ship prep: any Ethernet port (built-in or USB adapter) by DHCP, preferred over Wi-Fi.
network:
  version: 2
  ethernets:
    dreidas-any-wired:
      match:
        name: "en*"
      dhcp4: true
      optional: true
      dhcp4-overrides:
        route-metric: 100
YAML
chmod 600 /etc/netplan/70-dreidas-wired.yaml
echo "    wired: any Ethernet port gets DHCP (file 70-dreidas-wired.yaml)"

# --- 2. Dealership Wi-Fi (optional) -------------------------------------------------------------------------------
before_aps=$(netplan get "network.wifis.$WIFI_IF.access-points" 2>/dev/null | grep -c '^[^ ]' || true)
read -r -p "2/3 Dealership Wi-Fi name (press Enter to skip): " ssid
if [ -n "$ssid" ]; then
  read -r -s -p "    Wi-Fi password (hidden): " pw; echo
  SSID="$ssid" PW="$pw" python3 - <<'PY' > /etc/netplan/61-dreidas-dealer-wifi.yaml
import json, os
print("# Dreidas ship prep: the dealership Wi-Fi, next to the existing one (60-wifi.yaml).")
print("network:\n  version: 2\n  wifis:\n    wlp1s0:\n      dhcp4: true\n      access-points:")
print("        " + json.dumps(os.environ["SSID"]) + ":")
print("          password: " + json.dumps(os.environ["PW"]))
PY
  unset pw
  chmod 600 /etc/netplan/61-dreidas-dealer-wifi.yaml
  after_aps=$(netplan get "network.wifis.$WIFI_IF.access-points" 2>/dev/null | grep -c '^[^ ]' || true)
  if [ "${after_aps:-0}" -le "${before_aps:-0}" ]; then
    echo "    The new Wi-Fi did not add to the existing one (netplan kept only one list). Nothing applied."
    restore; exit 1
  fi
  echo "    Wi-Fi networks known: $after_aps (was $before_aps). Used at the next start, when the box is at the dealership."
else
  echo "    skipped"
fi

if ! netplan generate; then restore; exit 1; fi
networkctl reload 2>/dev/null || echo "    (networkctl reload not available; the files take effect at the next start)"
echo "    network files valid and loaded (Wi-Fi stays connected; a USB adapter works as soon as it is plugged in)"

# --- 3. Tailscale on the host ------------------------------------------------------------------------------------
# The reload above can drop the Wi-Fi's DNS for a few seconds: wait (up to 60 s) until names resolve again.
for _ in $(seq 1 30); do getent hosts pkgs.tailscale.com >/dev/null 2>&1 && break; sleep 2; done
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg
  curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list
  apt-get update -qq -o Dir::Etc::sourcelist=sources.list.d/tailscale.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tailscale
fi
systemctl enable --now tailscaled >/dev/null 2>&1 || true
if tailscale status >/dev/null 2>&1; then
  echo "3/3 Tailscale on the host is already signed in: $(tailscale ip -4 2>/dev/null | head -1)"
else
  timeout 25 tailscale up --reset --hostname=dreidas-box-host >/dev/null 2>&1 || true
  url=$(tailscale status 2>&1 | grep -o 'https://login.tailscale.com/[^ ]*' | head -1 || true)
  echo "3/3 Open this link and approve the box (same Tailscale account as cloudhost):"
  echo "    ${url:-run: sudo tailscale up --reset --hostname=dreidas-box-host}"
fi
echo "Done."
