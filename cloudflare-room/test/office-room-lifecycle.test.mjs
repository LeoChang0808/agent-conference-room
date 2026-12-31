// The shared S3 lifecycle scenarios over the in-memory backend. Logic only: no
// real database, concurrency between processes or restart.
import test from "node:test";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { CASES } from "./contracts/room-lifecycle-cases.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;

function memoryDriver() {
  const memory = createMemoryTransactionFixture();
  return {
    openStore: () => scope => createRoomStoragePort({ storage: memory, ...scope }),
    records: async room => Object.fromEntries(Object.entries(memory.snapshot())
      .filter(([key]) => key.startsWith(prefix(room))).map(([key, value]) => [key.slice(prefix(room).length), value])),
  };
}

for (const [name, run] of CASES) test("lifecycle: " + name, () => run(memoryDriver()));
