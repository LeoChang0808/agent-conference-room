#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "${AI_OFFICE_RUN_VPC_REHEARSAL:-}" = true ] || { echo 'disabled'; exit 78; }
d="$(mktemp -d)"; d="$(cd "$d" && pwd -P)"; chmod 700 "$d"
trap 'rm -rf "$d"' EXIT
( cd "$d"
  umask 077
  for side in server client; do
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$side-ca.key" -out "$side-ca.pem" -days 1 -subj "/CN=Synthetic $side CA" >/dev/null 2>&1
    cn="$side"; [ "$side" = server ] && cn=office-test.example.invalid
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$side.key" -out "$side.csr" -subj "/CN=$cn" >/dev/null 2>&1
    if [ "$side" = server ]; then printf 'subjectAltName=DNS:office-test.example.invalid\nextendedKeyUsage=serverAuth\n' > "$side.ext"; else printf 'extendedKeyUsage=clientAuth\n' > "$side.ext"; fi
    openssl x509 -req -in "$side.csr" -CA "$side-ca.pem" -CAkey "$side-ca.key" -CAcreateserial -out "$side.pem" -days 1 -extfile "$side.ext" >/dev/null 2>&1
  done
  rm -f -- ./*.csr ./*-ca.key ./*.ext ./*.srl
)
image='sha256:a729d5cda83c38b586dac55cb09b96b4edd220ac9830faeb016a53e18ebfc0b3'
docker run --rm --pull never --read-only --network none --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777 \
  --mount "type=bind,source=$d,target=/fixture/tls,readonly" \
  --mount "type=bind,source=$PWD/ops/connector-ingress-canary/synthetic-origin.mjs,target=/fixture/synthetic-origin.mjs,readonly" \
  --mount "type=bind,source=$PWD/ops/connector-ingress-canary/rehearsal.mjs,target=/fixture/rehearsal.mjs,readonly" \
  --mount "type=bind,source=$PWD/ops/connector-ingress-worker/worker.mjs,target=/fixture/worker.mjs,readonly" \
  "$image" node /fixture/rehearsal.mjs
