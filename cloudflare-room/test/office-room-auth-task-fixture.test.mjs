import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createOfficeRoomTaskFixture } from "../src/office-room-task-fixture.mjs";
import { createOfficeRoomAuthTaskFixture, createSyntheticRoomContextSource } from "../src/office-room-auth-task-fixture.mjs";

// Synthetic values only; the limits are not approved product limits.
const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;
const SEATS = { operator: null, dot: "dot", grok: "grok", claude: "claude" };
const partition = room => ({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-" + room });
const PREFIX = room => `office:v2:test:office-syn-a:room-syn-${room}:`;
const V1 = { "office:v1:test:office-syn-a:task:t": "v1", "office:v1:test:office-syn-a:seq": 41 };

/** One shared backend that records every transaction and key. */
function backend() {
  const memory = createMemoryTransactionFixture(), log = { transactions: 0, keys: [] };
  const storage = {
    transaction(work) {
      log.transactions++;
      return memory.transaction(tx => work({
        get: key => (log.keys.push(key), tx.get(key)),
        put: (key, value) => (log.keys.push(key), tx.put(key, value)),
      }));
    },
  };
  return { storage, memory, log };
}

/** Grants are set up straight in the room; the gate has no way to add one. */
async function open(env, room, contexts = createSyntheticRoomContextSource(), clock = { value: NOW }) {
  const options = { storage: env.storage, ...partition(room), now: () => clock.value, limits: LIMITS, enabled: true };
  const setup = createOfficeRoomTaskFixture(options), who = {}, principals = {};
  for (const [name, seat] of Object.entries(SEATS)) {
    principals[name] = await setup.putGrant({ grantRef: "grant-syn-" + name, kind: seat ? "agent" : "operator", seat, expiresAt: NOW + HOUR });
    who[name] = contexts.issue(principals[name]);
  }
  return { gate: createOfficeRoomAuthTaskFixture({ ...options, contexts }), setup, who, principals, contexts, clock, options };
}

const write = (type, expectedVersion, payload = {}, eventId = "e" + expectedVersion) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId, expectedVersion, type, payload });
const created = title => write("task.created", 0,
  { title, assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
const FORBIDDEN = { code: "E_FORBIDDEN", status: 403 };
const everything = (gate, context) => [
  gate.write(context, created("No")), gate.readTask(context, { taskId: "t" }),
  gate.readEvent(context, { taskId: "t", attempt: 1, eventId: "e0" }),
  gate.readInbox(context, { cursor: null, limit: 5 }), gate.ackInbox(context, { ackCursor: "ack_x" }),
];
const rejectsAll = (gate, context, expected = FORBIDDEN) =>
  Promise.all(everything(gate, context).map(call => assert.rejects(call, expected)));

test("off unless enabled is exactly true: no context is resolved and no storage is touched", async () => {
  const env = backend();
  const contexts = { resolve() { throw new Error("Disabled gate resolved a context"); } };
  for (const enabled of [undefined, false, "true", 1]) {
    const gate = createOfficeRoomAuthTaskFixture({ storage: env.storage, ...partition("a"), contexts, now: () => NOW, limits: LIMITS, enabled });
    await rejectsAll(gate, {}, { code: "E_FEATURE_DISABLED", status: 403 });
  }
  assert.equal(env.log.transactions, 0);
  assert.throws(() => createOfficeRoomAuthTaskFixture({ storage: env.storage, ...partition("a"), now: () => NOW, limits: LIMITS }), TypeError);
});

test("only this source's own context object passes, and nothing else reaches storage", async () => {
  const env = backend(), a = await open(env, "a"), b = await open(env, "b", a.contexts);
  const before = env.log.transactions;
  const real = a.who.claude, principal = a.principals.claude;
  for (const context of [
    undefined, null, "claude", 1, {}, principal, { ...real }, structuredClone(real), JSON.parse(JSON.stringify(real)),
    new Proxy(real, {}), Object.create(real), createSyntheticRoomContextSource().issue(principal),
    b.who.claude, a.contexts.issue({ ...principal, officeId: "office-syn-b" }),
    a.contexts.issue({ ...principal, environment: "production" }),
  ]) await rejectsAll(a.gate, context);

  // The source refuses to issue a malformed principal, and the gate checks again.
  for (const bad of [
    { ...principal, grantRef: "grant-syn-a:b" }, { ...principal, grantRef: "grant-real" }, { ...principal, grantRef: ["grant-syn-claude"] },
    { ...principal, grantRef: "grant-syn-" + "x".repeat(128) }, { ...principal, seat: "mallory" }, { ...principal, kind: "operator" },
    { ...principal, roomId: 1 }, { ...principal, extra: 1 }, { grantRef: principal.grantRef }, null,
  ]) {
    assert.throws(() => a.contexts.issue(bad), FORBIDDEN);
    const lying = createOfficeRoomAuthTaskFixture({ ...a.options, contexts: { resolve: () => bad } });
    await rejectsAll(lying, real);
  }
  assert.equal(env.log.transactions, before);

  // Changing the object a context was issued from does not change the context.
  const mutable = { ...a.principals.operator }, context = a.contexts.issue(mutable);
  mutable.roomId = "room-syn-b";
  mutable.grantRef = "grant-syn-none";
  await assert.rejects(a.gate.readTask(context, { taskId: "t" }), { code: "E_TASK_NOT_FOUND" });
});

test("request JSON cannot choose the context, the role or the room", async () => {
  const env = backend(), a = await open(env, "a");
  // The gate offers the model's operations only: no grant setup or revocation.
  assert.deepEqual(Object.keys(a.gate), ["write", "readTask", "readEvent", "readInbox", "ackInbox"]);
  await a.gate.write(a.who.dot, created("A"));
  const content = () => Object.entries(env.memory.snapshot()).filter(([key]) => !key.includes(":audit"));
  const before = content();
  for (const field of ["context", "principal", "actor", "kind", "seat", "grantRef", "roomId", "officeId", "environment"]) {
    const claim = { [field]: "x" }, invalid = { status: 400 };
    await assert.rejects(a.gate.write(a.who.claude, { ...write("task.acknowledged", 1), ...claim }), invalid, field);
    await assert.rejects(a.gate.readTask(a.who.claude, { taskId: "t", ...claim }), invalid, field);
    await assert.rejects(a.gate.readInbox(a.who.claude, { cursor: null, limit: 5, ...claim }), invalid, field);
  }
  // A further argument is ignored: the context alone says who is calling.
  await assert.rejects(a.gate.write(a.who.grok, write("task.acknowledged", 1), a.principals.claude), FORBIDDEN);
  assert.deepEqual(content(), before);
});

test("rooms stay apart with equal grant, task, event and cursor names, and v1 is never touched", async () => {
  const env = backend();
  await env.memory.transaction(async tx => { for (const [key, value] of Object.entries(V1)) await tx.put(key, value); });
  const contexts = createSyntheticRoomContextSource();
  const a = await open(env, "a", contexts), b = await open(env, "b", contexts);
  for (const [room, title] of [[a, "A"], [b, "B"]]) {
    const first = await room.gate.write(room.who.dot, created(title));
    assert.equal(first.event.seq, 1);
    assert.deepEqual(await room.gate.write(room.who.dot, created(title)), first);
    assert.equal((await room.gate.readTask(room.who.claude, { taskId: "t" })).title, title);
  }
  const page = await a.gate.readInbox(a.who.claude, { cursor: null, limit: 5 });
  const ackCursor = page.items[0].ackCursor;
  await assert.rejects(b.gate.ackInbox(b.who.claude, { ackCursor }), { code: "E_CURSOR_REJECTED" });
  await assert.rejects(a.gate.ackInbox(a.who.dot, { ackCursor }), { code: "E_CURSOR_REJECTED" });
  assert.equal((await a.gate.ackInbox(a.who.claude, { ackCursor })).advanced, true);
  assert.equal((await a.gate.ackInbox(a.who.claude, { ackCursor })).advanced, false);
  assert.equal((await b.gate.readInbox(b.who.claude, { cursor: null, limit: 5 })).items.length, 1);

  assert.ok(env.log.keys.every(key => key.startsWith(PREFIX("a")) || key.startsWith(PREFIX("b"))));
  for (const [key, value] of Object.entries(V1)) assert.equal(env.memory.snapshot()[key], value);
});

test("the room record is the only grant: a context alone, a wrong role, revocation and expiry all fail", async () => {
  const env = backend(), a = await open(env, "a");
  const input = created("A");
  const unknown = a.contexts.issue({ ...a.principals.dot, grantRef: "grant-syn-unrecorded" });
  const promoted = a.contexts.issue({ ...a.principals.dot, kind: "operator", seat: null });
  await rejectsAll(a.gate, unknown);
  await rejectsAll(a.gate, promoted);
  assert.equal((await a.gate.write(a.who.dot, input)).event.seq, 1);

  await a.setup.revokeGrant({ grantRef: "grant-syn-dot" });
  // Committed before the revocation stays; the same context can no longer even replay it.
  await assert.rejects(a.gate.write(a.who.dot, input), FORBIDDEN);
  await rejectsAll(a.gate, a.who.dot);
  assert.equal((await a.gate.readTask(a.who.operator, { taskId: "t" })).version, 1);

  const pending = assert.rejects(a.gate.write(a.who.claude, write("task.acknowledged", 1)), FORBIDDEN);
  await a.setup.revokeGrant({ grantRef: "grant-syn-claude" });
  await pending;
  a.clock.value = NOW + HOUR;
  await rejectsAll(a.gate, a.who.operator);
  assert.equal(env.memory.snapshot()[PREFIX("a") + "seq"], 1);
});

test("role and payload rules still come from the model in the same transaction", async () => {
  const env = backend(), a = await open(env, "a");
  await a.gate.write(a.who.dot, created("A"));
  const before = env.log.transactions;
  await assert.rejects(a.gate.write(a.who.grok, write("task.acknowledged", 1)), FORBIDDEN);
  await assert.rejects(a.gate.write(a.who.claude, write("task.acknowledged", 1, { seq: 9 })), { status: 400 });
  assert.equal((await a.gate.write(a.who.claude, write("task.acknowledged", 1))).task.state, "acknowledged");
  assert.equal(env.log.transactions, before + 3);
});
