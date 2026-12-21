#!/usr/bin/env bash
# Usage: bash prune-backups.sh [--dry-run] <backups-folder>
# The retention of the cloudhost cloud backups (issue #314). backup.sh runs it after each new backup, once the cloud is
# running again:
#   - 6-hourly backups (folders named YYYYMMDD-HHMMSS, as backup.sh names them): kept for 24 hours, and the midnight one
#     (hour 00) of each day for 4 days. The 4 newest are always kept, however old, so a stopped cron never empties the
#     folder.
#   - every other folder (pre-upgrade-*, pre-compact-*, pre-vacuum-*, ...): kept until it is more than 7 whole days old,
#     the rule backup.sh had before (`find -mtime +7`). upgrade-cloud.sh's rollback needs the pre-upgrade-* ones.
#   - files are never touched. Folder names are read as local time, the way backup.sh writes them.
# Prints one line per folder removed (with --dry-run: per folder it would remove). NOW (seconds since 1970) replaces the
# current time, for tests (test/ops.prune-backups.test.ts).
# The numbers can be changed (issue #451; backup.sh on cloudhost sets longer ones for the backup disk):
#   KEEP_SIX_HOURLY_HOURS (24), KEEP_MIDNIGHT_DAYS (4), KEEP_OTHER_DAYS (7). The 4 newest 6-hourly ones are always kept.
set -euo pipefail

dry=0
if [ "${1:-}" = "--dry-run" ]; then dry=1; shift; fi
dir="${1:-}"
if [ -z "$dir" ] || [ ! -d "$dir" ]; then
  echo "prune-backups: no such folder: ${dir:-<none given>}" >&2
  exit 2
fi
now="${NOW:-$(date +%s)}"
day=86400
keep_hours="${KEEP_SIX_HOURLY_HOURS:-24}"
keep_midnight_days="${KEEP_MIDNIGHT_DAYS:-4}"
keep_other_days="${KEEP_OTHER_DAYS:-7}"
for n in "$keep_hours" "$keep_midnight_days" "$keep_other_days"; do
  case "$n" in "" | *[!0-9]*) echo "prune-backups: KEEP_* must be whole numbers" >&2; exit 2 ;; esac
done
SIX_HOURLY='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]'

remove() { # <folder name> <reason>
  if [ "$dry" = 1 ]; then
    echo "would remove $1 ($2)"
  else
    rm -rf -- "${dir:?}/$1"
    echo "removed $1 ($2)"
  fi
}

# 6-hourly backups, newest first (the names sort by time).
regular=()
while IFS= read -r name; do regular+=("$name"); done < <(
  cd "$dir" && for d in $SIX_HOURLY; do if [ -d "$d" ]; then echo "$d"; fi; done | LC_ALL=C sort -r
)
i=0
for name in ${regular[@]+"${regular[@]}"}; do
  i=$((i + 1))
  [ "$i" -gt 4 ] || continue
  if ! t=$(date -d "${name:0:4}-${name:4:2}-${name:6:2} ${name:9:2}:${name:11:2}:${name:13:2}" +%s 2>/dev/null); then
    echo "kept $name (its name is not a date)"
    continue
  fi
  age=$((now - t))
  [ "$age" -ge $((keep_hours * 3600)) ] || continue
  if [ "${name:9:2}" = "00" ] && [ "$age" -lt $((keep_midnight_days * day)) ]; then continue; fi
  remove "$name" "6-hourly, $((age / 3600)) h old"
done

# Every other folder: the old rule, more than KEEP_OTHER_DAYS (7) whole days since it was last changed.
for path in "$dir"/*/; do
  [ -d "$path" ] || continue
  name=$(basename "$path")
  # shellcheck disable=SC2254 # the pattern is meant to match
  case "$name" in $SIX_HOURLY) continue ;; esac
  modified=$(stat -c %Y -- "$dir/$name")
  if [ $(((now - modified) / day)) -gt "$keep_other_days" ]; then remove "$name" "older than $keep_other_days days"; fi
done
