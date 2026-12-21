#!/usr/bin/env bash
# Usage: bash scan.sh [--backup <backup folder>] <folder> [<folder> ...]
# The evidence secret scan (scripts/pilot-secret-scan.ts) on the Option 1b machine, before evidence leaves it: in a
# one-off container of the running cloud's image with no network, every folder mounted read-only. Known secrets are the
# testmarket token from secrets.env (passed by name) and every token the cloud issued, read from a copy of the backup's
# pglite folder, never from the live data folder. Default backup: the newest one backup.log marks "ok"; a newer folder
# without that line is skipped, as backup.sh may still be copying it. Folder <n> shows up as /scan/<n>-<name> in the
# findings (listed first). Prints folder, file, line and kind per finding, never the secret.
# Exit codes (the scanner's): 0 nothing found, 1 findings, 2 usage.
set -euo pipefail
P="$HOME/meta-lister-pilot"
USAGE="Usage: bash scan.sh [--backup <backup folder>] <folder> [<folder> ...]"
usage() {
  echo "$1" >&2
  echo "$USAGE" >&2
  exit 2
}

BACKUP=""
FOLDERS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    --backup)
      { [ $# -ge 2 ] && [ -n "$2" ]; } || usage "--backup needs a folder"
      BACKUP="$2"
      shift 2
      ;;
    --backup=*)
      BACKUP="${1#--backup=}"
      [ -n "$BACKUP" ] || usage "--backup needs a folder"
      shift
      ;;
    --)
      shift
      FOLDERS+=("$@")
      break
      ;;
    -*) usage "unknown option: $1" ;;
    *)
      FOLDERS+=("$1")
      shift
      ;;
  esac
done
[ "${#FOLDERS[@]}" -gt 0 ] || usage "give at least one folder to scan"

# Absolute paths, from the folder this was started in. docker -v splits on ':', so a path holding one is refused.
abs_dir() { (cd -- "$1" && pwd -P); }
mountable() { case "$1" in *:*) usage "cannot mount a path with ':' in it: $1" ;; esac; }
MOUNTS=()
SCAN=()
SHOWN=()
n=0
for f in "${FOLDERS[@]}"; do
  [ -d "$f" ] || usage "no such folder: $f"
  a="$(abs_dir "$f")" || usage "cannot open folder: $f"
  mountable "$a"
  n=$((n + 1))
  name="$(basename "$a")"
  name="$n-${name//[^A-Za-z0-9._-]/_}"
  MOUNTS+=(-v "$a:/scan/$name:ro")
  SCAN+=("/scan/$name")
  SHOWN+=("/scan/$name is $a")
done

if [ -z "$BACKUP" ]; then
  # backup.sh logs "<date> backup backups/<YYYYmmdd-HHMMSS> ok" only once the copy is complete.
  latest=""
  if [ -f "$P/backup.log" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in *" backup backups/"*" ok") ;; *) continue ;; esac
      ts="${line##* backup backups/}"
      ts="${ts% ok}"
      [[ "$ts" =~ ^[0-9]{8}-[0-9]{6}$ ]] || continue
      [ -d "$P/backups/$ts" ] || continue
      if [ -z "$latest" ] || [ "${ts//-/}" -gt "${latest//-/}" ]; then latest="$ts"; fi
    done <"$P/backup.log"
  fi
  [ -n "$latest" ] || usage "no finished backup in $P/backup.log: give --backup <backup folder>"
  BACKUP="$P/backups/$latest"
fi
[ -d "$BACKUP" ] || usage "no such backup folder: $BACKUP"
BACKUP="$(abs_dir "$BACKUP")" || usage "cannot open backup folder: $BACKUP"
mountable "$BACKUP"
[ -d "$BACKUP/pglite" ] || usage "no pglite folder in $BACKUP"

cd "$P"
IMAGE="$(docker inspect -f '{{.Config.Image}}' meta-lister-cloud)"
set -a
# shellcheck source=/dev/null
. ./secrets.env
set +a
echo "[meta-lister] backup $BACKUP"
for line in "${SHOWN[@]}"; do echo "[meta-lister] $line"; done
exec docker run --rm --init --network none --user "$(id -u):$(id -g)" -v "$BACKUP:/backup:ro" "${MOUNTS[@]}" \
  -e TESTMARKET_CONTROL_TOKEN "$IMAGE" node --import tsx scripts/pilot-secret-scan.ts --backup /backup "${SCAN[@]}"
