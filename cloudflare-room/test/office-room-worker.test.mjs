// The shared worker scenarios over the in-memory backend. Logic only: no real
// database, process concurrency or restart.
import test from "node:test";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { CASES } from "./contracts/room-worker-cases.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;

function memoryDriver() {
  let memory = createMemoryTransactionFixture();
  return {
    // A worker keeps its ports, so they must follow a store that remove() replaces.
    openStore: () => scope => createRoomStoragePort({ storage: { transaction: work => memory.transaction(work) }, ...scope }),
    records: async room => Object.fromEntries(Object.entries(memory.snapshot())
      .filter(([key]) => key.startsWith(prefix(room))).map(([key, value]) => [key.slice(prefix(room).length), value])),
    seed: (room, record, value) => memory.transaction(tx => tx.put(prefix(room) + record, value)),
    // The fixture has no delete, so the other keys are copied to a new one.
    async remove(room, record) {
      const entries = Object.entries(memory.snapshot()).filter(([key]) => key !== prefix(room) + record);
      memory = createMemoryTransactionFixture();
      await memory.transaction(async tx => { for (const [key, value] of entries) await tx.put(key, value); });
    },
    reset: async () => { memory = createMemoryTransactionFixture(); },
    restart: async () => {},
  };
}

for (const [name, run] of CASES) test("worker: " + name, () => run(memoryDriver()));
