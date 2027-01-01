FROM docker.io/library/node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS dependencies
WORKDIR /runner
COPY tests/portable-runtime/package.json tests/portable-runtime/package-lock.json ./
RUN npm ci --ignore-scripts --omit=optional --no-audit --no-fund

FROM docker.io/library/postgres:17.12-trixie@sha256:00bac32e99d4924150fa2a55aa5ae7ef0cea493b04f9484af55219ca20152a57 AS runtime
WORKDIR /runner
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /runner/node_modules ./node_modules
COPY cloudflare-room/schema/office-room-storage-postgres.sql cloudflare-room/schema/office-room-storage-postgres.sql
COPY cloudflare-room/src/office-auth-fixture.mjs cloudflare-room/src/office-auth-fixture.mjs
COPY cloudflare-room/src/office-room-notify-http.mjs cloudflare-room/src/office-room-notify-http.mjs
COPY cloudflare-room/src/office-room-outbox.mjs cloudflare-room/src/office-room-outbox.mjs
COPY cloudflare-room/src/office-room-recovery.mjs cloudflare-room/src/office-room-recovery.mjs
COPY cloudflare-room/src/office-room-storage-pg.mjs cloudflare-room/src/office-room-storage-pg.mjs
COPY cloudflare-room/src/office-room-storage-port.mjs cloudflare-room/src/office-room-storage-port.mjs
COPY cloudflare-room/src/office-room-task-pg-fixture.mjs cloudflare-room/src/office-room-task-pg-fixture.mjs
COPY cloudflare-room/src/office-room-task-service.mjs cloudflare-room/src/office-room-task-service.mjs
COPY cloudflare-room/src/office-room-worker.mjs cloudflare-room/src/office-room-worker.mjs
COPY cloudflare-room/src/office-task-model.mjs cloudflare-room/src/office-task-model.mjs
COPY cloudflare-room/src/portable-api-pg-readiness.mjs cloudflare-room/src/portable-api-pg-readiness.mjs
COPY cloudflare-room/src/portable-api-server.mjs cloudflare-room/src/portable-api-server.mjs
COPY cloudflare-room/src/portable-runtime.mjs cloudflare-room/src/portable-runtime.mjs
COPY cloudflare-room/test/support/runtime-client.mjs cloudflare-room/test/support/runtime-client.mjs
COPY cloudflare-room/test/support/runtime-harness.mjs cloudflare-room/test/support/runtime-harness.mjs
COPY cloudflare-room/test/support/runtime-settings.mjs cloudflare-room/test/support/runtime-settings.mjs
COPY tests/portable-runtime/run.mjs tests/portable-runtime/run.mjs
COPY cloudflare-room/src/core.mjs cloudflare-room/src/core.mjs
COPY cloudflare-room/src/office-room-meeting-service.mjs cloudflare-room/src/office-room-meeting-service.mjs
COPY cloudflare-room/src/portable-meeting-mcp-http.mjs cloudflare-room/src/portable-meeting-mcp-http.mjs
COPY cloudflare-room/src/portable-meeting-mcp.mjs cloudflare-room/src/portable-meeting-mcp.mjs
COPY cloudflare-room/src/portable-office-task-mcp.mjs cloudflare-room/src/portable-office-task-mcp.mjs
COPY tests/portable-runtime/meeting.mjs tests/portable-runtime/meeting.mjs
COPY cloudflare-room/src/office-room-seat-credential.mjs cloudflare-room/src/office-room-seat-credential.mjs
COPY cloudflare-room/src/office-room-meeting-thread.mjs cloudflare-room/src/office-room-meeting-thread.mjs
COPY tests/portable-runtime/office-task-mcp.mjs tests/portable-runtime/office-task-mcp.mjs
COPY cloudflare-room/src/portable-mcp-credential-pg.mjs cloudflare-room/src/portable-mcp-credential-pg.mjs
COPY cloudflare-room/schema/portable-mcp-credential-postgres.sql cloudflare-room/schema/portable-mcp-credential-postgres.sql
ENV HOME=/tmp TMPDIR=/tmp
USER 999:999
ENTRYPOINT ["/usr/local/bin/node", "/runner/tests/portable-runtime/run.mjs"]
CMD ["--health-only"]

FROM runtime AS preview
COPY cloudflare-room/schema/office-quota-postgres.sql cloudflare-room/schema/office-quota-postgres.sql
COPY cloudflare-room/src/office-quota-model.mjs cloudflare-room/src/office-quota-model.mjs
COPY cloudflare-room/src/office-quota-pg.mjs cloudflare-room/src/office-quota-pg.mjs
COPY tests/portable-runtime/quota-preview.mjs tests/portable-runtime/quota-preview.mjs
COPY cloudflare-room/src/portable-office-preview.mjs cloudflare-room/src/portable-office-preview.mjs
COPY cloudflare-room/src/portable-office-preview/index.html cloudflare-room/src/portable-office-preview/index.html
COPY cloudflare-room/src/portable-office-preview/preview.js cloudflare-room/src/portable-office-preview/preview.js
COPY office_motion.js office_motion.js
COPY tests/portable-runtime/office-preview.mjs tests/portable-runtime/office-preview.mjs
COPY tests/portable-runtime/account-shell.mjs tests/portable-runtime/account-shell.mjs
COPY cloudflare-room/schema/office-account-read-postgres.sql cloudflare-room/schema/office-account-read-postgres.sql
COPY cloudflare-room/src/office-account-logout-pg.mjs cloudflare-room/src/office-account-logout-pg.mjs
COPY cloudflare-room/src/office-account-logout.mjs cloudflare-room/src/office-account-logout.mjs
COPY cloudflare-room/src/office-account-read-pg.mjs cloudflare-room/src/office-account-read-pg.mjs
COPY cloudflare-room/src/office-account-read.mjs cloudflare-room/src/office-account-read.mjs
COPY cloudflare-room/src/office-account-refresh-pg.mjs cloudflare-room/src/office-account-refresh-pg.mjs
COPY cloudflare-room/src/office-account-refresh.mjs cloudflare-room/src/office-account-refresh.mjs
COPY cloudflare-room/src/account-workspace-read.mjs cloudflare-room/src/account-workspace-read.mjs
COPY cloudflare-room/src/portable-account-server.mjs cloudflare-room/src/portable-account-server.mjs
COPY cloudflare-room/src/office-meeting-status.mjs cloudflare-room/src/office-meeting-status.mjs
COPY cloudflare-room/src/office-meeting-view.mjs cloudflare-room/src/office-meeting-view.mjs
COPY cloudflare-room/src/account-ui.mjs cloudflare-room/src/account-ui.mjs
COPY cloudflare-room/schema/office-account-signin-postgres.sql cloudflare-room/schema/office-account-signin-postgres.sql
COPY cloudflare-room/schema/office-account-oidc-postgres.sql cloudflare-room/schema/office-account-oidc-postgres.sql
COPY cloudflare-room/src/account-email-otp.mjs cloudflare-room/src/account-email-otp.mjs
COPY cloudflare-room/src/account-login-admission.mjs cloudflare-room/src/account-login-admission.mjs
COPY cloudflare-room/src/office-account-meeting-read-pg.mjs cloudflare-room/src/office-account-meeting-read-pg.mjs
COPY cloudflare-room/src/office-account-task-board.mjs cloudflare-room/src/office-account-task-board.mjs
COPY cloudflare-room/src/office-account-task-request.mjs cloudflare-room/src/office-account-task-request.mjs
COPY cloudflare-room/src/office-account-test-seat-board.mjs cloudflare-room/src/office-account-test-seat-board.mjs
COPY cloudflare-room/schema/office-account-task-request-postgres.sql cloudflare-room/schema/office-account-task-request-postgres.sql
COPY cloudflare-room/src/office-account-oidc-pg.mjs cloudflare-room/src/office-account-oidc-pg.mjs
COPY cloudflare-room/src/office-account-oidc.mjs cloudflare-room/src/office-account-oidc.mjs
COPY cloudflare-room/src/office-account-signin-pg.mjs cloudflare-room/src/office-account-signin-pg.mjs
COPY cloudflare-room/src/office-account-signin.mjs cloudflare-room/src/office-account-signin.mjs
COPY cloudflare-room/src/portable-google-login.mjs cloudflare-room/src/portable-google-login.mjs
COPY cloudflare-room/src/portable-google-synthetic-provider.mjs cloudflare-room/src/portable-google-synthetic-provider.mjs
COPY cloudflare-room/schema/office-account-email-postgres.sql cloudflare-room/schema/office-account-email-postgres.sql
COPY cloudflare-room/src/office-account-email-pg.mjs cloudflare-room/src/office-account-email-pg.mjs
COPY cloudflare-room/src/office-account-email.mjs cloudflare-room/src/office-account-email.mjs
COPY cloudflare-room/src/portable-email-login.mjs cloudflare-room/src/portable-email-login.mjs
COPY cloudflare-room/src/portable-email-synthetic-mailbox.mjs cloudflare-room/src/portable-email-synthetic-mailbox.mjs
COPY cloudflare-room/schema/office-account-admission-postgres.sql cloudflare-room/schema/office-account-admission-postgres.sql
COPY cloudflare-room/src/office-account-login-admission-pg.mjs cloudflare-room/src/office-account-login-admission-pg.mjs
COPY cloudflare-room/src/office-account-login-admission.mjs cloudflare-room/src/office-account-login-admission.mjs
COPY tests/portable-runtime/account-login-runtime.mjs tests/portable-runtime/account-login-runtime.mjs
COPY tests/portable-runtime/account-login.mjs tests/portable-runtime/account-login.mjs
COPY --from=office_scene /scene.svg tests/portable-runtime/scene.svg

FROM runtime AS default-runtime
