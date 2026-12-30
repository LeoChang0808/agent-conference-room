import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryTransactionFixture, createOfficeTaskModel, putSyntheticGrant } from "../src/office-task-model.mjs";
import { createOfficeRoomTaskFixture } from "../src/office-room-task-fixture.mjs";

// Synthetic test values only; none of these is an approved product limit.
const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 5000 };
const START = Date.parse("2030-01-01T00:00:00Z");
const OFFICE = "office-syn-a";
const SEATS = { operator: null, dot: "dot", grok: "grok" };
const PREFIX = room => `office:v2:test:${OFFICE}:${room}:`;

const now = () => START;
const open = (storage, roomId, options = {}) => createOfficeRoomTaskFixture({
  storage, environment: "test", officeId: OFFICE, roomId, now, limits: LIMITS, enabled: true, ...options,
});
const grantFor = (name, grantRef = "grant-syn-" + name) =>
  ({ grantRef, kind: SEATS[name] ? "agent" : "operator", seat: SEATS[name], expiresAt: START + 3600000 });
async function join(room) {
  const who = {};
  for (const name of Object.keys(SEATS)) who[name] = await room.putGrant(grantFor(name));
  return who;
}
/** Two rooms on one shared backend, so only the key prefix keeps them apart. */
async function rooms(storage = createMemoryTransactionFixture()) {
  const a = open(storage, "room-syn-a"), b = open(storage, "room-syn-b");
  return { storage, a, b, whoA: await join(a), whoB: await join(b) };
}

const write = (taskId, type, expectedVersion, eventId, payload) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
const created = (title = "Synthetic menu", dependsOn = []) =>
  ({ title, assignee: "grok", acceptance: [{ id: "ac-1", check: "Three columns", evidence: "Inline list" }], dependsOn });
const report = { checklist: [{ criterionId: "ac-1", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] };
const verified = reportEventId => ({ schema: "ai-office.verification.v1", synthetic: true, reportEventId,
  checks: [{ criterionId: "ac-1", result: "pass", method: "Compare columns" }] });
const createTask = (title, taskId = "t", eventId = "e0") => write(taskId, "task.created", 0, eventId, created(title));

async function lifecycle(model, who) {
  const results = [];
  const run = async (name, ...args) => results.push(await model.write(who[name], write(...args)));
  await run("dot", "base", "task.created", 0, "b0", created("Base"));
  await run("dot", "next", "task.created", 0, "n0", created("Next", [{ taskId: "base", needs: "Base verified" }]));
  await run("grok", "next", "task.acknowledged", 1, "n1", {});
  await assert.rejects(model.write(who.grok, write("next", "task.started", 2, "early", {})), { code: "E_DEPENDENCY_NOT_READY", status: 409 });
  await run("grok", "base", "task.acknowledged", 1, "b1", {});
  await run("grok", "base", "task.started", 2, "b2", {});
  await run("grok", "base", "task.reported", 3, "b3", report);
  await run("dot", "base", "task.verified", 4, "b4", verified("b3"));
  await run("grok", "next", "task.started", 2, "n2", {});
  return results;
}

async function rejectsBoth(model, principal, expected) {
  await assert.rejects(model.write(principal, createTask("No")), expected);
  await assert.rejects(model.readTask(principal, { taskId: "t" }), expected);
  await assert.rejects(model.readInbox(principal, { cursor: null, limit: 5 }), expected);
}
const FORBIDDEN = { code: "E_FORBIDDEN", status: 403 };
const contentOf = storage => Object.fromEntries(Object.entries(storage.snapshot()).filter(([key]) => !key.includes(":audit")));

test("v1 stays the default and the room contract has to be asked for", async () => {
  const store = createMemoryTransactionFixture();
  const base = { environment: "test", officeId: OFFICE, store, now, limits: LIMITS, rateGate: null, staleAfterMs: null, enabled: true };
  const who = await putSyntheticGrant(store, { environment: "test", officeId: OFFICE, ...grantFor("dot") });
  for (const model of [createOfficeTaskModel(base), createOfficeTaskModel({ ...base, contract: "v1" })])
    await model.write(who, createTask("Old"));
  assert.ok(Object.keys(store.snapshot()).every(key => key.startsWith(`office:v1:test:${OFFICE}:`)));
  await assert.rejects(createOfficeTaskModel(base).readTask({ ...who, roomId: "room-syn-a" }, { taskId: "t" }), FORBIDDEN);

  const scoped = { ...base, contract: "room-v2", roomId: "room-syn-a" };
  createOfficeTaskModel(scoped);
  for (const bad of [
    { roomId: "room-syn-a" }, { contract: "v1", roomId: "room-syn-a" }, { contract: "v2" }, { contract: "" },
    { ...scoped, roomId: undefined }, { ...scoped, roomId: "room-a" }, { ...scoped, roomId: "room-syn-a:x" },
    { ...scoped, roomId: ["room-syn-a"] }, { ...scoped, roomId: "room-syn-" + "a".repeat(128) },
    { ...scoped, officeId: "office-a" }, { ...scoped, environment: "production" },
  ]) assert.throws(() => createOfficeTaskModel({ ...base, ...bad }), TypeError, JSON.stringify(bad));
  assert.throws(() => open(store, "room-syn-a", { limits: { ...LIMITS, maxIdLength: 129 } }), TypeError);
});

test("the bridge is off unless enabled is exactly true", async () => {
  const storage = { transaction() { throw new Error("Disabled bridge touched storage"); } };
  for (const options of [{ enabled: undefined }, { enabled: "true" }, { enabled: 1 }]) {
    const room = open(storage, "room-syn-a", options);
    for (const method of Object.keys(room))
      await assert.rejects(room[method]({}, {}), { code: "E_FEATURE_DISABLED", status: 403 }, method);
  }
});

test("the S1 contract is unchanged: v1 and v2 return the same events, only the keys differ", async () => {
  const run = async (model, who) => {
    const results = await lifecycle(model, who);
    const page = await model.readInbox(who.dot, { cursor: null, limit: 50 });
    return JSON.parse(JSON.stringify({
      results, items: page.items.map(({ eventRef, seq, requires }) => ({ eventRef, seq, requires })),
      task: await model.readTask(who.dot, { taskId: "next" }),
    }));
  };
  const v1 = createMemoryTransactionFixture(), who = {};
  for (const name of Object.keys(SEATS))
    who[name] = await putSyntheticGrant(v1, { environment: "test", officeId: OFFICE, ...grantFor(name) });
  const old = createOfficeTaskModel({ environment: "test", officeId: OFFICE, store: v1, now, limits: LIMITS, rateGate: null, staleAfterMs: null, enabled: true });
  const storage = createMemoryTransactionFixture(), room = open(storage, "room-syn-a");
  assert.deepEqual(await run(room, await join(room)), await run(old, who));
  assert.ok(Object.keys(storage.snapshot()).every(key => key.startsWith(PREFIX("room-syn-a"))));
});

test("v1 records are neither read nor changed, even when they use the same IDs", async () => {
  const storage = createMemoryTransactionFixture();
  const sentinels = {
    [`office:v1:test:${OFFICE}:grant:grant-syn-only-v1`]: { kind: "agent", seat: "dot", expiresAt: START + 1000, revoked: false },
    [`office:v1:test:${OFFICE}:task:t`]: { marker: "v1 task" },
    [`office:v1:test:${OFFICE}:seq`]: 41,
  };
  await storage.transaction(async tx => { for (const [key, value] of Object.entries(sentinels)) await tx.put(key, value); });
  const room = open(storage, "room-syn-a"), who = await join(room);
  await assert.rejects(room.readTask(who.dot, { taskId: "t" }), { code: "E_TASK_NOT_FOUND" });
  assert.equal((await room.write(who.dot, createTask("New"))).event.seq, 1);
  await rejectsBoth(room, { ...who.dot, grantRef: "grant-syn-only-v1" }, FORBIDDEN);
  for (const [key, value] of Object.entries(storage.snapshot()))
    if (key.startsWith("office:v1:")) assert.deepEqual(value, sentinels[key]);
  assert.equal(Object.keys(storage.snapshot()).filter(key => key.startsWith("office:v1:")).length, 3);
});

test("the same task, event, inbox position and idempotency key are independent per room", async () => {
  const { a, b, whoA, whoB } = await rooms();
  const first = await a.write(whoA.dot, createTask("Room A"));
  const second = await b.write(whoB.dot, createTask("Room B"));
  assert.deepEqual([first.event.seq, second.event.seq], [1, 1]);
  assert.deepEqual(await a.write(whoA.dot, createTask("Room A")), first);
  await assert.rejects(a.write(whoA.dot, createTask("Room B")), { code: "E_IDEMPOTENCY_MISMATCH" });
  assert.equal((await a.readTask(whoA.dot, { taskId: "t" })).title, "Room A");
  assert.equal((await b.readTask(whoB.dot, { taskId: "t" })).title, "Room B");

  await a.write(whoA.dot, createTask("Second", "u", "u0"));
  const pageA = await a.readInbox(whoA.grok, { cursor: null, limit: 1 });
  const pageB = await b.readInbox(whoB.grok, { cursor: null, limit: 1 });
  assert.deepEqual([pageA.items[0].seq, pageA.hasMore, pageB.items[0].seq, pageB.hasMore], [1, true, 1, false]);
  const rejected = { code: "E_CURSOR_REJECTED", status: 403 };
  await assert.rejects(b.ackInbox(whoB.grok, { ackCursor: pageA.items[0].ackCursor }), rejected);
  await assert.rejects(b.readInbox(whoB.grok, { cursor: pageA.nextCursor, limit: 1 }), rejected);
  // Right shape for v1's loose pattern, but no record name: still a cursor rejection, not a storage fault.
  await assert.rejects(a.ackInbox(whoA.grok, { ackCursor: "ack_" + "-".repeat(36) }), rejected);
  assert.equal((await a.ackInbox(whoA.grok, { ackCursor: pageA.items[0].ackCursor })).pending, 1);
  assert.equal((await b.ackInbox(whoB.grok, { ackCursor: pageB.items[0].ackCursor })).pending, 0);

  // A dependency that exists only next door does not exist here.
  await assert.rejects(b.write(whoB.dot, write("v", "task.created", 0, "v0", created("V", [{ taskId: "u", needs: "x" }]))),
    { code: "E_DEPENDENCY_NOT_FOUND", status: 409 });
});

test("a grant reference is only the grant of the room that stores it", async () => {
  const storage = createMemoryTransactionFixture();
  const a = open(storage, "room-syn-a"), b = open(storage, "room-syn-b");
  const inA = await a.putGrant(grantFor("dot", "grant-syn-shared"));
  const inB = await b.putGrant(grantFor("grok", "grant-syn-shared"));
  const onlyA = await a.putGrant(grantFor("operator", "grant-syn-only-a"));
  await a.write(inA, createTask("A"));
  const before = contentOf(storage);

  await rejectsBoth(b, inA, FORBIDDEN);
  await rejectsBoth(a, inB, FORBIDDEN);
  await rejectsBoth(b, { ...inB, kind: "agent", seat: "dot" }, FORBIDDEN);
  await rejectsBoth(b, { ...onlyA, roomId: "room-syn-b" }, FORBIDDEN);
  const { roomId, ...roomless } = inA;
  for (const claim of [
    roomless, { ...inA, roomId: "room-syn-b" }, { ...inA, roomId: [roomId] }, { ...inA, officeId: "office-syn-b" },
    { ...inA, environment: "production" }, { ...inA, seat: "grok" }, { ...inA, kind: "operator", seat: null },
    { ...inA, extra: 1 }, { ...inA, grantRef: "grant-syn-a:b" }, { ...inA, grantRef: "grant-real-x" },
    { ...inA, grantRef: "grant-syn-" + "x".repeat(128) }, { ...inA, grantRef: "../seq" }, null,
  ]) await rejectsBoth(a, claim, FORBIDDEN);
  assert.deepEqual(contentOf(storage), before);

  // A grant record copied across rooms still carries its old partition and aborts the transaction.
  const copied = storage.snapshot()[PREFIX("room-syn-a") + "grant:grant-syn-only-a"];
  await storage.transaction(tx => tx.put(PREFIX("room-syn-b") + "grant:grant-syn-only-a", copied));
  const stored = storage.snapshot();
  await assert.rejects(b.write({ ...onlyA, roomId: "room-syn-b" }, createTask("No")), { name: "TypeError", message: "Invalid persisted room record" });
  assert.deepEqual(storage.snapshot(), stored);
});

test("revocation and a write have a definite order", async () => {
  const storage = createMemoryTransactionFixture(), room = open(storage, "room-syn-a"), who = await join(room);
  const input = createTask("First");
  const first = await room.write(who.dot, input);
  await room.revokeGrant({ grantRef: who.dot.grantRef });
  // Written before: it stays. Afterwards: refused, including a replay of the same event.
  await assert.rejects(room.write(who.dot, input), FORBIDDEN);
  await assert.rejects(room.write(who.dot, createTask("Late", "late", "l0")), FORBIDDEN);
  assert.equal((await room.readTask(who.operator, { taskId: "t" })).version, first.task.version);
  await assert.rejects(room.readTask(who.operator, { taskId: "late" }), { code: "E_TASK_NOT_FOUND" });
  await assert.rejects(room.putGrant(grantFor("dot")), TypeError);
  await assert.rejects(room.revokeGrant({ grantRef: "grant-syn-missing" }), TypeError);
});

test("a write racing a revocation either commits fully or leaves nothing", async () => {
  for (const revokeFirst of [true, false]) {
    const storage = createMemoryTransactionFixture(), room = open(storage, "room-syn-a"), who = await join(room);
    const calls = [() => room.revokeGrant({ grantRef: who.dot.grantRef }), () => room.write(who.dot, createTask("Raced"))];
    if (!revokeFirst) calls.reverse();
    const settled = await Promise.allSettled(calls.map(call => call()));
    // A write hashes its input before its transaction, so call order is not commit order.
    const written = settled[revokeFirst ? 1 : 0];
    const stored = Object.keys(storage.snapshot()).filter(key => /:(task|event|idem|inbox|outbox):|:seq$/.test(key));
    if (written.status === "fulfilled") assert.ok(stored.includes(PREFIX("room-syn-a") + "event:1"));
    else {
      assert.equal(written.reason.code, "E_FORBIDDEN");
      assert.deepEqual(stored, []);
    }
    await assert.rejects(room.write(who.dot, createTask("After", "after", "a0")), FORBIDDEN);
  }
});
