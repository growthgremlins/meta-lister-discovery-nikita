#!/usr/bin/env bash
# Usage: sudo bash enroll-test-account.sh --account acc_... --base-url http://192.168.1.50:4100 --username sam.seller
# TEST FIXTURE WRAPPER, testmarket only: signs a TEST testmarket user into one account's worker profile, standing in
# for the salesperson's own sign-in where the remote enrollment screen (Plan B) is not built. Never for a real site.
# It asks for the TEST password (nothing is stored), stops the worker while it uses the profile, then starts it again.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../lib/common.sh
source "$SCRIPT_DIR/../lib/common.sh"

DATA_DIR="/var/lib/meta-lister-worker"
APP="/opt/meta-lister-platform/current"
ACCOUNT=""
BASE_URL=""
USERNAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --account) ACCOUNT="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --base-url) BASE_URL="$(need_value "$1" "${2:-}")"; shift 2 ;;
    --username) USERNAME="$(need_value "$1" "${2:-}")"; shift 2 ;;
    -h | --help)
      sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done
[ -n "$ACCOUNT" ] && [ -n "$BASE_URL" ] && [ -n "$USERNAME" ] || die "give --account, --base-url and --username (see --help)"
[[ "$ACCOUNT" =~ ^acc_[a-z0-9]+$ ]] || die "not an account id: $ACCOUNT (it looks like acc_ followed by lowercase letters and digits)"
require_root
[ -f "$APP/ops/testing/enroll-testmarket-fixture.mjs" ] || die "the installed release has no TEST FIXTURES: install a release built with npm run release -- --with-test-fixtures (install-worker.sh)"

PROFILE="$DATA_DIR/profiles/$ACCOUNT"
read -r -s -p "testmarket TEST password for $USERNAME: " TM_PASSWORD
echo
[ -n "$TM_PASSWORD" ] || die "no password given"

if systemctl is-active --quiet meta-lister-worker.service; then
  log "stopping the worker while the fixture uses the profile"
  systemctl stop meta-lister-worker.service
fi
install -d -m 0700 -o meta-lister-worker -g meta-lister-worker "$DATA_DIR/profiles" "$PROFILE"
# Profile locks: root gives this profile its anchor, as enrollment does for a real sign-in (docs/ops/PROFILE_LOCKS.md).
if [ -f "$APP/dist/ops/profile-anchor.js" ]; then
  /usr/local/bin/node "$APP/dist/ops/profile-anchor.js" provision-existing || warn "could not provision the profile's lock anchor (see above): the account will not run until it is"
fi
set +e
printf '%s' "$TM_PASSWORD" | runuser -u meta-lister-worker -- env HOME="$DATA_DIR" PLAYWRIGHT_BROWSERS_PATH=/opt/meta-lister-platform/ms-playwright \
  /usr/local/bin/node "$APP/ops/testing/enroll-testmarket-fixture.mjs" --profile "$PROFILE" --base-url "$BASE_URL" --username "$USERNAME"
STATUS=$?
set -e
unset TM_PASSWORD
if [ -f "$DATA_DIR/identity.json" ]; then systemctl start meta-lister-worker.service; fi
[ "$STATUS" -eq 0 ] || die "sign-in did not finish (exit $STATUS); the account stays not ready"
log "signed in $USERNAME. Next, on the dev PC: node ops/tools/meta-lister-admin.mjs ready --account $ACCOUNT"
