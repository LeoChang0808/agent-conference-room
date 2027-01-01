# Operational Test runtime image: one image, one role per container (see compose.json).
# Dependencies come from the existing pinned pg-only lockfile; nothing else is installed.
# The mount points are made here, owned by 999 with mode 0700, so that each new named
# volume starts owner-only for the runtime user (including a new backup volume mounted
# at /backup/to by copy-data, the owner-claim service's anonymous /claims volume and the
# preview's account-link memory volume). /tmp stays the root-owned tmpfs; the runtime makes its
# own 0700 /tmp/seat-run inside it.
FROM docker.io/library/node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS dependencies
WORKDIR /runner
COPY tests/portable-pg/package.json tests/portable-pg/package-lock.json ./
RUN npm ci --ignore-scripts --omit=optional --no-audit --no-fund

FROM docker.io/library/postgres:17.12-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 AS seat-test-runtime
RUN mkdir -p /state /secrets/db /secrets/db-core /secrets/db-account /secrets/events /secrets/link /control /link /backup/from /backup/to /claims /account-link \
 && chown 999:999 /state /secrets/db /secrets/db-core /secrets/db-account /secrets/events /secrets/link /control /link /backup/from /backup/to /claims /account-link \
 && chmod 0700 /state /secrets/db /secrets/db-core /secrets/db-account /secrets/events /secrets/link /control /link /backup/from /backup/to /claims /account-link
WORKDIR /runner
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /runner/node_modules ./node_modules
COPY cloudflare-room/schema/office-account-owner-bootstrap-postgres.sql cloudflare-room/schema/office-account-owner-bootstrap-postgres.sql
COPY cloudflare-room/schema/office-account-read-postgres.sql cloudflare-room/schema/office-account-read-postgres.sql
COPY cloudflare-room/schema/office-account-task-request-postgres.sql cloudflare-room/schema/office-account-task-request-postgres.sql
COPY cloudflare-room/schema/office-account-task-request-triage-postgres.sql cloudflare-room/schema/office-account-task-request-triage-postgres.sql
COPY cloudflare-room/schema/office-account-test-seat-board-postgres.sql cloudflare-room/schema/office-account-test-seat-board-postgres.sql
COPY cloudflare-room/schema/office-mcp-events-postgres.sql cloudflare-room/schema/office-mcp-events-postgres.sql
COPY cloudflare-room/schema/office-room-storage-postgres.sql cloudflare-room/schema/office-room-storage-postgres.sql
COPY cloudflare-room/src/account-login-admission.mjs cloudflare-room/src/account-login-admission.mjs
COPY cloudflare-room/src/account-ui.mjs cloudflare-room/src/account-ui.mjs
COPY cloudflare-room/src/account-workspace-read.mjs cloudflare-room/src/account-workspace-read.mjs
COPY cloudflare-room/src/core.mjs cloudflare-room/src/core.mjs
COPY cloudflare-room/src/office-account-login-admission.mjs cloudflare-room/src/office-account-login-admission.mjs
COPY cloudflare-room/src/office-account-logout-pg.mjs cloudflare-room/src/office-account-logout-pg.mjs
COPY cloudflare-room/src/office-account-logout.mjs cloudflare-room/src/office-account-logout.mjs
COPY cloudflare-room/src/office-account-oidc.mjs cloudflare-room/src/office-account-oidc.mjs
COPY cloudflare-room/src/office-account-read-pg.mjs cloudflare-room/src/office-account-read-pg.mjs
COPY cloudflare-room/src/office-account-read.mjs cloudflare-room/src/office-account-read.mjs
COPY cloudflare-room/src/office-account-refresh-pg.mjs cloudflare-room/src/office-account-refresh-pg.mjs
COPY cloudflare-room/src/office-account-refresh.mjs cloudflare-room/src/office-account-refresh.mjs
COPY cloudflare-room/src/office-account-task-board.mjs cloudflare-room/src/office-account-task-board.mjs
COPY cloudflare-room/src/office-account-task-request.mjs cloudflare-room/src/office-account-task-request.mjs
COPY cloudflare-room/src/office-account-owner-bootstrap.mjs cloudflare-room/src/office-account-owner-bootstrap.mjs
COPY cloudflare-room/src/office-account-owner-cli.mjs cloudflare-room/src/office-account-owner-cli.mjs
COPY cloudflare-room/src/office-account-test-seat-board.mjs cloudflare-room/src/office-account-test-seat-board.mjs
COPY cloudflare-room/src/office-account-test-seat-setup.mjs cloudflare-room/src/office-account-test-seat-setup.mjs
COPY cloudflare-room/src/office-auth-fixture.mjs cloudflare-room/src/office-auth-fixture.mjs
COPY cloudflare-room/src/office-core-seat-gate-client.mjs cloudflare-room/src/office-core-seat-gate-client.mjs
COPY cloudflare-room/src/office-core-seat-gate.mjs cloudflare-room/src/office-core-seat-gate.mjs
COPY cloudflare-room/src/office-core-service-identity.mjs cloudflare-room/src/office-core-service-identity.mjs
COPY cloudflare-room/src/office-edge-link-key.mjs cloudflare-room/src/office-edge-link-key.mjs
COPY cloudflare-room/src/office-mcp-events-core-client.mjs cloudflare-room/src/office-mcp-events-core-client.mjs
COPY cloudflare-room/src/office-mcp-events-core.mjs cloudflare-room/src/office-mcp-events-core.mjs
COPY cloudflare-room/src/office-mcp-events-delivery.mjs cloudflare-room/src/office-mcp-events-delivery.mjs
COPY cloudflare-room/src/office-mcp-events-route.mjs cloudflare-room/src/office-mcp-events-route.mjs
COPY cloudflare-room/src/office-mcp-events-runtime.mjs cloudflare-room/src/office-mcp-events-runtime.mjs
COPY cloudflare-room/src/office-mcp-events-seat-authority.mjs cloudflare-room/src/office-mcp-events-seat-authority.mjs
COPY cloudflare-room/src/office-mcp-events-source.mjs cloudflare-room/src/office-mcp-events-source.mjs
COPY cloudflare-room/src/office-mcp-events-store-pg.mjs cloudflare-room/src/office-mcp-events-store-pg.mjs
COPY cloudflare-room/src/office-mcp-events-synthetic-callback.mjs cloudflare-room/src/office-mcp-events-synthetic-callback.mjs
COPY cloudflare-room/src/office-mcp-events.mjs cloudflare-room/src/office-mcp-events.mjs
COPY cloudflare-room/src/office-mcp-gateway.mjs cloudflare-room/src/office-mcp-gateway.mjs
COPY cloudflare-room/src/office-meeting-link-client.mjs cloudflare-room/src/office-meeting-link-client.mjs
COPY cloudflare-room/src/office-meeting-link.mjs cloudflare-room/src/office-meeting-link.mjs
COPY cloudflare-room/src/office-meeting-mcp.mjs cloudflare-room/src/office-meeting-mcp.mjs
COPY cloudflare-room/src/office-room-meeting-thread-pg.mjs cloudflare-room/src/office-room-meeting-thread-pg.mjs
COPY ops/seat-test-runtime/meeting.mjs ops/seat-test-runtime/meeting.mjs
COPY cloudflare-room/src/office-meeting-status.mjs cloudflare-room/src/office-meeting-status.mjs
COPY cloudflare-room/src/office-account-meeting-status-pg.mjs cloudflare-room/src/office-account-meeting-status-pg.mjs
COPY cloudflare-room/src/office-meeting-view.mjs cloudflare-room/src/office-meeting-view.mjs
COPY cloudflare-room/src/office-quota-model.mjs cloudflare-room/src/office-quota-model.mjs
COPY cloudflare-room/src/office-quota-pg.mjs cloudflare-room/src/office-quota-pg.mjs
COPY cloudflare-room/src/office-room-seat-authority.mjs cloudflare-room/src/office-room-seat-authority.mjs
COPY cloudflare-room/src/office-room-seat-credential.mjs cloudflare-room/src/office-room-seat-credential.mjs
COPY cloudflare-room/src/office-room-meeting-thread.mjs cloudflare-room/src/office-room-meeting-thread.mjs
COPY cloudflare-room/src/office-room-meeting-dispatch.mjs cloudflare-room/src/office-room-meeting-dispatch.mjs
COPY cloudflare-room/src/office-room-meeting-dispatch-pg.mjs cloudflare-room/src/office-room-meeting-dispatch-pg.mjs
COPY cloudflare-room/src/office-room-seat-operator-cli.mjs cloudflare-room/src/office-room-seat-operator-cli.mjs
COPY cloudflare-room/src/office-room-storage-pg.mjs cloudflare-room/src/office-room-storage-pg.mjs
COPY cloudflare-room/src/office-room-storage-port.mjs cloudflare-room/src/office-room-storage-port.mjs
COPY cloudflare-room/src/office-room-task-request-triage.mjs cloudflare-room/src/office-room-task-request-triage.mjs
COPY cloudflare-room/src/office-room-task-service.mjs cloudflare-room/src/office-room-task-service.mjs
COPY cloudflare-room/src/office-task-model.mjs cloudflare-room/src/office-task-model.mjs
COPY cloudflare-room/src/portable-account-server.mjs cloudflare-room/src/portable-account-server.mjs
COPY cloudflare-room/src/portable-google-synthetic-provider.mjs cloudflare-room/src/portable-google-synthetic-provider.mjs
COPY cloudflare-room/src/portable-office-preview.mjs cloudflare-room/src/portable-office-preview.mjs
COPY cloudflare-room/src/portable-office-preview/index.html cloudflare-room/src/portable-office-preview/index.html
COPY cloudflare-room/src/portable-office-preview/preview.js cloudflare-room/src/portable-office-preview/preview.js
COPY office_motion.js office_motion.js
COPY ops/seat-test-runtime/account-preview.mjs ops/seat-test-runtime/account-preview.mjs
COPY ops/seat-test-runtime/account.mjs ops/seat-test-runtime/account.mjs
COPY ops/seat-test-runtime/copy-data.mjs ops/seat-test-runtime/copy-data.mjs
COPY ops/seat-test-runtime/db-roles.mjs ops/seat-test-runtime/db-roles.mjs
COPY ops/seat-test-runtime/edge-link-meeting.mjs ops/seat-test-runtime/edge-link-meeting.mjs
COPY ops/seat-test-runtime/edge-link.mjs ops/seat-test-runtime/edge-link.mjs
COPY ops/seat-test-runtime/events.mjs ops/seat-test-runtime/events.mjs
COPY ops/seat-test-runtime/files.mjs ops/seat-test-runtime/files.mjs
COPY ops/seat-test-runtime/layout.mjs ops/seat-test-runtime/layout.mjs
COPY ops/seat-test-runtime/link.mjs ops/seat-test-runtime/link.mjs
COPY ops/seat-test-runtime/operator.mjs ops/seat-test-runtime/operator.mjs
COPY ops/seat-test-runtime/pg-cluster.mjs ops/seat-test-runtime/pg-cluster.mjs
COPY ops/seat-test-runtime/probe.mjs ops/seat-test-runtime/probe.mjs
COPY ops/seat-test-runtime/role.mjs ops/seat-test-runtime/role.mjs
COPY ops/seat-test-runtime/roles.mjs ops/seat-test-runtime/roles.mjs
COPY ops/seat-test-runtime/task-triage.mjs ops/seat-test-runtime/task-triage.mjs
ENV HOME=/tmp TMPDIR=/tmp
USER 999:999
ENTRYPOINT ["/usr/local/bin/node", "/runner/ops/seat-test-runtime/role.mjs"]
CMD []
