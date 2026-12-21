#!/usr/bin/env bash
# copied from cloudhost:~/inv-dash.sh 2026-12-04, sanitized; review before running
# Usage: bash inv-dash.sh GET /admin/...            prints the page
#        bash inv-dash.sh POST /admin/... k=v [k=v ...]   posts the form (the page at the same path gives the csrf)
# D53 onboarding helper: the dashboard as the platform admin. The token is never printed.
set -euo pipefail
# Changed from the host copy: the token came from ~/inv-token.sh (a file holding a platform-admin session token; not
# copied). Run from ~/meta-lister-pilot (lan-ip and data/tls/ca.crt are relative paths).
TOK="${ADMIN_TOKEN:?set ADMIN_TOKEN to a platform-admin session token (never commit it)}"
BASE="https://$(cat lan-ip):8443"
M="$1"; P="$2"; shift 2
if [ "$M" = GET ]; then exec curl -sS --cacert data/tls/ca.crt -H "cookie: ml_staff=$TOK" "$BASE$P"; fi
CSRF_FROM="${CSRF_FROM:-$P}"
CSRF="$(curl -sS --cacert data/tls/ca.crt -H "cookie: ml_staff=$TOK" "$BASE$CSRF_FROM" | grep -o "name=\"csrf\" value=\"[^\"]*\"" | head -1 | sed "s/.*value=\"//; s/\"$//")"
[ -n "$CSRF" ] || { echo "no csrf field on $CSRF_FROM" >&2; exit 1; }
ARGS=(--data-urlencode "csrf=$CSRF")
for kv in "$@"; do ARGS+=(--data-urlencode "$kv"); done
curl -sS --cacert data/tls/ca.crt -o /tmp/inv-dash.out -w "%{http_code} %{redirect_url}\n" -H "cookie: ml_staff=$TOK" -H "origin: $BASE" "${ARGS[@]}" "$BASE$P"
