#!/usr/bin/env bash
# Usage: sudo bash cloudhost-serve.sh [--off]
# On cloudhost: serves the cloud to the tailnet only, at https://<cloudhost's tailnet name>:9444, with the node's own
# ts.net certificate, proxying to the cloud on https+insecure://127.0.0.1:8443 (docs/ops/G10_OFFSITE.md). Uses
# `tailscale serve`, never `tailscale funnel`, and only port 9444, which Funnel cannot use. Running it again changes
# nothing. --off removes only the 9444 handler; the remote sign-in Funnel on 10000 stays exactly as it was.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=net-lib.sh
source "$SCRIPT_DIR/net-lib.sh"

mode=on
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    --off) mode=off; shift ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
require_root
command -v tailscale >/dev/null 2>&1 || die "tailscale is not installed on this machine"

st="$(ts_self)"
[ "$(json_str "$st" BackendState)" = Running ] || die "tailscale is not Running on this machine (sudo tailscale status)"
DNS="$(self_dns "$st")"
[ -n "$DNS" ] || die "cannot read this machine's tailnet name (tailscale status --json)"
HP="$DNS:$SERVE_PORT"
URL="https://$HP"

read_cfg() { serve_flat serve || die "cannot read tailscale serve status --json"; }
before="$(read_cfg)"
rsi_before="$(rsi_state "$before" "$DNS")"

if [ "$mode" = off ]; then
  if [ -z "$(web_handlers "$before" "$HP")" ] && [ -z "$(tcp_entry "$before" "$SERVE_PORT")" ]; then
    log "the cloud's tailnet handler on $HP is already off; nothing to do"
    exit 0
  fi
  log "removing the cloud's tailnet handler on $HP (the remote sign-in Funnel on $FUNNEL_PORT is not touched)"
  tailscale serve --https="$SERVE_PORT" off || die "tailscale serve --https=$SERVE_PORT off failed"
  after="$(read_cfg)"
  [ -z "$(web_handlers "$after" "$HP")" ] || die "the handler on $HP is still there after 'off'"
  rsi_after="$(rsi_state "$after" "$DNS")"
  [ "$rsi_after" = "$rsi_before" ] || die "the remote sign-in Funnel on $FUNNEL_PORT changed (before: $rsi_before; after: $rsi_after). Check it: sudo bash ops/pilot-linux/remote-sign-in.sh status"
  log "off. The worker cannot reach the cloud over the tailnet until this runs again (or the box is switched back to the LAN address: set-worker-cloud-url.sh lan)."
  exit 0
fi

# Preconditions for a valid certificate: MagicDNS and HTTPS certificates on in the tailnet
# (https://tailscale.com/kb/1312/serve, https://tailscale.com/kb/1153/enabling-https).
json_has "$st" '"MagicDNSEnabled":true' || die "MagicDNS is off in this tailnet: switch it on in the admin console (DNS page) first"
cert_re='"CertDomains":\[[^]]*"'"$(re_escape "$DNS")"'"'
[[ $st =~ $cert_re ]] || die "HTTPS certificates are off in this tailnet (no CertDomains for $DNS): switch them on in the admin console (DNS page, HTTPS Certificates) first"
help="$(tailscale serve --help 2>&1 || true)"
[[ $help == *--bg* && $help == *--https* ]] || die "this tailscale has no 'serve --bg --https': update tailscale on cloudhost first"

current="$(web_handlers "$before" "$HP")"
if funnel_on "$before" "$HP"; then
  refuse "Funnel is on for $HP. Nothing was changed. Turn it off by hand and look at why: sudo tailscale serve status"
fi
if [ "$current" = "$CLOUD_HANDLER" ]; then
  log "already serving the cloud tailnet-only at $URL; nothing changed"
elif [ -n "$current" ] || [ -n "$(tcp_entry "$before" "$SERVE_PORT")" ]; then
  refuse "port $SERVE_PORT already serves something else ([${current:-TCP $(tcp_entry "$before" "$SERVE_PORT")}]). Nothing was changed."
else
  log "serving the cloud tailnet-only: $URL -> $CLOUD_TARGET (tailscale serve, never funnel)"
  tailscale serve --bg --https="$SERVE_PORT" "$CLOUD_TARGET" || die "tailscale serve failed; nothing else was changed"
  after="$(read_cfg)"
  problem=""
  [ "$(web_handlers "$after" "$HP")" = "$CLOUD_HANDLER" ] || problem="the handler on $HP is not $CLOUD_HANDLER"
  if funnel_on "$after" "$HP"; then problem="Funnel is on for $HP"; fi
  [ "$(rsi_state "$after" "$DNS")" = "$rsi_before" ] || problem="the remote sign-in Funnel on $FUNNEL_PORT changed"
  if [ -n "$problem" ]; then
    tailscale serve --https="$SERVE_PORT" off >/dev/null 2>&1 || true
    die "$problem; the $SERVE_PORT handler was removed again"
  fi
fi

# The certificate is fetched on the first request, which can take a few seconds. Default certificate store only:
# no --cacert, so this passes only with a publicly trusted certificate for the tailnet name.
if curl -fsS --proto '=https' --max-time 60 -o /dev/null "$URL/healthz"; then
  log "certificate and cloud check OK: $URL/healthz answers with a publicly trusted certificate"
else
  warn "$URL/healthz did not answer from cloudhost itself; check from the VM: curl -fsS $URL/healthz"
fi
log "next: sudo bash $SCRIPT_DIR/check-exposure.sh (must say PASS)"
