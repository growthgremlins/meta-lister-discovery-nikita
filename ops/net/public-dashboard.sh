#!/usr/bin/env bash
# Usage: bash public-dashboard.sh status
#        sudo bash public-dashboard.sh on --owner-approved [--with-sold-page] [--port 8480]
#        sudo bash public-dashboard.sh off [--keep-remote-sign-in]   (sudo, or as the Tailscale operator user)
# On cloudhost (task acc-1, owner decision D45, docs/ops/PUBLIC_DASHBOARD.md). Publishes the cloud's public listener
# (META_LISTER_PUBLIC_LISTEN=127.0.0.1:8480: plain HTTP on loopback, only /admin/* and /remote-sign-in/*, 404 for
# everything else) with Tailscale Funnel on port 10000, /admin/ and /remote-sign-in/ together as one public origin:
# https://<cloudhost>.<tailnet>.ts.net:10000/admin. Switching it on is an owner-approved live step: `on` refuses
# without --owner-approved. `on` first checks that the port answers like the public listener (200 for /admin/login, 404
# for /healthz) and, when Docker runs the cloud as the container meta-lister-cloud, that the container publishes the port
# on host loopback only (-p 127.0.0.1:<port>:<port>). `off` removes everything on port 10000; --keep-remote-sign-in
# then puts back the remote sign-in Funnel alone (/remote-sign-in/ to the private listener, as before). Only port 10000 is ever changed: 443 (another app on
# cloudhost) and 9444 (the cloud's tailnet handler) are checked before and after, and any change or failure puts port
# 10000 back as it was. Running a step again changes nothing. Never `serve reset`, `funnel reset` or --yes.
# --with-sold-page (task sold-2, docs/ops/SOLD_PAGE.md, a further owner approval): /sold/ joins the same origin as a third
# handler, the salespeople's Sold page; `on` first checks that the cloud serves it (200 for /sold/ on the port, which
# needs META_LISTER_SOLD_PAGE_ORIGIN). Adding or removing it from a running public dashboard is `off`, then `on` again.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=net-lib.sh
source "$SCRIPT_DIR/net-lib.sh"

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; }
mode="" approved="" keep_rsi="" sold="" port="$PUBLIC_LISTENER_PORT"
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) usage; exit 0 ;;
    status | on | off)
      [ -z "$mode" ] || die "give one step: status, on or off"
      mode="$1"; shift ;;
    --owner-approved) approved=1; shift ;;
    --keep-remote-sign-in) keep_rsi=1; shift ;;
    --with-sold-page) sold=1; shift ;;
    --port) port="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --port=*) port="$(need_value --port "${1#*=}")"; shift ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
mode="${mode:-status}"
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && [ "$port" -le 65535 ] || die "--port must be the public listener's port, 1 to 65535 (META_LISTER_PUBLIC_LISTEN)"
[ "$mode" = on ] || [ "$port" = "$PUBLIC_LISTENER_PORT" ] || die "--port is for 'on' only"
[ "$mode" = off ] || [ -z "$keep_rsi" ] || die "--keep-remote-sign-in is for 'off' only"
[ "$mode" = on ] || [ -z "$approved" ] || die "--owner-approved is for 'on' only"
[ "$mode" = on ] || [ -z "$sold" ] || die "--with-sold-page is for 'on' only"

command -v tailscale >/dev/null 2>&1 || die "tailscale is not installed on this machine"
st="$(ts_self)"
[ "$(json_str "$st" BackendState)" = Running ] || die "tailscale is not Running on this machine (sudo tailscale status)"
DNS="$(self_dns "$st")"
[ -n "$DNS" ] || die "cannot read this machine's tailnet name (tailscale status --json)"
HP="$DNS:$FUNNEL_PORT"
ORIGIN="https://$HP"

read_cfg() { serve_flat serve || die "cannot read tailscale serve status --json"; }
# others <flat config>: 443 and 9444, and every Funnel switched on for a port other than 10000.
others() {
  printf '%s | %s | funnels=[%s]' "$(port_state "$1" "$DNS" "$OTHER_TAILNET_PORT")" "$(port_state "$1" "$DNS" "$SERVE_PORT")" \
    "$(funnel_keys "$1" | grep -vxF "$HP" | tr '\n' ' ' || true)"
}
before="$(read_cfg)"
cur="$(web_handlers "$before" "$HP")"
cur_tcp="$(tcp_entry "$before" "$FUNNEL_PORT")"
cur_port="$(public_port_of "$cur")"
cur_funnel=off
funnel_on "$before" "$HP" && cur_funnel=on
cur_sold=""
if public_has_sold "$cur"; then cur_sold=1; fi
# with_sold <1 or empty>: the words for the Sold page in a message.
with_sold() { if [ -n "$1" ]; then printf 'with'; else printf 'without'; fi; }

if [ "$mode" = status ]; then
  if [ -n "$cur_port" ] && [ "$cur_funnel" = on ]; then
    log "PUBLIC DASHBOARD: ON at $ORIGIN/admin -> the cloud's public listener on 127.0.0.1:$cur_port (Funnel on $FUNNEL_PORT)"
    if [ -n "$cur_sold" ]; then log "  with the Sold page at $ORIGIN/sold/ (docs/ops/SOLD_PAGE.md)"; else log "  without the Sold page"; fi
  elif [ -n "$cur_port" ]; then
    log "PUBLIC DASHBOARD: NOT PUBLIC (its handlers are on $HP but Funnel is off there): run off, then on again"
  elif [ -z "$cur" ] && [ -z "$cur_tcp" ]; then
    log "PUBLIC DASHBOARD: OFF (port $FUNNEL_PORT serves nothing)"
  elif [ "$cur" = "$RSI_HANDLER" ]; then
    log "PUBLIC DASHBOARD: OFF (port $FUNNEL_PORT carries only the remote sign-in handler, Funnel $cur_funnel)"
  else
    log "PUBLIC DASHBOARD: OFF, but port $FUNNEL_PORT carries something else: [${cur:-TCP $cur_tcp}] (Funnel $cur_funnel). Check: sudo bash $SCRIPT_DIR/check-exposure.sh"
  fi
  exit 0
fi

require_root_or_operator
others_before="$(others "$before")"

# put_back: port 10000 exactly as it was before this run (nothing, or the remote sign-in handler alone). Only the
# shapes this script accepts can be put back; they are the only ones it ever changes.
put_back() {
  tailscale serve --https="$FUNNEL_PORT" off >/dev/null 2>&1 || true
  if [ "$cur" = "$RSI_HANDLER" ]; then
    if [ "$cur_funnel" = on ]; then
      tailscale funnel --bg --https="$FUNNEL_PORT" --set-path=/remote-sign-in/ "$RSI_TARGET" >/dev/null 2>&1 || return 1
    else
      tailscale serve --bg --https="$FUNNEL_PORT" --set-path=/remote-sign-in/ "$RSI_TARGET" >/dev/null 2>&1 || return 1
    fi
  fi
  local now
  now="$(read_cfg)"
  [ "$(web_handlers "$now" "$HP")" = "$cur" ] && [ "$(others "$now")" = "$others_before" ]
}
# undo <problem>: put port 10000 back and stop with exit 1.
undo() {
  if put_back; then
    die "$1. Port $FUNNEL_PORT was put back as it was ([${cur:-nothing}], Funnel $cur_funnel); 443 and 9444 were not touched."
  fi
  die "$1. Port $FUNNEL_PORT could NOT be put back as it was. Switch it off now: sudo tailscale serve --https=$FUNNEL_PORT off, then: sudo bash $SCRIPT_DIR/check-exposure.sh"
}
# check_others <flat config>: 443, 9444 and every other Funnel exactly as before.
check_others() { [ "$(others "$1")" = "$others_before" ]; }

if [ "$mode" = off ]; then
  if [[ $cur != *'"/admin'* ]]; then
    log "the public dashboard is already off (port $FUNNEL_PORT carries [${cur:-nothing}]); nothing to do"
    exit 0
  fi
  log "switching the public dashboard off: removing everything on $HP (443 and 9444 are not touched)"
  tailscale serve --https="$FUNNEL_PORT" off || die "tailscale serve --https=$FUNNEL_PORT off failed: check with: sudo tailscale serve status"
  if [ -n "$keep_rsi" ]; then
    log "putting back the remote sign-in Funnel alone: /remote-sign-in/ -> $RSI_TARGET"
    tailscale funnel --bg --https="$FUNNEL_PORT" --set-path=/remote-sign-in/ "$RSI_TARGET" ||
      die "the public dashboard is off, but the remote sign-in Funnel could not be put back (tailscale funnel failed); nothing is public on $FUNNEL_PORT"
  fi
  after="$(read_cfg)"
  now="$(web_handlers "$after" "$HP")"
  if [ -n "$keep_rsi" ]; then
    [ "$now" = "$RSI_HANDLER" ] && funnel_on "$after" "$HP" || die "after off, $HP carries [${now:-nothing}], not the remote sign-in handler alone: check with: sudo bash $SCRIPT_DIR/check-exposure.sh"
  else
    [ -z "$now" ] || die "after off, $HP still carries [$now]: switch it off by hand: sudo tailscale serve --https=$FUNNEL_PORT off"
  fi
  check_others "$after" || die "443, 9444 or another Funnel changed while switching off (before: $others_before; after: $(others "$after")). Check: sudo bash $SCRIPT_DIR/check-exposure.sh"
  if [ -n "$keep_rsi" ]; then
    log "off. $ORIGIN/admin is no longer published; $HP carries only /remote-sign-in/ again."
    log "next: sudo bash $SCRIPT_DIR/check-exposure.sh (must say PASS)"
  else
    log "off. Nothing is published on $HP any more (remote sign-in links do not work until it is switched on again)."
    log "next: sudo bash $SCRIPT_DIR/check-exposure.sh (must say PASS)"
  fi
  exit 0
fi

# on.
[ -n "$approved" ] || refuse "switching the public dashboard on is an owner-approved live step (docs/ops/PUBLIC_DASHBOARD.md). Nothing was changed. With the owner's approval recorded in the issue, run: sudo bash $0 on --owner-approved"
want="$(public_handlers "$port" "${sold:+sold}")"
if [ -n "$cur_port" ] && [ "$cur_sold" != "$sold" ]; then
  refuse "the public dashboard is on $(with_sold "$cur_sold") the Sold page, and this run asks for it $(with_sold "$sold") the Sold page. Nothing was changed. To change what is public: sudo bash $0 off, then on again$( [ -z "$sold" ] || printf ' --with-sold-page')."
fi
if [ "$cur_port" = "$port" ] && [ "$cur_funnel" = on ] && check_others "$before"; then
  log "the public dashboard is already on at $ORIGIN/admin -> 127.0.0.1:$port; nothing changed"
  exit 0
fi
[ -z "$cur_port" ] || refuse "$HP already carries the public dashboard for 127.0.0.1:$cur_port (Funnel $cur_funnel). Nothing was changed. Run: sudo bash $0 off, then on again."
if [ -n "$cur" ] && [ "$cur" != "$RSI_HANDLER" ]; then
  refuse "$HP carries something else: [$cur]. Nothing was changed. Look at it: sudo tailscale serve status"
fi
[ -z "$cur_tcp" ] || [ "$cur_tcp" = '"HTTPS":true' ] || refuse "port $FUNNEL_PORT listens as [$cur_tcp], not plain HTTPS. Nothing was changed."
while IFS= read -r hp; do
  [ -n "$hp" ] || continue
  [ "$hp" = "$HP" ] || refuse "Funnel is on for $hp (only $HP may ever carry a Funnel; 443 carries another app on cloudhost). Nothing was changed. Run: sudo bash $SCRIPT_DIR/check-exposure.sh"
done < <(funnel_keys "$before")

json_has "$st" '"MagicDNSEnabled":true' || refuse "MagicDNS is off in this tailnet. Nothing was changed."
cert_re='"CertDomains":\[[^]]*"'"$(re_escape "$DNS")"'"'
[[ $st =~ $cert_re ]] || refuse "HTTPS certificates are off in this tailnet (no CertDomains for $DNS). Nothing was changed."
help="$(tailscale funnel --help 2>&1 </dev/null || true)"
for flag in --bg --https --set-path; do
  [[ $help == *"$flag"* ]] || refuse "tailscale funnel --help does not list $flag: update tailscale on cloudhost first. Nothing was changed."
done

# In Docker (task pub-2): the cloud's container must publish the public port on host loopback only, or Funnel would not
# be the only way in. Without Docker or without the container, nothing to check here.
docker_problem="$(container_publish_problem "$port")"
[ -z "$docker_problem" ] || refuse "$docker_problem. Nothing was changed (docs/ops/PUBLIC_DASHBOARD.md, Docker on cloudhost)."

# The port must be the cloud's public listener: its login page answers, and so does a 404 for the health check (the
# private listener answers /healthz). Plain HTTP on loopback, nothing leaves this machine.
local_code() { local c; c="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port$1" 2>/dev/null)" || true; printf '%s' "${c:-000}"; }
login="$(local_code /admin/login)"
health="$(local_code /healthz)"
[ "$login" = 200 ] || refuse "the cloud's public listener does not answer on 127.0.0.1:$port (/admin/login answered $login). Nothing was changed. Start the cloud with META_LISTER_PUBLIC_LISTEN=127.0.0.1:$port (docs/ops/PUBLIC_DASHBOARD.md)."
[ "$health" = 404 ] || refuse "127.0.0.1:$port is not the cloud's public listener (/healthz answered $health; the public listener answers 404 to everything but /admin and /remote-sign-in). Nothing was changed."
if [ -n "$sold" ]; then
  sold_code="$(local_code /sold/)"
  [ "$sold_code" = 200 ] || refuse "the cloud does not serve the Sold page on 127.0.0.1:$port (/sold/ answered $sold_code). Nothing was changed. Start the cloud with META_LISTER_SOLD_PAGE_ORIGIN=$ORIGIN first (docs/ops/SOLD_PAGE.md)."
fi

if [ -n "$sold" ]; then
  log "publishing the public dashboard: $ORIGIN/admin/, $ORIGIN/remote-sign-in/ and $ORIGIN/sold/ -> http://127.0.0.1:$port (Funnel on $FUNNEL_PORT only)"
else
  log "publishing the public dashboard: $ORIGIN/admin/ and $ORIGIN/remote-sign-in/ -> http://127.0.0.1:$port (Funnel on $FUNNEL_PORT only)"
fi
if [ -n "$cur" ] || [ -n "$cur_tcp" ]; then
  tailscale serve --https="$FUNNEL_PORT" off || undo "tailscale serve --https=$FUNNEL_PORT off failed"
fi
tailscale funnel --bg --https="$FUNNEL_PORT" --set-path=/admin/ "http://127.0.0.1:$port/admin/" || undo "tailscale funnel for /admin/ failed"
tailscale funnel --bg --https="$FUNNEL_PORT" --set-path=/remote-sign-in/ "http://127.0.0.1:$port/remote-sign-in/" || undo "tailscale funnel for /remote-sign-in/ failed"
if [ -n "$sold" ]; then
  tailscale funnel --bg --https="$FUNNEL_PORT" --set-path=/sold/ "http://127.0.0.1:$port/sold/" || undo "tailscale funnel for /sold/ failed"
fi

after="$(read_cfg)"
now="$(web_handlers "$after" "$HP")"
[ "$(public_port_of "$now")" = "$port" ] || undo "after the change $HP carries [$now], not $want"
now_sold=""
if public_has_sold "$now"; then now_sold=1; fi
[ "$now_sold" = "$sold" ] || undo "after the change $HP carries [$now], not $want"
funnel_on "$after" "$HP" || undo "after the change Funnel is not on for $HP"
[ "$(tcp_entry "$after" "$FUNNEL_PORT")" = '"HTTPS":true' ] || undo "after the change port $FUNNEL_PORT does not listen as plain HTTPS"
check_others "$after" || undo "443, 9444 or another Funnel changed (before: $others_before; after: $(others "$after"))"

# The certificate is fetched on the first request, which can take a few seconds.
code="$(curl -sS --proto '=https' --max-time 60 -o /dev/null -w '%{http_code}' "$ORIGIN/admin/login" 2>/dev/null)" || true
if [ "${code:-000}" = 200 ]; then
  log "on. $ORIGIN/admin answers through Funnel (from this machine). Staff sign in with their password and authenticator code."
else
  warn "on, but $ORIGIN/admin/login answered ${code:-000} from this machine; check from a phone on mobile data"
fi
if [ -n "$sold" ]; then
  code="$(curl -sS --proto '=https' --max-time 60 -o /dev/null -w '%{http_code}' "$ORIGIN/sold/" 2>/dev/null)" || true
  if [ "${code:-000}" = 200 ]; then
    log "the Sold page answers at $ORIGIN/sold/ (from this machine). Staff make each salesperson's link on the Accounts page."
  else
    warn "$ORIGIN/sold/ answered ${code:-000} from this machine; check from a phone on mobile data"
  fi
  log "next: sudo bash $SCRIPT_DIR/check-exposure.sh --expect-public-dashboard --expect-sold-page (must say PASS). Off: sudo bash $0 off"
else
  log "next: sudo bash $SCRIPT_DIR/check-exposure.sh --expect-public-dashboard (must say PASS). Off: sudo bash $0 off"
fi
