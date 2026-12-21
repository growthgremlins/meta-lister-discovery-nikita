#!/usr/bin/env bash
# copied from cloudhost:~/inv-api.sh 2026-12-04, sanitized; review before running
# Usage: bash inv-api.sh METHOD /v1/admin/... [json-body-file]   (D53 onboarding helper; the token is never printed)
set -euo pipefail
# Changed from the host copy: the token came from ~/inv-token.sh (a file holding a platform-admin session token; not
# copied). Run from ~/meta-lister-pilot (lan-ip and data/tls/ca.crt are relative paths).
TOK="${ADMIN_TOKEN:?set ADMIN_TOKEN to a platform-admin session token (never commit it)}"
URL="https://$(cat lan-ip):8443$2"
if [ -n "${3:-}" ]; then
  curl -sS --cacert data/tls/ca.crt -X "$1" -H "authorization: Bearer $TOK" -H "content-type: application/json" --data-binary @"$3" "$URL"
else
  curl -sS --cacert data/tls/ca.crt -X "$1" -H "authorization: Bearer $TOK" "$URL"
fi
