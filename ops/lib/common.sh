#!/usr/bin/env bash
# Shared helpers for the Dreidas ops scripts (G10 host and worker VM). Source it, do not run it:
#   source "$SCRIPT_DIR/../lib/common.sh"
# Messages are plain words. Nothing here ever prints a secret or the content of a file it rejects.

log() { printf '[meta-lister] %s\n' "$*"; }
warn() { printf '[meta-lister] WARNING: %s\n' "$*" >&2; }
die() {
  printf '[meta-lister] ERROR: %s\n' "$*" >&2
  exit 1
}

require_root() {
  [ "$(id -u)" -eq 0 ] || die "run this with sudo, for example: sudo bash $0"
}

# require_ubuntu_2404 [os-release file]: the file defaults to /etc/os-release (the stub tests give their own).
require_ubuntu_2404() {
  local file="${1:-/etc/os-release}" id="" version=""
  if [ -r "$file" ]; then
    id="$(. "$file" && printf '%s' "${ID:-}")"
    version="$(. "$file" && printf '%s' "${VERSION_ID:-}")"
  fi
  [ "$id" = "ubuntu" ] && [ "$version" = "24.04" ] || die "this script is for Ubuntu 24.04 LTS (found: ${id:-unknown} ${version:-unknown})"
}

# Ubuntu 24.04's hardware-enablement kernel: the G10's built-in RTL8125D Ethernet port needs it (docs/ops/G10_NETWORK.md).
HWE_KERNEL_PACKAGE=linux-generic-hwe-24.04
# A host script's exit code for "every step is done, but reboot into the new kernel, then run it again".
# Exit 1 stays "failed" and 2 "refused".
REBOOT_NEEDED_EXIT=3

# newest_installed_kernel [boot folder]: prints the newest installed generic kernel, as uname -r names it (for example
# 7.0.0-44-generic), from the vmlinuz files in /boot; prints nothing when there is none. The stub tests give a folder.
newest_installed_kernel() {
  local boot="${1:-/boot}" f names=()
  for f in "$boot"/vmlinuz-*-generic; do
    [ -e "$f" ] || continue
    f="${f##*/}"
    names+=("${f#vmlinuz-}")
  done
  [ "${#names[@]}" -gt 0 ] || return 0
  printf '%s\n' "${names[@]}" | sort -V | tail -n 1
}

# need_value <option> <value>: prints the value, or stops when the option was given without one.
need_value() {
  [ -n "${2:-}" ] || die "$1 needs a value (see --help)"
  printf '%s' "$2"
}

# download <https-url> <file>: HTTPS only (also for redirects), 3 retries; the file only appears once complete.
download() {
  local url="$1" file="$2"
  curl -fL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 5 -o "$file.part" "$url" || die "download failed: $url"
  mv -f "$file.part" "$file"
}

# host_of <url>: the host name in an http(s) URL.
host_of() {
  local h="${1#*://}"
  h="${h%%/*}"
  h="${h##*@}"
  printf '%s' "${h%%:*}"
}

# check_downloads <what> <urls> [<what> <urls>]...: run before an install changes anything. <urls> is one URL, or
# several separated by spaces when any one of them is enough (mirrors). One short request each (5 s to connect, 10 s in
# all); any HTTP answer counts, even an error page, because only the connection matters here. Stops with one line that
# names every host that did not answer.
check_downloads() {
  local what urls url ok missing=()
  while [ $# -ge 2 ]; do
    what="$1" urls="$2"
    shift 2
    ok=""
    for url in $urls; do
      if curl -sS -o /dev/null -I --connect-timeout 5 --max-time 10 "$url" >/dev/null 2>&1; then
        ok="$url"
        break
      fi
    done
    if [ -n "$ok" ]; then
      log "   reachable: $(host_of "$ok") ($what)"
    else
      local hosts=() u
      for u in $urls; do hosts+=("$(host_of "$u")"); done
      local joined="${hosts[*]}"
      missing+=("${joined// / or } ($what)")
    fi
  done
  if [ ${#missing[@]} -gt 0 ]; then
    local list
    list="$(printf '%s, ' "${missing[@]}")"
    die "cannot reach ${list%, }. Nothing was changed: check the internet connection, DNS and any proxy, then run this again"
  fi
}

# verify_sha256 <checksum list> <file>
# Finds the file's line in a list like Ubuntu's SHA256SUMS ("<hash> *name") or nodejs.org's SHASUMS256.txt
# ("<hash>  name") and checks the file against it. Stops if the file is missing from the list, listed twice, or differs.
verify_sha256() {
  local sums="$1" file="$2" name lines count
  [ -f "$sums" ] || die "checksum list not found: $sums"
  [ -f "$file" ] || die "file to check not found: $file"
  name="$(basename "$file")"
  lines="$(awk -v n="$name" '$2 == n || $2 == "*" n' "$sums")"
  count="$(printf '%s\n' "$lines" | grep -c . || true)"
  [ "$count" -eq 1 ] || die "expected exactly one checksum line for $name in $sums, found $count"
  if ! (cd "$(dirname "$file")" && printf '%s\n' "$lines" | sha256sum -c --status -); then
    die "checksum mismatch for $name: do not use this file"
  fi
  log "checksum OK: $name"
}

# validate_ssh_keys <file>: prints how many public keys the file holds. Refuses private keys, any other text and files
# without a key. Lines starting with # and blank lines are skipped.
validate_ssh_keys() {
  local file="$1" line n=0 count=0
  [ -f "$file" ] || die "SSH public key file not found: $file"
  if grep -q 'PRIVATE KEY' "$file"; then
    die "$file holds a PRIVATE key. Give the public key file (the one ending in .pub) instead."
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line="${line%$'\r'}"
    case "$line" in
      '' | '#'*) continue ;;
      'ssh-ed25519 '* | 'ssh-rsa '* | 'ecdsa-sha2-nistp256 '* | 'ecdsa-sha2-nistp384 '* | 'ecdsa-sha2-nistp521 '* | 'sk-ssh-ed25519@openssh.com '*)
        count=$((count + 1))
        ;;
      *) die "line $n is not an SSH public key in $file" ;;
    esac
  done <"$file"
  [ "$count" -ge 1 ] || die "no SSH public key found in $file"
  printf '%s\n' "$count"
}
