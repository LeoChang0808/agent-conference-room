// Synthetic S2 trusted-context gate over the Durable Object room partition.
// Default off, test only, imported by no Worker. The gate itself is shared.

import { createRoomTaskGate } from "./office-room-task-service.mjs";
import { createOfficeRoomStorageFixture } from "./office-room-storage-fixture.mjs";

export { createSyntheticRoomContextSource } from "./office-room-task-service.mjs";

export function createOfficeRoomAuthTaskFixture({ storage, ...options } = {}) {
  return createRoomTaskGate({ ...options, openStore: scope => createOfficeRoomStorageFixture({ storage, ...scope }) });
}
