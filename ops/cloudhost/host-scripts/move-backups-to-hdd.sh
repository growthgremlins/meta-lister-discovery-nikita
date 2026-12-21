#!/usr/bin/env bash
# Usage: bash move-backups-to-hdd.sh copy|swap|cleanup|status
# Moves the pilot cloud backups from the SSD (~/meta-lister-pilot/backups, on /dev/sda2 with data/) to the second disk
# (/dev/sdb1, ext4, UUID 00000000-..., mounted at /srv/data by /etc/fstab), in three separate steps:
#   copy     copy every backup folder to /srv/data/meta-lister/backups and check it: a pre-upgrade-* folder against the
#            SHA256SUMS manifest written when it was made; a folder without one (the 6-hourly backups) against a manifest
#            made now from the SSD copy, which is then stored beside the HDD copy. File count and byte total must match.
#            Nothing is deleted and nothing the scripts use is changed. Safe to run again: checked folders are skipped.
#   swap     with every SSD folder copied and checked, and no backup, upgrade, compaction or rollback running:
#            ~/meta-lister-pilot/backups -> backups.ssd-old, and backups becomes a symlink to the HDD folder. Every
#            script reaches the backups through $P/backups, so backup.sh, upgrade-cloud.sh, rollback-cloud.sh,
#            restore.sh and prune-backups.sh all use the HDD from then on. If the HDD is not mounted the symlink points
#            at nothing and /srv/data is a root-owned empty folder: a backup fails instead of filling the SSD.
#   cleanup  check every HDD copy again from the disk itself (the page cache is dropped per file first, so a copy that
#            only exists in memory cannot pass), then delete backups.ssd-old.
# Everything goes to ~/meta-lister-pilot/move-backups-to-hdd.log. Exit 0 done, 1 a check failed, 2 refused.
set -euo pipefail
umask 077

P="$HOME/meta-lister-pilot"
UUID="00000000-0000-4000-8000-0000000000d1"
MNT="/srv/data"
ROOT="$MNT/meta-lister"
DST="$ROOT/backups"
INCOMING="$ROOT/incoming"
LEDGER="$ROOT/moved-from-ssd.list"
LOG="$P/move-backups-to-hdd.log"
SRC="$P/backups"
OLD="$P/backups.ssd-old"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG"; }
refuse() {
  log "REFUSED: $*"
  exit 2
}
drive_ok() { mountpoint -q "$MNT" && [ "$(findmnt -no UUID "$MNT")" = "$UUID" ]; }
manifest_of() { (cd "$1" && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum); }
files_of() { (cd "$1" && find . -type f ! -path ./SHA256SUMS | wc -l | tr -d ' '); }
bytes_of() { (cd "$1" && find . -type f ! -path ./SHA256SUMS -printf '%s\n' | awk '{ s += $1 } END { print s + 0 }'); }
# verify_dir <dir>: SHA256SUMS lists every file and every file matches (as cloud-lib.sh verify_manifest).
verify_dir() {
  local dir="$1" listed files
  [ -s "$dir/SHA256SUMS" ] || return 1
  (cd "$dir" && sha256sum -c --strict --quiet SHA256SUMS >/dev/null 2>&1) || return 1
  listed="$(wc -l <"$dir/SHA256SUMS")"
  files="$(files_of "$dir")"
  [ "$((listed))" -eq "$((files))" ]
}
# verify_from_disk <dir>: the same check, reading each file only after dropping its cached pages.
verify_from_disk() {
  python3 - "$1" <<'PY'
import hashlib, os, sys
d = sys.argv[1]
bad = 0
n = 0
with open(os.path.join(d, "SHA256SUMS")) as f:
    for line in f:
        want, path = line.rstrip("\n").split("  ", 1)
        p = os.path.join(d, path)
        fd = os.open(p, os.O_RDONLY)
        try:
            os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
            h = hashlib.sha256()
            while True:
                b = os.read(fd, 8 << 20)
                if not b:
                    break
                h.update(b)
        finally:
            os.close(fd)
        n += 1
        if h.hexdigest() != want:
            bad += 1
            print("MISMATCH " + path, file=sys.stderr)
listed = n
files = sum(len([x for x in fs]) for _, _, fs in os.walk(d)) - 1
sys.exit(0 if bad == 0 and listed == files else 1)
PY
}
in_ledger() { [ -f "$LEDGER" ] && grep -qx "$1" "$LEDGER"; }
busy() {
  crontab -l 2>/dev/null | grep '^[^#]*meta-lister-pilot/backup\.sh' >/dev/null || {
    echo "the backup cron line is paused (an upgrade, compaction or rollback is running)"
    return 0
  }
  if pgrep -f 'upgrade-cloud\.sh|rollback-cloud\.sh|compact-cloud-db\.sh|restore\.sh|meta-lister-pilot/backup\.sh' >/dev/null; then
    echo "a backup, upgrade, compaction, rollback or restore is running"
    return 0
  fi
  return 1
}

cmd="${1:-}"
case "$cmd" in
copy)
  drive_ok || refuse "$MNT is not the second disk (UUID $UUID) or is not mounted"
  [ -d "$SRC" ] && [ ! -L "$SRC" ] || refuse "$SRC is not the SSD folder (already swapped?)"
  mkdir -p "$DST" "$INCOMING"
  chmod 700 "$ROOT" "$DST" "$INCOMING"
  printf '%s\n' "$UUID" >"$ROOT/BACKUP_DRIVE_UUID"
  log "copy: $(ls -1 "$SRC" | wc -l) folders, $(du -sh "$SRC" | cut -f1) in $SRC; $(df -h --output=avail "$MNT" | tail -1 | tr -d ' ') free on $MNT"
  failed=0
  for path in "$SRC"/*/; do
    name="$(basename "$path")"
    if in_ledger "$name"; then
      log "skip $name (copied and checked before)"
      continue
    fi
    rm -rf -- "${INCOMING:?}/$name"
    t0=$(date +%s)
    nice -n 10 rsync -a --bwlimit=100M "$SRC/$name/" "$INCOMING/$name/"
    t1=$(date +%s)
    if [ -f "$SRC/$name/SHA256SUMS" ]; then
      how="manifest written when the backup was made"
    else
      manifest_of "$SRC/$name" >"$INCOMING/$name/SHA256SUMS"
      touch -r "$SRC/$name" "$INCOMING/$name"
      how="manifest made now from the SSD copy"
    fi
    sf="$(files_of "$SRC/$name")"
    sb="$(bytes_of "$SRC/$name")"
    df_="$(files_of "$INCOMING/$name")"
    db="$(bytes_of "$INCOMING/$name")"
    if [ "$sf" = "$df_" ] && [ "$sb" = "$db" ] && verify_dir "$INCOMING/$name"; then
      [ ! -e "$DST/$name" ] || rm -rf -- "${DST:?}/$name"
      mv -- "$INCOMING/$name" "$DST/$name"
      printf '%s\n' "$name" >>"$LEDGER"
      secs=$((t1 - t0))
      [ "$secs" -gt 0 ] || secs=1
      log "copied $name: $df_ files, $db bytes, ${secs}s ($((db / secs / 1048576)) MB/s), checked against the $how"
    else
      failed=$((failed + 1))
      log "CHECK FAILED $name: SSD $sf files $sb bytes, HDD $df_ files $db bytes (left in $INCOMING/$name, SSD copy untouched)"
    fi
  done
  log "copy done: $(wc -l <"$LEDGER") folders on the HDD, $failed failed; $(df -h --output=avail "$MNT" | tail -1 | tr -d ' ') free on $MNT"
  [ "$failed" -eq 0 ] || exit 1
  ;;
swap)
  drive_ok || refuse "$MNT is not the second disk or is not mounted"
  [ -d "$SRC" ] && [ ! -L "$SRC" ] || refuse "$SRC is not the SSD folder (already swapped?)"
  [ ! -e "$OLD" ] || refuse "$OLD exists already"
  if why="$(busy)"; then refuse "$why"; fi
  for path in "$SRC"/*/; do
    name="$(basename "$path")"
    in_ledger "$name" && [ -d "$DST/$name" ] || refuse "$name is not copied and checked yet: run copy again first"
  done
  mv -- "$SRC" "$OLD"
  ln -s "$DST" "$SRC"
  log "swapped: $SRC -> $(readlink "$SRC"); the SSD folders wait in $OLD for cleanup"
  ;;
cleanup)
  drive_ok || refuse "$MNT is not the second disk or is not mounted"
  [ -L "$SRC" ] && [ "$(readlink -f "$SRC")" = "$DST" ] || refuse "$SRC is not the symlink to $DST (run swap first)"
  [ -d "$OLD" ] || refuse "no $OLD to clean up"
  sync -f "$DST"
  for path in "$OLD"/*/; do
    name="$(basename "$path")"
    [ -d "$DST/$name" ] || refuse "$name is on the SSD only: not deleting anything"
    if verify_from_disk "$DST/$name"; then
      log "re-checked from disk: $name"
    else
      refuse "$name on the HDD does not match its manifest when read from disk: not deleting anything"
    fi
  done
  before="$(df -h --output=avail "$P" | tail -1 | tr -d ' ')"
  rm -rf -- "$OLD"
  log "cleanup: deleted $OLD; SSD free $before -> $(df -h --output=avail "$P" | tail -1 | tr -d ' ')"
  ;;
status)
  echo "drive: $(drive_ok && echo "mounted, UUID ok" || echo "NOT OK")"
  ls -ld "$SRC" "$OLD" 2>/dev/null || true
  echo "on the HDD: $( [ -f "$LEDGER" ] && wc -l <"$LEDGER" || echo 0) checked folders"
  df -h "$P" "$MNT"
  ;;
*)
  echo "Usage: bash move-backups-to-hdd.sh copy|swap|cleanup|status" >&2
  exit 2
  ;;
esac
