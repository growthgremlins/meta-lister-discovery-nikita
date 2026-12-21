#!/usr/bin/env bash
# Read-only preflight for the worker VM, before and after a worker install (docs/ops/PILOT_RELEASE.md). On the VM:
#   sudo bash preflight-vm.sh [--target <release name>]
# It only reads: the release links under /opt/meta-lister-platform, the worker's data and lock folders, /proc,
# the pilot-CA drop-in, `systemctl show` / `systemctl is-active`, `df`, and the worker's own `preflight` command
# (read-only except one ping to the root anchor socket). It starts, stops, writes and removes nothing.
# One PASS/WARN/FAIL row per check; exit 1 on any FAIL, 0 otherwise, 2 on a usage error.
# The inventory agent (meta-lister-inventory.service, docs/ops/INVENTORY_BOX_COLLECTION.md) is looked at as well. A box
# may not have it yet, so what is missing is a WARN; the one FAIL is a running agent the worker was not told about.
#
# The profile-lock check replaces Cycle 1 runbook item 7 (`pgrep -af flock | grep -c meta-lister-profile-locks`),
# which always counts 0: the flock(1) processes take the locks and exit at once. What stays is, per open profile,
# one node child of the worker holding fd 3 = the anchor and fd 4 = the profile folder, each with a FLOCK WRITE lock in
# its fdinfo, and exactly one FLOCK WRITE line per anchor inode and per folder inode in /proc/locks. The pid on those
# lines is the exited flock(1) process: that is expected.
set -euo pipefail

APP="${META_LISTER_APP_ROOT:-/opt/meta-lister-platform}"
DATA="${META_LISTER_DATA_DIR:-/var/lib/meta-lister-worker}"
LOCK_ROOT="${META_LISTER_LOCK_ROOT:-/var/lib/meta-lister-profile-locks}"
PROC="${META_LISTER_PROC:-/proc}"
DROPIN="${META_LISTER_PILOT_CA_DROPIN:-/etc/systemd/system/meta-lister-worker.service.d/pilot-ca.conf}"
NODE="${META_LISTER_NODE:-/usr/local/bin/node}"
INV_ENV="${META_LISTER_INVENTORY_ENV_FILE:-/etc/meta-lister-inventory/agent.env}"
INV_STATE="${META_LISTER_INVENTORY_STATE_DIR:-/var/lib/meta-lister-inventory}"
INV_DROPIN="${META_LISTER_INVENTORY_DROPIN:-/etc/systemd/system/meta-lister-worker.service.d/40-inventory.conf}"
INV_UNIT=meta-lister-inventory.service
INV_USER=meta-lister-inventory
ANCHOR_SOCKET=/run/meta-lister-profile-anchor.sock
UNIT=meta-lister-worker.service
SOCKET_UNIT=meta-lister-profile-anchor.socket
SERVICE_USER=meta-lister-worker
GB=$((1024 * 1024)) # kB

usage() {
  echo "usage: sudo bash preflight-vm.sh [--target <release name>]" >&2
  exit 2
}
TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      [ $# -ge 2 ] || usage
      TARGET="$2"
      shift 2
      ;;
    -h | --help) usage ;;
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

# 0. Root is needed to read the worker's /proc fd links.
if [ "$(id -u)" = 0 ]; then row PASS user "root"; else row WARN user "not root: the /proc lock check cannot read the worker's fds (run with sudo)"; fi

# 1. Releases.
CUR="$(readlink -f "$APP/current" 2>/dev/null || true)"
CUR_NAME=""
if [ -n "$CUR" ] && [ -d "$CUR" ]; then
  CUR_NAME="$(basename "$CUR")"
  sha="$(sed -n 's/.*"git_sha": *"\([0-9a-f]*\)".*/\1/p' "$CUR/RELEASE.json" 2>/dev/null | head -n1)" || sha=""
  row PASS current "$CUR_NAME${sha:+ (commit $sha)}"
else
  row FAIL current "no current release at $APP/current"
fi
PREV="$(readlink -f "$APP/previous" 2>/dev/null || true)"
if [ -n "$PREV" ] && [ -d "$PREV" ]; then
  row PASS previous "$(basename "$PREV") (rollback-worker.sh goes back to it)"
else
  row WARN previous "no previous release: rollback-worker.sh needs --to <release> from $APP/releases"
fi
if [ -n "$TARGET" ]; then
  if [ "$TARGET" = "$CUR_NAME" ]; then
    row FAIL target "$TARGET is already the current release: nothing to install"
  else
    row PASS target "$TARGET is not the current release"
  fi
fi

# 2. The worker service.
MAIN_PID=0
active=""
restarts=""
while IFS='=' read -r key value; do
  case "$key" in
    ActiveState) active="$value" ;;
    SubState) sub="$value" ;;
    MainPID) MAIN_PID="${value:-0}" ;;
    NRestarts) restarts="$value" ;;
  esac
done < <(systemctl show "$UNIT" --property=ActiveState,SubState,MainPID,NRestarts 2>/dev/null)
if [ "$active" = active ] && [ "$MAIN_PID" != 0 ]; then
  row PASS worker "active (${sub:-running}), MainPID $MAIN_PID"
else
  row FAIL worker "$UNIT is ${active:-unknown}${sub:+ ($sub)}"
fi
case "$restarts" in
  0) row PASS restarts "NRestarts 0" ;;
  '' | *[!0-9]*) row WARN restarts "NRestarts unknown" ;;
  *) row WARN restarts "NRestarts $restarts since the service was last started: read journalctl -u $UNIT" ;;
esac

# 3. Lock root and anchor socket (releases before the kernel profile locks have neither: WARN, not FAIL).
HAVE_LOCKS=0
if [ -d "$LOCK_ROOT" ] && [ ! -L "$LOCK_ROOT" ]; then
  HAVE_LOCKS=1
  owner="$(stat -c '%u:%g %a' "$LOCK_ROOT" 2>/dev/null || true)"
  if [ "$owner" = "0:0 755" ]; then row PASS lock-root "$LOCK_ROOT root:root 755"; else row FAIL lock-root "$LOCK_ROOT is $owner, must be 0:0 755"; fi
  if [ "$(systemctl is-active "$SOCKET_UNIT" 2>/dev/null)" = active ]; then
    row PASS anchor-socket "$SOCKET_UNIT active"
  else
    row FAIL anchor-socket "$SOCKET_UNIT is not active: new sign-ins cannot get an anchor"
  fi
else
  row WARN lock-root "$LOCK_ROOT is absent: this release has no kernel profile locks"
fi

# 4. Profiles and their anchors.
PROFILES=()
if [ -d "$DATA/profiles" ]; then
  for p in "$DATA/profiles"/*; do
    if [ -d "$p" ]; then PROFILES+=("$(basename "$p")"); fi
  done
fi
if [ "${#PROFILES[@]}" -gt 0 ]; then row PASS profiles "${#PROFILES[@]}: ${PROFILES[*]}"; else row WARN profiles "no profile under $DATA/profiles"; fi

anchor_of() { printf '%s' "$1" | sha256sum | awk '{ print $1 ".lock" }'; }
if [ "$HAVE_LOCKS" = 1 ]; then
  for id in "${PROFILES[@]}"; do
    a="$LOCK_ROOT/$(anchor_of "$DATA/profiles/$id")"
    if [ ! -f "$a" ]; then
      row FAIL anchor "$id: no anchor $a"
    elif [ "$(stat -c '%u:%g %a' "$a" 2>/dev/null)" != "0:0 644" ]; then
      row FAIL anchor "$id: $a is $(stat -c '%u:%g %a' "$a" 2>/dev/null), must be 0:0 644"
    else
      row PASS anchor "$id: $(basename "$a")"
    fi
  done
fi

# 5. The profile-lock check through /proc.
# FLOCK WRITE lock lines for one inode: the line in /proc/<pid>/fdinfo/<fd> or /proc/locks (waiters, "->", excluded).
# grep -c prints 0 and exits 1 when nothing matches; a missing file prints nothing (the callers compare with 1).
flock_lines() { grep -cE "(^|[[:space:]])[0-9]+:[[:space:]]+FLOCK[[:space:]]+ADVISORY[[:space:]]+WRITE[[:space:]]+[0-9]+[[:space:]]+[0-9a-fA-F]+:[0-9a-fA-F]+:$2[[:space:]]" "$1" 2>/dev/null || true; }
if [ "$HAVE_LOCKS" = 0 ]; then
  row WARN profile-locks "skipped: no lock root"
elif [ "$MAIN_PID" = 0 ]; then
  row FAIL profile-locks "skipped: the worker is not running"
else
  # The worker's children and which profile each lock holder holds.
  children=""
  for f in "$PROC/$MAIN_PID"/task/*/children; do
    if [ -f "$f" ]; then children="$children $(cat "$f" 2>/dev/null || true)"; fi
  done
  declare -A HOLDERS=() # profile id -> holder pids
  holder_problems=0
  for c in $children; do
    [ "$(cat "$PROC/$c/comm" 2>/dev/null || true)" = node ] || continue
    fd3="$(readlink "$PROC/$c/fd/3" 2>/dev/null || true)"
    case "$fd3" in "$LOCK_ROOT"/*) ;; *) continue ;; esac
    fd4="$(readlink "$PROC/$c/fd/4" 2>/dev/null || true)"
    case "$fd4" in
      "$DATA/profiles"/*) ;;
      *)
        row FAIL profile-locks "holder $c: fd 4 is '$fd4', not a profile folder"
        holder_problems=$((holder_problems + 1))
        continue
        ;;
    esac
    id="$(basename "$fd4")"
    if [ "$fd3" != "$LOCK_ROOT/$(anchor_of "$fd4")" ]; then
      row FAIL profile-locks "holder $c: fd 3 is $fd3, not the anchor of $id"
      holder_problems=$((holder_problems + 1))
      continue
    fi
    HOLDERS[$id]="${HOLDERS[$id]:-}${HOLDERS[$id]:+ }$c"
  done
  # Open profiles: a Chromium with that --user-data-dir, or a lock holder for it.
  declare -A OPEN=()
  for id in "${!HOLDERS[@]}"; do OPEN[$id]=1; done
  for cmd in "$PROC"/[0-9]*/cmdline; do
    [ -f "$cmd" ] || continue
    dir="$(tr '\0' '\n' <"$cmd" 2>/dev/null | sed -n "s|^--user-data-dir=$DATA/profiles/\([^/]*\)/*$|\1|p" | head -n1)" || dir=""
    if [ -n "$dir" ]; then OPEN[$dir]=1; fi
  done
  if [ "${#OPEN[@]}" -eq 0 ] && [ "$holder_problems" -eq 0 ]; then
    row WARN profile-locks "no profile is open, so no lock to look at: open one (an inbox check) and run again"
  fi
  for id in $(printf '%s\n' "${!OPEN[@]}" | sort); do
    pids="${HOLDERS[$id]:-}"
    set -- $pids
    if [ $# -ne 1 ]; then
      row FAIL profile-locks "$id is open with $# lock holders (${pids:-none}); exactly 1 expected"
      continue
    fi
    pid="$1"
    a="$LOCK_ROOT/$(anchor_of "$DATA/profiles/$id")"
    a_ino="$(stat -c %i "$a" 2>/dev/null || true)"
    d_ino="$(stat -c %i "$DATA/profiles/$id" 2>/dev/null || true)"
    bad=""
    [ -n "$a_ino" ] && [ -n "$d_ino" ] || bad="cannot read the inodes"
    if [ -z "$bad" ]; then
      [ "$(flock_lines "$PROC/$pid/fdinfo/3" "$a_ino")" = 1 ] || bad="fdinfo 3 has no FLOCK WRITE lock on the anchor (inode $a_ino)"
    fi
    if [ -z "$bad" ]; then
      [ "$(flock_lines "$PROC/$pid/fdinfo/4" "$d_ino")" = 1 ] || bad="fdinfo 4 has no FLOCK WRITE lock on the profile folder (inode $d_ino)"
    fi
    if [ -z "$bad" ]; then
      n_a="$(flock_lines "$PROC/locks" "$a_ino")"
      n_d="$(flock_lines "$PROC/locks" "$d_ino")"
      [ "$n_a" = 1 ] && [ "$n_d" = 1 ] || bad="/proc/locks has $n_a FLOCK WRITE line(s) for the anchor and $n_d for the folder; exactly 1 each expected"
    fi
    if [ -n "$bad" ]; then
      row FAIL profile-locks "$id (holder $pid): $bad"
    else
      row PASS profile-locks "$id: holder $pid, anchor inode $a_ino and folder inode $d_ino each locked once"
    fi
  done
fi

# 6. Disk and memory.
avail_kb="$(df -Pk "$DATA" 2>/dev/null | awk 'NR == 2 { print $4 }')" || avail_kb=""
case "$avail_kb" in
  '' | *[!0-9]*) row FAIL disk "cannot read free space on $DATA" ;;
  *)
    if [ "$avail_kb" -ge $((3 * GB)) ]; then row PASS disk "$(gb "$avail_kb") free on $DATA"
    elif [ "$avail_kb" -ge "$GB" ]; then row WARN disk "only $(gb "$avail_kb") free on $DATA"
    else row FAIL disk "only $(gb "$avail_kb") free on $DATA: an install needs at least 1 GB"
    fi
    ;;
esac
mem_kb="$(awk '/^MemAvailable:/ { print $2 }' "$PROC/meminfo" 2>/dev/null)" || mem_kb=""
case "$mem_kb" in
  '' | *[!0-9]*) row WARN memory "cannot read MemAvailable" ;;
  *)
    if [ "$mem_kb" -ge "$GB" ]; then row PASS memory "$(gb "$mem_kb") available"
    elif [ "$mem_kb" -ge $((GB / 2)) ]; then row WARN memory "only $(gb "$mem_kb") available"
    else row FAIL memory "only $(gb "$mem_kb") available"
    fi
    ;;
esac

# 7. The pilot-CA drop-in (scripts/pilot-vm-trust.sh), which lets the worker trust the pilot cloud's TLS.
if [ -f "$DROPIN" ]; then
  ca="$(sed -n 's/^Environment=NODE_EXTRA_CA_CERTS=\(.*\)$/\1/p' "$DROPIN" | head -n1)" || ca=""
  if [ -z "$ca" ]; then row FAIL pilot-ca "$DROPIN sets no NODE_EXTRA_CA_CERTS"
  elif [ ! -f "$ca" ]; then row FAIL pilot-ca "$DROPIN points at $ca, which is missing"
  else row PASS pilot-ca "$DROPIN -> $ca"
  fi
else
  row WARN pilot-ca "no $DROPIN: the worker trusts only public CAs (fine only for a cloud with a public certificate)"
fi

# 8. The worker's own preflight (what install-worker.sh runs before it starts the service).
if [ -z "$CUR_NAME" ]; then
  row FAIL preflight "skipped: no current release"
elif [ "$HAVE_LOCKS" = 0 ] || ! grep -qF "=== 'preflight'" "$CUR/dist/worker/main.js" 2>/dev/null; then
  row WARN preflight "skipped: release $CUR_NAME has no worker preflight command"
else
  rc=0
  out="$(cd "$CUR" && runuser -u "$SERVICE_USER" -- env DREIDAS_LOCK_ROOT="$LOCK_ROOT" META_LISTER_PROFILE_ANCHOR_SOCKET="$ANCHOR_SOCKET" "$NODE" --disable-warning=ExperimentalWarning dist/worker/main.js preflight --data-dir "$DATA" 2>&1)" || rc=$?
  last="$(printf '%s\n' "$out" | tail -n1)"
  if [ "$rc" = 0 ]; then row PASS preflight "exit 0: $last"; else row FAIL preflight "exit $rc: $last"; fi
fi

# 9. The inventory agent beside the worker (ops/vm/setup-inventory-agent.sh sets all of this up).
if [ -z "$CUR_NAME" ]; then
  row WARN inventory-unit "skipped: no current release"
elif [ ! -f "$CUR/ops/vm/$INV_UNIT" ] || [ ! -f "$CUR/dist/inventory-agent/main.js" ]; then
  row WARN inventory-unit "release $CUR_NAME carries no inventory agent"
else
  row PASS inventory-unit "$INV_UNIT ships in $CUR_NAME"
  inv_uid="$(id -u "$INV_USER" 2>/dev/null || true)"
  case "$inv_uid" in
    '' | *[!0-9]*)
      inv_uid=""
      row WARN inventory-user "no user $INV_USER: the agent is not set up on this box yet (install-worker.sh sets it up)"
      ;;
    *) row PASS inventory-user "$INV_USER, uid $inv_uid" ;;
  esac
  if [ ! -f "$INV_ENV" ]; then
    row WARN inventory-env "no $INV_ENV: not paired or not set up yet, the agent stays disabled"
  else
    facts="$(stat -c '%U:%G %a' "$INV_ENV" 2>/dev/null || true)"
    case "$facts" in
      "root:$INV_USER 640") row PASS inventory-env "$INV_ENV root:$INV_USER 640" ;;
      *[1-7]) row WARN inventory-env "$INV_ENV is ${facts:-unreadable}: it must not be readable by everyone (root:$INV_USER 640)" ;;
      *) row WARN inventory-env "$INV_ENV is ${facts:-unreadable}, expected root:$INV_USER 640" ;;
    esac
  fi
  if [ ! -d "$INV_STATE" ]; then
    row WARN inventory-state "no $INV_STATE: the agent is not set up on this box yet"
  else
    facts="$(stat -c '%U:%G %a' "$INV_STATE" 2>/dev/null || true)"
    if [ "$facts" = "$INV_USER:$INV_USER 755" ]; then
      row PASS inventory-state "$INV_STATE $facts"
    else
      row WARN inventory-state "$INV_STATE is ${facts:-unreadable}, expected $INV_USER:$INV_USER 755"
    fi
  fi
  # The worker skips the agent's browser only when its drop-in names the agent's uid. Without that, a running agent
  # browser makes the worker refuse every browser launch.
  told=""
  if [ -f "$INV_DROPIN" ]; then
    told="$(sed -n 's/^Environment=META_LISTER_INVENTORY_UID=\([0-9]*\)$/\1/p' "$INV_DROPIN" | head -n1)" || told=""
  fi
  inv_active="$(systemctl is-active "$INV_UNIT" 2>/dev/null || true)"
  if [ -n "$inv_uid" ] && [ "$told" = "$inv_uid" ]; then
    row PASS inventory-scan "the worker is told uid $inv_uid ($INV_DROPIN)"
  elif [ "$inv_active" = active ]; then
    row FAIL inventory-scan "$INV_UNIT runs but $INV_DROPIN names uid '${told:-none}', not '${inv_uid:-unknown}': the worker refuses every browser launch while the agent's browser runs"
  else
    row WARN inventory-scan "$INV_DROPIN names uid '${told:-none}', not '${inv_uid:-unknown}': run setup-inventory-agent.sh install before the agent starts"
  fi
  if [ "$inv_active" = active ]; then
    row PASS inventory-agent "$INV_UNIT active"
  else
    row WARN inventory-agent "$INV_UNIT is ${inv_active:-unknown}"
  fi
fi

echo "preflight-vm: $N_PASS PASS, $N_WARN WARN, $N_FAIL FAIL"
[ "$N_FAIL" -eq 0 ]
