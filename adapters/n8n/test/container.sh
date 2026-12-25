#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# The node inside n8n: the released n8n and OliviaDB images, the built package installed as a
# community package, the example workflow imported and executed twice (two processes) over TLS
# with a private certificate. Needs Docker; run `npm run build` first.
set -euo pipefail
cd "$(dirname "$0")/.."
n8n=docker.n8n.io/n8nio/n8n:2.50.17
db=ghcr.io/oliviadb/oliviadb:0.6.5
id="oliviadb-n8n-$$"
work="$(mktemp -d)"
cleanup() {
  docker rm -f "$id" >/dev/null 2>&1 || true
  docker network rm "$id" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
chmod 755 "$work"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=oliviadb \
  -addext subjectAltName=DNS:oliviadb -addext basicConstraints=critical,CA:FALSE \
  -addext extendedKeyUsage=serverAuth -keyout "$work/server.key" -out "$work/server.pem" 2>/dev/null
chmod 644 "$work"/server.*
key="$(openssl rand -hex 24)"
docker network create "$id" >/dev/null
docker run -d --name "$id" --network "$id" --network-alias oliviadb -e OLIVIADB_API_KEY="$key" -e OLIVIADB_DEMO=0 \
  -v "$work:/data/tls:ro" "$db" >/dev/null
for _ in $(seq 60); do
  docker exec "$id" oliviadb-server --health 127.0.0.1:8443 >/dev/null 2>&1 && break
  sleep 1
done
cp package.json "$work/"
cp -r dist "$work/dist"
printf '[{"id":"oliviadbExample","name":"OliviaDB","type":"oliviaDbApi","data":{"url":"https://oliviadb:8443","apiKey":"%s"}}]' \
  "$key" >"$work/credentials.json"
cp examples/remember-and-recall.json "$work/workflow.json"
chmod -R a+rX "$work"
docker run --rm --network "$id" -v "$work:/in:ro" -e NODE_EXTRA_CA_CERTS=/in/server.pem -e N8N_DIAGNOSTICS_ENABLED=false \
  --entrypoint sh "$n8n" -ec '
    p=$HOME/.n8n/nodes/node_modules/n8n-nodes-oliviadb
    mkdir -p "$p" && cp -r /in/package.json /in/dist "$p/"
    n8n import:credentials --input=/in/credentials.json >&2
    n8n import:workflow --input=/in/workflow.json >&2
    n8n execute --id=oliviadbExample1 --rawOutput >/tmp/first.json
    n8n execute --id=oliviadbExample1 --rawOutput >/tmp/second.json
    cat /tmp/second.json
  ' >"$work/out.json"
node test/check-run.mts "$work/out.json"
