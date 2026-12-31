// The shared contract over the in-memory backend. This checks the port's logic
// only; it says nothing about a real database, isolate or restart.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { CASES } from "./contracts/room-storage-port-cases.mjs";
import { PROGRAMS, SCOPES, faultyStorage } from "./contracts/room-storage-port-programs.mjs";

function memoryDriver() {
  const memory = createMemoryTransactionFixture();
  const open = (scope, storage = memory, enabled = true) => createRoomStoragePort({ storage, ...scope, enabled });
  return {
    async run(via, room, program, args, { failAfterPut, enabled = true } = {}) {
      try {
        const port = open(SCOPES[room], faultyStorage(memory, failAfterPut), enabled);
        const result = await port.transaction(tx => PROGRAMS[program](tx, structuredClone(args)));
        return { ok: true, result, isolate: "port-" + via };
      } catch (error) {
        return { ok: false, error: error.code ?? error.message, isolate: "port-" + via };
      }
    },
    async probe(scope) {
      try {
        open(scope);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    },
    seed: entries => memory.transaction(async tx => { for (const [key, value] of Object.entries(entries)) await tx.put(key, value); }),
    snapshot: async () => memory.snapshot(),
    // Ports are built per call; the memory backend itself cannot restart.
    restart: async () => {},
  };
}

for (const [name, run] of CASES) test("contract: " + name, () => run(memoryDriver()));

test("the fixture is the portable port, not a second copy of its rules", async () => {
  assert.equal(createOfficeRoomStorageFixture, createRoomStoragePort);
  const source = await readFile(new URL("../src/office-room-storage-port.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\b|\bimport\(|\brequire\(|\bprocess\.|cloudflare:|node:/m);
});

test("a handle cannot be used after its transaction ends", async () => {
  const memory = createMemoryTransactionFixture();
  const port = createRoomStoragePort({ storage: memory, ...SCOPES.a, enabled: true });
  let kept;
  await port.transaction(async tx => { kept = tx; });
  await assert.rejects(kept.get("seq"), /has ended/);
  await assert.rejects(kept.put("seq", 1), /has ended/);
  assert.deepEqual(memory.snapshot(), {});
});

test("a backend that runs work again starts from a clean handle", async () => {
  const memory = createMemoryTransactionFixture();
  let attempts = 0;
  const conflicted = {
    transaction: work => memory.transaction(async tx => {
      // The first attempt is poisoned and thrown away, as after a serialization conflict.
      await work({ get: tx.get, put: async () => {} }).catch(() => {});
      return work(tx);
    }),
  };
  const port = createRoomStoragePort({ storage: conflicted, ...SCOPES.a, enabled: true });
  await port.transaction(async tx => {
    if (++attempts === 1) await tx.get("not a record");
    await tx.put("seq", attempts);
  });
  assert.deepEqual(memory.snapshot(), { "office:v2:test:office-syn-a:room-syn-a:seq": 2 });
});

test("the port waits for unawaited operations before a slow backend commits", async () => {
  const memory = createMemoryTransactionFixture();
  const later = () => new Promise(resolve => setImmediate(resolve));
  const slow = {
    transaction: work => memory.transaction(tx => work({
      get: async key => { await later(); return tx.get(key); },
      put: async (key, value) => { await later(); return tx.put(key, value); },
    })),
  };
  const port = createRoomStoragePort({ storage: slow, ...SCOPES.a, enabled: true });
  await port.transaction(async tx => {
    tx.put("grant:grant-syn-dot", { kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: false });
    tx.put("seq", 1);
  });
  assert.equal(Object.keys(memory.snapshot()).length, 2);
});
