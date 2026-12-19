#!/bin/sh
# Temporary local certificates. Not installed into the system trust store. Not for Git.
set -eu
DIR="${1:?cert directory required}"
mkdir -p "$DIR"
chmod 700 "$DIR"

openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
  -subj "/CN=nomas-10a-local-gateway-ca" \
  -keyout "$DIR/gateway-ca.key" -out "$DIR/gateway-ca.crt" >/dev/null 2>&1

openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
  -subj "/CN=nomas-10a-local-client-ca" \
  -keyout "$DIR/client-ca.key" -out "$DIR/client-ca.crt" >/dev/null 2>&1

openssl req -x509 -newkey rsa:2048 -sha256 -days 2 -nodes \
  -subj "/CN=nomas-10a-untrusted-client-ca" \
  -keyout "$DIR/untrusted-ca.key" -out "$DIR/untrusted-ca.crt" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=127.0.0.1" \
  -keyout "$DIR/gateway.key" -out "$DIR/gateway.csr" >/dev/null 2>&1
cat > "$DIR/gateway.ext" <<EOT
subjectAltName=IP:127.0.0.1,DNS:localhost
extendedKeyUsage=serverAuth
EOT
openssl x509 -req -in "$DIR/gateway.csr" -CA "$DIR/gateway-ca.crt" -CAkey "$DIR/gateway-ca.key" \
  -CAcreateserial -days 2 -sha256 -extfile "$DIR/gateway.ext" -out "$DIR/gateway.crt" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=nomas-bridge-client" \
  -keyout "$DIR/client.key" -out "$DIR/client.csr" >/dev/null 2>&1
cat > "$DIR/client.ext" <<EOT
extendedKeyUsage=clientAuth
EOT
openssl x509 -req -in "$DIR/client.csr" -CA "$DIR/client-ca.crt" -CAkey "$DIR/client-ca.key" \
  -CAcreateserial -days 2 -sha256 -extfile "$DIR/client.ext" -out "$DIR/client.crt" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=untrusted-bridge-client" \
  -keyout "$DIR/untrusted.key" -out "$DIR/untrusted.csr" >/dev/null 2>&1
openssl x509 -req -in "$DIR/untrusted.csr" -CA "$DIR/untrusted-ca.crt" -CAkey "$DIR/untrusted-ca.key" \
  -CAcreateserial -days 2 -sha256 -extfile "$DIR/client.ext" -out "$DIR/untrusted.crt" >/dev/null 2>&1

chmod 600 "$DIR"/*.key
echo "$DIR"
