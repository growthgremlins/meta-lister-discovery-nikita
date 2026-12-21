#!/usr/bin/env bash
# Shared helpers for upgrade-cloud.sh and rollback-cloud.sh (Option 1b pilot cloud, docs/ops/PILOT_CLOUD.md,
# "Upgrading the cloud on cloudhost"). Source it, do not run it. Both scripts change only the meta-lister-cloud
# container: they look at meta-lister-testmarket (docker inspect) but never stop, remove, restart or recreate it.
# Nothing here prints a secret: secrets.env is read only to log in to the admin API, and the password and the session
# token reach curl on its standard input, never in its arguments.
set -euo pipefail
LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$LIB_DIR/../lib/common.sh"

P="$HOME/meta-lister-pilot"
CLOUD=meta-lister-cloud
TESTMARKET=meta-lister-testmarket
RUN_ARGS="$P/cloud-run.args"
CLOUD_ENV="$P/cloud.env"
HISTORY="$P/upgrade-history.log"
# shellcheck source=backup-drive.sh
source "$LIB_DIR/backup-drive.sh"

# refuse <message>: nothing was changed; exit 2.
refuse() {
  printf '[meta-lister] REFUSED: %s\n' "$*" >&2
  exit 2
}
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
stamp() { date -u +%Y%m%d-%H%M%S; }

# record <kind> <id> <field=value ...>: one line in upgrade-history.log (no spaces inside a field).
record() { printf '%s %s\n' "$(now)" "$*" >>"$HISTORY"; }

# The image: exactly the tested commit, on Node 22.17.1 as in CI. The same Dockerfile as deploy.sh writes.
write_dockerfile() {
  cat >"$P/Dockerfile" <<'EOF'
FROM node:22.17.1-bookworm-slim
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund && npm run build
EOF
}

# cloud-run.args: how meta-lister-cloud is started, written by deploy.sh (or derived once from docker inspect).
# Lines: "arg <one docker run argument>", "image <tag or id>", "cmd <one word of the command>"; # starts a comment.
# "-d --name meta-lister-cloud" are added by run_cloud and never stored there.
RUN_ARGV=()
RUN_IMAGE=""
RUN_CMD=()
load_run_args() {
  local line n=0 a data=""
  RUN_ARGV=()
  RUN_IMAGE=""
  RUN_CMD=()
  [ -f "$RUN_ARGS" ] || refuse "$RUN_ARGS is missing"
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$line" in
      '' | '#'*) ;;
      'arg '*) RUN_ARGV+=("${line#arg }") ;;
      'image '*) RUN_IMAGE="${line#image }" ;;
      'cmd '*) RUN_CMD+=("${line#cmd }") ;;
      *) refuse "$RUN_ARGS line $n is not understood (only arg, image and cmd lines): fix the file first" ;;
    esac
  done <"$RUN_ARGS"
  [ "${#RUN_ARGV[@]}" -gt 0 ] && [ "${#RUN_CMD[@]}" -gt 0 ] || refuse "$RUN_ARGS has no arg or no cmd lines"
  for a in "${RUN_ARGV[@]}"; do
    case "$a" in
      -d | --detach | --rm | --name | --name=* | BOOTSTRAP_ADMIN*) refuse "$RUN_ARGS must not hold '${a%%=*}'" ;;
      "$P/data:/data" | "$P/data:/data:"*) data=1 ;;
    esac
  done
  [ -n "$data" ] || refuse "$RUN_ARGS does not mount $P/data at /data"
}

# write_run_args <why>: replaces cloud-run.args in one step (mode 600: it can name settings).
write_run_args() {
  local tmp="$RUN_ARGS.new" a
  {
    echo "# meta-lister-cloud run arguments ($1, $(now)). upgrade-cloud.sh and rollback-cloud.sh start the cloud with exactly these."
    for a in "${RUN_ARGV[@]}"; do printf 'arg %s\n' "$a"; done
    printf 'image %s\n' "$RUN_IMAGE"
    for a in "${RUN_CMD[@]}"; do printf 'cmd %s\n' "$a"; done
  } >"$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$RUN_ARGS"
}

# ensure_env_file: the operator settings file cloud.env (empty is fine) is passed with --env-file.
ensure_env_file() {
  local a found=""
  for a in "${RUN_ARGV[@]}"; do if [ "$a" = --env-file ]; then found=1; fi; done
  if [ ! -f "$CLOUD_ENV" ]; then
    (umask 077 && : >"$CLOUD_ENV")
    log "created an empty $CLOUD_ENV (operator settings for the cloud, one NAME=value per line)"
  fi
  if [ -z "$found" ]; then
    RUN_ARGV+=(--env-file "$CLOUD_ENV")
    write_run_args "added --env-file"
  fi
}

# ensure_log_and_status_args (#453): added once to cloud-run.args, which upgrade-cloud.sh records before anything changes.
# - The cloud's log goes to the host's systemd journal (docker's journald log driver, tagged meta-lister-cloud), so it
#   outlives the docker rm of every upgrade; docker logs still reads the running container. How long and how much the
#   journal keeps: docs/ops/PILOT_CLOUD.md, "Cloud logs". A --log-driver or --log-opt already there is the operator's
#   choice and is kept; a docker that does not list journald keeps its driver (warned).
#   A listed driver is tried first (#472): node --version from the running image, in a throwaway container with no
#   network and no mount. It is recorded only when that exits 0, because rollback-cloud.sh and apply-cloud-settings.sh
#   start the cloud with these same arguments: a driver that cannot start a container would break the rollback too.
# - status/ (status/backup.json, written by backup.sh) is mounted read-only at /status, named by CLOUD_BACKUP_STATUS_FILE,
#   for the cloud's readiness report. The folder is made first, so docker never makes it as root.
ensure_log_and_status_args() {
  local a own_log="" mount="" setting="" drivers probe
  local -a added=()
  for a in "${RUN_ARGV[@]}"; do
    case "$a" in
      --log-driver | --log-driver=* | --log-opt | --log-opt=*) own_log=1 ;;
      *:/status | *:/status:*) mount=1 ;;
      CLOUD_BACKUP_STATUS_FILE=*) setting=1 ;;
    esac
  done
  if [ -z "$own_log" ]; then
    drivers="$(docker info --format '{{json .Plugins.Log}}' 2>/dev/null || true)"
    case "$drivers" in
      *'"journald"'*)
        if probe="$(docker run --rm --network none --log-driver=journald "--log-opt=tag=$CLOUD-probe" --entrypoint node "$RUN_IMAGE" --version 2>&1)"; then
          RUN_ARGV+=(--log-driver=journald "--log-opt=tag=$CLOUD")
          added+=("the cloud log to the systemd journal")
          [ -d /var/log/journal ] || warn "this host keeps its journal in memory only (no /var/log/journal): the cloud log now outlives an upgrade, but not a reboot (docs/ops/PILOT_CLOUD.md, \"Cloud logs\")"
        else
          warn "a test container with the journald log driver did not start ($(printf '%s\n' "$probe" | head -n 1)): the cloud keeps docker's default log, which docker rm deletes at the next upgrade, so a rollback still starts with the same arguments"
        fi
        ;;
      *) warn "docker does not list the journald log driver: the cloud keeps docker's default log, which docker rm deletes at the next upgrade" ;;
    esac
  fi
  if [ -z "$mount" ]; then
    mkdir -p "$P/status"
    RUN_ARGV+=(-v "$P/status:/status:ro")
    added+=("status/ read-only at /status")
  fi
  if [ -z "$setting" ]; then
    RUN_ARGV+=(-e CLOUD_BACKUP_STATUS_FILE=/status/backup.json)
    added+=("CLOUD_BACKUP_STATUS_FILE")
  fi
  if [ "${#added[@]}" -gt 0 ]; then
    write_run_args "added $(IFS=,; printf '%s' "${added[*]}" | sed 's/,/, /g') (#453)"
    log "added to cloud-run.args: $(IFS=,; printf '%s' "${added[*]}" | sed 's/,/, /g')"
  fi
  case " ${RUN_ARGV[*]} " in
    *' --log-driver=journald '*) log "cloud log: the systemd journal; every container's lines: journalctl -t $CLOUD --since -30d -o cat" ;;
  esac
}

# show_args: the run arguments with values shown only for CLOUD_* and NODE_* settings.
show_args() {
  local out="" a prev=""
  for a in "${RUN_ARGV[@]}"; do
    if [ "$prev" = -e ]; then
      case "$a" in CLOUD_* | NODE_*) ;; *=*) a="${a%%=*}=(value not shown)" ;; esac
    fi
    out="$out $a"
    prev="$a"
  done
  printf '%s' "${out# }"
}

run_cloud() { docker run -d --name "$CLOUD" "${RUN_ARGV[@]}" "$1" "${RUN_CMD[@]}" >/dev/null; }

# The "cloud listening" line since <since>; grep reads the whole log (no early exit under pipefail).
listening_line() { docker logs --since "$1" "$CLOUD" 2>&1 | grep '"msg":"cloud listening"' | tail -n 1 || true; }
# wait_listening <since> [tries]: up to <tries> seconds; gives up early once the container has stopped.
wait_listening() {
  local since="$1" tries="${2:-180}" _
  for _ in $(seq 1 "$tries"); do
    if [ -n "$(listening_line "$since")" ]; then return 0; fi
    [ "$(docker inspect -f '{{.State.Running}}' "$CLOUD" 2>/dev/null || true)" = true ] || return 1
    sleep 1
  done
  return 1
}
healthz() { curl -fsS --max-time 10 --cacert "$P/data/tls/ca.crt" "https://$LAN_IP:8443/healthz"; }
wait_healthz() {
  local _
  for _ in $(seq 1 10); do
    if healthz >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}
running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
testmarket_state() { docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$TESTMARKET" 2>/dev/null || true; }

# Backups paused: the backup.sh line is taken out of the crontab and the old crontab is put back on every exit.
PAUSED=""
pause_backups() {
  local saved
  saved="$P/crontab.before-$1-$(stamp)"
  if ! crontab -l >"$saved" 2>/dev/null; then
    rm -f "$saved"
    return 0
  fi
  if grep '^[^#]*meta-lister-pilot/backup\.sh' "$saved" >/dev/null; then
    { grep -v 'meta-lister-pilot/backup\.sh' "$saved" || true; } | crontab -
    PAUSED="$saved"
    log "backups paused (crontab); they are put back when this script ends"
  else
    rm -f "$saved"
  fi
}
resume_backups() {
  [ -n "$PAUSED" ] || return 0
  if crontab "$PAUSED"; then
    rm -f "$PAUSED"
    log "backups resumed (crontab put back)"
  else
    printf '[meta-lister] ERROR: could not put the crontab back: crontab %s\n' "$PAUSED" >&2
  fi
  PAUSED=""
}

# write_manifest <dir> <file>: sha256 of every file under <dir> (paths ./..., sorted; SHA256SUMS itself not listed).
write_manifest() {
  (cd "$1" && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) >"$2"
}
# verify_manifest <dir>: <dir>/SHA256SUMS lists every file and every file matches.
verify_manifest() {
  local dir="$1" listed files
  [ -s "$dir/SHA256SUMS" ] || return 1
  (cd "$dir" && sha256sum -c --strict SHA256SUMS >/dev/null 2>&1) || return 1
  listed="$(wc -l <"$dir/SHA256SUMS")"
  files="$(cd "$dir" && find . -type f ! -path ./SHA256SUMS | wc -l)"
  [ "$((listed))" -eq "$((files))" ]
}
count_files() { (cd "$1" && find . -type f ! -path ./SHA256SUMS | wc -l | tr -d ' '); }
count_bytes() { find "$1" -type f -printf '%s\n' | awk '{ s += $1 } END { print s + 0 }'; }

# require_backup_disk <need KB>: with a backup disk configured ($P/backup-drive, backup-drive.sh), refuse (exit 2,
# nothing changed) unless it is mounted, backups/ is the link to it, and it has <need KB> free. Without one, nothing.
require_backup_disk() {
  local why free
  if why="$(backup_drive_problem)"; then refuse "$why: a backup cannot be written, so nothing was stopped or changed"; fi
  backup_drive_configured || return 0
  free="$(backup_drive_free_kb)"
  [ "$free" -ge "$1" ] || refuse "not enough free space on the backup disk: $((free / 1024)) MB free, the backup needs $(($1 / 1024)) MB"
}

# derive_run_args: for a cloud started without cloud-run.args. Reads docker inspect of the running cloud and refuses
# unless every setting can be carried over (bind mounts only, nothing privileged, the same entrypoint and folder).
DERIVE_TEMPLATE='image {{.Config.Image}}
imageid {{.Image}}
restart {{.HostConfig.RestartPolicy.Name}}
init {{json .HostConfig.Init}}
user {{.Config.User}}
network {{.HostConfig.NetworkMode}}
{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}port {{.HostIp}}|{{.HostPort}}|{{$p}}
{{end}}{{end}}{{range .HostConfig.Binds}}bind {{.}}
{{end}}{{range .Mounts}}mount {{.Type}} {{.Destination}}
{{end}}{{range .Config.Env}}env {{.}}
{{end}}{{range .Config.Cmd}}cmd {{.}}
{{end}}entrypoint {{json .Config.Entrypoint}}
workdir {{.Config.WorkingDir}}
check privileged={{json .HostConfig.Privileged}}
check capadd={{json .HostConfig.CapAdd}}
check devices={{json .HostConfig.Devices}}
check extrahosts={{json .HostConfig.ExtraHosts}}
check volumesfrom={{json .HostConfig.VolumesFrom}}
check links={{json .HostConfig.Links}}
check dns={{json .HostConfig.Dns}}
'
derive_run_args() {
  local out line key val image="" imageid="" restart="" init="" user="" network="" entry="" workdir="" defaults=""
  local img_entry="" img_workdir="" e name skip a ip hp cp data="" problems=""
  local -a ports=() binds=() mounts=() envs=() cmd=() img_env=() own=()
  problem() { problems="${problems:+$problems; }$*"; }
  out="$(docker inspect -f "$DERIVE_TEMPLATE" "$CLOUD")" || refuse "cannot derive the run arguments: docker inspect $CLOUD failed"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    key="${line%% *}"
    val="${line#* }"
    [ "$val" != "$line" ] || val=""
    case "$key" in
      image) image="$val" ;;
      imageid) imageid="$val" ;;
      restart) restart="$val" ;;
      init) init="$val" ;;
      user) user="$val" ;;
      network) network="$val" ;;
      port) ports+=("$val") ;;
      bind) binds+=("$val") ;;
      mount) mounts+=("$val") ;;
      env) envs+=("$val") ;;
      cmd) cmd+=("$val") ;;
      entrypoint) entry="$val" ;;
      workdir) workdir="$val" ;;
      check)
        case "${val#*=}" in null | '[]' | '{}' | false | '') ;; *) problem "${val%%=*} is set" ;; esac
        ;;
      *) problem "unexpected docker inspect line '$key'" ;;
    esac
  done <<<"$out"

  if defaults="$(docker image inspect -f '{{json .Config.Entrypoint}}{{println}}{{.Config.WorkingDir}}{{println}}{{range .Config.Env}}{{println .}}{{end}}' "$imageid" 2>/dev/null)"; then
    img_entry="$(printf '%s\n' "$defaults" | sed -n 1p)"
    img_workdir="$(printf '%s\n' "$defaults" | sed -n 2p)"
    while IFS= read -r line; do [ -z "$line" ] || img_env+=("$line"); done < <(printf '%s\n' "$defaults" | sed -n '3,$p')
  else
    problem "cannot inspect its image $imageid"
  fi
  if [ -f "$CLOUD_ENV" ]; then
    while IFS= read -r line; do
      case "$line" in '' | '#'*) ;; *=*) own+=("${line%%=*}") ;; esac
    done <"$CLOUD_ENV"
  fi

  for a in "${mounts[@]}"; do
    case "$a" in "bind "*) ;; *) problem "a ${a%% *} mount at ${a#* } (only bind mounts can be carried over)" ;; esac
  done
  for a in "${binds[@]}"; do
    case "$a" in "$P/data:/data" | "$P/data:/data:"*) data=1 ;; esac
  done
  [ -n "$data" ] || problem "no data/ mount from $P/data at /data"
  [ "${#ports[@]}" -gt 0 ] || problem "no published port"
  [ "${#cmd[@]}" -gt 0 ] || problem "no command"
  [ -n "$image" ] || problem "no image"
  [ -n "$restart" ] || problem "no restart policy"
  case "$network" in
    '') problem "no network" ;;
    container:*) problem "network $network (shares another container's network)" ;;
    default) network=bridge ;;
  esac
  [ "$entry" = "$img_entry" ] || problem "entrypoint $entry differs from the image's $img_entry"
  [ "$workdir" = "$img_workdir" ] || problem "workdir $workdir differs from the image's $img_workdir"

  local -a kept=()
  for e in "${envs[@]}"; do
    name="${e%%=*}"
    case "$name" in BOOTSTRAP_ADMIN_*)
      problem "$name is in its settings (the first-start container from deploy.sh)"
      continue
      ;;
    esac
    skip=""
    for a in "${img_env[@]}"; do if [ "$a" = "$e" ]; then skip=1; fi; done
    for a in "${own[@]}"; do if [ "$a" = "$name" ]; then skip=1; fi; done
    [ -n "$skip" ] || kept+=("$e")
  done

  [ -z "$problems" ] || refuse "cannot derive the run arguments of $CLOUD completely: $problems. Write $RUN_ARGS by hand (docs/ops/PILOT_CLOUD.md) and run this again"

  RUN_ARGV=(--restart "$restart")
  if [ "$init" = true ]; then RUN_ARGV+=(--init); fi
  if [ -n "$user" ]; then RUN_ARGV+=(--user "$user"); fi
  RUN_ARGV+=(--network "$network")
  for a in "${ports[@]}"; do
    ip="${a%%|*}"
    hp="${a#*|}"
    cp="${hp#*|}"
    hp="${hp%%|*}"
    if [ -n "$ip" ]; then RUN_ARGV+=(-p "$ip:$hp:$cp"); else RUN_ARGV+=(-p "$hp:$cp"); fi
  done
  for a in "${binds[@]}"; do RUN_ARGV+=(-v "$a"); done
  for e in "${kept[@]}"; do RUN_ARGV+=(-e "$e"); done
  RUN_IMAGE="$image"
  RUN_CMD=("${cmd[@]}")
  log "run arguments derived from docker inspect of $CLOUD (recorded in $RUN_ARGS before anything changes):"
  log "  $(show_args) $RUN_IMAGE ${RUN_CMD[*]}"
  write_run_args "derived from docker inspect of the running cloud"
}

# check_idle <checked-idle-flag>: the idle check of upgrade-cloud.sh, through the admin API as the platform admin
# (secrets.env; the password and the session token go to curl on standard input, never shown). Needs $LAN_IP and the
# working directory $P. Refuses (exit 2) when a job is CLAIMED or SENDING or a sign-in is open, or when the admin API
# does not answer and the flag is empty.
check_idle() {
  local checked="$1" api="https://$LAN_IP:8443" token="" answered="" login claimed sending accounts n
  local -a busy=()
  idle_secret() { sed -n "s/^$1=//p" secrets.env | tail -n 1; }
  idle_json() {
    local s="${1//\\/\\\\}"
    printf '%s' "${s//\"/\\\"}"
  }
  idle_get() { printf 'header = "authorization: Bearer %s"\n' "$token" | curl -fsS --max-time 10 --cacert data/tls/ca.crt -K - "$api$1" 2>/dev/null; }
  idle_count() { { grep -o "$1" || true; } | wc -l | tr -d ' '; }
  idle_plural() { if [ "$1" -eq 1 ]; then printf '%s %s' "$1" "$2"; else printf '%s %s' "$1" "$3"; fi; }
  if login="$(printf '{"email":"%s","password":"%s"}' "$(idle_json "$(idle_secret PILOT_ADMIN_EMAIL)")" "$(idle_json "$(idle_secret PILOT_ADMIN_PASSWORD)")" |
    curl -fsS --max-time 10 --cacert data/tls/ca.crt -H 'content-type: application/json' --data-binary @- "$api/v1/admin/login" 2>/dev/null)"; then
    token="$(printf '%s' "$login" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
  fi
  if [ -n "$token" ] && claimed="$(idle_get '/v1/admin/jobs?state=CLAIMED')" && sending="$(idle_get '/v1/admin/jobs?state=SENDING')" &&
    accounts="$(idle_get /v1/admin/accounts)"; then
    case "$claimed$sending$accounts" in '['*']'*'['*']'*'['*']') answered=1 ;; esac
  fi
  token=""
  if [ -n "$answered" ]; then
    n="$(printf '%s' "$sending" | idle_count '"job_id":')"
    [ "$n" -eq 0 ] || busy+=("$(idle_plural "$n" job jobs) SENDING")
    n="$(printf '%s' "$claimed" | idle_count '"job_id":')"
    [ "$n" -eq 0 ] || busy+=("$(idle_plural "$n" job jobs) CLAIMED")
    n="$(printf '%s' "$accounts" | idle_count '"status":"ENROLLING"')"
    [ "$n" -eq 0 ] || busy+=("$(idle_plural "$n" sign-in sign-ins) open")
    if [ "${#busy[@]}" -gt 0 ]; then
      refuse "the cloud is not idle: $(IFS=,; printf '%s' "${busy[*]}" | sed 's/,/, /g'). Wait until they finish (see $api/admin/jobs and $api/admin/accounts), then run this again"
    fi
    log "idle: no job CLAIMED or SENDING, no sign-in open"
  elif [ -n "$checked" ]; then
    warn "the admin API did not answer the idle check; going on because of --i-checked-idle (you checked $api/admin/jobs and $api/admin/accounts)"
  else
    refuse "the admin API did not answer the idle check. Open $api/admin/jobs (no job CLAIMED or SENDING) and $api/admin/accounts (no sign-in open) yourself, then run this again with --i-checked-idle"
  fi
}
