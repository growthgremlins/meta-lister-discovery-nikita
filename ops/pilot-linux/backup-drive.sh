#!/usr/bin/env bash
# The backup disk (issue #451). Source it, do not run it; it needs P (the pilot folder, ~/meta-lister-pilot).
# cloud-lib.sh sources it for upgrade-cloud.sh and compact-cloud-db.sh; cloudhost's backup.sh sources the copy
# installed beside it ($P/backup-drive.sh).
#
# On a machine with $P/backup-drive (one line: "<mount point> <filesystem UUID>", e.g. "/srv/data 00000000-...";
# the UUID is the last word, so a mount point may contain spaces)
# every backup goes to the second disk: $P/backups must be a symlink to a folder inside that mount point, and that
# mount point must be mounted from the filesystem with that UUID. If any of that is not true, nothing that writes a
# backup may start: /etc/fstab mounts the disk with nofail, so a missing disk leaves an empty folder on the disk data/
# is on, and a backup written there would fill it. Without $P/backup-drive nothing changes (a first install with one
# disk keeps its backups beside data/).

set -euo pipefail

# backup_drive_configured: $P/backup-drive exists.
backup_drive_configured() { [ -f "$P/backup-drive" ]; }

# backup_drive_problem: prints what is wrong and returns 0; returns 1 when backups can be written (or no disk is
# configured).
backup_drive_problem() {
  backup_drive_configured || return 1
  local line="" mnt="" uuid="" actual target
  IFS= read -r line <"$P/backup-drive" || true
  line="${line%"${line##*[![:space:]]}"}"
  case "$line" in *" "*) mnt="${line% *}" uuid="${line##* }" ;; esac
  if [ -z "$mnt" ] || [ -z "$uuid" ]; then
    echo "$P/backup-drive must hold one line: <mount point> <filesystem UUID>"
    return 0
  fi
  mnt="${mnt%/}"
  if ! mountpoint -q "$mnt"; then
    echo "the backup disk is not mounted at $mnt"
    return 0
  fi
  actual="$(findmnt -no UUID "$mnt" 2>/dev/null || true)"
  if [ "$actual" != "$uuid" ]; then
    echo "$mnt is mounted from filesystem ${actual:-<unknown>}, not the backup disk $uuid"
    return 0
  fi
  if [ ! -L "$P/backups" ]; then
    echo "$P/backups is not the link to the backup disk"
    return 0
  fi
  target="$(readlink -f "$P/backups" 2>/dev/null || true)"
  case "$target/" in
    "$(readlink -f "$mnt" 2>/dev/null || printf '%s' "$mnt")"/?*) ;;
    *)
      echo "$P/backups points at ${target:-nothing}, not into $mnt"
      return 0
      ;;
  esac
  if [ ! -d "$target" ] || [ ! -w "$target" ]; then
    echo "$target is missing or not writable"
    return 0
  fi
  return 1
}

# backup_drive_free_kb: free KB where the backups go (the backup disk when one is configured).
backup_drive_free_kb() { df -Pk "$P/backups/" | awk 'NR == 2 { print $4 }'; }
