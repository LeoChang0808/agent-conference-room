// Observed manual handoffs on the room task service, over the in-memory room
// partition: the shared cases, the gate, the option checks and the owner board.
import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryTransactionFixture, OBSERVED_HANDOFF_TYPES, EVENT_TYPES } from "../src/office-task-model.mjs";
import { createOfficeRoomTaskFixture } from "../src/office-room-task-fixture.mjs";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { createRoomTaskGate, createSyntheticRoomContextSource } from "../src/office-room-task-service.mjs";
import { createObservedHandoffImport } from "../src/office-room-observed-handoff.mjs";
import { projectTaskBoard } from "../src/office-account-task-board.mjs";
import { LIMITS, SEATS, observedHandoffCases } from "./contracts/room-observed-handoff-cases.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const SCOPE = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
const PREFIX = `office:v2:test:${SCOPE.officeId}:${SCOPE.roomId}:`;
const grant = name => ({ grantRef: "grant-syn-" + name, kind: SEATS[name] ? "agent" : "operator", seat: SEATS[name], expiresAt: NOW + 3600000 });

function memoryDriver() {
  let storage, options, who;
  const room = () => createOfficeRoomTaskFixture({ storage, ...SCOPE, now: () => NOW, limits: LIMITS, enabled: true, ...options });
  const build = async () => {
    const opened = room();
    who = {};
    for (const name of Object.keys(SEATS)) who[name] = await opened.putGrant(grant(name));
    return { room: opened, who };
  };
  const all = () => storage.snapshot();
  return {
    async open(opened) { storage = createMemoryTransactionFixture(); options = opened; return build(); },
    // The memory store survives; only the service is rebuilt, as a process restart would.
    restart: async () => ({ room: room(), who }),
    async reopen(opened) { options = opened; return { room: room(), who }; },
    key: name => PREFIX + name,
    async content() { return Object.fromEntries(Object.entries(all()).filter(([key]) => !key.startsWith(PREFIX + "audit"))); },
    async audits() {
      return Object.entries(all()).filter(([key]) => /:audit:[0-9]+$/.test(key))
        .sort(([a], [b]) => Number(a.split(":").pop()) - Number(b.split(":").pop())).map(([, value]) => value.code);
    },
  };
}

for (const [name, run] of Object.entries(observedHandoffCases(memoryDriver()))) test(name, run);

test("the observed types stay outside the seat event list and need room-v2 Test", () => {
  assert.deepEqual([...OBSERVED_HANDOFF_TYPES], ["handoff.observed", "handoff.accepted"]);
  assert.ok(OBSERVED_HANDOFF_TYPES.every(type => !EVENT_TYPES.includes(type)));
  const storage = createMemoryTransactionFixture();
  for (const observedHandoffs of ["true", 1, null]) {
    assert.throws(() => createOfficeRoomTaskFixture({ storage, ...SCOPE, now: () => NOW, limits: LIMITS, enabled: true, observedHandoffs }),
      /room-v2 test contract/);
  }
  assert.throws(() => createObservedHandoffImport({}), TypeError);
});

test("through the gate: a Dot context records, a lead context is refused, a disabled gate refuses before storage", async () => {
  const storage = createMemoryTransactionFixture(), contexts = createSyntheticRoomContextSource();
  const options = { ...SCOPE, now: () => NOW, limits: LIMITS, observedHandoffs: true,
    openStore: scope => createOfficeRoomStorageFixture({ storage, ...scope }) };
  const setup = createOfficeRoomTaskFixture({ storage, ...SCOPE, now: () => NOW, limits: LIMITS, enabled: true });
  const who = {};
  for (const name of Object.keys(SEATS)) who[name] = contexts.issue(await setup.putGrant(grant(name)));
  const gate = createRoomTaskGate({ ...options, enabled: true, contexts });
  await gate.write(who.dot, { schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId: "e0", expectedVersion: 0,
    type: "task.created", payload: { title: "T", assignee: "claude", acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [] } });
  const receipt = { taskId: "t", attempt: 1, receiptId: "rcpt-g1", reportedBy: "claude", role: "delivery", reportedStatus: "completed",
    reportedAt: "10:31", artifactSha256: "a".repeat(64), artifactDescription: "CSV", summary: "Delivered" };
  const imports = createObservedHandoffImport({ room: gate });
  assert.equal((await imports.record(who.dot, { ...receipt, observer: "dot" })).event.actor.seat, "dot");
  await assert.rejects(imports.record(who.claude, { ...receipt, receiptId: "rcpt-g2", observer: "dot" }), { code: "E_FORBIDDEN" });
  const before = storage.snapshot();
  const off = createObservedHandoffImport({ room: createRoomTaskGate({ ...options, enabled: false, contexts }) });
  await assert.rejects(off.record(who.dot, { ...receipt, receiptId: "rcpt-g3", observer: "dot" }), { code: "E_FEATURE_DISABLED" });
  assert.deepEqual(storage.snapshot(), before);
});

test("the owner board shows observed handoffs read-only and refuses a lead actor or altered provenance", async () => {
  const driver = memoryDriver();
  const { room, who } = await driver.open({ observedHandoffs: true });
  const imports = createObservedHandoffImport({ room });
  await room.write(who.dot, { schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId: "e0", expectedVersion: 0,
    type: "task.created", payload: { title: "T", assignee: "claude", acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [] } });
  const sha = "b".repeat(64);
  await imports.record(who.dot, { taskId: "t", attempt: 1, receiptId: "rcpt-b1", observer: "dot", reportedBy: "claude", role: "delivery",
    reportedStatus: "completed", reportedAt: "10:31", artifactSha256: sha, artifactDescription: "CSV", summary: "Delivered" });
  await imports.accept(who.operator, { taskId: "t", attempt: 1, receiptId: "rcpt-b1", artifactSha256: sha, decision: "accepted",
    checks: [{ criterionId: "c1", result: "pass", method: "Parsed" }] });
  const records = await driver.content();
  const rows = prefix => Object.entries(records).filter(([key]) => key.startsWith(PREFIX + prefix))
    .map(([key, envelope]) => ({ record: key.slice(PREFIX.length), envelope }));
  const events = rows("event:").sort((a, b) => b.envelope.seq - a.envelope.seq);
  const project = list => projectTaskBoard({ taskRows: JSON.stringify(rows("task:")), eventRows: JSON.stringify(list), scope: SCOPE });
  const board = project(events);
  assert.deepEqual(board.tasks.map(task => [task.taskId, task.state, task.version]), [["t", "assigned", 3]]);
  assert.deepEqual(board.events.map(event => [event.type, event.actor]),
    [["handoff.accepted", { kind: "operator", seat: null }], ["handoff.observed", { kind: "agent", seat: "dot" }], ["task.created", { kind: "agent", seat: "dot" }]]);
  assert.equal(board.events[1].payload.provenance.authenticated, false);
  assert.doesNotMatch(JSON.stringify(board), /grant-syn|observed-receipt|idem:/);
  const altered = change => events.map(row => row.envelope.type === "handoff.observed" ? { ...row, envelope: change(structuredClone(row.envelope)) } : row);
  for (const change of [
    event => ({ ...event, actor: { kind: "agent", seat: "claude", grantRef: "grant-syn-claude" } }),
    event => { event.payload.provenance.authenticated = true; return event; },
    event => { event.payload.provenance.observer = "operator"; return event; },
    event => ({ ...event, eventId: "rcpt-other" }),
  ]) assert.throws(() => project(altered(change)), /unavailable/);
  const leadAccept = events.map(row => row.envelope.type === "handoff.accepted"
    ? { ...row, envelope: { ...row.envelope, actor: { kind: "agent", seat: "grok", grantRef: "grant-syn-grok" } } } : row);
  assert.throws(() => project(leadAccept), /unavailable/);
});
