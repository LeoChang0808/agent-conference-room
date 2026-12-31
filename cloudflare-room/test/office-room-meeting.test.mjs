import test from "node:test";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { CASES } from "./contracts/room-meeting-cases.mjs";

for (const [name, run] of CASES) {
  test(name, async () => {
    const storage = createMemoryTransactionFixture();
    await run({
      openStore: () => scope => createRoomStoragePort({ ...scope, storage }),
      snapshot: () => storage.snapshot(),
      restart: async () => {}, // The case rebuilds services and contexts over the same store.
    });
  });
}
