// Synthetic only: the shared room task service and gate over the PostgreSQL room
// adapter. Default off, imported by no Worker or API. The server injects the pool
// and picks the room. This persists events; it pushes nothing.

import { createRoomTaskGate, createRoomTaskService } from "./office-room-task-service.mjs";
import { createPgRoomStoragePort } from "./office-room-storage-pg.mjs";

export { createSyntheticRoomContextSource } from "./office-room-task-service.mjs";

const over = pool => scope => createPgRoomStoragePort({ pool, ...scope });

/** Includes the test-only grant setup; give callers the gate, not this. */
export function createOfficeRoomTaskPgFixture({ pool, ...options } = {}) {
  return createRoomTaskService({ ...options, openStore: over(pool) });
}

export function createOfficeRoomAuthTaskPgFixture({ pool, ...options } = {}) {
  return createRoomTaskGate({ ...options, openStore: over(pool) });
}
