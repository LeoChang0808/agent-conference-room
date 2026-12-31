// The shared recovery scenarios over the in-memory backend. Logic only: no real
// database, process concurrency or restart.
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { CASES } from "./contracts/room-recovery-cases.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;

function memoryDriver() {
  let memory = createMemoryTransactionFixture();
  return {
    openStore: () => scope => createRoomStoragePort({ storage: memory, ...scope }),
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

for (const [name, run] of CASES) test("recovery: " + name, () => run(memoryDriver()));

test("the three new record names are strict", async () => {
  const port = createRoomStoragePort({ storage: createMemoryTransactionFixture(), environment: "test",
    officeId: "office-syn-a", roomId: "room-syn-a", enabled: true });
  for (const name of ["recovery-cursor:dot", "execution-cursor:dot", "ready:t:1:e3"]) {
    assert.equal(await port.transaction(tx => tx.get(name)), undefined);
  }
  for (const name of ["recovery-cursor:claude", "execution-cursor", "recovery-cursor:dot:1", "ready:t:1", "ready:t:0:e", "ready:t:1:e:x"]) {
    await assert.rejects(port.transaction(tx => tx.get(name)), /Invalid record name/, name);
  }
});
