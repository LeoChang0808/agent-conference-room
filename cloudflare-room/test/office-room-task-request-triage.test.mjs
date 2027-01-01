// Offline checks of Dot's decision body and the triage's refusals; the database behaviour is in
// office-room-task-request-triage-pg.integration.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { createTaskRequestTriage, taskIdOf, triageDecision } from "../src/office-room-task-request-triage.mjs";

const id = "0b6e2f7a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
const item = { id: "c1", check: "Written", evidence: "A note" };
const accept = tasks => ({ requestId: id, decision: "accept", tasks });
const limits = { maxTextLength: 400 };

test("Dot's decision is exactly an accept of 1 to 3 lead tasks or a decline with a reason", () => {
  const one = triageDecision(accept([{ assignee: "claude", title: "Plan", acceptance: [item] }]), limits);
  assert.deepEqual([one.decision, one.tasks.length, one.reason], ["accepted", 1, ""]);
  assert.match(one.planHash, /^[0-9a-f]{64}$/);
  assert.equal(triageDecision(accept([{ assignee: "claude", title: "Plan", acceptance: [item] }]), limits).planHash, one.planHash);
  assert.notEqual(triageDecision(accept([{ assignee: "grok", title: "Plan", acceptance: [item] }]), limits).planHash, one.planHash);
  assert.equal(triageDecision({ requestId: id, decision: "decline", reason: "Not now" }, limits).decision, "declined");
  const task = { assignee: "claude", title: "t", acceptance: [item] };
  for (const [label, body] of [["no tasks", accept([])], ["four", accept([task, task, task, task])], ["dot", accept([{ ...task, assignee: "dot" }])],
    ["operator", accept([{ ...task, assignee: "operator" }])], ["extra task key", accept([{ ...task, seat: "x" }])],
    ["no acceptance", accept([{ ...task, acceptance: [] }])], ["duplicate criterion", accept([{ ...task, acceptance: [item, item] }])],
    ["long title", accept([{ ...task, title: "x".repeat(401) }])], ["control", accept([{ ...task, title: "a\u0000" }])],
    ["extra key", { ...accept([task]), owner: "o" }], ["bad id", { ...accept([task]), requestId: "x" }],
    ["empty reason", { requestId: id, decision: "decline", reason: "" }], ["long reason", { requestId: id, decision: "decline", reason: "r".repeat(401) }],
    ["decline with tasks", { requestId: id, decision: "decline", reason: "x", tasks: [task] }], ["other decision", { requestId: id, decision: "assign" }]]) {
    assert.equal(triageDecision(body, limits), null, label);
  }
  assert.equal(taskIdOf(id, 3), `tr-${id}-3`);
});

test("the triage is for one enabled real-seat Test room with its gate options", () => {
  const pool = { connect() { throw new Error("no database may be opened"); } };
  const gate = { limits, requestsPerMinute: 60, cursorTtlMs: 1000, checkpoint: { read() {} } };
  const base = { pool, environment: "test", officeId: "office-test-a", roomId: "room-test-a", now: Date.now, gate, enabled: true };
  assert.ok(createTaskRequestTriage(base));
  for (const bad of [{ enabled: false }, { environment: "live" }, { officeId: "office-a" }, { roomId: "room-syn-a" }, { now: 1 },
    { gate: { ...gate, checkpoint: undefined } }, { gate: { ...gate, limits: {} } }]) {
    assert.throws(() => createTaskRequestTriage({ ...base, ...bad }), TypeError, JSON.stringify(Object.keys(bad)));
  }
});
