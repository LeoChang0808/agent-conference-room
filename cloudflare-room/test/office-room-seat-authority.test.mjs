// Real-seat Test authority over the in-memory room partition; see the shared cases.
import test from "node:test";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { seatAuthorityCases } from "./contracts/room-seat-authority-cases.mjs";

const driver = {
  async fresh() {
    let storage = createMemoryTransactionFixture();
    return {
      openStore: scope => {
        // Resolved per transaction, so a restore swaps the backend under every open port.
        const port = () => createOfficeRoomStorageFixture({ storage, ...scope });
        return { transaction: work => port().transaction(work) };
      },
      snapshot: async () => storage.snapshot(),
      async restore(snapshot) {
        storage = createMemoryTransactionFixture();
        await storage.transaction(async tx => { for (const [key, value] of Object.entries(snapshot)) await tx.put(key, value); });
      },
      records: async () => storage.snapshot(),
    };
  },
};

for (const [name, run] of Object.entries(seatAuthorityCases(driver))) test(name, run);
