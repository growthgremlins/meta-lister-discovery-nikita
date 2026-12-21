#!/usr/bin/env bash
# Usage: bash prepare-box.sh plan
#        sudo bash prepare-box.sh host --box <box> --ssh-key-file FILE [--grow-root] [--from N]       (on the G10 host)
#        sudo bash prepare-box.sh vm --box <box> --release FILE.tar.gz --cloud URL --tailnet-url URL --dealership ID
#                                    [--accounts FILE] [--from N]                                    (in the worker VM)
#        sudo bash prepare-box.sh manifest --box <box> --preparer NAME [--release-json FILE] [--out FILE]
#        bash prepare-box.sh --check secrets [--release FILE.tar.gz]
#        sudo bash prepare-box.sh --check profiles|all --accounts FILE [--release FILE.tar.gz]          (in the worker VM)
#        sudo bash prepare-box.sh --check privacy --on vm|host --accounts FILE --sanitized-at ISO-TIME
#                                    (the removed account's id, then its names, typed when asked)
# Prepares one Dreidas box for shipping (docs/ops/BOX_PREP.md). It only runs the existing scripts in order; --check
# and plan read and change nothing. Codes, keys and removed account ids are typed when asked, never on the command line.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

# Version of this procedure; the shipping manifest records it. Raise it when the step list changes.
# v2 (2026-11-29): setup-host.sh installs the HWE kernel for the built-in Ethernet port and may ask for a reboot.
PREP_VERSION=2
OPS="$(cd "$SCRIPT_DIR/.." && pwd)"
# Test-only prefix for every box path (the STUB tests in test/ops.prepare-box.test.ts); empty on a real box.
FS_ROOT="${META_LISTER_TEST_FS_ROOT:-}"
if [ -n "$FS_ROOT" ]; then
  [ -d "$FS_ROOT" ] || die "META_LISTER_TEST_FS_ROOT is not a folder"
  FS_ROOT="$(cd "$FS_ROOT" && pwd -P)"
fi
DATA_DIR="$FS_ROOT/var/lib/meta-lister-worker"
PROFILES_DIR="$DATA_DIR/profiles"
LOCK_DIR="$FS_ROOT/var/lib/meta-lister-profile-locks"
DROPIN_DIR="$FS_ROOT/etc/systemd/system/meta-lister-worker.service.d"
# The real paths, as the worker sees them (a profile anchor is the sha256 of the real profile path).
REAL_PROFILES="/var/lib/meta-lister-worker/profiles"
# A tailnet key, and a pairing code as the cloud makes it (src/cloud/services/devices.ts: 12 characters, no I, O, 0
# or 1, shown as three groups of four). The two examples the docs use are not codes.
TSKEY_RE='tskey-(auth|client|api)-[A-Za-z0-9]+-[A-Za-z0-9]{6,}'
CODE_RE='[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}'
CODE_ARG_RE='^[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}$'
CODE_EXAMPLES='^(ABCD-EFGH-JKLM|XXXX-XXXX-XXXX)$'
ID_RE='^[A-Za-z0-9_-]{1,80}$'

refuse() {
  printf '[meta-lister] refused: %s\n' "$*" >&2
  exit 2
}
show() { printf '%s\n' "${1#"$FS_ROOT"}"; }

# --- Always first: no code or key on the command line or in the environment ------------------------------------------
for a in "$@"; do
  case "$a" in
    --code | --code=* | --auth-key* | --authkey* | --pairing-code*)
      refuse "a pairing code or tailnet key never goes on the command line (shell history keeps it): type it when asked"
      ;;
    *tskey-*) refuse "an argument looks like a tailnet key: type the key when asked, never on the command line" ;;
    # The privacy gate's removed account: sudo writes its command line to the journal and auth.log, where the check
    # (and the sanitize) would then find the id again. The id is not repeated here.
    --removed-account | --removed-account=*)
      refuse "the removed account's id never goes on the command line (sudo writes the command line to the journal and auth.log, so the check would find the id there): type it when asked"
      ;;
  esac
  if [[ "$a" =~ $CODE_ARG_RE ]]; then refuse "an argument looks like a pairing code: type the code when asked, never on the command line"; fi
done
for v in TS_AUTHKEY TS_AUTH_KEY TAILSCALE_AUTHKEY TAILSCALE_AUTH_KEY META_LISTER_PAIRING_CODE PAIRING_CODE; do
  [ -z "${!v:-}" ] || refuse "$v is set: a key or code in the environment can end up in the image; unset it and type it when asked"
done

MODE="${1:-}"
[ $# -gt 0 ] && shift
CHECK=""
if [ "$MODE" = "--check" ]; then
  CHECK="$(need_value --check "${1:-}")"
  shift
  case "$CHECK" in secrets | profiles | privacy | all) ;; *) die "--check takes secrets, profiles, privacy or all" ;; esac
fi
BOX="" SSH_KEY_FILE="" GROW=() FROM=1 RELEASE="" CLOUD="" TAILNET_URL="" DEALERSHIP="" ACCOUNTS="" PREPARER=""
RELEASE_JSON="" OUT="" SANITIZED_AT="" ON=""
while [ $# -gt 0 ]; do
  case "$1" in
    --box) BOX="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --ssh-key-file) SSH_KEY_FILE="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --grow-root) GROW=(--grow-root); shift ;;
    --from) FROM="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --release) RELEASE="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --cloud) CLOUD="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --tailnet-url) TAILNET_URL="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --dealership) DEALERSHIP="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --accounts) ACCOUNTS="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --preparer) PREPARER="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --release-json) RELEASE_JSON="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --out) OUT="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --sanitized-at) SANITIZED_AT="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --on) ON="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[[ "$FROM" =~ ^[1-9]$ ]] || die "--from takes a step number (1 to 9)"
if [ -n "$BOX" ]; then [[ "$BOX" =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]] || die "--box takes lower-case letters, digits and dashes, for example pilotdealer-1"; fi

# --- Secret scan: names files only, never prints what matched ---------------------------------------------------------
# The repo or release copy of ops/ and docs/, the box's settings, the VM's cloud-init seed and the shell history: any
# of them can be copied into an image or a second box. A tailnet key or a pairing code in one of them stops the run.
SECRET_FILES=()
scan_secrets() {
  local places=() p f hits
  SECRET_FILES=()
  places+=("$OPS")
  if [ -d "$OPS/../docs" ]; then places+=("$(cd "$OPS/../docs" && pwd)"); fi
  for p in /etc/meta-lister /etc/systemd/system/meta-lister-worker.service.d /etc/systemd/system/meta-lister-worker.service \
    /var/lib/libvirt/meta-lister /var/lib/cloud/instances /root/.bash_history; do
    if [ -e "$FS_ROOT$p" ]; then places+=("$FS_ROOT$p"); fi
  done
  for f in "$FS_ROOT"/home/*/.bash_history; do
    if [ -f "$f" ]; then places+=("$f"); fi
  done
  hits="$({
    grep -rIlE -- "$TSKEY_RE" "${places[@]}" 2>/dev/null || true
    grep -rIoHE -- "\\b$CODE_RE\\b" "${places[@]}" 2>/dev/null | grep -vE ":(ABCD-EFGH-JKLM|XXXX-XXXX-XXXX)$" | sed 's/:[^:]*$//' || true
  } | sort -u)"
  if [ -n "$hits" ]; then
    while IFS= read -r f; do SECRET_FILES+=("$(show "$f")"); done <<<"$hits"
  fi
  if [ -n "$RELEASE" ] && [ -f "$RELEASE" ]; then
    if tar -tzf "$RELEASE" >/dev/null 2>&1; then
      # grep reads to the end (no -q): under pipefail, grep stopping at its first match makes tar fail with 141, and
      # the scan took a found key or code for none.
      if tar -xzOf "$RELEASE" 2>/dev/null | grep -aE -- "$TSKEY_RE" >/dev/null ||
        tar -xzOf "$RELEASE" 2>/dev/null | grep -aoE -- "\\b$CODE_RE\\b" | grep -vE "$CODE_EXAMPLES" >/dev/null; then
        SECRET_FILES+=("$RELEASE (the release tarball)")
      fi
    else
      warn "could not read the release tarball to scan it: install-worker.sh checks it"
    fi
  fi
}
report_secrets() {
  local f
  scan_secrets
  if [ "${#SECRET_FILES[@]}" -eq 0 ]; then
    echo "PASS secrets: no tailnet key or pairing code stored in ops, docs, settings, the VM seed or shell history"
    return 0
  fi
  for f in "${SECRET_FILES[@]}"; do echo "FAIL secrets: $f holds a tailnet key or pairing code (remove it; the code or key is used up or must be revoked)"; done
  return 1
}

# --- Profile checks: names and reasons only, never a file's content ---------------------------------------------------
ACC_IDS=() ACC_STATUS=()
read_accounts() {
  local file="$1" id status rest
  [ -f "$file" ] || die "accounts file not found: $file"
  ACC_IDS=() ACC_STATUS=()
  while read -r id status rest || [ -n "${id:-}" ]; do
    case "${id:-}" in '' | '#'*) continue ;; esac
    [[ "$id" =~ $ID_RE ]] || die "accounts file: not an account id on one line (ids are letters, digits, _ and -)"
    ACC_IDS+=("$id")
    ACC_STATUS+=("${status:-UNKNOWN}")
  done <"$file"
}
listed() {
  local id
  for id in "${ACC_IDS[@]}"; do [ "$id" = "$1" ] && return 0; done
  return 1
}
status_of() {
  local i
  for i in "${!ACC_IDS[@]}"; do [ "${ACC_IDS[$i]}" = "$1" ] && printf '%s' "${ACC_STATUS[$i]}"; done
  return 0
}
# has_text <needle> <find arguments...>: whether a non-empty file found holds the text (grep -q: nothing printed).
# A file grep cannot read counts as holding it: a check that could not look must not pass.
has_text() {
  local needle="$1" f rc
  shift
  while IFS= read -r -d '' f; do
    rc=0
    LC_ALL=C grep -qaF -- "$needle" "$f" 2>/dev/null || rc=$?
    [ "$rc" -eq 1 ] || return 0
  done < <(find "$@" -type f -size +0 -print0 2>/dev/null)
  return 1
}
found() { [ -n "$(find "$@" -print -quit 2>/dev/null)" ]; }
# readable_tree <dir>: every folder under it can be listed and every file read (false without sudo on a 0700 folder).
readable_tree() {
  find "$1" >/dev/null 2>&1 && [ -z "$(find "$1" \( -type d \( ! -readable -o ! -executable \) -o -type f ! -readable \) -print -quit 2>/dev/null)" ]
}
# Why a profile is not clean (empty when no Facebook or Google sign-in data was found). The file names are Chromium's:
# Cookies with its -journal and -wal side files, Login Data, History, Local and Session Storage, Sessions, Service
# Worker, IndexedDB, Preferences. UNVERIFIED on a real signed-in profile until session 98 (the positive control in
# docs/ops/BOX_PREP.md section 7). A text search finds facebook.com only where Chromium stores it uncompressed, so a
# compacted LevelDB table (.ldb, compressed) in site storage counts as not clean on its own.
signed_in_reasons() {
  local d="$1" r=()
  readable_tree "$d" || r+=("files it could not read")
  ! has_text facebook.com "$d" -name '*Cookies*' || r+=("facebook.com in Cookies")
  ! has_text facebook.com "$d" -name 'Login Data*' || r+=("facebook.com in Login Data")
  ! has_text facebook.com "$d" -name 'History*' || r+=("facebook.com in History")
  ! has_text facebook.com "$d" \( -path '*/Local Storage/*' -o -path '*/Session Storage/*' -o -path '*/Sessions/*' -o -path '*/Service Worker/*' \
    -o -name 'Current Session' -o -name 'Current Tabs' -o -name 'Last Session' -o -name 'Last Tabs' \) || r+=("facebook.com in site storage")
  ! found "$d" -path '*/IndexedDB/*facebook*' || r+=("Facebook IndexedDB")
  ! found "$d" \( -path '*/Local Storage/*' -o -path '*/Session Storage/*' -o -path '*/Service Worker/*' \) -name '*.ldb' -type f -size +0 ||
    r+=("compacted site storage it cannot read as text")
  ! has_text '"account_info":[{' "$d" -name Preferences || r+=("a Google account in Preferences")
  local IFS=,
  printf '%s' "${r[*]}" | sed 's/,/, /g'
}
# Extension storage (the Store build keeps its licence activation there), for any extension.
extension_storage() {
  local d="$1"
  found "$d" -path '*Extension Settings/*' -type f -size +0 && return 0
  found "$d" -path '*/IndexedDB/chrome-extension_*' && return 0
  has_text chrome-extension:// "$d" -path '*/Local Storage/*' && return 0
  return 1
}
profile_dirs() {
  [ -d "$PROFILES_DIR" ] || return 0
  find "$PROFILES_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' 2>/dev/null | sort
}

PROBLEMS=0
pass() { echo "PASS $*"; }
fail() {
  echo "FAIL $*"
  PROBLEMS=$((PROBLEMS + 1))
}

# profiles_place <items>: whether the worker's profiles can be read here. Where they cannot (not the worker VM, or
# sudo left out), the items FAIL: a check that read nothing never passes and never skips.
profiles_place() {
  if [ ! -d "$DATA_DIR" ]; then
    fail "$1: no worker data folder here (run this in the worker VM, with sudo)"
    return 1
  fi
  if [ ! -r "$DATA_DIR" ] || [ ! -x "$DATA_DIR" ] || { [ -e "$PROFILES_DIR" ] && ! find "$PROFILES_DIR" >/dev/null 2>&1; }; then
    fail "$1: could not read $(show "$DATA_DIR") (run this with sudo)"
    return 1
  fi
  return 0
}

check_profiles() {
  local id why
  [ -n "$ACCOUNTS" ] || die "give --accounts FILE: one account id per line, with its status (the box's salesperson accounts)"
  read_accounts "$ACCOUNTS"
  profiles_place profiles || return 0
  for id in "${ACC_IDS[@]}"; do
    if [ ! -d "$PROFILES_DIR/$id" ]; then
      pass "profile $id: no profile yet (the worker makes a clean one at enrollment)"
      continue
    fi
    why="$(signed_in_reasons "$PROFILES_DIR/$id")"
    if [ -n "$why" ]; then
      fail "profile $id: not clean ($why)"
    elif extension_storage "$PROFILES_DIR/$id"; then
      fail "profile $id: holds extension storage (a licence activation may be inside)"
    else
      pass "profile $id: no sign-in data found"
    fi
  done
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    listed "$id" || fail "profile $id: not in the accounts list (remove it with privacy-sanitize.sh box)"
  done < <(profile_dirs)
}

# The removed account's id, then the names it used (handle, display name), typed when asked: one per line, an empty
# line or the end ends the list. Never on the command line: sudo writes the command line to the journal and auth.log.
NEEDLE_ARGS=()
read_needles() {
  local line="" first=1
  NEEDLE_ARGS=()
  if [ -t 0 ]; then
    printf '%s\n' "Type the removed account's id, then each name it used (handle, display name), one per line; an empty line ends:" >&2
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -n "$line" ] || break
    if [ -n "$first" ]; then
      [[ "$line" =~ $ID_RE ]] || die "the first line is the removed account's id (letters, digits, _ and -)"
      first=""
    elif [ "${#line}" -lt 3 ]; then
      warn "a name shorter than 3 characters is not looked for (it would match almost anything)"
      continue
    fi
    NEEDLE_ARGS+=(-e "$line")
  done
  [ "${#NEEDLE_ARGS[@]}" -gt 0 ] || die "type the removed account's id when asked (on standard input), never on the command line: sudo logs the command line"
}

# names_removed <file>: 0 when the log names a removed account, 1 when not, 2 when it could not be read. Logs rotated
# with gzip are read, and xz, bzip2 and zstd ones when that tool is installed; a missing tool, a failed decompress or a
# format with no reader (lz4, compress) counts as unread (check or remove it by hand): the check fails closed.
names_removed() {
  local f="$1" n rc=0 tool=""
  case "$f" in
    *.gz) tool="gzip" ;;
    *.xz) tool="xz" ;;
    *.bz2) tool="bzip2" ;;
    *.zst) tool="zstd" ;;
    *.lz4 | *.Z) return 2 ;;
  esac
  if [ -n "$tool" ]; then
    command -v "$tool" >/dev/null 2>&1 || return 2
    n="$("$tool" -dc -- "$f" 2>/dev/null | LC_ALL=C grep -caF "${NEEDLE_ARGS[@]}"; exit "${PIPESTATUS[0]}")" || return 2
    [ "${n:-0}" -gt 0 ] && return 0
    return 1
  fi
  LC_ALL=C grep -qaF "${NEEDLE_ARGS[@]}" -- "$f" 2>/dev/null || rc=$?
  return "$rc"
}

# Anchors (docs/ops/PROFILE_LOCKS.md): one per profile path; one for no listed account is a removed profile's leftover.
check_anchors() {
  local wanted=() a id n=0 listing
  if [ -d "$LOCK_DIR" ]; then
    if ! listing="$(find "$LOCK_DIR" -mindepth 1 -maxdepth 1 -name '*.lock' -printf '%f\n' 2>/dev/null)"; then
      fail "anchors: could not read $(show "$LOCK_DIR") (run this with sudo)"
      return 0
    fi
    for id in "${ACC_IDS[@]}"; do wanted+=("$(printf '%s' "$REAL_PROFILES/$id" | sha256sum | cut -c1-64).lock"); done
    while IFS= read -r a; do
      [ -n "$a" ] || continue
      case " ${wanted[*]} " in *" $a "*) ;; *) n=$((n + 1)) ;; esac
    done <<<"$listing"
  fi
  if [ "$n" -eq 0 ]; then pass "anchors: no leftover profile anchor"; elif [ "$n" -eq 1 ]; then fail "anchors: 1 anchor belongs to no listed account"; else fail "anchors: $n anchors belong to no listed account"; fi
}

# Screenshots the worker saved (src/worker/main.ts, evidenceDir): any file left that is not empty fails. A count only,
# never a name or the content.
check_screenshots() {
  local dir="$DATA_DIR/evidence" n
  if [ ! -e "$dir" ]; then
    pass "screenshots: none (no screenshot folder)"
    return 0
  fi
  if ! readable_tree "$dir"; then
    fail "screenshots: could not read $(show "$dir") (run this with sudo)"
    return 0
  fi
  n="$(find -H "$dir" -type f ! -empty 2>/dev/null | wc -l | tr -d ' ')"
  if [ "$n" -eq 0 ]; then
    pass "screenshots: none left"
  elif [ "$n" -eq 1 ]; then
    fail "screenshots: 1 file left in $(show "$dir") (copy it off, step a, then privacy-sanitize.sh box --apply --evidence-copied)"
  else
    fail "screenshots: $n files left in $(show "$dir") (copy them off, step a, then privacy-sanitize.sh box --apply --evidence-copied)"
  fi
}

# The worker's journal and its side files, read as bytes: each row holds a whole command envelope (the account's
# handle, the listing, the read-back, a reply's text), so the removed account's id or a name anywhere in them fails.
# Read only: no SQLite here, so nothing is opened for writing.
check_journal() {
  local f files=() rc=0
  for f in "$DATA_DIR/journal.db" "$DATA_DIR/journal.db-wal" "$DATA_DIR/journal.db-shm" "$DATA_DIR/journal.db-journal"; do
    [ -e "$f" ] || continue
    if [ ! -f "$f" ] || [ ! -r "$f" ]; then
      fail "worker-journal: could not read $(show "$DATA_DIR/journal.db") (run this with sudo)"
      return 0
    fi
    files+=("$f")
  done
  if [ "${#files[@]}" -eq 0 ]; then
    pass "worker-journal: no journal on this box"
    return 0
  fi
  LC_ALL=C grep -qaF "${NEEDLE_ARGS[@]}" -- "${files[@]}" 2>/dev/null || rc=$?
  case "$rc" in
    0) fail "worker-journal: $(show "$DATA_DIR/journal.db") still holds rows naming a removed account (privacy-sanitize.sh box deletes them once each is settled)" ;;
    1) pass "worker-journal: no row names a removed account" ;;
    *) fail "worker-journal: could not read $(show "$DATA_DIR/journal.db") (run this with sudo)" ;;
  esac
}

# VM snapshots hold the disk as it was: one from before the sanitize still holds the owner's profile.
check_snapshots() {
  local epoch="$1" list="" vrc=0 xml name t count=0 bad=0 ct_re='<creationTime>([0-9]+)</creationTime>'
  if ! command -v virsh >/dev/null 2>&1; then
    fail "snapshots: no virsh here (run --on host on the G10 host, with sudo)"
    return 0
  fi
  list="$(virsh snapshot-list meta-lister-vm --name 2>/dev/null)" || vrc=$?
  if [ "$vrc" -ne 0 ]; then
    fail "snapshots: could not list the snapshots of meta-lister-vm (run this on the G10 host, with sudo)"
    return 0
  fi
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    count=$((count + 1))
    xml="$(virsh snapshot-dumpxml meta-lister-vm "$name" 2>/dev/null)" || xml=""
    t=""
    if [[ "$xml" =~ $ct_re ]]; then t="${BASH_REMATCH[1]}"; fi
    if [ -z "$t" ]; then
      fail "snapshots: $name: could not read when it was taken (check it by hand, or delete it: privacy-sanitize.sh snapshots)"
      bad=$((bad + 1))
    elif [ "$t" -lt "$epoch" ]; then
      fail "snapshots: $name was taken before the sanitize (delete it: privacy-sanitize.sh snapshots)"
      bad=$((bad + 1))
    fi
  done <<<"$list"
  [ "$bad" -gt 0 ] || pass "snapshots: $count, none taken before the sanitize"
}

# Settings that still name the removed account.
check_config() {
  local places=() f out="" crc=0 cfg=0
  for f in "$DROPIN_DIR" "$FS_ROOT/etc/systemd/system/meta-lister-worker.service" "$FS_ROOT/etc/meta-lister" "$FS_ROOT/etc/environment"; do
    if [ -e "$f" ]; then places+=("$f"); fi
  done
  for f in "$FS_ROOT"/etc/default/meta-lister*; do
    if [ -e "$f" ]; then places+=("$f"); fi
  done
  if [ "${#places[@]}" -gt 0 ]; then
    out="$(grep -rlF "${NEEDLE_ARGS[@]}" -- "${places[@]}" 2>/dev/null)" || crc=$?
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      fail "config: $(show "$f") names a removed account"
      cfg=$((cfg + 1))
    done <<<"$out"
    if [ "$crc" -ge 2 ]; then
      fail "config: could not read every settings file (run this with sudo)"
      cfg=$((cfg + 1))
    fi
  fi
  [ "$cfg" -gt 0 ] || pass "config: no setting names a removed account"
}

# Logs: every file under /var/log as text (gzip ones unpacked), and the journal through journalctl only: its binary
# files under /var/log/journal are never read or written as text. A count only, never the lines.
check_logs() {
  local logs=0 f lrc lines="" jrc=0 dir="$FS_ROOT/var/log"
  if [ ! -d "$dir" ]; then
    fail "logs: no /var/log here"
    logs=$((logs + 1))
  else
    if ! find "$dir" -path "$dir/journal" -prune -o -print >/dev/null 2>&1; then
      fail "logs: could not list every folder under /var/log (run this with sudo)"
      logs=$((logs + 1))
    fi
    while IFS= read -r -d '' f; do
      lrc=0
      names_removed "$f" || lrc=$?
      case "$lrc" in
        0) fail "logs: $(show "$f") names a removed account" ;;
        1) continue ;;
        *) fail "logs: could not read $(show "$f") (run this with sudo; a log compressed in another format than gzip: check or remove it by hand)" ;;
      esac
      logs=$((logs + 1))
    done < <(find "$dir" -path "$dir/journal" -prune -o -type f -print0 2>/dev/null)
  fi
  if ! command -v journalctl >/dev/null 2>&1; then
    fail "logs: no journalctl here, so the journal was not read"
    logs=$((logs + 1))
  else
    # -o export: every field of every entry (the message, and the command line, unit and user fields too).
    lines="$(journalctl --no-pager -o export 2>/dev/null | LC_ALL=C grep -caF "${NEEDLE_ARGS[@]}"; exit "${PIPESTATUS[0]}")" || jrc=$?
    if [ "$jrc" -ne 0 ]; then
      fail "logs: could not read the journal (run this with sudo)"
      logs=$((logs + 1))
    elif [ "${lines:-0}" -gt 0 ]; then
      if [ "$lines" -eq 1 ]; then fail "logs: the journal names a removed account (1 line)"; else fail "logs: the journal names a removed account ($lines lines)"; fi
      logs=$((logs + 1))
    fi
  fi
  [ "$logs" -gt 0 ] || pass "logs: no log names a removed account"
}

# The shipping privacy gate, read only. It runs twice: --on vm in the worker VM (profiles, anchors, screenshots, the
# worker's journal, settings, logs) and --on host on the G10 host (snapshots, settings, logs); each prints NOT HERE for
# the items the other place checks.
check_privacy() {
  local id bad=() fb=() ext=() why epoch
  case "$ON" in
    vm | host) ;;
    *) die "give --on vm (in the worker VM) or --on host (on the G10 host): the gate runs in both places" ;;
  esac
  [ -n "$ACCOUNTS" ] || die "give --accounts FILE: the clean Pilot Dealer staff accounts, each PENDING_ENROLLMENT"
  [ -n "$SANITIZED_AT" ] || die "give --sanitized-at TIME: the time privacy-sanitize.sh box printed (UTC, like 2026-11-20T10:00:00Z)"
  [[ "$SANITIZED_AT" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die "--sanitized-at takes a UTC time like 2026-11-20T10:00:00Z"
  epoch="$(date -u -d "$SANITIZED_AT" +%s)" || die "--sanitized-at: not a valid time"
  read_accounts "$ACCOUNTS"
  read_needles

  if [ "$ON" = vm ]; then
    if profiles_place "profiles, facebook-data, extension-storage, screenshots, worker-journal"; then
      while IFS= read -r id; do
        [ -n "$id" ] || continue
        if ! listed "$id"; then
          bad+=("$id is not a listed clean profile")
        elif [ "$(status_of "$id")" != PENDING_ENROLLMENT ]; then
          bad+=("$id is listed as $(status_of "$id"), not PENDING_ENROLLMENT")
        fi
        why="$(signed_in_reasons "$PROFILES_DIR/$id")"
        if [ -n "$why" ]; then fb+=("$id ($why)"); fi
        if extension_storage "$PROFILES_DIR/$id"; then ext+=("$id"); fi
      done < <(profile_dirs)
      for id in "${ACC_IDS[@]}"; do
        if [ "$(status_of "$id")" != PENDING_ENROLLMENT ]; then bad+=("$id is listed as $(status_of "$id"), not PENDING_ENROLLMENT"); fi
      done
      if [ "${#bad[@]}" -eq 0 ]; then pass "profiles: only listed PENDING_ENROLLMENT profiles"; else fail "profiles: $(printf '%s; ' "${bad[@]}" | sed 's/; $//')"; fi
      if [ "${#fb[@]}" -eq 0 ]; then pass "facebook-data: no profile holds Facebook or Google sign-in data"; else fail "facebook-data: $(printf '%s; ' "${fb[@]}" | sed 's/; $//')"; fi
      if [ "${#ext[@]}" -eq 0 ]; then pass "extension-storage: no profile holds extension storage"; else fail "extension-storage: $(printf '%s, ' "${ext[@]}" | sed 's/, $//') (a licence activation may be inside)"; fi
      check_screenshots
      check_journal
    fi
    check_anchors
    echo "NOT HERE snapshots: checked on the G10 host (--on host)"
  else
    echo "NOT HERE profiles, facebook-data, extension-storage, anchors, screenshots, worker-journal: checked in the worker VM (--on vm)"
    check_snapshots "$epoch"
  fi
  check_config
  check_logs
}

run_check() {
  local name="$CHECK"
  # The worker's data folder, the journal and libvirt need root: without sudo a check would read nothing and pass.
  case "$CHECK" in profiles | privacy | all) require_root ;; esac
  case "$CHECK" in
    secrets) report_secrets || PROBLEMS=$((PROBLEMS + 1)) ;;
    profiles) check_profiles ;;
    privacy)
      check_privacy
      name="privacy ($ON)"
      ;;
    all)
      [ -n "$ACCOUNTS" ] || die "--check all needs --accounts FILE (the box's salesperson accounts): it checks the secrets and the profiles"
      report_secrets || PROBLEMS=$((PROBLEMS + 1))
      check_profiles
      ;;
  esac
  if [ "$PROBLEMS" -eq 0 ]; then
    echo "check $name: PASS"
    exit 0
  fi
  echo "check $name: FAIL ($PROBLEMS problem$([ "$PROBLEMS" -eq 1 ] || echo s))"
  exit 1
}

# --- Steps ------------------------------------------------------------------------------------------------------------
need_script() {
  [ -f "$OPS/$1" ] || die "$OPS/$1 is missing. The release does not carry ops/net yet: copy ops/net from the repo (docs/ops/G10_OFFSITE.md)"
}
STEP=0
step() {
  STEP=$((STEP + 1))
  if [ "$STEP" -lt "$FROM" ]; then
    log "step $STEP skipped (--from $FROM): $1"
    return 1
  fi
  log "step $STEP: $1"
  return 0
}
# enroll <script> <tailnet name>: asks for the one-off tailnet key and hands it to the enroll script on standard input.
# The key stays in one shell variable for this call only; it is never an argument, a file or a log line.
enroll() {
  local script="$1" name="$2" key=""
  if [ -t 0 ]; then
    read -r -s -p "One-off tailnet key for $name (from the owner; press Enter if already enrolled): " key || true
    echo >&2
  else
    IFS= read -r key || true
  fi
  if [ -z "$key" ]; then
    bash "$OPS/$script" --hostname "$name" --auth-key-stdin </dev/null || die "tailnet enrollment of $name failed (with no key it only passes when already enrolled)"
    return 0
  fi
  [[ "$key" == tskey-* ]] || {
    key=""
    die "that does not look like a tailnet key (it starts with tskey-)"
  }
  printf '%s\n' "$key" | bash "$OPS/$script" --hostname "$name" --auth-key-stdin || {
    key=""
    die "tailnet enrollment of $name failed"
  }
  key=""
}
before_run() {
  local f
  scan_secrets
  if [ "${#SECRET_FILES[@]}" -gt 0 ]; then
    for f in "${SECRET_FILES[@]}"; do echo "FAIL secrets: $f holds a tailnet key or pairing code"; done
    refuse "a tailnet key or pairing code is stored where an image or a second box would copy it: remove it first"
  fi
}
after_run() {
  local f
  scan_secrets
  if [ "${#SECRET_FILES[@]}" -gt 0 ]; then
    for f in "${SECRET_FILES[@]}"; do echo "FAIL secrets: $f holds a tailnet key or pairing code"; done
    die "a step stored a tailnet key or pairing code on the box: remove it before shipping (the files are named above)"
  fi
  echo "PASS secrets: nothing reusable holds a key or code"
}

run_host() {
  [ -n "$BOX" ] || die "give --box NAME, for example --box pilotdealer-1"
  [ -n "$SSH_KEY_FILE" ] || die "give --ssh-key-file FILE (the public keys allowed into the VM)"
  require_root
  [ -f "$SSH_KEY_FILE" ] || die "ssh key file not found: $SSH_KEY_FILE"
  need_script net/enroll-host.sh
  before_run
  log "prepare-box v$PREP_VERSION, host of box $BOX"
  if step "host setup (setup-host.sh)"; then
    local rc=0
    bash "$OPS/host/setup-host.sh" "${GROW[@]}" </dev/null || rc=$?
    if [ "$rc" -eq "$REBOOT_NEEDED_EXIT" ]; then
      # Stop here, so the VM and the network report come from the kernel the box ships with. Every step of
      # setup-host.sh checks before it changes anything, so the same command picks up where it stopped.
      after_run
      log "reboot the host now (sudo reboot), then run the same prepare-box.sh host command again"
      exit "$REBOOT_NEEDED_EXIT"
    fi
    [ "$rc" -eq 0 ] || die "setup-host.sh failed"
  fi
  if step "worker VM (create-vm.sh)"; then bash "$OPS/host/create-vm.sh" --ssh-key-file "$SSH_KEY_FILE" </dev/null || die "create-vm.sh failed"; fi
  if step "tailnet identity dreidas-$BOX-host (enroll-host.sh)"; then enroll net/enroll-host.sh "dreidas-$BOX-host"; fi
  if step "network report (check-network.sh)"; then bash "$OPS/host/check-network.sh" </dev/null || warn "check-network.sh did not finish; read its output"; fi
  if step "host record (record-host.sh)"; then bash "$OPS/host/record-host.sh" </dev/null || die "record-host.sh failed"; fi
  after_run
  log "host of box $BOX ready. Next, in the VM: sudo bash prepare-box.sh vm --box $BOX ..."
}

run_vm() {
  local id_file="$DATA_DIR/identity.json" paired=""
  [ -n "$BOX" ] || die "give --box NAME, for example --box pilotdealer-1"
  [ -n "$RELEASE" ] || die "give --release FILE.tar.gz"
  [ -n "$CLOUD" ] || die "give --cloud URL (where the VM pairs)"
  [ -n "$TAILNET_URL" ] || die "give --tailnet-url https://<cloudhost>.<tailnet>.ts.net:9444"
  [ -n "$DEALERSHIP" ] || die "give --dealership ID (the dealership this box goes to)"
  [[ "$DEALERSHIP" =~ $ID_RE ]] || die "--dealership takes a dealership id"
  require_root
  [ -f "$RELEASE" ] || die "release not found: $RELEASE"
  need_script net/enroll-vm.sh
  need_script net/set-worker-cloud-url.sh
  if [ -n "$ACCOUNTS" ]; then read_accounts "$ACCOUNTS"; fi
  before_run
  log "prepare-box v$PREP_VERSION, worker VM of box $BOX for dealership $DEALERSHIP"
  if step "worker install (install-worker.sh)"; then bash "$OPS/vm/install-worker.sh" "$RELEASE" </dev/null || die "install-worker.sh failed"; fi
  if step "tailnet identity dreidas-$BOX-vm (enroll-vm.sh)"; then enroll net/enroll-vm.sh "dreidas-$BOX-vm"; fi
  if step "pairing (pair-worker.sh)"; then
    if [ -f "$id_file" ]; then
      log "already paired ($(show "$id_file") exists): pairing skipped"
    else
      log "Type the pairing code made for dealership $DEALERSHIP when asked (it works once, for 15 minutes)."
      bash "$OPS/vm/pair-worker.sh" --cloud "$CLOUD" --name "dreidas-$BOX-vm" || die "pair-worker.sh failed"
    fi
  fi
  if [ -f "$id_file" ]; then
    paired="$(sed -n 's/^ *"dealership_id": *"\([^"]*\)".*/\1/p' "$id_file" | head -n 1)"
    [ "$paired" = "$DEALERSHIP" ] || die "this VM is paired to dealership ${paired:-unknown}, not $DEALERSHIP: revoke the device in the cloud, then pair again with a code made for $DEALERSHIP (docs/ops/RESCUE.md)"
    log "dealership $DEALERSHIP: matches the pairing"
  fi
  if step "cloud address over the tailnet (set-worker-cloud-url.sh)"; then
    bash "$OPS/net/set-worker-cloud-url.sh" tailnet --url "$TAILNET_URL" </dev/null || die "set-worker-cloud-url.sh failed"
    bash "$OPS/net/set-worker-cloud-url.sh" status </dev/null || die "set-worker-cloud-url.sh status failed"
  fi
  if [ -n "$ACCOUNTS" ]; then
    PROBLEMS=0
    check_profiles
    [ "$PROBLEMS" -eq 0 ] || die "a salesperson profile is not clean (above)"
  fi
  after_run
  log "worker VM of box $BOX ready. Next: sudo bash prepare-box.sh manifest --box $BOX --preparer NAME"
}

json_value() { sed -n "s/^ *\"$1\": *\"\{0,1\}\([^\",]*\)\"\{0,1\},\{0,1\} *$/\1/p" "$2" 2>/dev/null | head -n 1; }

run_manifest() {
  local rel="${RELEASE_JSON:-$FS_ROOT/opt/meta-lister-platform/current/RELEASE.json}" id_file="$DATA_DIR/identity.json"
  local name version sha tree device dealer text v
  [ -n "$BOX" ] || die "give --box NAME"
  [ -n "$PREPARER" ] || die "give --preparer NAME (who prepared the box)"
  [[ "$PREPARER" =~ ^[A-Za-z][A-Za-z\ .\'-]{0,60}$ ]] || die "--preparer takes a person's name"
  [ -f "$rel" ] || die "release record not found: $rel (install the worker first)"
  name="$(json_value name "$rel")"
  version="$(json_value version "$rel")"
  sha="$(json_value git_sha "$rel")"
  tree="$(sed -n 's/^ *"tree_sha256": *"\([0-9a-f]\{64\}\)".*/\1/p' "$rel" | head -n 1)"
  device="not paired here" dealer="not paired here"
  if [ -f "$id_file" ]; then
    device="$(json_value device_id "$id_file")"
    dealer="$(json_value dealership_id "$id_file")"
  fi
  for v in "$name" "$version" "$sha" "$device" "$dealer"; do
    [[ "$v" =~ ^[A-Za-z0-9._\ -]*$ ]] || die "the release record or identity holds an unexpected value: manifest not written"
  done
  text="Dreidas box shipping manifest (prepare-box.sh v$PREP_VERSION): ids and versions only
box: $BOX
release: ${name:-unknown}
release version: ${version:-unknown} (git ${sha:-unknown})
extension tree sha256: ${tree:-none (no extension in this release)}
worker version: ${version:-unknown}
tailnet device: dreidas-$BOX-vm (host: dreidas-$BOX-host)
device id: ${device:-unknown}
dealership id: ${dealer:-unknown}
date: $(date -u +%Y-%m-%dT%H:%M:%SZ)
preparer: $PREPARER"
  if printf '%s\n' "$text" | grep -iE -- "$TSKEY_RE|PRIVATE KEY|$CODE_RE" >/dev/null; then refuse "the manifest would hold a key or code: not written"; fi
  OUT="${OUT:-./dreidas-$BOX-manifest.txt}"
  printf '%s\n' "$text" >"$OUT"
  printf '%s\n' "$text"
  log "manifest written to $OUT"
}

run_plan() {
  cat <<EOF
prepare-box.sh v$PREP_VERSION: the box preparation in order (docs/ops/BOX_PREP.md). Nothing here runs a step.
1. On the G10 host: sudo bash prepare-box.sh host --box <box> --ssh-key-file <keys.pub> [--grow-root]
   1 host/setup-host.sh   2 host/create-vm.sh   3 net/enroll-host.sh (key typed when asked)
   4 host/check-network.sh (USB Ethernet and Wi-Fi report)   5 host/record-host.sh
2. In the worker VM: sudo bash prepare-box.sh vm --box <box> --release <tarball> --cloud <url> --tailnet-url <url> --dealership <id>
   1 vm/install-worker.sh   2 net/enroll-vm.sh (key typed when asked)   3 vm/pair-worker.sh (code typed when asked)
   then the dealership check, 4 net/set-worker-cloud-url.sh tailnet and status, the profile check
3. In the worker VM: sudo bash prepare-box.sh manifest --box <box> --preparer <name>
4. Shipping privacy gate, after the owner's live tests: host/privacy-sanitize.sh plan, then its steps a) to g),
   ending with sudo bash prepare-box.sh --check privacy --on vm in the VM and --on host on the G10 host (the removed
   account's id typed when asked). Shipping waits only on the SHIP READY lines.
Each run starts and ends with a secret scan: a tailnet key or pairing code stored in ops, docs, settings, the VM seed
or shell history stops it.
EOF
}

case "$MODE" in
  --check) run_check ;;
  plan) run_plan ;;
  host) run_host ;;
  vm) run_vm ;;
  manifest) run_manifest ;;
  "" | -h | --help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//' ;;
  *) die "unknown mode: $MODE (see --help)" ;;
esac
