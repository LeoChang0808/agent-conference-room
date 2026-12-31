// Test only: the server-owned synthetic registry and fixture limits of the runtime tests.
export const RUNTIME = Object.freeze({
  registry: ["a", "b"].map(room => ({ officeId: "office-syn-a", roomId: "room-syn-" + room, grantRef: "grant-syn-dot" })),
  taskLimits: { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 },
  workerLimits: { maxRooms: 10, batchSize: 10, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000,
    deliveryTimeoutMs: 1000, minDelayMs: 20, idleIntervalMs: 200, baseBackoffMs: 100, maxBackoffMs: 500 },
});
