# syntax intentionally uses the built-in Dockerfile frontend (no frontend pull).
# Source-only connector edge: no package install, application data or credentials.
# Pin the verified official Node image. This digest is the linux/arm64 manifest.
FROM node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298
WORKDIR /app
ENV NODE_ENV=production CONNECTOR_EDGE_ENABLED=false
RUN install -d -m 0700 -o 65532 -g 65532 /run/connector-edge \
    && install -d -m 0555 /app/cloudflare-room /app/cloudflare-room/src /app/ops /app/ops/connector-edge
# Explicit transitive source dependency closure of edge.mjs.
COPY --chown=0:0 --chmod=0444 cloudflare-room/src/office-auth-fixture.mjs \
    cloudflare-room/src/office-connector-edge.mjs \
    cloudflare-room/src/office-connector-pairing-cli.mjs \
    cloudflare-room/src/office-core-seat-gate-client.mjs \
    cloudflare-room/src/office-core-seat-gate.mjs \
    cloudflare-room/src/office-core-service-identity.mjs \
    cloudflare-room/src/office-edge-link-key.mjs \
    cloudflare-room/src/office-mcp-events-core-client.mjs \
    cloudflare-room/src/office-mcp-events-core.mjs \
    cloudflare-room/src/office-meeting-link-client.mjs \
    cloudflare-room/src/office-meeting-link.mjs \
    cloudflare-room/src/office-meeting-mcp.mjs \
    cloudflare-room/src/office-mcp-gateway.mjs \
    cloudflare-room/src/office-room-meeting-thread.mjs \
    cloudflare-room/src/office-room-seat-credential.mjs \
    cloudflare-room/src/office-room-storage-port.mjs \
    cloudflare-room/src/office-room-task-service.mjs \
    cloudflare-room/src/office-task-model.mjs \
    cloudflare-room/src/
COPY --chown=0:0 --chmod=0444 ops/connector-edge/edge.mjs ops/connector-edge/edge.mjs
USER 65532:65532
# Runtime boundary requires --network none, --read-only, --cap-drop ALL,
# --security-opt no-new-privileges and no published ports (see smoke script).
CMD ["node", "ops/connector-edge/edge.mjs"]
