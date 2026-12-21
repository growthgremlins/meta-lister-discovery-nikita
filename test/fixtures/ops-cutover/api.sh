#!/usr/bin/env bash
# Stub admin API for test/ops.pg-cutover.test.ts (#518): the body for one path, shared by the stub curl (live run)
# and the stub "docker exec <cloud> node -e ..." (dry run). Knobs: STUB_API_DOWN, STUB_JOBS_CLAIMED, STUB_JOBS_SENDING,
# STUB_ENROLLING (that many accounts in ENROLLING).
set -euo pipefail
[ -z "${STUB_API_DOWN:-}" ] || exit 7
jobs() {
  local n="$1" state="$2" i out=""
  for i in $(seq 1 "$n"); do out="$out${out:+,}{\"job_id\":\"job-$state-$i\",\"state\":\"$state\"}"; done
  printf '[%s]\n' "$out"
}
case "$1" in
  /v1/admin/login) echo '{"token":"stubSessionToken4Gh7Jk9Lm2Np5Qr8","staff":{"role":"platform_admin"}}' ;;
  '/v1/admin/jobs?state=CLAIMED') jobs "${STUB_JOBS_CLAIMED:-0}" CLAIMED ;;
  '/v1/admin/jobs?state=SENDING') jobs "${STUB_JOBS_SENDING:-0}" SENDING ;;
  /v1/admin/accounts)
    out='{"account_id":"acc-1","status":"ACTIVE"}'
    for i in $(seq 1 "${STUB_ENROLLING:-0}"); do out="$out,{\"account_id\":\"acc-e$i\",\"status\":\"ENROLLING\"}"; done
    printf '[%s]\n' "$out"
    ;;
  /healthz) echo '{"ok":true}' ;;
  *)
    echo "stub api: no route $1" >&2
    exit 22
    ;;
esac
