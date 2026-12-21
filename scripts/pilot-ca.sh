#!/usr/bin/env bash
# Pilot certificates for the Dreidas device channel (Option 1: the cloud runs on the owner's PC on the LAN).
#
#   bash scripts/pilot-ca.sh <tls-dir> <lan-ip> [extra-dns-name ...]
#
# First run: creates <tls-dir>/ca.key + ca.crt, the private pilot CA. Later runs keep them.
# Every run: issues a fresh <tls-dir>/server.key + server.crt for <lan-ip>, 127.0.0.1 and localhost.
# The CA can only vouch for private network addresses (10.x, 172.16-31.x, 192.168.x, 127.x) and the names localhost,
# *.lan, *.internal and *.home.arpa (name constraints). Trusting it never covers a public website, not even for
# someone who gets hold of ca.key.
# Keep <tls-dir> inside CLOUD_DATA_DIR. Never copy ca.key or server.key anywhere else; only ca.crt goes to the box.
# On Windows run it with Git Bash (OpenSSL comes with Git for Windows).
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "Usage: $0 <tls-dir> <lan-ip> [extra-dns-name ...]" >&2
  exit 2
fi
TLS_DIR="$1"
LAN_IP="$2"
shift 2

OCTET='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
if ! [[ "$LAN_IP" =~ ^$OCTET\.$OCTET\.$OCTET\.$OCTET$ ]]; then
  echo "Not an IPv4 address: $LAN_IP" >&2
  exit 2
fi
case "$LAN_IP" in
  10.* | 127.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) ;;
  *)
    echo "$LAN_IP is not a private network address (10.x, 172.16-31.x, 192.168.x or 127.x). The pilot CA only covers those." >&2
    exit 2
    ;;
esac
for name in "$@"; do
  if ! [[ "$name" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; then
    echo "Not a valid name: $name" >&2
    exit 2
  fi
  case "$name" in
    *.lan | *.internal | *.home.arpa) ;;
    *)
      echo "Extra name $name must end in .lan, .internal or .home.arpa: the pilot CA only covers private names." >&2
      exit 2
      ;;
  esac
done
if ! command -v openssl >/dev/null 2>&1; then
  echo "openssl not found. On Windows, run this script with Git Bash." >&2
  exit 2
fi

umask 077
mkdir -p "$TLS_DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Quiet when OpenSSL succeeds, loud when it fails.
run() {
  if ! "$@" >"$WORK/openssl.log" 2>&1; then
    cat "$WORK/openssl.log" >&2
    echo "openssl failed: $*" >&2
    exit 4
  fi
}

if [ -f "$TLS_DIR/ca.key" ] && [ -f "$TLS_DIR/ca.crt" ]; then
  echo "Keeping existing pilot CA: $TLS_DIR/ca.crt"
elif [ -f "$TLS_DIR/ca.key" ] || [ -f "$TLS_DIR/ca.crt" ]; then
  echo "Only one of ca.key and ca.crt is in $TLS_DIR. Restore both from a backup; refusing to make a new CA over it." >&2
  exit 3
else
  cat >"$WORK/ca.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca
[dn]
CN = Dreidas Pilot CA
O = Dreidas pilot
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;IP:10.0.0.0/255.0.0.0, permitted;IP:172.16.0.0/255.240.0.0, permitted;IP:192.168.0.0/255.255.0.0, permitted;IP:127.0.0.0/255.0.0.0, permitted;DNS:localhost, permitted;DNS:lan, permitted;DNS:internal, permitted;DNS:home.arpa
EOF
  run openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -days 1095 \
    -config "$WORK/ca.cnf" -keyout "$WORK/ca.key" -out "$WORK/ca.crt"
  mv -f "$WORK/ca.key" "$TLS_DIR/ca.key"
  mv -f "$WORK/ca.crt" "$TLS_DIR/ca.crt"
  echo "Created pilot CA: $TLS_DIR/ca.crt"
fi

ALT="IP.1 = $LAN_IP"
if [ "$LAN_IP" != "127.0.0.1" ]; then
  ALT="$ALT
IP.2 = 127.0.0.1"
fi
ALT="$ALT
DNS.1 = localhost"
n=2
for name in "$@"; do
  ALT="$ALT
DNS.$n = $name"
  n=$((n + 1))
done

cat >"$WORK/server.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = Dreidas pilot cloud
O = Dreidas pilot
[v3_server]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
subjectAltName = @alt
[alt]
$ALT
EOF

run openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 \
  -config "$WORK/server.cnf" -keyout "$WORK/server.key" -out "$WORK/server.csr"
run openssl x509 -req -in "$WORK/server.csr" -CA "$TLS_DIR/ca.crt" -CAkey "$TLS_DIR/ca.key" \
  -set_serial "0x$(openssl rand -hex 16)" -days 825 -sha256 \
  -extfile "$WORK/server.cnf" -extensions v3_server -out "$WORK/server.crt"
run openssl verify -CAfile "$TLS_DIR/ca.crt" "$WORK/server.crt"
mv -f "$WORK/server.key" "$TLS_DIR/server.key"
mv -f "$WORK/server.crt" "$TLS_DIR/server.crt"
chmod 600 "$TLS_DIR/ca.key" "$TLS_DIR/server.key" 2>/dev/null || true

echo "Issued server certificate for $LAN_IP: $TLS_DIR/server.crt"
echo "Pilot CA fingerprint (the box must show the same):"
openssl x509 -in "$TLS_DIR/ca.crt" -noout -fingerprint -sha256
