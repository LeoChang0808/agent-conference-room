// Fixed values of the seat-fixture topology. Fixture values, not approved
// limits. The room is chosen here, by the server side, never by a request.
export const ROOM = Object.freeze({ environment: "test", officeId: "office-test-fixture", roomId: "room-test-fixture" });
export const SEATS = Object.freeze(["dot", "claude", "grok"]);
export const SEAT_TTL_HOURS = 1;
export const DATABASE = "office_seat_fixture";
export const DB_USER = "synthetic";

// Inside the containers only; compose publishes none of them.
export const PATHS = Object.freeze({
  pgData: "/var/lib/postgresql/data", pgSocket: "/tmp",
  dbHandoff: "/handoff/db/password", serviceHandoff: "/handoff/service/identity.json",
  seatHandoff: "/handoff/seats/bearers.json", control: "/control",
  seatDirectory: "/tmp/seat", ready: role => `/tmp/ready-${role}`,
});
export const NET = Object.freeze({
  postgres: { host: "postgres", port: 5432 },
  // Network aliases that exist on one network each, so a bind names exactly that network.
  core: { alias: "core-gate", port: 8081 },
  gateway: { alias: "mcp-edge", port: 8080 },
});

export const TASK_LIMITS = Object.freeze({ maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000,
  maxPageSize: 50, maxAuditEntries: 500 });
export const GATE_LIMITS = Object.freeze({ limits: TASK_LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000 });
export const GATEWAY_LIMITS = Object.freeze({ maxBodyBytes: 16384, requestsPerMinute: 120, failedAuthPerMinute: 20,
  maxSessions: 12, maxSessionsPerCredential: 2, maxPendingPerCredential: 4, sessionIdleMs: 600000, sessionMaxMs: 3600000,
  callTimeoutMs: 5000 });
export const CORE_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxInFlight: 16, callTimeoutMs: 4000, clockSkewMs: 5000,
  maxNonces: 4096 });
export const CLIENT_LIMITS = Object.freeze({ timeoutMs: 4500, maxOutstanding: 16, maxResponseBytes: 65536 });
export const WAIT_MS = 60000;
