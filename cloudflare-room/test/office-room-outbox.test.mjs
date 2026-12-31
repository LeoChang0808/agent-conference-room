// The shared outbox scenarios over the in-memory backend. Logic only: no real
// database, concurrency between processes or restart.
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { CASES } from "./contracts/room-outbox-cases.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;

function memoryDriver() {
  let memory = createMemoryTransactionFixture();
  return {
    openStore: () => scope => createRoomStoragePort({ storage: memory, ...scope }),
    records: async room => Object.fromEntries(Object.entries(memory.snapshot())
      .filter(([key]) => key.startsWith(prefix(room))).map(([key, value]) => [key.slice(prefix(room).length), value])),
    seed: (room, record, value) => memory.transaction(tx => tx.put(prefix(room) + record, value)),
    reset: async () => { memory = createMemoryTransactionFixture(); },
    restart: async () => {},
  };
}

for (const [name, run] of CASES) test("outbox: " + name, () => run(memoryDriver()));

test("the four new record names are strict", async () => {
  const memory = createMemoryTransactionFixture();
  const port = createRoomStoragePort({ storage: memory, environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", enabled: true });
  for (const name of ["dispatch-cursor:dot", "dispatch:1:dot", "receipt:2:operator", "start:t:1:e3"]) {
    assert.equal(await port.transaction(tx => tx.get(name)), undefined);
  }
  for (const name of ["dispatch-cursor:mallory", "dispatch-cursor:dot:1", "dispatch:0:dot", "dispatch:1", "dispatch:1:dot:x",
    "receipt:1:mallory", "receipt:01:dot", "start:t:1", "start:t:0:e", "start:t:1:e:x", "outbox-cursor:dot"]) {
    await assert.rejects(port.transaction(tx => tx.get(name)), /Invalid record name/, name);
  }
});
