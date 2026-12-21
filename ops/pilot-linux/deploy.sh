#!/usr/bin/env bash
# Usage: bash deploy.sh <commit> <lan-ip> [--recreate-testmarket]
# The first install of the pilot cloud and testmarket on an always-on Linux machine at home, in Docker
# (docs/ops/PILOT_CLOUD.md, "Option 1b"). Run it as a normal user in the docker group (no sudo), in the pilot folder
# ~/meta-lister-pilot, whose src/ holds `git archive <commit>` of the tested commit. <lan-ip> is this machine's address
# on the box's network.
# This is for the first install only. It refuses (exit 2) when meta-lister-cloud, meta-lister-testmarket or the data
# folder already exists: to move the cloud to a new commit use upgrade-cloud.sh (testmarket keeps running, a checked
# backup is taken first, and a failure rolls back). --recreate-testmarket runs it anyway over an existing install: it
# replaces both containers, so every TEST seller will be signed out, and the cloud gets no pre-upgrade backup.
# It keeps the pilot CA, the data folder and the passwords. It records how the cloud is started in cloud-run.args (used
# by upgrade-cloud.sh and rollback-cloud.sh) and passes cloud.env (operator settings, empty at first) with --env-file.
set -euo pipefail
COMMIT=""
LAN_IP=""
RECREATE=""
for a in "$@"; do
  case "$a" in
    --recreate-testmarket) RECREATE=1 ;;
    -*) COMMIT="" && LAN_IP="" && break ;;
    *) if [ -z "$COMMIT" ]; then COMMIT="$a"; elif [ -z "$LAN_IP" ]; then LAN_IP="$a"; else COMMIT="" && break; fi ;;
  esac
done
if [ -z "$COMMIT" ] || [ -z "$LAN_IP" ]; then
  echo "Usage: bash deploy.sh <commit> <lan-ip> [--recreate-testmarket]" >&2
  exit 2
fi
P="$HOME/meta-lister-pilot"
IMAGE="meta-lister-pilot:$COMMIT"
cd "$P"
[ -f src/package.json ] || { echo "no src/ here: first run 'git archive $COMMIT' into $P/src" >&2; exit 2; }

say() { echo "[meta-lister] $*"; }

# First install only: an existing install is upgraded with upgrade-cloud.sh, never by running this again.
existing=()
for name in meta-lister-cloud meta-lister-testmarket; do
  if docker inspect -f '{{.Id}}' "$name" >/dev/null 2>&1; then existing+=("the container $name"); fi
done
if [ -d "$P/data" ]; then existing+=("the data folder $P/data"); fi
if [ "${#existing[@]}" -gt 0 ]; then
  if [ -z "$RECREATE" ]; then
    {
      echo "[meta-lister] REFUSED: deploy.sh is for the first install only, and this machine already has: $(IFS=,; echo "${existing[*]}" | sed 's/,/, /g')."
      echo "[meta-lister] To move the cloud to a new commit: bash upgrade-cloud.sh <commit> (from src-<sha7>/ops/pilot-linux; testmarket keeps running)."
      echo "[meta-lister] Only to replace both containers on purpose: bash deploy.sh $COMMIT $LAN_IP --recreate-testmarket (every TEST seller will be signed out)."
    } >&2
    exit 2
  fi
  echo "[meta-lister] WARNING: --recreate-testmarket over an existing install: testmarket is replaced, so every TEST seller will be signed out and has to sign in again; the cloud is replaced too, without a pre-upgrade backup." >&2
fi

umask 077
mkdir -p data backups
printf '%s\n' "$LAN_IP" >lan-ip

# 1. The image: exactly the tested commit, on Node 22.17.1 as in CI (upgrade-cloud.sh writes the same Dockerfile).
cat >Dockerfile <<'EOF'
FROM node:22.17.1-bookworm-slim
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund && npm run build
EOF
docker build -q -t "$IMAGE" -f Dockerfile src >/dev/null
say "image $IMAGE built"

# 2. The pilot CA (kept on later runs) and a server certificate for the LAN address, 127.0.0.1 and localhost.
bash src/scripts/pilot-ca.sh "$P/data/tls" "$LAN_IP" >/dev/null
say "certificates in data/tls (only ca.crt ever leaves this machine)"

# 3. Passwords and the testmarket token: made here once, kept in secrets.env (mode 600), never printed.
if [ ! -f secrets.env ]; then
  r() { openssl rand -base64 33 | tr -d '/+=\n' | cut -c1-28; }
  {
    echo "PILOT_ADMIN_EMAIL=${PILOT_ADMIN_EMAIL:-ops@dreidas.example}"
    echo "PILOT_ADMIN_PASSWORD=$(r)"
    echo "PILOT_TENANT_ADMIN_EMAIL=${PILOT_TENANT_ADMIN_EMAIL:-ops+dealer@dreidas.example}"
    echo "PILOT_TENANT_ADMIN_PASSWORD=$(r)"
    echo "TESTMARKET_CONTROL_TOKEN=$(r)$(r)"
    echo "PILOT_TESTMARKET_PASSWORD=$(r)"
  } >secrets.env
  say "new passwords written to secrets.env"
fi
chmod 600 secrets.env
set -a
# shellcheck source=/dev/null
. ./secrets.env
set +a
# Operator settings for the cloud (one NAME=value per line), passed with --env-file; empty at first.
[ -f cloud.env ] || : >cloud.env
chmod 600 cloud.env

# Docker publishes on 127.0.0.1 only when the daemon is set up that way, so the address is given explicitly.
# testmarket: our own test marketplace; it keeps its test users in memory, and the seed adds them again.
docker rm -f meta-lister-testmarket >/dev/null 2>&1 || true
docker run -d --name meta-lister-testmarket --restart unless-stopped --init --user "$(id -u):$(id -g)" \
  -p 0.0.0.0:4100:4100 -e TESTMARKET_HOST=0.0.0.0 -e TESTMARKET_PORT=4100 -e TESTMARKET_CONTROL_TOKEN \
  "$IMAGE" node --enable-source-maps dist/testmarket/main.js >/dev/null

# The cloud. The first start (empty data folder) creates the platform admin; that container is then replaced by one
# without the admin password in its settings.
CLOUD_ARGS=(--init --user "$(id -u):$(id -g)" --network bridge -p 0.0.0.0:8443:8443 -v "$P/data:/data"
  -e CLOUD_DATA_DIR=/data -e CLOUD_HOST=0.0.0.0 -e CLOUD_PORT=8443
  -e CLOUD_TLS_CERT_FILE=/data/tls/server.crt -e CLOUD_TLS_KEY_FILE=/data/tls/server.key
  --env-file "$P/cloud.env")
CLOUD_CMD=(node --disable-warning=ExperimentalWarning --enable-source-maps dist/cloud/main.js)
# grep reads the whole log (no early exit: under pipefail that could count a match as a failure).
listening() { docker logs meta-lister-cloud 2>&1 | grep '"msg":"cloud listening"' >/dev/null; }
docker rm -f meta-lister-cloud >/dev/null 2>&1 || true
if [ ! -d data/pglite ]; then
  # The password goes by name: "-e NAME" takes the value from docker's own environment, so it is never in docker's
  # arguments, which anyone on this machine can read (as seed.sh and admin.sh do). It is unset again right after.
  export BOOTSTRAP_ADMIN_PASSWORD="$PILOT_ADMIN_PASSWORD"
  docker run -d --name meta-lister-cloud "${CLOUD_ARGS[@]}" \
    -e BOOTSTRAP_ADMIN_EMAIL="$PILOT_ADMIN_EMAIL" -e BOOTSTRAP_ADMIN_PASSWORD \
    "$IMAGE" "${CLOUD_CMD[@]}" >/dev/null
  unset BOOTSTRAP_ADMIN_PASSWORD
  for _ in $(seq 1 60); do listening && break; sleep 1; done
  if docker logs meta-lister-cloud 2>&1 | grep 'bootstrap platform admin created' >/dev/null; then say "platform admin $PILOT_ADMIN_EMAIL created"; fi
  docker stop -t 30 meta-lister-cloud >/dev/null && docker rm meta-lister-cloud >/dev/null
fi
# How the cloud is started, for upgrade-cloud.sh and rollback-cloud.sh: "arg" lines (without -d --name), the image, the
# command. They start the cloud with exactly these, so change them only by hand and with care.
RUN_ARGS=(--restart unless-stopped "${CLOUD_ARGS[@]}")
{
  echo "# meta-lister-cloud run arguments (deploy.sh first install, $(date -u +%Y-%m-%dT%H:%M:%SZ)). upgrade-cloud.sh and rollback-cloud.sh start the cloud with exactly these."
  for a in "${RUN_ARGS[@]}"; do printf 'arg %s\n' "$a"; done
  printf 'image %s\n' "$IMAGE"
  for a in "${CLOUD_CMD[@]}"; do printf 'cmd %s\n' "$a"; done
} >cloud-run.args.new
mv -f cloud-run.args.new cloud-run.args
docker run -d --name meta-lister-cloud "${RUN_ARGS[@]}" "$IMAGE" "${CLOUD_CMD[@]}" >/dev/null
for _ in $(seq 1 60); do listening && break; sleep 1; done

# Backups every 6 hours: stop the cloud cleanly, copy its data folder with a SHA256SUMS manifest and check the copy,
# start it again; keep 7 days (pre-upgrade-* backups from upgrade-cloud.sh stay until removed by hand).
cat >backup.sh <<'EOF'
#!/usr/bin/env bash
# Written by deploy.sh. The "<date> backup backups/<time> ok" line is logged only after the copy is checked against
# its SHA256SUMS manifest; restore.sh uses only backups with that line.
set -euo pipefail
cd "$HOME/meta-lister-pilot"
ts=$(date +%Y%m%d-%H%M%S)
b="backups/$ts"
mkdir -p backups
docker stop -t 30 meta-lister-cloud >/dev/null
trap 'docker start meta-lister-cloud >/dev/null' EXIT
mkdir "$b"
cp -a data/. "$b/"
(cd data && find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum) >"$b/SHA256SUMS"
(cd "$b" && sha256sum -c --strict SHA256SUMS >/dev/null)
files=$(cd "$b" && find . -type f ! -path ./SHA256SUMS | wc -l)
[ "$((files))" -eq "$(($(wc -l <"$b/SHA256SUMS")))" ]
bytes=$(cd "$b" && find . -type f ! -path ./SHA256SUMS -printf '%s\n' | awk '{ s += $1 } END { print s + 0 }')
echo "$(date -Is) ok $b $((files)) $bytes"
find backups -mindepth 1 -maxdepth 1 -type d -mtime +7 ! -name 'pre-upgrade-*' -exec rm -rf {} +
echo "$(date -Is) backup $b ok"
EOF
chmod 700 backup.sh
{
  crontab -l 2>/dev/null | grep -v 'meta-lister-pilot/backup.sh' || true
  echo "0 */6 * * * $P/backup.sh >> $P/backup.log 2>&1"
} | crontab -
say "backups every 6 hours (crontab), kept 7 days in $P/backups"

# Checks.
say "cloud: $(curl -fsS --cacert data/tls/ca.crt "https://$LAN_IP:8443/healthz")"
say "testmarket: HTTP $(curl -s -o /dev/null -w '%{http_code}' "http://$LAN_IP:4100/login")"
docker ps --filter name=meta-lister --format '[meta-lister] {{.Names}}: {{.Status}} {{.Ports}}'
say "first install done. Later commits: bash upgrade-cloud.sh <commit> (docs/ops/PILOT_CLOUD.md, \"Upgrading the cloud on cloudhost\"); do not run deploy.sh again"
