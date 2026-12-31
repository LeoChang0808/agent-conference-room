// Synthetic S2 bridge: the shared room task service over the Durable Object room
// partition. Default off, test only, imported by no Worker.

import { createRoomTaskService } from "./office-room-task-service.mjs";
import { createOfficeRoomStorageFixture } from "./office-room-storage-fixture.mjs";

export function createOfficeRoomTaskFixture({ storage, ...options } = {}) {
  return createRoomTaskService({ ...options, openStore: scope => createOfficeRoomStorageFixture({ storage, ...scope }) });
}
