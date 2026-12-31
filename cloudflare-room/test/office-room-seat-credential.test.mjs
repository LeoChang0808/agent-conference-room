// The shared seat-credential scenarios over the in-memory backend. Logic only: no
// real database or concurrency between processes; restart only rebuilds the store.
import test from "node:test";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { CASES } from "./contracts/room-seat-credential-cases.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;

function memoryDriver() {
  let memory = createMemoryTransactionFixture();
  return {
    openStore: () => scope => createRoomStoragePort({ storage: memory, ...scope }),
    records: async room => Object.fromEntries(Object.entries(memory.snapshot())
      .filter(([key]) => key.startsWith(prefix(room))).map(([key, value]) => [key.slice(prefix(room).length), value])),
    // Only the committed records survive: a new fixture, filled from the old one.
    async restart() {
      const committed = memory.snapshot();
      memory = createMemoryTransactionFixture();
      await memory.transaction(async tx => { for (const [key, value] of Object.entries(committed)) await tx.put(key, value); });
    },
  };
}

for (const [name, run] of CASES) test("seat credential: " + name, () => run(memoryDriver()));
