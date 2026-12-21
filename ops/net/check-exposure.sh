#!/usr/bin/env bash
# Usage: sudo bash check-exposure.sh [--expect-cloud-off] [--expect-public-dashboard [--expect-sold-page]]
# Read-only check on cloudhost (docs/ops/G10_OFFSITE.md). Reads `tailscale serve status --json` and
# `tailscale funnel status --json` and passes only when:
#   - the only port with Funnel on is 10000 and it carries exactly one handler, /remote-sign-in/ (or no Funnel is on
#     at all). A Funnel on 443 or 8443 always fails: Funnel is per host:port, and 443 carries another app on cloudhost;
#   - the cloud's tailnet handler (/ on port 9444) is there and its port has no Funnel (--expect-cloud-off: it is gone);
#   - nothing else is served (no other handler, TCP forwarding, service or foreground session), except tailnet-only
#     handlers on 443, which belong to other apps on cloudhost.
# --expect-public-dashboard (only after the owner approved it, docs/ops/PUBLIC_DASHBOARD.md): port 10000 must instead
#   carry exactly /admin/ and /remote-sign-in/ to the cloud's public listener on 127.0.0.1, with Funnel on, and through
#   https://<this name>:10000 /admin/login must answer 200 while /v1/device, /v1/admin and /healthz answer 404 (and
#   https://<this name>:9444/healthz still answers 200 unless --expect-cloud-off). When Docker runs a container named
#   meta-lister-cloud, every mapping of its public port must be on 127.0.0.1 or [::1] with the same host port.
#   https://<this name>:10000/sold/ must answer 404 (the Sold page is not public) unless --expect-sold-page is given.
# --expect-sold-page (with --expect-public-dashboard, after the owner approved publishing the Sold page,
#   docs/ops/SOLD_PAGE.md): port 10000 carries /sold/ as a third handler to the same listener and /sold/ answers 200.
# Exit 0 PASS, 2 FAIL (each problem is listed), 1 when tailscale cannot be read. Changes nothing.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=net-lib.sh
source "$SCRIPT_DIR/net-lib.sh"

expect_cloud=on
expect_public=no
expect_sold=no
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    --expect-cloud-off) expect_cloud=off; shift ;;
    --expect-public-dashboard) expect_public=yes; shift ;;
    --expect-sold-page) expect_sold=yes; shift ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[ "$expect_sold" = no ] || [ "$expect_public" = yes ] || die "--expect-sold-page needs --expect-public-dashboard (the Sold page is published only beside the public dashboard)"

st="$(ts_self)"
dns="$(self_dns "$st")"
[ -n "$dns" ] || die "cannot read this device's tailnet name (tailscale status --json)"
cloud_hp="$dns:$SERVE_PORT"
rsi_hp="$dns:$FUNNEL_PORT"
other_hp="$dns:$OTHER_TAILNET_PORT"

FAILS=()
fail() { FAILS+=("$1: $2"); }

# funnel_port_ok <handlers>: true when the Funnel port carries what this run expects: only /remote-sign-in/, or with
# --expect-public-dashboard exactly the public dashboard shape (with /sold/ exactly when --expect-sold-page).
# expected_funnel: that shape, for the messages.
funnel_port_ok() {
  if [ "$expect_public" = no ]; then [ "$1" = "$RSI_HANDLER" ]; return; fi
  [ -n "$(public_port_of "$1")" ] || return 1
  if public_has_sold "$1"; then [ "$expect_sold" = yes ]; else [ "$expect_sold" = no ]; fi
}
expected_funnel() {
  if [ "$expect_public" = no ]; then printf '%s' "$RSI_HANDLER"
  elif [ "$expect_sold" = yes ]; then printf '%s' "$(public_handlers PORT sold) (the same loopback PORT three times)"
  else printf '%s' "$(public_handlers PORT) (the same loopback PORT twice)"; fi
}
# hint <handlers>: a note when the handlers are the public dashboard shape but the flag was not given.
hint() {
  [ -n "$(public_port_of "$1")" ] || return 0
  if [ "$expect_public" = no ]; then
    printf '%s' "; this is the public dashboard (docs/ops/PUBLIC_DASHBOARD.md): if the owner approved switching it on, run with --expect-public-dashboard$(! public_has_sold "$1" || printf ' --expect-sold-page')"
  elif [ "$expect_sold" = no ] && public_has_sold "$1"; then
    printf '%s' "; /sold/ is the Sold page (docs/ops/SOLD_PAGE.md): if the owner approved publishing it, add --expect-sold-page"
  fi
}

# check <serve|funnel>: every rule against one of the two outputs (both print the whole serve config).
check() {
  local src="$1" cfg hp port handlers tcp n=0
  cfg="$(serve_flat "$src")" || die "cannot read tailscale $src status --json: is tailscaled running?"

  while IFS= read -r hp; do
    [ -n "$hp" ] || continue
    n=$((n + 1))
    port="${hp##*:}"
    handlers="$(web_handlers "$cfg" "$hp")"
    tcp="$(tcp_entry "$cfg" "$port")"
    if [ "$hp" != "$rsi_hp" ]; then
      fail "$src" "Funnel is on for $hp; the only Funnel allowed is $rsi_hp with /remote-sign-in/ (Funnel makes everything on its port public; 443 carries another app on cloudhost)"
    elif ! funnel_port_ok "$handlers"; then
      fail "$src" "Funnel port $hp carries [${handlers:-no web handler}]; it may carry only $(expected_funnel) (Funnel makes every handler of its port public)$(hint "$handlers")"
    fi
    [ "$tcp" = '"HTTPS":true' ] || fail "$src" "Funnel port $port listens as [${tcp:-nothing}], not plain HTTPS"
    [ "$port" != "$SERVE_PORT" ] || fail "$src" "Funnel is on for the cloud's port $SERVE_PORT"
  done < <(funnel_keys "$cfg")
  [ "$n" -le 1 ] || fail "$src" "Funnel is on for $n ports; at most one ($rsi_hp) is allowed"
  if [ "$expect_public" = yes ] && ! { funnel_on "$cfg" "$rsi_hp" && funnel_port_ok "$(web_handlers "$cfg" "$rsi_hp")"; }; then
    fail "$src" "the public dashboard is not published: $rsi_hp must carry $(expected_funnel) with Funnel on (it carries [$(web_handlers "$cfg" "$rsi_hp")]; run public-dashboard.sh status)"
  fi

  handlers="$(web_handlers "$cfg" "$cloud_hp")"
  if [ "$expect_cloud" = on ]; then
    [ "$handlers" = "$CLOUD_HANDLER" ] || fail "$src" "the cloud's tailnet handler on $cloud_hp is [${handlers:-missing}], expected $CLOUD_HANDLER (run cloudhost-serve.sh)"
  else
    [ -z "$handlers" ] || fail "$src" "the cloud's tailnet handler on $cloud_hp is still there"
  fi
  if funnel_on "$cfg" "$cloud_hp"; then fail "$src" "Funnel is on for the cloud's tailnet port $cloud_hp"; fi

  while IFS= read -r hp; do
    [ -n "$hp" ] || continue
    case "$hp" in
      "$cloud_hp") ;;
      "$rsi_hp")
        # Not only while Funnel is on: a later `funnel` on this port would publish whatever sits here.
        handlers="$(web_handlers "$cfg" "$hp")"
        funnel_port_ok "$handlers" || fail "$src" "port $hp carries [$handlers]; it may carry only $(expected_funnel)$(hint "$handlers")"
        ;;
      "$other_hp") ;; # another app, tailnet only: a Funnel on it fails above
      *) fail "$src" "an unexpected handler is served on $hp" ;;
    esac
  done < <(web_keys "$cfg")
  while IFS= read -r port; do
    [ -n "$port" ] || continue
    tcp="$(tcp_entry "$cfg" "$port")"
    case "$port" in
      "$SERVE_PORT" | "$FUNNEL_PORT" | "$OTHER_TAILNET_PORT") [ "$tcp" = '"HTTPS":true' ] || fail "$src" "port $port listens as [$tcp], not plain HTTPS" ;;
      *) fail "$src" "an unexpected port $port is served ([$tcp])" ;;
    esac
  done < <(tcp_ports "$cfg")
  if json_has "$cfg" '"Services":{' && ! json_has "$cfg" '"Services":{}'; then fail "$src" "a Tailscale service is configured"; fi
  if json_has "$cfg" '"Foreground":{' && ! json_has "$cfg" '"Foreground":{}'; then fail "$src" "a foreground serve or funnel session is running"; fi
  return 0
}

check serve
check funnel

# In Docker (task pub-2): the public listener's port must be published by the cloud's container on host loopback only.
if [ "$expect_public" = yes ]; then
  public_port="$(public_port_of "$(web_handlers "$(serve_flat funnel)" "$rsi_hp")")"
  if [ -n "$public_port" ]; then
    docker_problem="$(container_publish_problem "$public_port")"
    [ -z "$docker_problem" ] || fail docker "$docker_problem"
  fi
fi

# probe <url> <expected status>: one request from this machine through the published name (Tailscale's certificate,
# the default certificate store, no redirects followed). A request that gets no answer counts as 000.
probe() {
  local code
  code="$(curl -sS --proto '=https' --max-time 20 -o /dev/null -w '%{http_code}' "$1" 2>/dev/null)" || true
  code="${code:-000}"
  if [ "$code" = "$2" ]; then
    PROBED+=("$1 answers $code")
  else
    fail probe "$1 answered $code, expected $2"
  fi
}
PROBED=()
if [ "$expect_public" = yes ]; then
  origin="https://$rsi_hp"
  probe "$origin/admin/login" 200
  probe "$origin/v1/device" 404
  probe "$origin/v1/admin" 404
  probe "$origin/healthz" 404
  if [ "$expect_sold" = yes ]; then probe "$origin/sold/" 200; else probe "$origin/sold/" 404; fi
  [ "$expect_cloud" = off ] || probe "https://$cloud_hp/healthz" 200
fi

if [ ${#FAILS[@]} -gt 0 ]; then
  for f in "${FAILS[@]}"; do printf '[meta-lister] FAIL: %s\n' "$f" >&2; done
  printf '[meta-lister] exposure FAIL on %s: %d problem(s). Nothing was changed.\n' "$dns" "${#FAILS[@]}" >&2
  exit 2
fi
if [ "$expect_public" = yes ]; then
  for p in "${PROBED[@]}"; do log "probe: $p"; done
  paths="/admin/ and /remote-sign-in/"
  [ "$expect_sold" = no ] || paths="/admin/, /remote-sign-in/ and the Sold page /sold/"
  if [ "$expect_cloud" = on ]; then
    log "exposure PASS on $dns: the cloud is served tailnet-only on $SERVE_PORT; Funnel on $FUNNEL_PORT carries only the public dashboard ($paths to the cloud's public listener)"
  else
    log "exposure PASS on $dns: no cloud handler on $SERVE_PORT; Funnel on $FUNNEL_PORT carries only the public dashboard ($paths to the cloud's public listener)"
  fi
elif [ "$expect_cloud" = on ]; then
  log "exposure PASS on $dns: the cloud is served tailnet-only on $SERVE_PORT; Funnel carries at most /remote-sign-in/ on $FUNNEL_PORT"
else
  log "exposure PASS on $dns: no cloud handler; Funnel carries at most /remote-sign-in/ on $FUNNEL_PORT"
fi
