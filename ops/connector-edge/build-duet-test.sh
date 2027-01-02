#!/bin/bash
# Run from a reviewed Git root. No checkout files or existing node_modules enter the image.
set -euo pipefail
revision=$(git rev-parse --verify HEAD)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
edge=ops/connector-edge
base=node:22.24.0-trixie-slim
digest=sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298
test "$(docker image inspect "$base" --format '{{.Id}} {{.Os}}/{{.Architecture}}')" = "$digest linux/arm64"
files=()
while read -r file; do
  [[ $file == !* && $file != */ ]] && files+=("${file#!}")
done < <(git show "$revision:$edge/Dockerfile.dockerignore")
git archive "$revision" "${files[@]}" "$edge/duet-test.mjs" cloudflare-room/src/office-duet-sdk.mjs \
  cloudflare-room/package.json cloudflare-room/package-lock.json | tar -x -C "$stage"
cd "$stage"
grep -Fxq "FROM $base@$digest" "$edge/Dockerfile"
grep -Fxq 'CMD ["node", "ops/connector-edge/edge.mjs"]' "$edge/Dockerfile"
# Reuse the exact default Edge graph. Only this separate build adds the SDK.
sed '/^CMD /d; /^USER /d' "$edge/Dockerfile" > Dockerfile
cat >> Dockerfile <<'DOCKER'
COPY --chown=0:0 --chmod=0444 ops/connector-edge/duet-test.mjs ops/connector-edge/duet-test.mjs
COPY --chown=0:0 --chmod=0444 cloudflare-room/src/office-duet-sdk.mjs cloudflare-room/src/office-duet-sdk.mjs
COPY --chown=0:0 cloudflare-room/node_modules/ cloudflare-room/node_modules/
USER 65532:65532
CMD ["node", "ops/connector-edge/duet-test.mjs"]
DOCKER
(cd cloudflare-room && npm ci --offline --ignore-scripts --omit=dev --omit=optional --no-bin-links --no-audit --no-fund --logs-max=0)
test -z "$(find cloudflare-room/node_modules \( -type l -o -name '*.node' \) -print -quit)"
printf 'Duet Test source %s\n' "$revision"
docker buildx build --network=none --pull=false --platform linux/arm64 --provenance=false --sbom=false --load --progress=plain .
