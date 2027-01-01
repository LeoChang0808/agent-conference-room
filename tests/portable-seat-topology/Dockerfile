# Seat-fixture topology image: one image, one role per container (see compose.json).
# Dependencies come from the existing pinned pg-only lockfile; nothing else is installed.
FROM docker.io/library/node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS dependencies
WORKDIR /runner
COPY tests/portable-pg/package.json tests/portable-pg/package-lock.json ./
RUN npm ci --ignore-scripts --omit=optional --no-audit --no-fund

FROM docker.io/library/postgres:17.12-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 AS seat-fixture
WORKDIR /runner
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /runner/node_modules ./node_modules
COPY cloudflare-room/schema/office-room-storage-postgres.sql cloudflare-room/schema/office-room-storage-postgres.sql
COPY cloudflare-room/src/office-auth-fixture.mjs cloudflare-room/src/office-auth-fixture.mjs
COPY cloudflare-room/src/office-mcp-gateway.mjs cloudflare-room/src/office-mcp-gateway.mjs
COPY cloudflare-room/src/office-meeting-mcp.mjs cloudflare-room/src/office-meeting-mcp.mjs
COPY cloudflare-room/src/office-room-seat-authority.mjs cloudflare-room/src/office-room-seat-authority.mjs
COPY cloudflare-room/src/office-room-seat-credential.mjs cloudflare-room/src/office-room-seat-credential.mjs
COPY cloudflare-room/src/office-room-meeting-thread.mjs cloudflare-room/src/office-room-meeting-thread.mjs
COPY cloudflare-room/src/office-room-storage-pg.mjs cloudflare-room/src/office-room-storage-pg.mjs
COPY cloudflare-room/src/office-room-storage-port.mjs cloudflare-room/src/office-room-storage-port.mjs
COPY cloudflare-room/src/office-room-task-service.mjs cloudflare-room/src/office-room-task-service.mjs
COPY cloudflare-room/src/office-task-model.mjs cloudflare-room/src/office-task-model.mjs
COPY tests/portable-seat-topology/core-role.mjs tests/portable-seat-topology/core-role.mjs
COPY tests/portable-seat-topology/fixture.mjs tests/portable-seat-topology/fixture.mjs
COPY tests/portable-seat-topology/gateway-role.mjs tests/portable-seat-topology/gateway-role.mjs
COPY tests/portable-seat-topology/handoff.mjs tests/portable-seat-topology/handoff.mjs
COPY tests/portable-seat-topology/harness-role.mjs tests/portable-seat-topology/harness-role.mjs
COPY tests/portable-seat-topology/kill-switch.mjs tests/portable-seat-topology/kill-switch.mjs
COPY tests/portable-seat-topology/postgres-role.mjs tests/portable-seat-topology/postgres-role.mjs
COPY tests/portable-seat-topology/role.mjs tests/portable-seat-topology/role.mjs
COPY tests/portable-seat-topology/seat-flow.mjs tests/portable-seat-topology/seat-flow.mjs
COPY tests/portable-seat-topology/sleep.mjs tests/portable-seat-topology/sleep.mjs
COPY tests/portable-seat-topology/wiring.mjs tests/portable-seat-topology/wiring.mjs
COPY cloudflare-room/src/office-core-seat-gate.mjs cloudflare-room/src/office-core-seat-gate.mjs
COPY cloudflare-room/src/office-core-seat-gate-client.mjs cloudflare-room/src/office-core-seat-gate-client.mjs
COPY cloudflare-room/src/office-core-service-identity.mjs cloudflare-room/src/office-core-service-identity.mjs
ENV HOME=/tmp TMPDIR=/tmp
USER 999:999
ENTRYPOINT ["/usr/local/bin/node", "/runner/tests/portable-seat-topology/role.mjs"]
CMD []
