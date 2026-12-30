import test from "node:test";
import assert from "node:assert/strict";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";

const A = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
const B = { ...A, roomId: "room-syn-b" };
const prefix = p => `office:v2:${p.environment}:${p.officeId}:${p.roomId}:`;
const SHARED = ["task:t1", "inbox:dot", "inbox:dot:1", "idem:t1:1:e1", "seq", "grant:grant-syn-dot"];
// Sentinels no room-A transaction may read or change.
const FOREIGN = [
  ...["test", "production"].flatMap(env => SHARED.map(record => `office:v1:${env}:${A.officeId}:${record}`)),
  ...[B, { ...A, environment: "production" }, { ...A, officeId: "office-syn-other" }]
    .flatMap(p => SHARED.map(record => prefix(p) + record)),
  "state", "room:synthetic-v1", "room-index-v2", "human:x",
];

// Grant and task records are now validated, so they need well formed synthetic values.
const task = title => ({
  schema: "ai-office.task.v1", synthetic: true, taskId: "t1", attempt: 1, title, assignee: "grok",
  acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [], reportEventId: null,
  version: 1, lastEventAt: "2030-01-01T00:00:00.000Z", state: "assigned",
});
const valueFor = (record, tag) => record.startsWith("task:") ? task(tag)
  : record.startsWith("grant:") ? { kind: "agent", seat: "dot", expiresAt: tag.length, revoked: false }
  : tag;
const sentinel = key => {
  const at = prefix(B).length;
  if (!key.startsWith(prefix(B))) return "sentinel:" + key;
  const record = key.slice(at);
  const value = valueFor(record, "sentinel:" + key);
  return /^(task|grant):/.test(record)
    ? { schema: "ai-office.room-record.v2", ...B, record, value }
    : value;
};

/** In-memory stand-in that records every physical key the backend is asked for. */
async function backend(options) {
  let failKey = null;
  const memory = createMemoryTransactionFixture({ beforePut: key => { if (key === failKey) throw new Error("Synthetic fault"); } });
  await memory.transaction(async tx => { for (const key of FOREIGN) await tx.put(key, sentinel(key)); });
  const access = [];
  const storage = {
    transaction: work => memory.transaction(tx => work({
      get: key => { access.push(key); return tx.get(key); },
      put: (key, value) => { access.push(key); return tx.put(key, value); },
    })),
  };
  const open = (partition, extra = {}) =>
    createOfficeRoomStorageFixture({ storage, ...partition, enabled: true, ...options, ...extra });
  return { memory, access, open, seeded: memory.snapshot(), fail: key => { failKey = key; } };
}

test("the fixture is off unless enabled is exactly true", async () => {
  const storage = { transaction() { throw new Error("Disabled fixture touched storage"); } };
  for (const enabled of [undefined, false, "true", 1]) {
    const store = createOfficeRoomStorageFixture({ storage, ...A, enabled });
    await assert.rejects(store.transaction(() => assert.fail("ran")), { code: "E_FEATURE_DISABLED", status: 403 });
  }
});

test("only an explicit synthetic test partition can be opened", () => {
  const storage = { transaction() {} };
  const bad = [
    { environment: "production" }, { environment: undefined }, { officeId: "office" }, { officeId: "office-syn-a:room-syn-a" },
    { officeId: undefined }, { officeId: { toString: () => "office-syn" } }, { roomId: "synthetic-v1" }, { roomId: "room-syn-" },
    { roomId: "room-syn-a:task" }, { roomId: "room-syn-a\n" }, { roomId: "room-syn-" + "a".repeat(128) }, { roomId: undefined },
    { storage: {} },
  ];
  for (const change of bad) {
    assert.throws(() => createOfficeRoomStorageFixture({ storage, ...A, ...change }), TypeError, JSON.stringify(change));
  }
});

test("two rooms of one office keep the same record names apart and leave old keys alone", async () => {
  const { memory, access, open, seeded } = await backend();
  // Room B already holds sentinels; room A starts empty and must not fall back to any of them.
  await open(A).transaction(async tx => {
    for (const record of SHARED) assert.equal(await tx.get(record), undefined, record);
    for (const record of SHARED) await tx.put(record, valueFor(record, "A:" + record));
  });
  await open(B).transaction(async tx => {
    for (const record of SHARED) assert.deepEqual(await tx.get(record), valueFor(record, "sentinel:" + prefix(B) + record));
    for (const record of SHARED) await tx.put(record, valueFor(record, "B:" + record));
  });
  await open(A).transaction(async tx => {
    for (const record of SHARED) assert.deepEqual(await tx.get(record), valueFor(record, "A:" + record));
  });
  const after = memory.snapshot();
  for (const key of FOREIGN.filter(key => !key.startsWith(prefix(B)))) assert.deepEqual(after[key], seeded[key], key);
  assert(access.every(key => key.startsWith(prefix(A)) || key.startsWith(prefix(B))));
  assert.deepEqual(Object.keys(after).filter(key => !(key in seeded)).sort(), SHARED.map(r => prefix(A) + r).sort());
});

test("a malformed or full key aborts the whole transaction before the backend sees it", async () => {
  const { memory, access, open, seeded } = await backend();
  const bad = [
    ...FOREIGN, prefix(A) + "task:t1", "", "task:", "task:a:b", "task:a/b", "task:t1\n", " task:t1", "../task:t1",
    "event:0", "event:01", "inbox:nobody", "grant:real-grant", "task:" + "a".repeat(2100),
    undefined, null, 1, ["task:t1"], { toString: () => "task:t1" },
  ];
  for (const record of bad) {
    for (const method of ["get", "put"]) {
      access.length = 0;
      await assert.rejects(open(A).transaction(async tx => {
        await tx.put("seq", 0);
        await assert.rejects(tx[method](record, "x"), TypeError);
        // Swallowing the rejection does not let the transaction continue or commit.
        await assert.rejects(tx.put("seq", 1), TypeError);
      }), TypeError);
      assert.deepEqual(access, [prefix(A) + "seq"]);
    }
  }
  assert.deepEqual(memory.snapshot(), seeded);
});

test("a failed or rolled back transaction commits nothing and touches only its own room", async () => {
  const { memory, access, open, seeded, fail } = await backend();
  const writeAll = async tx => { for (const record of SHARED) await tx.put(record, valueFor(record, "A")); };
  await assert.rejects(open(A).transaction(async tx => { await writeAll(tx); throw new Error("Synthetic abort"); }), /Synthetic abort/);
  fail(prefix(A) + SHARED.at(-1));
  await assert.rejects(open(A).transaction(writeAll), /Synthetic fault/);
  assert.deepEqual(memory.snapshot(), seeded);
  assert(access.length > 0 && access.every(key => key.startsWith(prefix(A))));
});

test("a transaction handle stops working once its transaction ends", async () => {
  const { access, open } = await backend();
  let kept;
  await open(A).transaction(async tx => { kept = tx; });
  await assert.rejects(kept.get("seq"), /has ended/);
  await assert.rejects(kept.put("seq", 1), /has ended/);
  assert.deepEqual(access, []);
});
