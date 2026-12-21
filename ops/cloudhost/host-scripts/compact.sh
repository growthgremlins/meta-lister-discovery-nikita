#!/usr/bin/env bash
# copied from cloudhost:~/meta-lister-pilot/compact.sh 2026-12-04, sanitized; review before running
# Repo copy: strict mode added (the host copy runs set -uo pipefail); the vacuum's exit code is still captured.
# Stopgap (owner OK 2026-12-03: "install the stopgap"; the real fix is task fix-cloud-freeze-planner-bloat): PGlite
# never vacuums, and the bloat froze the cloud. Runs 5 minutes after each backup: stop the cloud, VACUUM FULL every
# table, start it again (about 2 minutes). Remove this script's crontab line once the cloud vacuums itself.
set -euo pipefail
cd "$HOME/meta-lister-pilot"
exec 9>compact.lock; flock -n 9 || { echo "$(date -u +%FT%TZ) compact: already running"; exit 0; }
IMAGE="$(docker inspect -f '{{.Config.Image}}' meta-lister-cloud)"
before="$(du -sm data/pglite | cut -f1)"
docker stop -t 60 meta-lister-cloud >/dev/null
trap 'docker start meta-lister-cloud >/dev/null' EXIT
rc=0; out="$(docker run --rm --user "$(id -u):$(id -g)" -v "$HOME/meta-lister-pilot/data:/data" -v "$HOME/meta-lister-pilot/vac.mjs:/app/vac.mjs:ro" -w /app "$IMAGE" node vac.mjs /data/pglite 2>&1)" || rc=$?
echo "$(date -u +%FT%TZ) compact: exit $rc, ${before} MB -> $(du -sm data/pglite | cut -f1) MB; $(echo "$out" | grep -E 'all tables|ROW COUNT' | tr '\n' ' ')"
