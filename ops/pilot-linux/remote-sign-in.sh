#!/usr/bin/env bash
# Usage: bash remote-sign-in.sh status | on [--minutes N] | off
# The Tailscale Funnel on cloudhost for the remote sign-in link page only (docs/ops/REMOTE_SIGN_IN.md,
# "Turning the Funnel on and off with remote-sign-in.sh"). Run it as the pilot user (not root), only inside a window the
# owner approved. It exposes exactly one path, /remote-sign-in/ on port 443 of this node's MagicDNS name, to the local
# cloud at 127.0.0.1:8443/remote-sign-in/. Nothing else of the cloud (the dashboard, the admin API, /healthz) is exposed.
#
#   status  read-only: the Funnel and serve config of this node, the state file, the auto-off timer (and whether its
#           time has passed), the origin in cloud.env and whether the running cloud answers the link page locally.
#   on      checks first; if one fails it refuses (exit 2) and changes nothing:
#             - tailscale installed, at least 1.38.3, and `tailscale funnel --help` lists --bg, --https and --set-path;
#             - the node is running, with MagicDNS, HTTPS certificates and the funnel node attribute;
#             - META_LISTER_REMOTE_SIGN_IN_ORIGIN in ~/meta-lister-pilot/cloud.env is exactly https://<this node's name>;
#             - the running cloud answers https://127.0.0.1:8443/remote-sign-in/ with the link page (pilot CA);
#             - there is no serve or funnel config at all on this node (one this script did not make is never reset,
#               replaced or changed: it is printed and the script stops), and no state file, timer or running auto-off
#               from an earlier on;
#             - lingering is on for this user and the systemd user manager answers (for the auto-off timer).
#           Then: writes ~/meta-lister-pilot/remote-sign-in.state, arms the auto-off BEFORE the change (a transient
#           systemd --user timer that runs `off --timer` after N minutes, default 60, at most 180, and retries every
#           minute until the Funnel is off; it survives the shell, the SSH session and a killed script because lingering
#           is on), adds the one Funnel handler, checks the serve config is exactly that handler, and self-tests through
#           the public origin: /remote-sign-in/ must answer the link page, and /, /admin/accounts, /admin/login,
#           /v1/admin/accounts, /healthz and two dot-segment paths must answer 404 or not be served at all (curl cannot
#           resolve or connect); a timeout, TLS error or reset fails the self-test.
#           Any failure after the change (the timer, the funnel command, the config check, the self-test) turns the
#           Funnel off again, removes the state file and the timer, and exits 1. If the Funnel cannot be confirmed
#           off, the state file and the armed timer stay, so the auto-off still turns it off.
#   off     removes only the handler this script made (the state file says so; without one, only a config that is
#           exactly this script's), checks it is gone, stops the timer and removes the state file. Any serve or funnel
#           config not made by this script is left as it is. Safe to run twice.
# Exit codes: 0 done, 1 a step failed (the output says what state the Funnel is in), 2 refused (nothing changed).
# Never runs `tailscale funnel reset`, `serve reset` or `--yes`; reads no secret and prints none.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=cloud-lib.sh
source "$DIR/cloud-lib.sh"
umask 077

# The one handler this script makes. The checks below compare the live config against literal text, not these names.
MOUNT=/remote-sign-in/
TARGET=https+insecure://127.0.0.1:8443/remote-sign-in/
UNIT=meta-lister-remote-sign-in-off
STATE="$P/remote-sign-in.state"
CA="$P/data/tls/ca.crt"
LOCAL_URL=https://127.0.0.1:8443/remote-sign-in/
SELF="$DIR/$(basename "${BASH_SOURCE[0]}")"
# The literal handler and target the live config must show (a change to MOUNT or TARGET above cannot pass these).
OUR_HANDLER='"/remote-sign-in/":{"Proxy":"https+insecure://127.0.0.1:8443/remote-sign-in/"}'
STAFF_PATHS=(/ /admin/accounts /admin/login /v1/admin/accounts /healthz /remote-sign-in/../admin /remote-sign-in/%2e%2e/admin/accounts)
LINK_MARK='data-testid="link-explain"'

USAGE="Usage: bash remote-sign-in.sh status | on [--minutes N] | off
  status             read-only: Funnel and serve config, state file, auto-off timer, cloud.env origin, local link page.
  on [--minutes N]   expose only /remote-sign-in/ on 443 through Tailscale Funnel for N minutes (default 60, at most
                     180), then self-test it through the public origin. Only inside a window the owner approved.
  off                remove only what this script made, stop the auto-off timer, remove the state file. Safe twice."

CMD=""
MINUTES=60
FROM_TIMER=""
HOST=""
[ $# -gt 0 ] || refuse "give a command: status, on or off (see --help)"
case "$1" in
  -h | --help)
    echo "$USAGE"
    exit 0
    ;;
  status | on | off) CMD="$1" ;;
  *) refuse "unknown command: $1 (see --help)" ;;
esac
shift
while [ $# -gt 0 ]; do
  case "$CMD:$1" in
    on:--minutes)
      [ $# -ge 2 ] || refuse "--minutes needs a number of minutes (1 to 180)"
      MINUTES="$2"
      shift 2
      ;;
    off:--timer)
      FROM_TIMER=1
      shift
      ;;
    *) refuse "$CMD does not take '$1' (see --help)" ;;
  esac
done
[[ "$MINUTES" =~ ^[0-9]{1,3}$ ]] && [ "$((10#$MINUTES))" -ge 1 ] && [ "$((10#$MINUTES))" -le 180 ] ||
  refuse "--minutes must be a whole number from 1 to 180 (got '$MINUTES')"
MINUTES="$((10#$MINUTES))"

BODY="$(mktemp)"
cleanup_tmp() { rm -f "$BODY"; }

# serve_json: this node's serve config as JSON, or a failure when tailscaled cannot be asked.
serve_json() { tailscale serve status --json 2>/dev/null </dev/null; }

# empty_cfg <flat config>: no serve or funnel config at all. Tailscale prints an empty config as {} (some versions may
# print null; both mean empty).
empty_cfg() { [ "$1" = '{}' ] || [ "$1" = null ]; }

# status_field <flat status json> <key>: the first string value of "key" (nothing when there is none).
status_field() {
  local re="\"$2\":\"([^\"]*)\""
  if [[ $1 =~ $re ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
  return 0
}

# lines <flat json> <regex>: every match of the regex, one per line (nothing when there is none).
lines() { grep -o "$2" <<<"$1" || true; }

# not_ours <flat serve config> <host>: prints why the config is not exactly the one handler of this script (nothing
# when it is exactly that: port 443 with HTTPS, one web host <host>:443, one handler /remote-sign-in/ proxied to the
# local cloud's /remote-sign-in/, Funnel allowed for <host>:443 only, nothing else).
not_ours() {
  local cfg="$1" host="$2" x
  x="$(lines "$cfg" '"[0-9][0-9]*":{')"
  [ "$x" = '"443":{' ] || { echo "ports: ${x:-none}"; return 0; }
  case "$cfg" in *'"443":{"HTTPS":true}'*) ;; *) echo "port 443 is not plain HTTPS"; return 0 ;; esac
  x="$(lines "$cfg" '"[^"]*:[0-9][0-9]*":{"Handlers"')"
  [ "$x" = "\"$host:443\":{\"Handlers\"" ] || { echo "web hosts: ${x:-none}"; return 0; }
  x="$(lines "$cfg" '"/[^"]*":{')"
  [ "$x" = '"/remote-sign-in/":{' ] || { echo "paths: ${x:-none}"; return 0; }
  x="$(lines "$cfg" '"Proxy":"[^"]*"')"
  [ "$x" = '"Proxy":"https+insecure://127.0.0.1:8443/remote-sign-in/"' ] || { echo "targets: ${x:-none}"; return 0; }
  case "$cfg" in *"$OUR_HANDLER"*) ;; *) echo "the handler has more than a proxy"; return 0 ;; esac
  for x in '"Path":' '"Text":' '"Redirect":' '"TCPForward":' '"TerminateTLS":' '"Services":' '"ProxyProtocol":'; do
    case "$cfg" in *"$x"*) echo "it also has $x"; return 0 ;; esac
  done
  x="$(lines "$cfg" '"AllowFunnel":{[^}]*}')"
  [ "$x" = "\"AllowFunnel\":{\"$host:443\":true}" ] || { echo "funnel: ${x:-not allowed}"; return 0; }
  return 0
}

# has_our_handler <flat serve config>: the /remote-sign-in/ handler to the local cloud is there (other config may be).
has_our_handler() { case "$1" in *"$OUR_HANDLER"*) return 0 ;; *) return 1 ;; esac; }

# fetch <url> [curl options...]: sets CODE to the HTTP code (000 when nothing answered) and CURL_RC to curl's exit
# status (0 when an HTTP answer came; 6 or 7 when the name did not resolve or nothing listened; 28 a timeout, 35 or 60
# a TLS error, 52 or 56 an empty or broken answer). The body goes to $BODY.
CODE=000
CURL_RC=0
fetch() {
  local url="$1"
  shift
  : >"$BODY"
  CURL_RC=0
  CODE="$(curl -sS --proto '=https' --max-time 20 "$@" -o "$BODY" -w '%{http_code}' "$url" 2>/dev/null)" || CURL_RC=$?
  [ -n "$CODE" ] || CODE=000
}
local_page() { fetch "$LOCAL_URL" --cacert "$CA"; }
is_link_page() { grep -q "$LINK_MARK" "$BODY"; }

cloud_env_origin() {
  [ -f "$CLOUD_ENV" ] || return 0
  sed -n 's/^META_LISTER_REMOTE_SIGN_IN_ORIGIN=//p' "$CLOUD_ENV" | tail -n 1 | tr -d '\r'
}
state_value() { [ -f "$STATE" ] && sed -n "s/^$1=//p" "$STATE" | tail -n 1; }

# unit_active <timer|service>: the auto-off timer is armed, or its service is running (retrying an off).
unit_active() {
  case "$(systemctl --user is-active "$UNIT.$1" 2>/dev/null || true)" in
    active | activating | deactivating | reloading) return 0 ;;
    *) return 1 ;;
  esac
}

# stop_timer: stops the auto-off timer, and a running auto-off too, so it cannot turn off a later window. The timer's
# own off stops only the timer: the service it runs in ends by itself.
stop_timer() {
  command -v systemctl >/dev/null || return 0
  if [ -n "$FROM_TIMER" ]; then
    systemctl --user stop "$UNIT.timer" >/dev/null 2>&1 || true
  else
    systemctl --user stop "$UNIT.timer" "$UNIT.service" >/dev/null 2>&1 || true
  fi
  systemctl --user reset-failed "$UNIT.timer" "$UNIT.service" >/dev/null 2>&1 || true
}

# overdue <UTC time>: that time has passed (false when it cannot be read).
overdue() {
  local at
  at="$(date -u -d "$1" +%s 2>/dev/null)" || return 1
  [ "$(date -u +%s)" -ge "$at" ]
}

# ---------------------------------------------------------------------------------------------------------- status
do_status() {
  local raw cfg="" origin host off_by
  log "remote sign-in Funnel status (read-only; nothing is changed)"
  if ! command -v tailscale >/dev/null; then
    log "tailscale is not installed or not on PATH"
  elif ! raw="$(serve_json)"; then
    log "tailscale cannot be asked for the serve config (is tailscaled running?)"
  else
    log "tailscale funnel status:"
    tailscale funnel status </dev/null 2>&1 | sed 's/^/    /' || true
    log "tailscale serve status --json:"
    printf '%s\n' "$raw" | sed 's/^/    /'
    cfg="${raw//[[:space:]]/}"
  fi
  host="$(state_value host || true)"
  off_by="$(state_value off_by || true)"
  if [ -n "$cfg" ] && has_our_handler "$cfg"; then
    if [ -n "$host" ] && [ -z "$(not_ours "$cfg" "$host")" ]; then
      if [ -n "$off_by" ] && overdue "$off_by"; then
        log "REMOTE SIGN-IN FUNNEL: ON at https://$host/remote-sign-in/, but its auto-off time $off_by has PASSED and the auto-off did not turn it off. Run now: bash remote-sign-in.sh off"
      else
        log "REMOTE SIGN-IN FUNNEL: ON at https://$host/remote-sign-in/ (auto-off by ${off_by:-unknown})"
      fi
    else
      log "REMOTE SIGN-IN FUNNEL: ON, but the serve config is not exactly this script's (or its state file is missing): check it"
    fi
  elif [ -n "$cfg" ] && ! empty_cfg "$cfg"; then
    log "REMOTE SIGN-IN FUNNEL: OFF (a serve or funnel config not made by this script is present; this script leaves it alone)"
  else
    log "REMOTE SIGN-IN FUNNEL: OFF"
  fi
  if [ -f "$STATE" ]; then
    log "state file $STATE:"
    sed 's/^/    /' "$STATE"
  else
    log "no state file ($STATE)"
  fi
  if command -v systemctl >/dev/null && unit_active timer; then
    log "auto-off timer $UNIT.timer is armed"
  else
    log "auto-off timer $UNIT.timer is not armed"
  fi
  if command -v systemctl >/dev/null && unit_active service; then
    log "auto-off $UNIT.service is running: it tries off again every minute until the Funnel is off (bash remote-sign-in.sh off ends it)"
  fi
  origin="$(cloud_env_origin)"
  if [ -n "$origin" ]; then
    log "cloud.env: META_LISTER_REMOTE_SIGN_IN_ORIGIN=$origin (the cloud reads it when it is created: see PILOT_CLOUD.md)"
  else
    log "cloud.env: META_LISTER_REMOTE_SIGN_IN_ORIGIN is not set (the link page answers 404 without it)"
  fi
  if [ ! -f "$CA" ]; then
    log "the cloud's link page was not checked: $CA is missing"
  else
    local_page
    if [ "$CODE" = 200 ] && is_link_page; then
      log "the running cloud answers the link page at $LOCAL_URL"
    else
      log "the running cloud does not answer the link page at $LOCAL_URL (HTTP $CODE)"
    fi
  fi
}

# ------------------------------------------------------------------------------------------------------------- off
# take_down: runs the one off command for this script's path on 443. The config is checked by the caller.
take_down() { tailscale funnel --https=443 "--set-path=$MOUNT" off </dev/null >/dev/null 2>&1; }

do_off() {
  local raw cfg why
  HOST="$(state_value host || true)"
  if ! command -v tailscale >/dev/null; then
    [ ! -f "$STATE" ] || die "tailscale is not installed or not on PATH, but $STATE says the Funnel was turned on: check the node by hand"
    stop_timer
    log "REMOTE SIGN-IN FUNNEL: OFF (tailscale is not installed)"
    return 0
  fi
  raw="$(serve_json)" || die "cannot read the serve config (is tailscaled running?): the Funnel state is unknown, nothing was changed"
  cfg="${raw//[[:space:]]/}"
  if [ -z "$HOST" ]; then
    raw="$(tailscale status --json --peers=false 2>/dev/null </dev/null || true)"
    HOST="$(status_field "${raw//[[:space:]]/}" DNSName)"
  fi
  HOST="${HOST%.}"
  if has_our_handler "$cfg"; then
    why="$(not_ours "$cfg" "$HOST")"
    if [ -f "$STATE" ] || [ -z "$why" ]; then
      [ -z "$why" ] || warn "a serve or funnel config not made by this script is also present: it is left as it is"
      take_down || true
      raw="$(serve_json)" || die "cannot read the serve config after turning the Funnel off: check it with: tailscale funnel status"
      cfg="${raw//[[:space:]]/}"
      if has_our_handler "$cfg"; then
        die "the /remote-sign-in/ handler is STILL there. Turn it off by hand: tailscale funnel --https=443 --set-path=/remote-sign-in/ off"
      fi
      log "removed the Funnel handler /remote-sign-in/ on 443"
    else
      warn "a /remote-sign-in/ handler is present, but no state file says this script made it and the config has more ($why): it is not made by this script and is left as it is"
    fi
  elif ! empty_cfg "$cfg"; then
    warn "a serve or funnel config not made by this script is present: it is left as it is"
  fi
  stop_timer
  rm -f "$STATE"
  if [ -n "$FROM_TIMER" ]; then record remote-sign-in off-by-timer "host=${HOST:-unknown}"; fi
  log "REMOTE SIGN-IN FUNNEL: OFF${FROM_TIMER:+ (auto-off timer)}"
}

# -------------------------------------------------------------------------------------------------------------- on
PHASE=checks
FUNNEL_TRIED=""
OFF_BY=""
on_exit() {
  local rc=$? raw="" cfg="" off
  set +e
  # The timer's off failed: its loop tries again in a minute; the history log shows every try.
  if [ "$CMD" = off ] && [ -n "$FROM_TIMER" ] && [ "$rc" -ne 0 ]; then
    record remote-sign-in off-by-timer-failed "host=${HOST:-unknown}" "exit=$rc" 2>/dev/null
  fi
  if [ "$PHASE" = changing ] && [ "$rc" -ne 0 ]; then
    if [ -z "$FUNNEL_TRIED" ]; then
      # The funnel command never ran: the serve config is as the checks found it (empty).
      stop_timer
      rm -f "$STATE"
      printf '[meta-lister] FAILED before the Funnel was turned on: it is off; the timer and the state file are removed\n' >&2
      off=not-turned-on
    else
      take_down
      raw="$(serve_json)" && cfg="${raw//[[:space:]]/}"
      if [ -n "$cfg" ] && empty_cfg "$cfg"; then
        stop_timer
        rm -f "$STATE"
        printf '[meta-lister] FAILED: the Funnel is off again (nothing of this node is exposed through it); the timer and the state file are removed\n' >&2
        off=confirmed
      else
        printf '[meta-lister] FAILED and the Funnel could NOT be confirmed off. The auto-off timer stays armed (it turns the Funnel off by %s) and the state file stays. Run now: bash remote-sign-in.sh off (or: tailscale funnel --https=443 --set-path=/remote-sign-in/ off), then: tailscale funnel status\n' "${OFF_BY:-its auto-off time}" >&2
        [ -z "$raw" ] || printf '%s\n' "$raw" >&2
        off=NOT-CONFIRMED
      fi
    fi
    record remote-sign-in on-failed "host=${HOST:-unknown}" "off=$off" 2>/dev/null
    cleanup_tmp
    exit 1
  fi
  cleanup_tmp
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# fail <message>: after the change; the EXIT trap turns the Funnel off again.
fail() {
  printf '[meta-lister] ERROR: %s\n' "$*" >&2
  exit 1
}

do_on() {
  local v help flag st backend origin raw cfg linger domains why re
  [ ! -f "$STATE" ] || refuse "$STATE exists: the Funnel is already on (or an earlier run did not finish). Run: bash remote-sign-in.sh off"

  command -v tailscale >/dev/null || refuse "tailscale is not installed or not on PATH"
  v="$(tailscale version 2>/dev/null </dev/null || true)"
  v="${v%%$'\n'*}"
  if [[ "$v" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    local ma=$((10#${BASH_REMATCH[1]})) mi=$((10#${BASH_REMATCH[2]})) pa=$((10#${BASH_REMATCH[3]}))
    [ "$ma" -gt 1 ] || { [ "$ma" -eq 1 ] && { [ "$mi" -gt 38 ] || { [ "$mi" -eq 38 ] && [ "$pa" -ge 3 ]; }; }; } ||
      refuse "tailscale $v is too old: the Funnel needs at least 1.38.3"
  else
    refuse "cannot read the tailscale version ('${v:-nothing}'): the Funnel needs at least 1.38.3"
  fi
  help="$(tailscale funnel --help 2>&1 </dev/null || true)"
  for flag in --bg --https --set-path; do
    grep -Eq -- "^[[:space:]]*$flag([ ,=]|\$)" <<<"$help" ||
      refuse "tailscale funnel --help does not list $flag, which this script uses: check the tailscale version and this script"
  done

  st="$(tailscale status --json --peers=false 2>/dev/null </dev/null || true)"
  st="${st//[[:space:]]/}"
  backend="$(status_field "$st" BackendState)"
  [ "$backend" = Running ] || refuse "tailscale is not running on this node (state: ${backend:-unknown}): run tailscale up first"
  HOST="$(status_field "$st" DNSName)"
  HOST="${HOST%.}"
  [[ "$HOST" =~ ^[a-z0-9][a-z0-9.-]*[a-z0-9]$ ]] || refuse "cannot read this node's MagicDNS name from tailscale status"
  case "$st" in *'"MagicDNSEnabled":true'*) ;; *) refuse "MagicDNS is off for this tailnet: the owner turns it on in the Tailscale admin console (DNS page)" ;; esac
  domains=""
  re='"CertDomains":\[([^]]*)\]'
  if [[ $st =~ $re ]]; then domains="${BASH_REMATCH[1]}"; fi
  case "$domains" in
    *"\"$HOST\""*) ;;
    *) refuse "HTTPS certificates are off for $HOST: the owner turns on HTTPS in the Tailscale admin console (DNS page)" ;;
  esac
  case "$st" in
    *'"funnel"'* | *'tailscale.com/cap/funnel"'*) ;;
    *) refuse "this node does not have the funnel node attribute: the owner allows Funnel for this node in the tailnet policy file (nodeAttrs \"funnel\")" ;;
  esac

  origin="$(cloud_env_origin)"
  [ -n "$origin" ] || refuse "META_LISTER_REMOTE_SIGN_IN_ORIGIN is not set in $CLOUD_ENV: set it to https://$HOST and recreate the cloud (docs/ops/REMOTE_SIGN_IN.md)"
  [ "$origin" = "https://$HOST" ] ||
    refuse "META_LISTER_REMOTE_SIGN_IN_ORIGIN in $CLOUD_ENV is '$origin', not this node's origin https://$HOST"

  [ -f "$CA" ] || refuse "$CA is missing: is this the pilot machine after deploy.sh?"
  local_page
  [ "$CODE" = 200 ] && is_link_page ||
    refuse "the running cloud does not answer the link page at $LOCAL_URL (HTTP $CODE): is the cloud running with META_LISTER_REMOTE_SIGN_IN_ORIGIN set?"

  for flag in serve funnel; do
    raw="$(tailscale "$flag" status --json 2>/dev/null </dev/null)" ||
      refuse "cannot read the $flag config (is tailscaled running, and is this user the tailscale operator?)"
    if ! empty_cfg "${raw//[[:space:]]/}"; then
      printf '[meta-lister] the %s config on this node now:\n%s\n' "$flag" "$raw" >&2
      refuse "a serve or funnel config not made by this script is present on this node: it is not reset or changed. Remove it yourself if it is not needed, then run on again"
    fi
  done

  command -v systemd-run >/dev/null && command -v systemctl >/dev/null && command -v loginctl >/dev/null ||
    refuse "systemd-run, systemctl and loginctl are needed for the auto-off timer"
  linger="$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)"
  [ "$linger" = yes ] ||
    refuse "lingering is off for $(id -un), so the auto-off timer would stop with the session: run once: sudo loginctl enable-linger $(id -un)"
  systemctl --user show-environment >/dev/null 2>&1 || refuse "the systemd user manager does not answer (systemctl --user): log in again as $(id -un) and retry"
  ! unit_active timer || refuse "the timer $UNIT.timer is still armed from an earlier run: run bash remote-sign-in.sh off first"
  ! unit_active service ||
    refuse "the auto-off $UNIT.service is still running from an earlier window (it retries until the Funnel is off): run bash remote-sign-in.sh off first"

  # --- The change. From here any failure turns the Funnel off again (on_exit). ---
  PHASE=changing
  OFF_BY="$(date -u -d "+$MINUTES minutes" +%Y-%m-%dT%H:%M:%SZ)"
  printf 'created=%s\nhost=%s\nport=443\npath=%s\ntarget=%s\nminutes=%s\noff_by=%s\ntimer=%s.timer\n' \
    "$(now)" "$HOST" "$MOUNT" "$TARGET" "$MINUTES" "$OFF_BY" "$UNIT" >"$STATE.tmp"
  mv -f "$STATE.tmp" "$STATE"
  record remote-sign-in on "host=$HOST" "minutes=$MINUTES" "off_by=$OFF_BY"

  # The auto-off is armed and checked BEFORE the Funnel goes on, so even a killed script (kill -9, out of memory) leaves
  # a Funnel that turns itself off. The timer runs this script's off and, while that fails (tailscaled restarting, for
  # example), tries again every minute; if the script was removed meanwhile, it runs the one off command itself.
  systemctl --user reset-failed "$UNIT.timer" "$UNIT.service" >/dev/null 2>&1 || true
  # shellcheck disable=SC2016 # $1 is expanded by the timer's bash, not here.
  systemd-run --user "--unit=$UNIT" "--on-active=${MINUTES}min" "--description=meta-lister remote sign-in Funnel auto-off" \
    /bin/bash -c 'while [ -f "$1" ]; do /bin/bash "$1" off --timer && exit 0; sleep 60; done; exec tailscale funnel --https=443 --set-path=/remote-sign-in/ off' \
    remote-sign-in-off "$SELF" >/dev/null 2>&1 || fail "the auto-off timer could not be armed"
  unit_active timer || fail "the auto-off timer $UNIT.timer is not active after arming it"
  log "auto-off armed: $UNIT.timer turns the Funnel off by $OFF_BY ($MINUTES minutes)"

  log "turning the Funnel on for https://$HOST/remote-sign-in/ only"
  FUNNEL_TRIED=1
  timeout 90 tailscale funnel --bg --https=443 "--set-path=$MOUNT" "$TARGET" </dev/null >/dev/null 2>&1 ||
    fail "tailscale funnel did not turn on (is this user the tailscale operator? sudo tailscale set --operator=$(id -un))"
  raw="$(serve_json)" || fail "cannot read the serve config after turning the Funnel on"
  why="$(not_ours "${raw//[[:space:]]/}" "$HOST")"
  [ -z "$why" ] || fail "the serve config is not exactly /remote-sign-in/ on 443 to the local cloud ($why)"

  # Self-test through the public origin. From this node the name resolves inside the tailnet, so the request reaches
  # the same serve handlers as the Funnel; a phone on mobile data is the outside check (docs/ops/REMOTE_SIGN_IN.md).
  local origin_url="https://$HOST" try p problems=()
  for try in 1 2 3 4 5 6; do
    fetch "$origin_url/remote-sign-in/" --path-as-is
    if [ "$CODE" = 200 ] && is_link_page; then break; fi
    [ "$try" -eq 6 ] || sleep 5
  done
  if ! { [ "$CODE" = 200 ] && is_link_page; }; then
    if [ "$CODE" = 000 ]; then
      problems+=("/remote-sign-in/ gave no HTTP answer (curl exit $CURL_RC), not the link page")
    else
      problems+=("/remote-sign-in/ answered HTTP $CODE, not the link page")
    fi
  fi
  for p in "${STAFF_PATHS[@]}"; do
    fetch "$origin_url$p" --path-as-is
    case "$CODE:$CURL_RC" in
      404:*) ;;
      000:6 | 000:7) ;; # not served at all: the name does not resolve or nothing listens
      000:*) problems+=("$p gave no HTTP answer (curl exit $CURL_RC: a timeout, a TLS error or a reset): it must answer 404 or not be served at all") ;;
      *) problems+=("$p answered HTTP $CODE (it must answer 404 or not be served)") ;;
    esac
  done
  if [ ${#problems[@]} -gt 0 ]; then
    for p in "${problems[@]}"; do printf '[meta-lister] self-test: %s\n' "$p" >&2; done
    fail "the public self-test failed"
  fi
  PHASE=done
  record remote-sign-in self-test-passed "host=$HOST"
  log "self-test passed: $origin_url/remote-sign-in/ answers the link page; /, the dashboard, the admin API and /healthz do not"
  log "REMOTE SIGN-IN FUNNEL: ON at $origin_url/remote-sign-in/ until $OFF_BY (turn it off sooner: bash remote-sign-in.sh off)"
}

case "$CMD" in
  status) do_status ;;
  on) do_on ;;
  off) do_off ;;
esac
