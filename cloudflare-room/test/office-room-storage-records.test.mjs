import test from "node:test";
import assert from "node:assert/strict";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { createMemoryTransactionFixture, createOfficeTaskModel, putSyntheticGrant } from "../src/office-task-model.mjs";

const A = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
const PREFIX = "office:v2:test:office-syn-a:room-syn-a:";
const GRANT = "grant:grant-syn-dot";
const grant = { kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: false };
const task = {
  schema: "ai-office.task.v1", synthetic: true, taskId: "t1", attempt: 1, title: "Synthetic", assignee: "grok",
  acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [], reportEventId: null,
  version: 1, lastEventAt: "2030-01-01T00:00:00.000Z", state: "assigned",
};
const envelope = (record, value, extra = {}) =>
  ({ schema: "ai-office.room-record.v2", ...A, record, value, ...extra });
const without = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
const BAD_GRANTS = [
  null, "grant", [], {}, without(grant, "revoked"), { ...grant, extra: 1 }, { ...grant, revoked: "false" },
  { ...grant, expiresAt: Infinity }, { ...grant, expiresAt: "2000000000000" }, { ...grant, seat: "nobody" },
  { ...grant, kind: "operator" }, { ...grant, seat: null },
];
const BAD_TASKS = [
  null, {}, without(task, "state"), { ...task, roomId: "room-syn-a" }, { ...task, taskId: "t2" },
  { ...task, schema: "ai-office.task.v2" }, { ...task, synthetic: false }, { ...task, assignee: "dot" },
  { ...task, state: "done" }, { ...task, version: 0 }, { ...task, attempt: 2 }, { ...task, lastEventAt: "soon" },
  { ...task, reportEventId: "a:b" }, { ...task, supersedes: undefined }, { ...task, title: " " },
  { ...task, acceptance: [] }, { ...task, acceptance: new Array(1) },
  { ...task, acceptance: [task.acceptance[0], task.acceptance[0]] },
  { ...task, acceptance: [{ ...task.acceptance[0], extra: 1 }] }, { ...task, dependsOn: [{ taskId: "t0" }] },
];

/** A backend that counts every physical access, seeded with the given keys. */
async function backend(seed = {}) {
  const memory = createMemoryTransactionFixture();
  await memory.transaction(async tx => { for (const [key, value] of Object.entries(seed)) await tx.put(key, value); });
  const access = [];
  const storage = {
    transaction: work => memory.transaction(tx => work({
      get: key => { access.push(["get", key]); return tx.get(key); },
      put: (key, value) => { access.push(["put", key]); return tx.put(key, value); },
    })),
  };
  const store = createOfficeRoomStorageFixture({ storage, ...A, enabled: true });
  return { memory, access, store };
}

test("absent records are legitimate and valid records round trip inside a stamped envelope", async () => {
  const { memory, store } = await backend();
  await store.transaction(async tx => {
    assert.equal(await tx.get(GRANT), undefined);
    assert.equal(await tx.get("task:t1"), undefined);
    await tx.put(GRANT, grant);
    await tx.put("task:t1", task);
  });
  assert.deepEqual(await store.transaction(tx => tx.get("task:t1")), task);
  assert.deepEqual(await store.transaction(tx => tx.get(GRANT)), grant);
  assert.deepEqual(memory.snapshot(), {
    [PREFIX + GRANT]: envelope(GRANT, grant),
    [PREFIX + "task:t1"]: envelope("task:t1", task),
  });
});

test("an invalid value is refused without any backend access", async () => {
  const { memory, access, store } = await backend();
  for (const [record, values] of [[GRANT, BAD_GRANTS], ["task:t1", BAD_TASKS]]) {
    for (const value of [...values, undefined, () => {}]) {
      await assert.rejects(store.transaction(tx => tx.put(record, value)));
    }
  }
  assert.deepEqual(access, []);
  assert.deepEqual(memory.snapshot(), {});
});

test("a damaged or foreign stored record is refused and never overwritten", async () => {
  for (const [record, good, values] of [[GRANT, grant, BAD_GRANTS], ["task:t1", task, BAD_TASKS]]) {
    const damaged = [
      ...values.map(value => envelope(record, value)),
      // A bare v1 shaped value, a partial envelope and copies that belong elsewhere.
      good, null, "text", without(envelope(record, good), "roomId"), envelope(record, good, { extra: 1 }),
      envelope(record, good, { roomId: "room-syn-b" }), envelope(record, good, { officeId: "office-syn-b" }),
      envelope(record, good, { environment: "production" }), envelope(record, good, { schema: "v1" }),
      envelope(record, good, { record: record + "x" }),
    ];
    for (const stored of damaged) {
      const { memory, access, store } = await backend({ [PREFIX + record]: stored });
      const before = memory.snapshot();
      await assert.rejects(store.transaction(tx => tx.get(record)), /Invalid persisted room record/);
      await assert.rejects(store.transaction(tx => tx.put(record, good)), /Invalid persisted room record/);
      // Catching the error inside the transaction cannot commit anything either.
      await assert.rejects(store.transaction(async tx => {
        await tx.put("seq", 1).catch(() => {});
        await tx.get(record).catch(() => {});
      }), /Invalid persisted room record/);
      assert.deepEqual(memory.snapshot(), before);
      assert(access.every(([method, key]) => method === "get" || key === PREFIX + "seq"));
    }
  }
});

test("operations the caller does not await still abort the transaction", async () => {
  const { memory, access, store } = await backend({ [PREFIX + GRANT]: "damaged" });
  const before = memory.snapshot();
  for (const stray of [tx => tx.get(GRANT), tx => tx.put(GRANT, grant), tx => tx.put("task:t1", {}), tx => tx.get("state")]) {
    await assert.rejects(store.transaction(async tx => {
      await tx.put("seq", 1);
      stray(tx);
    }), TypeError);
  }
  assert.deepEqual(memory.snapshot(), before);
  assert(access.every(([, key]) => key.startsWith(PREFIX)));
});

test("the transaction waits for operations the caller does not await", async () => {
  const memory = createMemoryTransactionFixture();
  const slow = () => new Promise(resolve => setTimeout(resolve, 5));
  const storage = {
    transaction: work => memory.transaction(tx => work({
      get: async key => { await slow(); return tx.get(key); },
      put: (key, value) => tx.put(key, value),
    })),
  };
  const store = createOfficeRoomStorageFixture({ storage, ...A, enabled: true });
  await store.transaction(async tx => { tx.put(GRANT, grant); });
  assert.deepEqual(memory.snapshot(), { [PREFIX + GRANT]: envelope(GRANT, grant) });
  await memory.transaction(tx => tx.put(PREFIX + GRANT, "damaged"));
  await assert.rejects(store.transaction(async tx => {
    await tx.put("seq", 1);
    tx.put(GRANT, grant);
  }), /Invalid persisted room record/);
  assert.deepEqual(memory.snapshot(), { [PREFIX + GRANT]: "damaged" });
});

test("a value changed after put was called is not what gets stored", async () => {
  const { store } = await backend();
  const mine = structuredClone(task);
  await store.transaction(async tx => {
    const written = tx.put("task:t1", mine);
    mine.assignee = "dot";
    await written;
  });
  assert.deepEqual(await store.transaction(tx => tx.get("task:t1")), task);
});

test("records written by the S1 model satisfy the v2 checks", async () => {
  const s1 = createMemoryTransactionFixture();
  const NOW = Date.parse("2030-01-01T00:00:00Z");
  const principal = await putSyntheticGrant(s1, { ...A, grantRef: "grant-syn-dot", kind: "agent", seat: "dot", expiresAt: NOW + 1000 });
  const model = createOfficeTaskModel({
    environment: "test", officeId: A.officeId, store: s1, now: () => NOW, rateGate: null, staleAfterMs: null, enabled: true,
    limits: { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 100 },
  });
  const create = (taskId, extra) => model.write(principal, {
    schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId: "e-" + taskId, expectedVersion: 0,
    type: "task.created", payload: { title: "Synthetic", assignee: "grok", acceptance: task.acceptance, dependsOn: [], ...extra },
  });
  await create("t0", {});
  await model.write(principal, {
    schema: "ai-office.write.v1", synthetic: true, taskId: "t0", attempt: 1, eventId: "cancel", expectedVersion: 1,
    type: "task.cancelled", payload: { reason: "Synthetic" },
  });
  await create("t1", { supersedes: "t0", dependsOn: [{ taskId: "t0", needs: "n" }] });
  const written = Object.entries(s1.snapshot())
    .map(([key, value]) => [key.replace("office:v1:test:office-syn-a:", ""), value])
    .filter(([record]) => /^(task|grant):/.test(record));
  assert.equal(written.length, 3);
  const { store } = await backend();
  await store.transaction(async tx => { for (const [record, value] of written) await tx.put(record, value); });
  for (const [record, value] of written) assert.deepEqual(await store.transaction(tx => tx.get(record)), value);
});
