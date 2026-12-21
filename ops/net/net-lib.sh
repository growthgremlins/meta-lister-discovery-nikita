#!/usr/bin/env bash
# Shared helpers for the ops/net scripts (task net-1, docs/ops/G10_OFFSITE.md). Source it, do not run it.
# What these scripts guard (owner decision D39): no exit node, no subnet routes, nothing sends the box's traffic
# through cloudhost, each box has its own revocable tailnet identity, and the Funnel on cloudhost carries only
# /remote-sign-in/. They read Tailscale through `tailscale status --json`, `tailscale debug prefs` and
# `tailscale serve status --json`, and never print an auth key.
set -euo pipefail
NET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$NET_DIR/../lib/common.sh"

# The cloud's tailnet-only HTTPS port on cloudhost. 9443 is Portainer's on the real cloudhost, so it is 9444. Funnel
# can only listen on 443, 8443 and 10000 (https://tailscale.com/kb/1223/funnel), so a Funnel can never be switched on
# for this port by mistake.
SERVE_PORT=9444
# The remote sign-in Funnel: port 10000, this one handler and nothing else. Never 443: on the real cloudhost 443
# carries another app (tailnet only), and Funnel is per host:port, so a Funnel on 443 would make that app public.
FUNNEL_PORT=10000
# Ports that may carry other tailnet-only handlers (never a Funnel): 443 on cloudhost.
OTHER_TAILNET_PORT=443
CLOUD_TARGET='https+insecure://127.0.0.1:8443'
CLOUD_HANDLER='"/":{"Proxy":"https+insecure://127.0.0.1:8443"}'
RSI_TARGET='https+insecure://127.0.0.1:8443/remote-sign-in/'
RSI_HANDLER='"/remote-sign-in/":{"Proxy":"https+insecure://127.0.0.1:8443/remote-sign-in/"}'
# The public dashboard (task acc-1, owner decision D45, docs/ops/PUBLIC_DASHBOARD.md): off unless the owner approves it.
# When on, the Funnel port carries exactly two handlers, /admin/ and /remote-sign-in/, both to the cloud's public
# listener (META_LISTER_PUBLIC_LISTEN, plain HTTP on loopback, default port 8480), as one public origin
# https://<cloudhost>:10000. The public listener answers 404 to everything but those paths. With the owner's further
# approval a third handler, /sold/ (the salespeople's Sold page, task sold-2, docs/ops/SOLD_PAGE.md), joins them on the
# same origin; never without the other two.
PUBLIC_LISTENER_PORT=8480
BOX_TAG='tag:dreidas-box'
# The pilot cloud's Docker container on cloudhost (task pub-2, docs/ops/PUBLIC_DASHBOARD.md). On its bridge network the
# public listener binds 0.0.0.0:<port> inside the container (META_LISTER_PUBLIC_LISTEN_CONTAINER=yes) and Docker must
# publish that port on host loopback only, with the same host port (-p 127.0.0.1:<port>:<port>).
CLOUD_CONTAINER=meta-lister-cloud

# container_publish_problem <port>: one line naming the problem when Docker is installed and the container
# $CLOUD_CONTAINER exists, unless every host mapping of its <port>/tcp is 127.0.0.1:<port> or [::1]:<port>. Prints
# nothing when the mappings are right, when Docker is not installed or when there is no such container. A Docker that
# cannot be read (daemon down, no permission) is a problem: it cannot prove the container is not there.
container_publish_problem() {
  local port="$1" err out line bad=""
  command -v docker >/dev/null 2>&1 || return 0
  if ! err="$(docker container inspect "$CLOUD_CONTAINER" 2>&1 >/dev/null)"; then
    [[ $err == *'No such container'* || $err == *'No such object'* ]] && return 0
    printf 'cannot read the Docker container %s (docker container inspect failed: is the Docker daemon running, and is this run as root?)' "$CLOUD_CONTAINER"
    return 0
  fi
  if ! out="$(docker port "$CLOUD_CONTAINER" "$port/tcp" 2>/dev/null)" || [ -z "$out" ]; then
    printf 'the Docker container %s does not publish %s/tcp at all; publish it on host loopback only (cloud-run.args: -p 127.0.0.1:%s:%s/tcp)' "$CLOUD_CONTAINER" "$port" "$port" "$port"
    return 0
  fi
  while IFS= read -r line; do
    line="${line%$'\r'}"
    [ -n "$line" ] || continue
    case "$line" in
      "127.0.0.1:$port" | "[::1]:$port") ;;
      *) bad="$bad${bad:+, }$line" ;;
    esac
  done <<<"$out"
  if [ -n "$bad" ]; then
    printf 'the Docker container %s publishes %s/tcp on %s: every mapping must be on host loopback with the same port, nothing on 0.0.0.0 or [::] (cloud-run.args: -p 127.0.0.1:%s:%s/tcp only)' "$CLOUD_CONTAINER" "$port" "$bad" "$port" "$port"
  fi
  return 0
}

# require_root_or_operator: root, or the user `tailscale debug prefs` reports as OperatorUser (it may run tailscale serve
# and funnel without sudo) when that user can also run `docker port` (only when the container $CLOUD_CONTAINER exists).
# Anyone else gets the same refusal as require_root.
require_root_or_operator() {
  [ "$(id -u)" -eq 0 ] && return 0
  local me op prefs err
  me="$(id -un 2>/dev/null || true)"
  prefs="$(tailscale debug prefs 2>/dev/null | flat || true)"
  op="$(json_str "$prefs" OperatorUser)"
  if [ -n "$me" ] && [ "$me" = "$op" ]; then
    command -v docker >/dev/null 2>&1 || return 0
    if ! err="$(docker container inspect "$CLOUD_CONTAINER" 2>&1 >/dev/null)"; then
      [[ $err == *'No such container'* || $err == *'No such object'* ]] && return 0
    elif docker port "$CLOUD_CONTAINER" >/dev/null 2>&1; then
      return 0
    fi
    die "the Tailscale operator user $me cannot run docker port $CLOUD_CONTAINER (add it to the docker group), or run this with sudo: sudo bash $0"
  fi
  die "run this with sudo, for example: sudo bash $0"
}

# refuse <message>: nothing was changed; exit 2.
refuse() {
  printf '[meta-lister] REFUSED: %s\n' "$*" >&2
  exit 2
}

# flat: standard input without any whitespace. The JSON these scripts read holds no value with a space in it that
# matters here (names, ports, URLs, booleans), so a flat copy can be matched with plain bash patterns.
flat() {
  local s
  s="$(cat)"
  printf '%s' "${s//[[:space:]]/}"
}

# re_escape <text>: <text> as an extended regular expression that matches only itself.
re_escape() { printf '%s' "$1" | sed 's/[][\.*^$+?(){}|/]/\\&/g'; }

# json_str <flat json> <key>: the first string value of "key", or nothing.
json_str() {
  local re="\"$(re_escape "$2")\":\"([^\"]*)\""
  if [[ $1 =~ $re ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
}

# json_has <flat json> <literal>: true when the literal text appears.
json_has() { [[ $1 == *"$2"* ]]; }

# --- Arguments that must never reach tailscale -------------------------------------------------------------------
# refuse_routing_args <arg>...: every flag that would make this device use or offer an exit node, advertise a subnet
# or accept one, and an auth key on the command line (it would sit in the process list and the shell history).
refuse_routing_args() {
  local a
  for a in "$@"; do
    case "$a" in
      --exit-node | --exit-node=* | --exit-node-allow-lan-access* | --auto-exit-node* | --advertise-exit-node*)
        refuse "${a%%=*}: no exit node, ever (owner decision D39). The box sends its own traffic out of its own network." ;;
      --advertise-routes* | --accept-routes* | --snat-subnet-routes*)
        refuse "${a%%=*}: no subnet routes, ever (owner decision D39). The box reaches only the cloud's tailnet name." ;;
      --auth-key | --auth-key=* | --authkey | --authkey=* | tskey-*)
        refuse "an auth key on the command line would sit in the process list and the shell history. Give it with --auth-key-file FILE or on standard input (--auth-key-stdin)." ;;
    esac
  done
}

# --- Reading the device ----------------------------------------------------------------------------------------
# ts_self: `tailscale status --json --peers=false`, flat. Only this device's own entry, so a peer that offers an exit
# node (the owner's laptop, say) never counts against this one.
ts_self() {
  local out
  out="$(tailscale status --json --peers=false 2>/dev/null)" || die "cannot read tailscale status: is tailscaled running? (sudo systemctl status tailscaled)"
  printf '%s' "$out" | flat
}

# ts_prefs: `tailscale debug prefs`, flat (the device's own settings: ipn.Prefs).
ts_prefs() {
  local out
  out="$(tailscale debug prefs 2>/dev/null)" || die "cannot read the tailscale settings (tailscale debug prefs)"
  printf '%s' "$out" | flat
}

# routing_problems <flat status> <flat prefs>: one line per exit-node or route setting found; nothing when clean.
# status: ExitNodeStatus is present only while an exit node is in use; Self.ExitNodeOption is true while this device
# offers itself as one; PrimaryRoutes lists the subnets it serves. prefs: ExitNodeID / ExitNodeIP / AutoExitNode (use
# one), AdvertiseRoutes (offer routes; an exit node is 0.0.0.0/0 and ::/0 here), RouteAll (accept routes).
routing_problems() {
  local st="$1" pr="$2" v re_pr='"PrimaryRoutes":\["' re_ar='"AdvertiseRoutes":\["'
  json_has "$st" '"ExitNodeStatus":{' && echo 'an exit node is in use (status: ExitNodeStatus)'
  json_has "$st" '"ExitNodeOption":true' && echo 'this device offers itself as an exit node (status: ExitNodeOption)'
  [[ $st =~ $re_pr ]] && echo 'this device serves subnet routes (status: PrimaryRoutes)'
  v="$(json_str "$pr" ExitNodeID)"
  [ -z "$v" ] || echo 'an exit node is set (prefs: ExitNodeID)'
  v="$(json_str "$pr" ExitNodeIP)"
  [ -z "$v" ] || echo 'an exit node is set (prefs: ExitNodeIP)'
  v="$(json_str "$pr" AutoExitNode)"
  [ -z "$v" ] || echo 'an automatic exit node is set (prefs: AutoExitNode)'
  [[ $pr =~ $re_ar ]] && echo 'routes or an exit node are advertised (prefs: AdvertiseRoutes)'
  json_has "$pr" '"RouteAll":true' && echo "other devices' subnet routes are accepted (prefs: RouteAll)"
  return 0
}

# self_dns <flat status>: this device's MagicDNS name without the final dot.
self_dns() {
  local re='"Self":\{([^{}]|\{[^{}]*\})*"DNSName":"([^"]*)"'
  if [[ $1 =~ $re ]]; then
    local n="${BASH_REMATCH[2]}"
    printf '%s' "${n%.}"
  fi
}

# redact: standard input with anything shaped like a Tailscale key replaced.
redact() { sed -E 's/tskey-[A-Za-z0-9_-]+/tskey-REDACTED/g'; }

# --- Serve config ----------------------------------------------------------------------------------------------
# In `tailscale serve status --json` (ipn.ServeConfig) a port's web handlers sit under Web["<name>:<port>"].Handlers,
# its listener under TCP["<port>"], and Funnel is switched on per name:port in AllowFunnel. Funnel decides per
# name:port, never per path: every handler of a Funnel name:port is public (the per-port answer in G10_OFFSITE.md).

# serve_flat <serve|funnel>: the config as `tailscale <serve|funnel> status --json` prints it, flat ({} when empty).
serve_flat() {
  local out
  out="$(tailscale "$1" status --json 2>/dev/null)" || return 1
  out="$(printf '%s' "$out" | flat)"
  case "$out" in '' | null) out='{}' ;; esac
  printf '%s' "$out"
}

# web_handlers <flat config> <name:port>: the inside of Web["name:port"].Handlers, or nothing when absent.
web_handlers() {
  local re="\"$(re_escape "$2")\":\\{\"Handlers\":\\{(([^{}]|\\{[^{}]*\\})*)\\}\\}"
  if [[ $1 =~ $re ]]; then printf '%s' "${BASH_REMATCH[1]}"; fi
}

# web_keys <flat config>: every name:port under Web, one per line.
web_keys() {
  local rest="$1" re='"([^"{}]+:[0-9]+)":\{"Handlers":'
  while [[ $rest =~ $re ]]; do
    printf '%s\n' "${BASH_REMATCH[1]}"
    rest="${rest#*"${BASH_REMATCH[0]}"}"
  done
}

# tcp_entry <flat config> <port>: the inside of TCP["port"], or nothing when absent.
tcp_entry() {
  local re="\"TCP\":\\{([^{}]|\\{[^{}]*\\})*\"$2\":\\{([^{}]*)\\}"
  if [[ $1 =~ $re ]]; then printf '%s' "${BASH_REMATCH[2]}"; fi
}

# tcp_ports <flat config>: every port under TCP, one per line.
tcp_ports() {
  local re='"TCP":\{(([^{}]|\{[^{}]*\})*)\}' inner
  [[ $1 =~ $re ]] || return 0
  inner="${BASH_REMATCH[1]}"
  re='"([0-9]+)":\{'
  while [[ $inner =~ $re ]]; do
    printf '%s\n' "${BASH_REMATCH[1]}"
    inner="${inner#*"${BASH_REMATCH[0]}"}"
  done
}

# funnel_keys <flat config>: every name:port with Funnel switched on, one per line.
funnel_keys() {
  local re='"AllowFunnel":\{([^{}]*)\}' inner
  [[ $1 =~ $re ]] || return 0
  inner="${BASH_REMATCH[1]}"
  re='"([^"]+)":true'
  while [[ $inner =~ $re ]]; do
    printf '%s\n' "${BASH_REMATCH[1]}"
    inner="${inner#*"${BASH_REMATCH[0]}"}"
  done
}

# funnel_on <flat config> <name:port>: true when Funnel is on for that name:port.
funnel_on() {
  local re="\"AllowFunnel\":\{[^{}]*\"$(re_escape "$2")\":true"
  [[ $1 =~ $re ]]
}

# rsi_state <flat config> <name>: a one-line picture of the remote sign-in Funnel (its handlers and whether Funnel is
# on), so a script can prove it left that port exactly as it found it.
rsi_state() {
  local hp="$2:$FUNNEL_PORT" f=off
  funnel_on "$1" "$hp" && f=on
  printf 'handlers=[%s] tcp=[%s] funnel=%s' "$(web_handlers "$1" "$hp")" "$(tcp_entry "$1" "$FUNNEL_PORT")" "$f"
}

# public_handlers <port> [sold]: the Funnel port's handlers while the public dashboard is on, as one origin; with
# "sold", the Sold page's /sold/ as the third handler.
public_handlers() {
  printf '"/admin/":{"Proxy":"http://127.0.0.1:%s/admin/"},"/remote-sign-in/":{"Proxy":"http://127.0.0.1:%s/remote-sign-in/"}' "$1" "$1"
  if [ "${2:-}" = sold ]; then printf ',"/sold/":{"Proxy":"http://127.0.0.1:%s/sold/"}' "$1"; fi
}

# handler_lines <handlers>: each "mount":{...} entry of <handlers> on its own line, sorted, so two handler maps compare
# the same in any order (Tailscale prints the map sorted, a stub in insertion order). Anything left that is not such an
# entry is printed too, marked with a leading ?, so it can never compare equal to a clean shape.
handler_lines() {
  local rest="$1" re='^,?("[^"{}]*":\{[^{}]*\})'
  {
    while [[ $rest =~ $re ]]; do
      printf '%s\n' "${BASH_REMATCH[1]}"
      rest="${rest#"${BASH_REMATCH[0]}"}"
    done
    [ -z "$rest" ] || printf '?%s\n' "$rest"
  } | LC_ALL=C sort
}

# public_port_of <handlers>: the public listener's port when <handlers> (the inside of Web[...].Handlers) is exactly
# the public dashboard shape, with or without the Sold page, in any order; else nothing.
public_port_of() {
  local re='"/admin/":\{"Proxy":"http://127\.0\.0\.1:([0-9]{1,5})/admin/"\}' p got
  [[ $1 =~ $re ]] || return 0
  p="${BASH_REMATCH[1]}"
  got="$(handler_lines "$1")"
  if [ "$got" = "$(handler_lines "$(public_handlers "$p")")" ] || [ "$got" = "$(handler_lines "$(public_handlers "$p" sold)")" ]; then
    printf '%s' "$p"
  fi
}

# public_has_sold <handlers>: true when <handlers> is the public dashboard shape with the Sold page's /sold/.
public_has_sold() {
  local p
  p="$(public_port_of "$1")"
  [ -n "$p" ] && [ "$(handler_lines "$1")" = "$(handler_lines "$(public_handlers "$p" sold)")" ]
}

# port_state <flat config> <name> <port>: a one-line picture of one port (handlers, listener, Funnel), so a script can
# prove it left that port exactly as it found it.
port_state() {
  local f=off
  funnel_on "$1" "$2:$3" && f=on
  printf '%s: handlers=[%s] tcp=[%s] funnel=%s' "$3" "$(web_handlers "$1" "$2:$3")" "$(tcp_entry "$1" "$3")" "$f"
}

# has_box_tag <flat status>: true when this device carries tag:dreidas-box.
has_box_tag() {
  local re='"Tags":\[[^]]*"'"$BOX_TAG"'"'
  [[ $1 =~ $re ]]
}

# --- Enrollment (enroll-vm.sh, enroll-host.sh) -----------------------------------------------------------------
# enroll_main <vm|host> <arg>...: joins this device to the tailnet as tag:dreidas-box under its own name.
# The auth key comes from a file or standard input into a shell variable and reaches tailscale on its standard input
# (`--auth-key=file:/dev/stdin`: tailscale reads a "file:" value with os.ReadFile, cmd/tailscale/cli/up.go), so it is
# never in any process's arguments, never printed and never written anywhere. `--reset` puts every setting this
# script does not name back to its default, so an old exit-node or route setting cannot survive.
enroll_main() {
  local role="$1" key_file="" key_stdin="" name="" key="" st pr problems state dns tags
  shift
  refuse_routing_args "$@"
  while [ $# -gt 0 ]; do
    case "$1" in
      --auth-key-file) key_file="$(need_value "$1" "${2:-}")"; shift 2 ;;
      --auth-key-file=*) key_file="$(need_value --auth-key-file "${1#*=}")"; shift ;;
      --auth-key-stdin) key_stdin=1; shift ;;
      --hostname) name="$(need_value "$1" "${2:-}")"; shift 2 ;;
      --hostname=*) name="$(need_value --hostname "${1#*=}")"; shift ;;
      *) die "unknown option: $1 (see --help)" ;;
    esac
  done
  [ -n "$name" ] || die "give the device name: --hostname dreidas-<box>-$role"
  [[ $name =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "the name may hold only a-z, 0-9 and -, up to 63 characters: $name"
  [[ $name == *-"$role" ]] || die "the $role's name must end in -$role (so the admin console shows which identity to revoke): $name"
  require_root
  command -v tailscale >/dev/null 2>&1 || die "tailscale is not installed: see docs/ops/G10_OFFSITE.md, 'Install Tailscale'"

  # tailscaled starts at every boot, before anything that needs the tailnet.
  systemctl enable --now tailscaled.service >/dev/null || die "could not enable and start tailscaled"
  [ "$(systemctl is-enabled tailscaled.service 2>/dev/null || true)" = enabled ] || die "tailscaled is not enabled at boot"

  st="$(ts_self)"
  state="$(json_str "$st" BackendState)"
  if [ "$state" = Running ]; then
    pr="$(ts_prefs)"
    problems="$(routing_problems "$st" "$pr")"
    [ -z "$problems" ] || refuse "this device already uses or offers routes: ${problems//$'\n'/; }. Nothing was changed. Clear it by hand (docs/ops/G10_OFFSITE.md, 'Recovery') and run this again."
    dns="$(self_dns "$st")"
    has_box_tag "$st" && tags=yes || tags=no
    if [ "${dns%%.*}" = "$name" ] && [ "$tags" = yes ]; then
      log "already enrolled as $dns with $BOX_TAG; nothing to do"
      tailscale status 2>&1 | redact || true
      return 0
    fi
    refuse "this device is already on a tailnet as ${dns:-an unknown name} (tag $BOX_TAG: $tags). Nothing was changed. To enroll it again, remove it in the admin console (Machines), run 'sudo tailscale logout', then run this again."
  fi

  # The key: from the file or standard input, into this shell only.
  if [ -n "$key_file" ]; then
    [ -z "$key_stdin" ] || die "give the key once: --auth-key-file or --auth-key-stdin, not both"
    [ -f "$key_file" ] && [ -r "$key_file" ] || die "cannot read the auth key file: $key_file"
    IFS= read -r key <"$key_file" || [ -n "$key" ] || die "the auth key file is empty: $key_file"
  elif [ -n "$key_stdin" ]; then
    if [ -t 0 ]; then
      printf 'Paste the auth key (it is not shown): ' >&2
      IFS= read -rs key || true
      printf '\n' >&2
    else
      IFS= read -r key || true
    fi
  else
    die "give the auth key with --auth-key-file FILE or --auth-key-stdin (see --help)"
  fi
  key="${key%$'\r'}"
  [[ $key =~ ^tskey-[A-Za-z0-9_-]+$ ]] || { key=""; die "that is not a Tailscale auth key (it starts with tskey-). The key was not printed."; }

  log "joining the tailnet as $name with $BOX_TAG (the key goes to tailscale on its standard input)"
  if ! printf '%s\n' "$key" | tailscale up --reset --auth-key=file:/dev/stdin --hostname="$name" --advertise-tags="$BOX_TAG" 2>&1 | redact; then
    key=""
    die "tailscale up failed (output above, keys redacted). A one-off key may now be used up: make a new one."
  fi
  key=""

  st="$(ts_self)"
  pr="$(ts_prefs)"
  state="$(json_str "$st" BackendState)"
  [ "$state" = Running ] || die "tailscale is $state, not Running, after joining: check 'sudo tailscale status'"
  problems="$(routing_problems "$st" "$pr")"
  if [ -n "$problems" ]; then
    tailscale down >/dev/null 2>&1 || true
    die "after joining, this device uses or offers routes: ${problems//$'\n'/; }. Tailscale was stopped (tailscale down). See docs/ops/G10_OFFSITE.md, 'Recovery'."
  fi
  has_box_tag "$st" || warn "the device does not carry $BOX_TAG: was the auth key made with that tag?"
  json_has "$st" '"MagicDNSEnabled":true' || warn "MagicDNS is off in this tailnet: the worker cannot find the cloud by name (G10_OFFSITE.md, 'DNS')"
  dns="$(self_dns "$st")"
  log "enrolled as ${dns:-$name}; tailscaled starts at boot. tailscale status:"
  tailscale status 2>&1 | redact || true
}
