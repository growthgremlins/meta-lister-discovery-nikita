#!/usr/bin/env bash
# Usage: sudo bash set-worker-cloud-url.sh tailnet --url https://<cloudhost>.<tailnet>.ts.net:9444
#        sudo bash set-worker-cloud-url.sh lan       (rollback to the LAN address recorded by the first switch)
#        sudo bash set-worker-cloud-url.sh status
# In the worker VM (docs/ops/G10_OFFSITE.md). The worker takes its cloud address from cloud_url in identity.json, so
# 'tailnet' first checks the new address answers with a publicly trusted certificate, records the LAN address once,
# writes the drop-in 30-tailnet.conf (start after tailscaled; META_LISTER_CLOUD_URL), sets cloud_url as the worker user
# and restarts the worker. 'lan' removes the drop-in and puts the recorded LAN address back. pilot-ca.conf
# (NODE_EXTRA_CA_CERTS) is never touched, so the LAN path keeps working. Pairing and keys do not change.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=net-lib.sh
source "$SCRIPT_DIR/net-lib.sh"

# Stub tests only (test/ops.net-cloud-url.test.ts): every path below sits under this folder instead of /, and the
# node binary can be named. Never set on a real box (sudo clears them anyway).
FS_ROOT="${META_LISTER_TEST_FS_ROOT:-}"
if [ -n "$FS_ROOT" ]; then [ -d "$FS_ROOT" ] || die "META_LISTER_TEST_FS_ROOT is not a folder: $FS_ROOT"; fi
NODE="${META_LISTER_NODE:-node}"
UNIT=meta-lister-worker.service
SERVICE_USER=meta-lister-worker
DATA_DIR="$FS_ROOT/var/lib/meta-lister-worker"
IDENTITY="$DATA_DIR/identity.json"
DROPIN_DIR="$FS_ROOT/etc/systemd/system/$UNIT.d"
DROPIN="$DROPIN_DIR/30-tailnet.conf"
LAN_RECORD="$FS_ROOT/etc/meta-lister/worker-cloud-url.lan"
PILOT_CA="$FS_ROOT/etc/meta-lister/pilot-ca.crt"

usage() { sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; }
cmd="${1:-}"
[ $# -eq 0 ] || shift
url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    --url) url="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --url=*) url="$(need_value --url "${1#*=}")"; shift ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
case "$cmd" in
  -h | --help) usage; exit 0 ;;
  tailnet | lan | status) ;;
  '') die "say what to do: tailnet --url URL, lan or status (see --help)" ;;
  *) die "unknown command: $cmd (see --help)" ;;
esac
require_root
[ -f "$IDENTITY" ] || die "no $IDENTITY: pair the worker first (ops/vm/pair-worker.sh)"

# get_cloud_url: read with node as the worker user. identity.json is 0600 and also holds the device key, which never
# enters this shell. set_cloud_url <url>: written the way the worker writes it (temp file 0600, then rename).
get_cloud_url() {
  runuser -u "$SERVICE_USER" -- "$NODE" -e "const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(typeof j.cloud_url!=='string')process.exit(3);process.stdout.write(j.cloud_url)" "$IDENTITY" ||
    die "cannot read cloud_url from $IDENTITY"
}
set_cloud_url() {
  runuser -u "$SERVICE_USER" -- "$NODE" -e "const fs=require('fs');const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f,'utf8'));if(typeof j.cloud_url!=='string')process.exit(3);j.cloud_url=process.argv[2];const t=f+'.cloud-url.tmp';fs.writeFileSync(t,JSON.stringify(j,null,2),{mode:0o600});fs.renameSync(t,f)" "$IDENTITY" "$1" ||
    die "could not write cloud_url in $IDENTITY"
}
# restart_worker <hint>: reload units, restart the worker and stop with the hint when it does not come back.
restart_worker() {
  systemctl daemon-reload
  systemctl restart "$UNIT" || true
  if [ "$(systemctl is-active "$UNIT" 2>/dev/null || true)" != active ]; then
    die "the worker is not active after the restart: sudo journalctl -u $UNIT -n 50. $1"
  fi
}
valid_url() { [[ $1 =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]]; }
TS_URL_RE='^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.ts\.net(:[0-9]{1,5})?$'

current="$(get_cloud_url)"
case "$cmd" in
  status)
    log "cloud_url: $current"
    if [ -f "$DROPIN" ]; then log "drop-in: $DROPIN (tailnet)"; else log "drop-in: none (LAN)"; fi
    if [ -f "$LAN_RECORD" ]; then log "recorded LAN address: $(head -n 1 "$LAN_RECORD")"; else log "recorded LAN address: none yet"; fi
    ;;

  tailnet)
    [ -n "$url" ] || die "give the tailnet address: --url https://<cloudhost>.<tailnet>.ts.net:$SERVE_PORT"
    url="${url%/}"
    [[ $url =~ $TS_URL_RE ]] || die "the address must be https://<name>.<tailnet>.ts.net[:port], with no path: $url"
    [ "$(systemctl is-active tailscaled.service 2>/dev/null || true)" = active ] || die "tailscaled is not running: enroll the VM first (ops/net/enroll-vm.sh)"
    # The default certificate store only (no --cacert): the tailnet name must carry a publicly trusted certificate.
    curl -fsS --proto '=https' --max-time 20 -o /dev/null "$url/healthz" ||
      die "$url/healthz does not answer with a trusted certificate from this VM. Nothing was changed. Check 'tailscale status' here, and cloudhost-serve.sh and check-exposure.sh on cloudhost"
    if [ "$current" = "$url" ] && [ -f "$DROPIN" ]; then
      log "already set: cloud_url is $url; nothing changed"
      exit 0
    fi
    if [ ! -f "$LAN_RECORD" ]; then
      [[ $current != *.ts.net* ]] || die "cloud_url is already a tailnet address ($current) and no LAN address is recorded; set it by hand (docs/ops/PILOT_CLOUD.md, 'When things change')"
      valid_url "$current" || die "the current cloud_url is not an https address: $current"
      mkdir -p "$(dirname "$LAN_RECORD")"
      printf '%s\n' "$current" >"$LAN_RECORD.tmp"
      chmod 0644 "$LAN_RECORD.tmp"
      mv -f "$LAN_RECORD.tmp" "$LAN_RECORD"
      log "recorded the LAN address for rollback: $current ($LAN_RECORD)"
    fi
    mkdir -p "$DROPIN_DIR"
    {
      echo '# Written by ops/net/set-worker-cloud-url.sh (docs/ops/G10_OFFSITE.md). Remove with: set-worker-cloud-url.sh lan'
      echo '# The worker reaches the cloud over the tailnet, so it starts after tailscaled.'
      echo '[Unit]'
      echo 'Wants=tailscaled.service'
      echo 'After=tailscaled.service'
      echo ''
      echo '[Service]'
      echo '# The worker takes its cloud address from cloud_url in identity.json, which this script set to the same address.'
      echo '# This line records it for operators and for a worker that reads META_LISTER_CLOUD_URL.'
      echo "Environment=META_LISTER_CLOUD_URL=$url"
    } >"$DROPIN.tmp"
    chmod 0644 "$DROPIN.tmp"
    mv -f "$DROPIN.tmp" "$DROPIN"
    set_cloud_url "$url"
    log "cloud_url: $current -> $url"
    restart_worker "Roll back with: sudo bash $0 lan"
    log "the worker now reaches the cloud over the tailnet. Rollback: sudo bash $0 lan"
    ;;

  lan)
    [ -z "$url" ] || die "lan takes no --url: it puts back the address recorded in $LAN_RECORD"
    [ -f "$LAN_RECORD" ] || die "no recorded LAN address ($LAN_RECORD); set it by hand (docs/ops/PILOT_CLOUD.md, 'When things change')"
    lan="$(head -n 1 "$LAN_RECORD")"
    valid_url "$lan" || die "the recorded LAN address is not an https address: $lan"
    if [ -f "$PILOT_CA" ]; then
      curl -fsS --proto '=https' --max-time 20 --cacert "$PILOT_CA" -o /dev/null "$lan/healthz" ||
        warn "$lan/healthz does not answer from here (is the box on the cloudhost LAN?); switching anyway"
    else
      warn "no $PILOT_CA: the LAN address needs the pilot CA (scripts/pilot-vm-trust.sh)"
    fi
    rm -f "$DROPIN"
    if [ "$current" != "$lan" ]; then
      set_cloud_url "$lan"
      log "cloud_url: $current -> $lan"
    fi
    restart_worker "cloud_url is $lan"
    log "back on the LAN address $lan; the drop-in is removed. To use the tailnet again: sudo bash $0 tailnet --url URL"
    ;;
esac
