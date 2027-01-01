FROM docker.io/library/node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS dependencies
WORKDIR /runner
COPY tests/portable-pg/package.json tests/portable-pg/package-lock.json ./
RUN npm ci --ignore-scripts --omit=optional --no-audit --no-fund

FROM docker.io/library/postgres:17.12-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57
WORKDIR /runner
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /runner/node_modules ./node_modules
COPY cloudflare-room/src/office-room-storage-port.mjs cloudflare-room/src/office-room-storage-port.mjs
COPY cloudflare-room/src/office-room-storage-pg.mjs cloudflare-room/src/office-room-storage-pg.mjs
COPY cloudflare-room/schema/office-room-storage-postgres.sql cloudflare-room/schema/office-room-storage-postgres.sql
COPY cloudflare-room/test/office-room-storage-pg.integration.mjs cloudflare-room/test/office-room-storage-pg.integration.mjs
COPY cloudflare-room/test/office-room-storage-pg.test.mjs cloudflare-room/test/office-room-storage-pg.test.mjs
COPY cloudflare-room/test/contracts/room-storage-port-cases.mjs cloudflare-room/test/contracts/room-storage-port-cases.mjs
COPY cloudflare-room/test/contracts/room-storage-port-programs.mjs cloudflare-room/test/contracts/room-storage-port-programs.mjs
COPY cloudflare-room/test/support/pg-test-client.mjs cloudflare-room/test/support/pg-test-client.mjs
COPY cloudflare-room/test/support/pg-test-cluster.mjs cloudflare-room/test/support/pg-test-cluster.mjs
COPY cloudflare-room/src/office-auth-fixture.mjs cloudflare-room/src/office-auth-fixture.mjs
COPY cloudflare-room/src/office-room-auth-task-fixture.mjs cloudflare-room/src/office-room-auth-task-fixture.mjs
COPY cloudflare-room/src/office-room-storage-fixture.mjs cloudflare-room/src/office-room-storage-fixture.mjs
COPY cloudflare-room/src/office-room-task-pg-fixture.mjs cloudflare-room/src/office-room-task-pg-fixture.mjs
COPY cloudflare-room/src/office-room-task-service.mjs cloudflare-room/src/office-room-task-service.mjs
COPY cloudflare-room/src/office-task-model.mjs cloudflare-room/src/office-task-model.mjs
COPY cloudflare-room/test/office-room-task-pg.integration.mjs cloudflare-room/test/office-room-task-pg.integration.mjs
COPY cloudflare-room/test/office-room-task-pg.test.mjs cloudflare-room/test/office-room-task-pg.test.mjs
COPY cloudflare-room/src/office-room-outbox.mjs cloudflare-room/src/office-room-outbox.mjs
COPY cloudflare-room/test/contracts/room-outbox-cases.mjs cloudflare-room/test/contracts/room-outbox-cases.mjs
COPY cloudflare-room/test/office-room-outbox-pg.integration.mjs cloudflare-room/test/office-room-outbox-pg.integration.mjs
COPY cloudflare-room/test/office-room-outbox.test.mjs cloudflare-room/test/office-room-outbox.test.mjs
COPY cloudflare-room/src/office-room-recovery.mjs cloudflare-room/src/office-room-recovery.mjs
COPY cloudflare-room/test/contracts/room-recovery-cases.mjs cloudflare-room/test/contracts/room-recovery-cases.mjs
COPY cloudflare-room/test/office-room-recovery-pg.integration.mjs cloudflare-room/test/office-room-recovery-pg.integration.mjs
COPY cloudflare-room/test/office-room-recovery.test.mjs cloudflare-room/test/office-room-recovery.test.mjs
COPY cloudflare-room/src/office-room-worker.mjs cloudflare-room/src/office-room-worker.mjs
COPY cloudflare-room/test/contracts/room-worker-cases.mjs cloudflare-room/test/contracts/room-worker-cases.mjs
COPY cloudflare-room/test/office-room-worker-pg.integration.mjs cloudflare-room/test/office-room-worker-pg.integration.mjs
COPY cloudflare-room/test/office-room-worker.test.mjs cloudflare-room/test/office-room-worker.test.mjs
COPY cloudflare-room/test/contracts/room-kick-cases.mjs cloudflare-room/test/contracts/room-kick-cases.mjs
COPY cloudflare-room/test/office-room-kick-pg.integration.mjs cloudflare-room/test/office-room-kick-pg.integration.mjs
COPY cloudflare-room/test/office-room-kick.test.mjs cloudflare-room/test/office-room-kick.test.mjs
COPY cloudflare-room/src/portable-api-server.mjs cloudflare-room/src/portable-api-server.mjs
COPY cloudflare-room/src/portable-api-pg-readiness.mjs cloudflare-room/src/portable-api-pg-readiness.mjs
COPY cloudflare-room/test/portable-api-pg.integration.mjs cloudflare-room/test/portable-api-pg.integration.mjs
COPY cloudflare-room/test/portable-api-server.test.mjs cloudflare-room/test/portable-api-server.test.mjs
COPY cloudflare-room/src/portable-runtime.mjs cloudflare-room/src/portable-runtime.mjs
COPY cloudflare-room/test/portable-runtime.test.mjs cloudflare-room/test/portable-runtime.test.mjs
COPY cloudflare-room/test/portable-runtime-pg.integration.mjs cloudflare-room/test/portable-runtime-pg.integration.mjs
COPY cloudflare-room/test/support/runtime-harness.mjs cloudflare-room/test/support/runtime-harness.mjs
COPY cloudflare-room/test/support/runtime-client.mjs cloudflare-room/test/support/runtime-client.mjs
COPY cloudflare-room/test/support/runtime-settings.mjs cloudflare-room/test/support/runtime-settings.mjs
COPY cloudflare-room/test/support/runtime-smoke.mjs cloudflare-room/test/support/runtime-smoke.mjs
COPY cloudflare-room/src/core.mjs cloudflare-room/src/core.mjs
COPY cloudflare-room/src/office-room-meeting-service.mjs cloudflare-room/src/office-room-meeting-service.mjs
COPY cloudflare-room/test/contracts/room-meeting-cases.mjs cloudflare-room/test/contracts/room-meeting-cases.mjs
COPY cloudflare-room/test/office-room-meeting.test.mjs cloudflare-room/test/office-room-meeting.test.mjs
COPY cloudflare-room/test/office-room-meeting-pg.integration.mjs cloudflare-room/test/office-room-meeting-pg.integration.mjs
ENV ROOM_PG_BIN=/usr/lib/postgresql/17/bin HOME=/tmp TMPDIR=/tmp
USER 999:999
ENTRYPOINT ["/usr/local/bin/node", "--test"]
CMD ["--test-concurrency=1", "cloudflare-room/test/office-room-storage-pg.integration.mjs", "cloudflare-room/test/office-room-task-pg.integration.mjs", "cloudflare-room/test/office-room-outbox-pg.integration.mjs", "cloudflare-room/test/office-room-recovery-pg.integration.mjs", "cloudflare-room/test/office-room-worker-pg.integration.mjs", "cloudflare-room/test/portable-api-pg.integration.mjs", "cloudflare-room/test/portable-runtime-pg.integration.mjs", "cloudflare-room/test/office-room-meeting-pg.integration.mjs"]
