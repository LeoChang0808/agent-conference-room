// One synthetic S3 lifecycle across the room task gate, push delivery, the Dot
// execution gate and both seats' inboxes. Every backend runs the same scenarios.
// Synthetic and test only: the gate is the trusted-context gate a server would
// hold, the grants are the existing test-only room grants, and the sinks are
// the in-room synthetic receivers. Nothing here opens a route, reads a
// credential or wakes an agent.
//
// The component suites already cover each part on its own (task model,
// outbox, recovery, worker). This file checks that they agree with each other
// over one task: create, acknowledge, start, self-report, a failed push to Dot,
// operator rework as attempt 2, recovered push that starts only the current
// report, Dot verification, operator close, and inbox ACK and replay for both
// seats. Each rejection must leave the main stream as it was and add exactly
// one audit entry with the expected code. Further scenarios run Grok and
// Claude side by side on their own tasks, and revoke a lead that still holds a
// cursor before a database crash and rebuilt servers.
//
// A driver serves one backing store: openStore(via) for instance 0 or 1,
// records(room) -> { record: value } of that room, and restart(), as real a
// crash and restart as the backend allows. A store opened before restart() is
// not used after it.
import assert from "node:assert/strict";
import { createRoomTaskGate, createRoomTaskService, createSyntheticRoomContextSource } from "../../src/office-room-task-service.mjs";
import { createRoomOutboxDispatcher, createSyntheticRecipientSink } from "../../src/office-room-outbox.mjs";
import { createDotExecutionGate, createDotReportRecovery } from "../../src/office-room-recovery.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;
// Fixture values, not approved limits.
const TASK_LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const PUSH = { batchSize: 50, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000 };
const SEATS = { operator: null, dot: "dot", claude: "claude", grok: "grok" };
const FORBIDDEN = { code: "E_FORBIDDEN", status: 403 };
const scope = room => ({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-" + room });

const ACCEPTANCE = [{ id: "ac-1", check: "Three synthetic fields", evidence: "Inline list" }];
const REPORT = { subAgentLabel: "Synthetic checker A",
  checklist: [{ criterionId: "ac-1", selfReported: "pass", inlineEvidence: "name, price, allergens" }], limitations: [] };
const checks = result => [{ criterionId: "ac-1", result, method: "Compare inline fields" }];
const verification = (reportEventId, result = "pass") =>
  ({ schema: "ai-office.verification.v1", synthetic: true, reportEventId, checks: checks(result) });

async function world(driver, clock = { value: NOW }) {
  const base = via => ({ openStore: driver.openStore(via), ...scope("a"), now: () => clock.value, enabled: true });
  // Grant setup stays on the service; callers only ever hold the gate.
  const setup = createRoomTaskService({ ...base(0), limits: TASK_LIMITS });
  const principals = {};
  for (const [name, seat] of Object.entries(SEATS)) {
    principals[name] = await setup.putGrant({ grantRef: "grant-syn-" + name,
      kind: seat ? "agent" : "operator", seat, expiresAt: NOW + HOUR });
  }
  /** New server instances: a fresh context source and two gates over two stores. Grants stay in the room. */
  function servers() {
    const contexts = createSyntheticRoomContextSource();
    const who = Object.fromEntries(Object.entries(principals).map(([name, principal]) => [name, contexts.issue(principal)]));
    return { contexts, who, gates: [0, 1].map(via => createRoomTaskGate({ ...base(via), contexts, limits: TASK_LIMITS })) };
  }
  const push = (recipient, via = 0) => ({ ...base(via), recipient, grantRef: "grant-syn-" + recipient, limits: PUSH });
  const deliver = (recipient, via = 0) => createRoomOutboxDispatcher(push(recipient, via))
    .runOnce(message => createSyntheticRecipientSink(push(recipient, via)).receive(message));
  const unreachable = (recipient, via = 0) => createRoomOutboxDispatcher(push(recipient, via))
    .runOnce(() => { throw new Error("Synthetic recipient down"); });
  const prepare = (via = 0) => createDotExecutionGate({ ...base(via), grantRef: "grant-syn-dot", limits: { batchSize: 50 } }).prepare();
  const reconcile = (via = 0) => createDotReportRecovery({ ...base(via), grantRef: "grant-syn-dot", limits: { batchSize: 50 } }).reconcile();

  let turn = 0;
  const request = ({ taskId = "t", attempt = 1, eventId, expectedVersion, type, payload = {} }) =>
    ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId, expectedVersion, type, payload });
  const w = { setup, ...servers(), request, deliver, unreachable, prepare, reconcile, clock };
  /** Alternates the gate, so every step also crosses instances. */
  w.write = (name, fields) => w.gates[turn++ % 2].write(w.who[name], request(fields));
  w.gate = () => w.gates[turn++ % 2];
  /** Replaces every server-side object, as a restarted server would; returns the old ones. */
  w.rebuild = () => {
    const old = { contexts: w.contexts, who: w.who, gates: w.gates };
    Object.assign(w, servers());
    return old;
  };
  return w;
}

const keys = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).sort();
const withoutAudit = records => Object.fromEntries(Object.entries(records).filter(([key]) => !key.startsWith("audit")));
const auditCodes = records => keys(records, "audit:").map(key => records[key])
  .sort((a, b) => a.auditSeq - b.auditSeq).map(entry => entry.code);

/** The main stream: contiguous seq, one idempotency record per event, versions that only grow per task. */
function assertStream(records, count) {
  assert.equal(records.seq, count);
  assert.equal(keys(records, "event:").length, count);
  assert.equal(keys(records, "idem:").length, count);
  const versions = {};
  for (let seq = 1; seq <= count; seq++) {
    const event = records["event:" + seq];
    assert.equal(event.seq, seq);
    assert.equal(event.version, (versions[event.taskId] ?? 0) + 1, "version of seq " + seq);
    versions[event.taskId] = event.version;
    assert.deepEqual(records[`idem:${event.taskId}:${event.attempt}:${event.eventId}`].result.event, event);
  }
}

/** Every call must be refused with `expected`, change nothing but audit, and add one audit entry each. */
async function refused(driver, ledger, calls) {
  const before = await driver.records("a");
  for (const [code, call, extra = {}] of calls) {
    await assert.rejects(call(), { code, ...extra }, code);
    ledger.push(code);
  }
  const after = await driver.records("a");
  assert.deepEqual(withoutAudit(after), withoutAudit(before));
  assert.deepEqual(auditCodes(after), ledger);
}

export const CASES = [
  ["one task runs create to close through the gate, push, rework and both inboxes, untouched by refusals", async driver => {
    const w = await world(driver), ledger = [];
    const t = { taskId: "t" };

    // Assignment. Dot cannot be an assignee, and nobody else may create.
    const created = await w.write("dot", { ...t, eventId: "e0", expectedVersion: 0, type: "task.created",
      payload: { title: "Synthetic menu check", assignee: "claude", acceptance: ACCEPTANCE, dependsOn: [] } });
    assert.deepEqual(created.task, { taskId: "t", state: "assigned", attempt: 1, version: 1 });
    assert.deepEqual(created.event.actor, { kind: "agent", seat: "dot", grantRef: "grant-syn-dot" });
    await refused(driver, ledger, [
      ["E_INVALID_ASSIGNEE", () => w.write("dot", { taskId: "u", eventId: "e0", expectedVersion: 0, type: "task.created",
        payload: { title: "Self", assignee: "dot", acceptance: ACCEPTANCE, dependsOn: [] } })],
      ["E_FORBIDDEN", () => w.write("claude", { taskId: "v", eventId: "e0", expectedVersion: 0, type: "task.created",
        payload: { title: "Lead", assignee: "claude", acceptance: ACCEPTANCE, dependsOn: [] } })],
      // Another seat learns nothing about the task, by write or read.
      ["E_FORBIDDEN", () => w.write("grok", { ...t, eventId: "e1", expectedVersion: 1, type: "task.acknowledged" })],
      ["E_FORBIDDEN", () => w.gate().readTask(w.who.grok, { taskId: "t" })],
    ]);

    // Acknowledge, start, self-report as attempt 1.
    for (const [eventId, expectedVersion, type, payload] of [["e1", 1, "task.acknowledged", {}], ["e2", 2, "task.started", {}],
      ["e3", 3, "task.reported", REPORT]]) await w.write("claude", { ...t, eventId, expectedVersion, type, payload });
    await refused(driver, ledger, [
      // Only Dot or the operator verifies; the lead cannot accept its own report.
      ["E_FORBIDDEN", () => w.write("claude", { ...t, eventId: "self", expectedVersion: 4, type: "task.verified",
        payload: verification("e3") })],
      ["E_VERIFICATION_INCOMPLETE", () => w.write("dot", { ...t, eventId: "e4", expectedVersion: 4, type: "task.verified",
        payload: verification("e3", "unknown") })],
    ]);

    // Push to Dot fails for now; the operator reads the task and sends the report back.
    assert.deepEqual((await w.unreachable("dot")).map(outcome => outcome.state), ["retry", "retry", "retry"]);
    const pending = await w.gate().readTask(w.who.operator, t);
    assert.deepEqual([pending.state, pending.reportEventId, pending.stale], ["reported", "e3", null]);
    const rework = await w.write("operator", { ...t, eventId: "e4", expectedVersion: 4, type: "task.needs_work",
      payload: { reason: "Synthetic field missing", reportEventId: "e3", checks: checks("fail") } });
    assert.deepEqual(rework.task, { taskId: "t", state: "needs_work", attempt: 2, version: 5 });
    assert.deepEqual([rework.event.attempt, rework.event.actor.kind], [1, "operator"]);
    // The old attempt is closed to every write, including a late report.
    await refused(driver, ledger, [
      ["E_STALE_ATTEMPT", () => w.write("claude", { ...t, eventId: "e5", expectedVersion: 5, type: "task.acknowledged" })],
      ["E_STALE_ATTEMPT", () => w.write("claude", { ...t, eventId: "late", expectedVersion: 5, type: "task.reported", payload: REPORT })],
      // Attempt 2 must be acknowledged again before it starts.
      ["E_INVALID_TRANSITION", () => w.write("claude", { ...t, attempt: 2, eventId: "early", expectedVersion: 5, type: "task.started" })],
      ["E_VERSION_CONFLICT", () => w.write("claude", { ...t, attempt: 2, eventId: "e5", expectedVersion: 4, type: "task.acknowledged" }),
        { currentVersion: 5 }],
    ]);

    // Attempt 2: acknowledge, start, report.
    for (const [eventId, expectedVersion, type, payload] of [["e5", 5, "task.acknowledged", {}], ["e6", 6, "task.started", {}],
      ["e7", 7, "task.reported", REPORT]]) await w.write("claude", { ...t, attempt: 2, eventId, expectedVersion, type, payload });
    await refused(driver, ledger, [
      ["E_IDEMPOTENCY_MISMATCH", () => w.write("claude", { ...t, attempt: 2, eventId: "e7", expectedVersion: 7, type: "task.reported",
        payload: { ...REPORT, limitations: ["Changed after sending"] } })],
      ["E_REPORT_MISMATCH", () => w.write("dot", { ...t, attempt: 2, eventId: "e8", expectedVersion: 8, type: "task.verified",
        payload: verification("e3") })],
    ]);

    // When push recovers, the decided first report is received but never started; the second starts once.
    assert.deepEqual((await w.deliver("dot", 1)).map(outcome => outcome.seq), [2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(await w.deliver("dot"), []);
    assert.deepEqual((await w.prepare(1)).seqs, [8]);
    assert.deepEqual(await w.prepare(0), { seqs: [], more: false });
    let records = await driver.records("a");
    assert.deepEqual(keys(records, "start:"), ["start:t:2:e7"]);
    assert.deepEqual(keys(records, "ready:"), ["ready:t:2:e7"]);

    // Dot verifies; the operator closes, and the two actors stay distinguishable.
    const verified = await w.write("dot", { ...t, attempt: 2, eventId: "e8", expectedVersion: 8, type: "task.verified",
      payload: verification("e7") });
    const closed = await w.write("operator", { ...t, attempt: 2, eventId: "e9", expectedVersion: 9, type: "task.closed" });
    assert.deepEqual([verified.task.state, closed.task.state, closed.task.version], ["verified", "closed", 10]);
    assert.deepEqual(closed.event.actor, { kind: "operator", seat: null, grantRef: "grant-syn-operator" });
    await refused(driver, ledger, [
      ["E_TASK_TERMINAL", () => w.write("claude", { ...t, attempt: 2, eventId: "after", expectedVersion: 10, type: "progress.posted",
        payload: { done: "d", current: "c", nextCheckpoint: "n" } })],
    ]);

    // Every accepted request resent through either gate returns its original result and writes nothing.
    records = await driver.records("a");
    for (let seq = 1; seq <= 10; seq++) {
      const event = records["event:" + seq];
      const name = event.actor.kind === "operator" ? "operator" : event.actor.seat;
      for (const gate of w.gates) {
        const replay = await gate.write(w.who[name], w.request({ taskId: event.taskId, attempt: event.attempt, eventId: event.eventId,
          expectedVersion: event.version - 1, type: event.type, payload: event.payload }));
        assert.deepEqual(replay.event, event);
      }
    }
    assert.deepEqual(await driver.records("a"), records);

    // The stream holds the ten accepted events only; inboxes and outboxes match the recipients.
    assertStream(records, 10);
    assert.deepEqual([records["inbox:claude"].last, records["inbox:dot"].last], [4, 8]);
    assert.deepEqual([records["inbox:grok"], records["inbox:operator"]], [undefined, undefined]);
    assert.deepEqual(keys(records, "outbox:"), ["outbox:1:claude", "outbox:10:claude", "outbox:10:dot", "outbox:2:dot",
      "outbox:3:dot", "outbox:4:dot", "outbox:5:claude", "outbox:5:dot", "outbox:6:dot", "outbox:7:dot", "outbox:8:dot", "outbox:9:claude"].sort());

    // The assignee's inbox: paged, ACKed only up to what was received, ACK replay is a no-op.
    const page = await w.gate().readInbox(w.who.claude, { cursor: null, limit: 2 });
    assert.deepEqual([page.items.map(item => [item.seq, item.requires]), page.hasMore],
      [[[1, "acknowledgement"], [5, "acknowledgement"]], true]);
    const ack = await w.gate().ackInbox(w.who.claude, { ackCursor: page.items[1].ackCursor });
    assert.deepEqual([ack.advanced, ack.pending], [true, 2]);
    for (const ackCursor of [page.items[1].ackCursor, page.items[0].ackCursor, ack.progressCursor]) {
      assert.deepEqual(await w.gate().ackInbox(w.who.claude, { ackCursor }), { ...ack, advanced: false });
    }
    // Dot's inbox: push and acceptance did not move it; operator decisions reach Dot for information only;
    // a partial ACK keeps the rest.
    const dot = await w.gate().readInbox(w.who.dot, { cursor: null, limit: 50 });
    assert.deepEqual(dot.items.map(item => [item.seq, item.requires]),
      [[2, null], [3, null], [4, "verification"], [5, null], [6, null], [7, null], [8, "verification"], [10, null]]);
    assert.equal((await w.gate().ackInbox(w.who.dot, { ackCursor: dot.items[2].ackCursor })).pending, 5);
    assert.deepEqual((await w.gate().readInbox(w.who.grok, { cursor: null, limit: 50 })).items, []);
    await refused(driver, ledger, [
      // A cursor belongs to its seat and purpose, whoever presents it.
      ["E_CURSOR_REJECTED", () => w.gate().ackInbox(w.who.grok, { ackCursor: page.items[1].ackCursor })],
      ["E_CURSOR_REJECTED", () => w.gate().ackInbox(w.who.dot, { ackCursor: page.items[1].ackCursor })],
      ["E_CURSOR_REJECTED", () => w.gate().readInbox(w.who.dot, { cursor: page.nextCursor, limit: 50 })],
      ["E_CURSOR_REJECTED", () => w.gate().ackInbox(w.who.claude, { ackCursor: page.nextCursor })],
    ]);
    // Unacknowledged items come again, from either instance and either cursor.
    for (const cursor of [null, page.nextCursor]) {
      for (const gate of w.gates) {
        assert.deepEqual((await gate.readInbox(w.who.claude, { cursor, limit: 50 })).items.map(item => item.seq), [9, 10]);
      }
    }
    assert.deepEqual((await w.gate().readInbox(w.who.dot, { cursor: null, limit: 50 })).items.map(item => item.seq), [5, 6, 7, 8, 10]);

    // The assignee's push is independent of its inbox ACK, and starts nothing.
    assert.deepEqual((await w.deliver("claude")).map(outcome => outcome.seq), [1, 5, 9, 10]);
    assert.deepEqual((await w.deliver("dot")).map(outcome => outcome.seq), [10]);
    records = await driver.records("a");
    assert.equal(keys(records, "receipt:").length, 12);
    assert.deepEqual(keys(records, "start:"), ["start:t:2:e7"]);
    assert.equal(records["inbox:claude"].highWater, 2);
    assertStream(records, 10);
    assert.deepEqual(auditCodes(records), ledger);
    assert.equal(ledger.length, 17);
  }],

  ["a revoked lead is cut off from gate and push at once while Dot and the operator finish, and expiry stops everyone", async driver => {
    const w = await world(driver);
    const t = { taskId: "t" };
    await w.write("dot", { ...t, eventId: "e0", expectedVersion: 0, type: "task.created",
      payload: { title: "Synthetic menu check", assignee: "claude", acceptance: ACCEPTANCE, dependsOn: [] } });
    for (const [eventId, expectedVersion, type, payload] of [["e1", 1, "task.acknowledged", {}], ["e2", 2, "task.started", {}],
      ["e3", 3, "task.reported", REPORT]]) await w.write("claude", { ...t, eventId, expectedVersion, type, payload });
    const [held] = (await w.gate().readInbox(w.who.claude, { cursor: null, limit: 50 })).items;
    await w.deliver("dot");

    await w.setup.revokeGrant({ grantRef: "grant-syn-claude" });
    let before = await driver.records("a");
    for (const gate of w.gates) {
      for (const call of [
        () => gate.write(w.who.claude, w.request({ ...t, eventId: "e3", expectedVersion: 3, type: "task.reported", payload: REPORT })),
        () => gate.write(w.who.claude, w.request({ ...t, eventId: "p", expectedVersion: 4, type: "progress.posted",
          payload: { done: "d", current: "c", nextCheckpoint: "n" } })),
        () => gate.readTask(w.who.claude, t),
        () => gate.readEvent(w.who.claude, { ...t, attempt: 1, eventId: "e0" }),
        () => gate.readInbox(w.who.claude, { cursor: null, limit: 50 }),
        () => gate.ackInbox(w.who.claude, { ackCursor: held.ackCursor }),
      ]) await assert.rejects(call(), FORBIDDEN);
    }
    // Push to the revoked seat stops at the claim, and a receipt for it is refused too.
    await assert.rejects(w.deliver("claude"), FORBIDDEN);
    const sink = createSyntheticRecipientSink({ openStore: driver.openStore(1), ...scope("a"), now: () => w.clock.value,
      enabled: true, recipient: "claude", grantRef: "grant-syn-claude", limits: PUSH });
    await assert.rejects(sink.receive({ deliveryId: "syn-delivery:office-syn-a:room-syn-a:claude:1", position: 1, seq: 1 }), FORBIDDEN);
    let after = await driver.records("a");
    // A refused grant is counted, never written as an audit entry or into the stream.
    assert.equal(after["audit-count:unauthenticated"], (before["audit-count:unauthenticated"] ?? 0) + 12);
    delete after["audit-count:unauthenticated"]; delete before["audit-count:unauthenticated"];
    assert.deepEqual(after, before);

    // The rest of the room keeps working; the revoked seat's inbox still records what it is owed.
    await w.write("dot", { ...t, eventId: "e4", expectedVersion: 4, type: "task.verified", payload: verification("e3") });
    await w.write("operator", { ...t, eventId: "e5", expectedVersion: 5, type: "task.closed" });
    assert.equal((await w.gate().readTask(w.who.operator, t)).state, "closed");
    assert.deepEqual((await w.deliver("dot", 1)).map(outcome => outcome.seq), [6]);
    after = await driver.records("a");
    assertStream(after, 6);
    assert.equal(after["inbox:claude"].last, 3);
    assert.deepEqual(keys(after, "receipt:").filter(key => key.endsWith(":claude")), []);

    // Past expiry nobody reads, writes, replays, pushes or prepares, and nothing moves.
    w.clock.value = NOW + HOUR;
    before = await driver.records("a");
    for (const name of ["dot", "operator", "grok"]) {
      await assert.rejects(w.gate().readTask(w.who[name], t), FORBIDDEN);
      await assert.rejects(w.gate().readInbox(w.who[name], { cursor: null, limit: 50 }), FORBIDDEN);
    }
    await assert.rejects(w.gate().write(w.who.dot, w.request({ ...t, eventId: "e4", expectedVersion: 4, type: "task.verified",
      payload: verification("e3") })), FORBIDDEN);
    await assert.rejects(w.deliver("dot"), FORBIDDEN);
    await assert.rejects(w.prepare(), FORBIDDEN);
    after = await driver.records("a");
    delete after["audit-count:unauthenticated"]; delete before["audit-count:unauthenticated"];
    assert.deepEqual(after, before);
  }],
  ["Grok and Claude each run their own task through their own inbox, cannot reach the other's, and Dot verifies both", async driver => {
    const w = await world(driver), ledger = [];
    const leads = { claude: "tc", grok: "tg" }, other = { claude: "grok", grok: "claude" };
    for (const [lead, taskId] of Object.entries(leads)) {
      await w.write("dot", { taskId, eventId: "e0", expectedVersion: 0, type: "task.created",
        payload: { title: "Synthetic check for " + lead, assignee: lead, acceptance: ACCEPTANCE, dependsOn: [] } });
    }
    // The two leads work in turns, each on its own task only.
    for (const [eventId, expectedVersion, type] of [["e1", 1, "task.acknowledged"], ["e2", 2, "task.started"]]) {
      for (const [lead, taskId] of Object.entries(leads)) await w.write(lead, { taskId, eventId, expectedVersion, type });
    }
    const crossing = [];
    for (const [lead, taskId] of Object.entries(leads)) {
      const theirs = leads[other[lead]];
      crossing.push(
        ["E_FORBIDDEN", () => w.write(lead, { taskId: theirs, eventId: "x1", expectedVersion: 3, type: "task.reported", payload: REPORT })],
        ["E_FORBIDDEN", () => w.write(lead, { taskId: theirs, eventId: "x2", expectedVersion: 3, type: "progress.posted",
          payload: { done: "d", current: "c", nextCheckpoint: "n" } })],
        ["E_FORBIDDEN", () => w.write(lead, { taskId: theirs, eventId: "x3", expectedVersion: 3, type: "task.verified",
          payload: verification("e3") })],
        ["E_FORBIDDEN", () => w.gate().readTask(w.who[lead], { taskId: theirs })],
        ["E_FORBIDDEN", () => w.gate().readEvent(w.who[lead], { taskId: theirs, attempt: 1, eventId: "e0" })],
        // A lead cannot draw the other lead into its own task either.
        ["E_FORBIDDEN", () => w.write(lead, { taskId, eventId: "x4", expectedVersion: 3, type: "question.asked",
          payload: { to: other[lead], text: "Can you look?", blocking: false } })],
      );
    }
    await refused(driver, ledger, crossing);

    const reports = {};
    for (const [lead, taskId] of Object.entries(leads)) {
      reports[lead] = await w.write(lead, { taskId, eventId: "e3", expectedVersion: 3, type: "task.reported",
        payload: { ...REPORT, subAgentLabel: "Synthetic checker for " + lead } });
      assert.deepEqual(reports[lead].event.actor, { kind: "agent", seat: lead, grantRef: "grant-syn-" + lead });
    }

    // Each lead's inbox holds only its own task, and its cursors are its own.
    const pages = {};
    for (const [lead, taskId] of Object.entries(leads)) {
      pages[lead] = await w.gate().readInbox(w.who[lead], { cursor: null, limit: 50 });
      assert.deepEqual(pages[lead].items.map(item => [item.eventRef.taskId, item.requires]), [[taskId, "acknowledgement"]]);
    }
    await refused(driver, ledger, Object.keys(leads).map(lead =>
      ["E_CURSOR_REJECTED", () => w.gate().ackInbox(w.who[lead], { ackCursor: pages[other[lead]].items[0].ackCursor })]));

    // Dot receives both reports, starts each once, and both become ready.
    assert.equal((await w.deliver("dot")).length, 6);
    assert.deepEqual(await w.deliver("dot", 1), []);
    assert.deepEqual((await w.prepare(1)).seqs.sort((a, b) => a - b), [reports.claude.event.seq, reports.grok.event.seq]);
    for (const [lead, taskId] of Object.entries(leads)) {
      const verified = await w.write("dot", { taskId, eventId: "e4", expectedVersion: 4, type: "task.verified",
        payload: verification("e3") });
      assert.equal(verified.task.state, "verified");
      // Resent through the other instance, the verification is the same single event.
      assert.deepEqual(await w.write("dot", { taskId, eventId: "e4", expectedVersion: 4, type: "task.verified",
        payload: verification("e3") }), verified);
    }
    let records = await driver.records("a");
    assert.deepEqual(keys(records, "start:"), ["start:tc:1:e3", "start:tg:1:e3"]);
    assert.deepEqual(keys(records, "ready:"), ["ready:tc:1:e3", "ready:tg:1:e3"]);
    assert.equal(Object.values(records).filter(value => value?.type === "task.verified").length, 2);

    // The verification reaches only the right lead, which ACKs its own inbox through the end.
    for (const [lead, taskId] of Object.entries(leads)) {
      const page = await w.gate().readInbox(w.who[lead], { cursor: null, limit: 50 });
      assert.deepEqual(page.items.map(item => [item.eventRef.taskId, item.eventRef.eventId]), [[taskId, "e0"], [taskId, "e4"]]);
      assert.equal((await w.gate().ackInbox(w.who[lead], { ackCursor: page.items[1].ackCursor })).pending, 0);
      assert.equal((await w.gate().readTask(w.who[lead], { taskId })).state, "verified");
    }
    records = await driver.records("a");
    assertStream(records, 10);
    assert.deepEqual([records["inbox:claude"].last, records["inbox:grok"].last, records["inbox:dot"].last], [2, 2, 6]);
    assert.deepEqual(auditCodes(records), ledger);
    assert.equal(ledger.length, 14);
  }],

  ["after a lead is revoked holding a cursor and the database crashes, rebuilt servers deny it and the other lead resumes only unACKed work", async driver => {
    const w = await world(driver);
    for (const [lead, taskId] of [["claude", "tc"], ["grok", "tg"]]) {
      await w.write("dot", { taskId, eventId: "e0", expectedVersion: 0, type: "task.created",
        payload: { title: "Synthetic check for " + lead, assignee: lead, acceptance: ACCEPTANCE, dependsOn: [] } });
      await w.write(lead, { taskId, eventId: "e1", expectedVersion: 1, type: "task.acknowledged" });
      await w.write(lead, { taskId, eventId: "e2", expectedVersion: 2, type: "task.started" });
    }
    // Claude reports and is accepted and verified; Grok still works and owes an answer.
    await w.write("claude", { taskId: "tc", eventId: "e3", expectedVersion: 3, type: "task.reported", payload: REPORT });
    await w.deliver("dot");
    const verified = await w.write("dot", { taskId: "tc", eventId: "e4", expectedVersion: 4, type: "task.verified",
      payload: verification("e3") });
    await w.write("dot", { taskId: "tg", eventId: "q", expectedVersion: 3, type: "question.asked",
      payload: { to: "grok", text: "Which synthetic field is missing?", blocking: true } });

    // Grok ACKs its first item and has only read the question. Claude read everything and ACKed nothing.
    const grokPage = await w.gate().readInbox(w.who.grok, { cursor: null, limit: 50 });
    assert.deepEqual(grokPage.items.map(item => [item.eventRef.eventId, item.requires]), [["e0", "acknowledgement"], ["q", "answer"]]);
    const firstAck = await w.gate().ackInbox(w.who.grok, { ackCursor: grokPage.items[0].ackCursor });
    assert.deepEqual([firstAck.advanced, firstAck.pending], [true, 1]);
    const claudePage = await w.gate().readInbox(w.who.claude, { cursor: null, limit: 1 });
    assert.equal(claudePage.hasMore, true);

    await w.setup.revokeGrant({ grantRef: "grant-syn-claude" });
    const before = await driver.records("a");
    await driver.restart();
    assert.deepEqual(await driver.records("a"), before);
    const old = w.rebuild();

    // A context from before the restart opens nothing on the new servers.
    for (const name of ["claude", "grok", "dot"]) {
      await assert.rejects(w.gate().readInbox(old.who[name], { cursor: null, limit: 50 }), FORBIDDEN);
    }
    // The revoked lead, with a freshly issued context, cannot read, ACK, page or replay.
    for (const gate of w.gates) {
      for (const call of [
        () => gate.readInbox(w.who.claude, { cursor: null, limit: 50 }),
        () => gate.readInbox(w.who.claude, { cursor: claudePage.nextCursor, limit: 50 }),
        () => gate.ackInbox(w.who.claude, { ackCursor: claudePage.items[0].ackCursor }),
        () => gate.readTask(w.who.claude, { taskId: "tc" }),
        () => gate.write(w.who.claude, w.request({ taskId: "tc", eventId: "e3", expectedVersion: 3, type: "task.reported", payload: REPORT })),
      ]) await assert.rejects(call(), FORBIDDEN);
    }
    await assert.rejects(w.deliver("claude", 1), FORBIDDEN);
    let records = await driver.records("a");
    assert.equal(records["audit-count:unauthenticated"], (before["audit-count:unauthenticated"] ?? 0) + 10);
    assert.deepEqual(withoutAudit(records), withoutAudit(before));
    assert.equal(records["inbox:claude"].highWater, 0);

    // Grok resumes from what it had not ACKed: the question only, on either instance.
    for (const gate of w.gates) {
      assert.deepEqual((await gate.readInbox(w.who.grok, { cursor: null, limit: 50 })).items.map(item => item.eventRef.eventId), ["q"]);
    }
    assert.deepEqual(await w.gate().ackInbox(w.who.grok, { ackCursor: grokPage.items[0].ackCursor }), { ...firstAck, advanced: false });
    await w.write("grok", { taskId: "tg", eventId: "a", expectedVersion: 4, type: "question.answered",
      payload: { question: { attempt: 1, eventId: "q" }, text: "Allergens" } });
    assert.equal((await w.gate().ackInbox(w.who.grok, { ackCursor: grokPage.items[1].ackCursor })).pending, 0);
    await w.write("grok", { taskId: "tg", eventId: "e3", expectedVersion: 5, type: "task.reported", payload: REPORT });

    // Dot carries on: a replayed verification is the same event, and each report starts once,
    // whether poll recovery or the later push sees it first.
    assert.deepEqual(await w.write("dot", { taskId: "tc", eventId: "e4", expectedVersion: 4, type: "task.verified",
      payload: verification("e3") }), verified);
    w.clock.value += 1000;
    const { seqs: recovered } = await w.reconcile(1);
    assert.equal(recovered.length, 1);
    const started = (await driver.records("a"))["start:tg:1:e3"];
    w.clock.value += 1000;
    const pushed = (await w.deliver("dot", 1)).map(outcome => outcome.seq);
    assert.deepEqual([pushed.length, pushed.at(-1)], [2, recovered[0]]);
    assert.deepEqual(await w.deliver("dot"), []);
    assert.deepEqual(await w.reconcile(0), { seqs: [], more: false });
    assert.deepEqual((await driver.records("a"))["start:tg:1:e3"], started);
    assert.deepEqual((await w.prepare()).seqs, recovered);
    await w.write("dot", { taskId: "tg", eventId: "e6", expectedVersion: 6, type: "task.verified", payload: verification("e3") });
    records = await driver.records("a");
    assert.deepEqual(keys(records, "start:"), ["start:tc:1:e3", "start:tg:1:e3"]);
    assert.deepEqual(keys(records, "ready:"), ["ready:tg:1:e3"]);
    assert.equal(Object.values(records).filter(value => value?.type === "task.verified").length, 2);
    assertStream(records, 12);
    // What the revoked lead is owed stays recorded, unread, until a new grant is approved.
    assert.deepEqual([records["inbox:claude"].last, records["inbox:claude"].highWater], [2, 0]);
  }],
];
