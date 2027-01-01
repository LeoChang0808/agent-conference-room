// Observed manual handoffs on the room task service, shared by the memory and
// PostgreSQL tests. A driver gives: `open(options)` -> { room, who } (host and
// lead principals or contexts for one fresh room), `reopen(options)` (the same
// stored room and principals under new service options), `content()` (every stored
// record except audit, as name -> value), `audits()` (audit codes in order) and,
// optionally, `restart()`. Synthetic values only.
import assert from "node:assert/strict";
import { createObservedHandoffImport } from "../../src/office-room-observed-handoff.mjs";

export const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000, maxPageSize: 50, maxAuditEntries: 500 };
export const SEATS = { operator: null, dot: "dot", grok: "grok", claude: "claude" };
const ARTIFACT = "14cd3a2c616391eb32b5099f8c76801f3774d5220108b4fa5e71ea21ea8fbcd4";
const OTHER = "0".repeat(64);
const CRITERIA = ["c1", "c2"];

const write = (taskId, type, expectedVersion, eventId, payload, attempt = 1) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId, expectedVersion, type, payload });
const created = taskId => write(taskId, "task.created", 0, "e0", { title: "Fictional inventory CSV", assignee: "claude",
  acceptance: CRITERIA.map(id => ({ id, check: "Check " + id, evidence: "Inline" })), dependsOn: [] });
const delivery = (extra = {}) => ({ taskId: "t", attempt: 1, receiptId: "rcpt-duet-1", observer: "dot", reportedBy: "claude",
  role: "delivery", reportedStatus: "completed", reportedAt: "2027-01-01T10:31+08:00 (minute precision)",
  artifactSha256: ARTIFACT, artifactDescription: "Fictional 3-row inventory CSV", summary: "Delivered the CSV in its own app",
  limitations: ["No tools or delegation, self-reported"], ...extra });
const checks = (result = "pass") => CRITERIA.map(criterionId => ({ criterionId, result, method: "Dot parsed the CSV" }));
const acceptance = (extra = {}) => ({ taskId: "t", attempt: 1, receiptId: "rcpt-duet-1", artifactSha256: ARTIFACT,
  decision: "accepted", checks: checks(), ...extra });
const observedRequest = (expectedVersion, payload, eventId = payload.receiptId) => write("t", "handoff.observed", expectedVersion, eventId, payload);
const payloadOf = receipt => ({ schema: "ai-office.observed-handoff.v1", receiptId: receipt.receiptId,
  provenance: { method: "operator_observed", channel: "agent_app", authenticated: false, observer: receipt.observer },
  reportedBy: receipt.reportedBy, role: receipt.role, reportedStatus: receipt.reportedStatus, reportedAt: receipt.reportedAt,
  artifact: { sha256: receipt.artifactSha256, description: receipt.artifactDescription }, summary: receipt.summary, limitations: receipt.limitations });

const codes = (code, status) => ({ code, status });
/** A domain rejection adds exactly one audit entry with this code and leaves every other record as it was. */
async function refused(driver, promise, code, status) {
  const before = await driver.content(), audits = (await driver.audits()).length;
  await assert.rejects(promise, codes(code, status));
  assert.deepEqual(await driver.content(), before);
  assert.deepEqual((await driver.audits()).slice(audits), [code]);
}
const recordNames = (content, pattern) => Object.keys(content).filter(key => pattern.test(key)).sort();

export function observedHandoffCases(driver) {
  return {
    async "off by default: the types do not exist and the option needs room-v2"() {
      const { room, who } = await driver.open({});
      await room.write(who.dot, created("t"));
      await refused(driver, room.write(who.dot, observedRequest(1, payloadOf(delivery()))), "E_INVALID_REQUEST", 400);
      await refused(driver, room.write(who.dot, write("t", "handoff.accepted", 1, "acc-rcpt-duet-1", {})), "E_INVALID_REQUEST", 400);
    },

    async "recorded by the host with fixed provenance, no state change, no recipient, replay-safe"() {
      const { room, who } = await driver.open({ observedHandoffs: true });
      const imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      const before = await driver.content();
      const first = await imports.record(who.dot, delivery());
      assert.deepEqual(first.task, { taskId: "t", state: "assigned", attempt: 1, version: 2 });
      assert.equal(first.event.type, "handoff.observed");
      assert.equal(first.event.eventId, "rcpt-duet-1");
      assert.deepEqual({ kind: first.event.actor.kind, seat: first.event.actor.seat }, { kind: "agent", seat: "dot" });
      assert.deepEqual(first.event.payload.provenance, { method: "operator_observed", channel: "agent_app", authenticated: false, observer: "dot" });
      assert.equal(first.event.payload.reportedBy, "claude");
      assert.match(first.receipt.payloadHash, /^[0-9a-f]{64}$/);
      assert.equal(first.receipt.receiptId, "rcpt-duet-1");
      const after = await driver.content();
      // Exactly the event, its idempotency record, the receipt index and the task/seq updates; no inbox or outbox.
      assert.deepEqual(recordNames(after, /./).filter(key => !Object.hasOwn(before, key)),
        ["event:2", "idem:t:1:rcpt-duet-1", "observed-receipt:rcpt-duet-1"].map(name => driver.key(name)).sort());
      assert.deepEqual(recordNames(after, /:(?:inbox|outbox):/), recordNames(before, /:(?:inbox|outbox):/));
      assert.deepEqual(after[driver.key("observed-receipt:rcpt-duet-1")],
        { taskId: "t", attempt: 1, eventId: "rcpt-duet-1", payloadHash: first.receipt.payloadHash });

      // Identical replay, through the import and raw with a stale version: the stored result, nothing new.
      assert.deepEqual(await imports.record(who.dot, delivery()), first);
      assert.deepEqual(await room.write(who.dot, observedRequest(1, payloadOf(delivery()))), first);
      assert.deepEqual(await driver.content(), after);

      // A review report from Grok, observed by the operator.
      const review = await imports.record(who.operator, delivery({ receiptId: "rcpt-grok-1", observer: "operator",
        reportedBy: "grok", role: "review", reportedStatus: "pass", summary: "Independent QA PASS in its own app" }));
      assert.deepEqual([review.task.state, review.task.version, review.event.actor.kind], ["assigned", 3, "operator"]);
    },

    async "divergent replay, scope reuse, wrong observer and any lead writer are refused"() {
      const { room, who } = await driver.open({ observedHandoffs: true });
      const imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      await room.write(who.dot, created("u"));
      await imports.record(who.dot, delivery());
      await refused(driver, imports.record(who.dot, delivery({ summary: "Changed after the fact" })), "E_IDEMPOTENCY_MISMATCH", 409);
      await refused(driver, imports.record(who.operator, delivery({ observer: "operator" })), "E_IDEMPOTENCY_MISMATCH", 409);
      await refused(driver, imports.record(who.dot, delivery({ taskId: "u" })), "E_RECEIPT_SCOPE", 409);
      await refused(driver, imports.record(who.dot, delivery({ receiptId: "rcpt-duet-2", observer: "operator" })), "E_FORBIDDEN", 403);
      await refused(driver, room.write(who.dot, observedRequest(2, payloadOf(delivery({ receiptId: "rcpt-duet-3" })), "rcpt-other")),
        "E_RECEIPT_MISMATCH", 409);
      for (const lead of ["claude", "grok"]) {
        await refused(driver, room.write(who[lead], observedRequest(2, payloadOf(delivery({ receiptId: "rcpt-lead-" + lead, observer: "dot" })))),
          "E_FORBIDDEN", 403);
        await refused(driver, room.write(who[lead], write("t", "handoff.accepted", 2, "acc-rcpt-duet-1",
          { schema: "ai-office.observed-acceptance.v1", observation: { attempt: 1, eventId: "rcpt-duet-1" }, artifactSha256: ARTIFACT,
            decision: "accepted", checks: checks() })), "E_FORBIDDEN", 403);
      }
      const bad = [
        p => ({ ...p, provenance: { ...p.provenance, authenticated: true } }),
        p => ({ ...p, provenance: { ...p.provenance, method: "office_seat" } }),
        p => ({ ...p, provenance: { ...p.provenance, grantRef: "grant-syn-claude" } }),
        p => ({ ...p, reportedBy: "dot" }),
        p => ({ ...p, receiptId: "rcpt--x" }),
        p => ({ ...p, artifact: { ...p.artifact, sha256: "ABC" } }),
        p => ({ ...p, seat: "claude" }),
      ];
      for (const [index, change] of bad.entries()) {
        const payload = change(payloadOf(delivery({ receiptId: "rcpt-bad-" + index })));
        await refused(driver, room.write(who.dot, observedRequest(2, payload, "rcpt-bad-" + index)), "E_INVALID_REQUEST", 400);
      }
    },

    async "acceptance is a separate host decision on one observation and never moves the task"() {
      const { room, who } = await driver.open({ observedHandoffs: true });
      const imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      await imports.record(who.dot, delivery());
      await refused(driver, imports.accept(who.dot, acceptance({ artifactSha256: OTHER })), "E_RECEIPT_MISMATCH", 409);
      await refused(driver, imports.accept(who.dot, acceptance({ checks: checks().slice(0, 1) })), "E_CHECKLIST_MISMATCH", 409);
      await refused(driver, imports.accept(who.dot, acceptance({ checks: [checks()[0], { ...checks()[1], result: "fail" }] })),
        "E_VERIFICATION_INCOMPLETE", 409);
      await refused(driver, imports.accept(who.dot, acceptance({ decision: "rejected" })), "E_VERIFICATION_INCOMPLETE", 409);
      await refused(driver, imports.accept(who.dot, acceptance({ receiptId: "rcpt-none" })), "E_EVENT_NOT_FOUND", 409);
      // Pointing at a non-observation or using a free event ID is refused.
      await refused(driver, room.write(who.dot, write("t", "handoff.accepted", 2, "acc-e0", { schema: "ai-office.observed-acceptance.v1",
        observation: { attempt: 1, eventId: "e0" }, artifactSha256: ARTIFACT, decision: "accepted", checks: checks() })), "E_RECEIPT_MISMATCH", 409);
      await refused(driver, room.write(who.dot, write("t", "handoff.accepted", 2, "acc-second", { schema: "ai-office.observed-acceptance.v1",
        observation: { attempt: 1, eventId: "rcpt-duet-1" }, artifactSha256: ARTIFACT, decision: "accepted", checks: checks() })), "E_RECEIPT_MISMATCH", 409);

      const accepted = await imports.accept(who.dot, acceptance({ note: "5/5 independent parser checks in the real run" }));
      assert.deepEqual(accepted.task, { taskId: "t", state: "assigned", attempt: 1, version: 3 });
      assert.equal(accepted.event.eventId, "acc-rcpt-duet-1");
      assert.equal(accepted.receipt, undefined);
      assert.deepEqual(await imports.accept(who.dot, acceptance({ note: "5/5 independent parser checks in the real run" })), accepted);
      // One decision per observation: a different one under the same ID is refused.
      await refused(driver, imports.accept(who.operator, acceptance({ decision: "rejected", checks: checks("fail") })), "E_IDEMPOTENCY_MISMATCH", 409);

      // Nothing closes or verifies from an observation: the authenticated lifecycle has not moved.
      assert.equal((await room.readTask(who.claude, { taskId: "t" })).state, "assigned");
      await refused(driver, room.write(who.dot, write("t", "task.closed", 3, "close", {})), "E_INVALID_TRANSITION", 409);
      await refused(driver, room.write(who.dot, write("t", "task.verified", 3, "verify", { schema: "ai-office.verification.v1",
        synthetic: true, reportEventId: "rcpt-duet-1", checks: checks() })), "E_INVALID_TRANSITION", 409);
      // The lead can still take the authenticated path on its own grant afterwards.
      await room.write(who.claude, write("t", "task.acknowledged", 3, "ack", {}));
      assert.equal((await room.readTask(who.dot, { taskId: "t" })).state, "acknowledged");
    },

    async "receipts stay in their attempt"() {
      const { room, who } = await driver.open({ observedHandoffs: true });
      const imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      await imports.record(who.dot, delivery());
      const report = { checklist: CRITERIA.map(criterionId => ({ criterionId, selfReported: "pass", inlineEvidence: "rows" })), limitations: [] };
      await room.write(who.claude, write("t", "task.acknowledged", 2, "a1", {}));
      await room.write(who.claude, write("t", "task.started", 3, "a2", {}));
      await room.write(who.claude, write("t", "task.reported", 4, "a3", report));
      await room.write(who.dot, write("t", "task.needs_work", 5, "a4", { reason: "Synthetic", reportEventId: "a3" }));
      await refused(driver, imports.record(who.dot, delivery({ attempt: 2 })), "E_RECEIPT_SCOPE", 409);
      await refused(driver, imports.record(who.dot, delivery({ receiptId: "rcpt-late" })), "E_STALE_ATTEMPT", 409);
      await refused(driver, room.write(who.dot, write("t", "handoff.accepted", 6, "acc-rcpt-duet-1", { schema: "ai-office.observed-acceptance.v1",
        observation: { attempt: 1, eventId: "rcpt-duet-1" }, artifactSha256: ARTIFACT, decision: "accepted", checks: checks() }, 2)),
        "E_RECEIPT_SCOPE", 409);
      // The earlier attempt's receipt still replays to its stored result.
      assert.equal((await imports.record(who.dot, delivery())).task.attempt, 1);
      const second = await imports.record(who.dot, delivery({ attempt: 2, receiptId: "rcpt-duet-2" }));
      assert.deepEqual([second.task.attempt, second.task.state], [2, "needs_work"]);
    },

    async "a receipt ID leaves room for its acceptance ID: exact length limits"() {
      const { room, who } = await driver.open({ observedHandoffs: true });
      const imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      const idOf = length => "rcpt-" + "a".repeat(length - "rcpt-".length);
      const longest = idOf(LIMITS.maxIdLength - "acc-".length);
      assert.equal(longest.length, 60);
      for (const length of [LIMITS.maxIdLength - 3, LIMITS.maxIdLength]) {
        await refused(driver, imports.record(who.dot, delivery({ receiptId: idOf(length) })), "E_INVALID_REQUEST", 400);
      }
      // One past the event ID limit is refused by the same check.
      await refused(driver, imports.record(who.dot, delivery({ receiptId: idOf(LIMITS.maxIdLength + 1) })), "E_INVALID_REQUEST", 400);
      const recorded = await imports.record(who.dot, delivery({ receiptId: longest }));
      assert.equal(recorded.receipt.receiptId, longest);
      const accepted = await imports.accept(who.dot, acceptance({ receiptId: longest }));
      assert.equal(accepted.event.eventId, "acc-" + longest);
      assert.equal(accepted.event.eventId.length, LIMITS.maxIdLength);
      assert.deepEqual([accepted.task.state, accepted.task.version], ["assigned", 3]);
      assert.deepEqual(await imports.accept(who.dot, acceptance({ receiptId: longest })), accepted);
    },

    async "receipt IDs are reserved for new ordinary writes only while observed handoffs are on"() {
      let { room: off, who } = await driver.open({});
      await off.write(who.dot, created("t"));
      const progress = (expectedVersion, eventId, done = "a") => write("t", "progress.posted", expectedVersion, eventId,
        { done, current: "b", nextCheckpoint: "c" });
      // Flag off: unchanged, ordinary events may use any valid event ID.
      const squat = await off.write(who.claude, progress(1, "rcpt-squat"));
      await off.write(who.claude, progress(2, "acc-rcpt-duet-1"));

      const reopened = await driver.reopen({ observedHandoffs: true }), room = reopened.room;
      who = reopened.who;
      const imports = createObservedHandoffImport({ room });
      // Records stored before keep their exact replay; a changed replay is still a mismatch.
      assert.deepEqual(await room.write(who.claude, progress(1, "rcpt-squat")), squat);
      await refused(driver, room.write(who.claude, progress(3, "rcpt-squat", "changed")), "E_IDEMPOTENCY_MISMATCH", 409);
      // New ordinary writes cannot take either prefix, from a lead or a host.
      await refused(driver, room.write(who.claude, progress(3, "rcpt-new")), "E_RESERVED_EVENT_ID", 400);
      await refused(driver, room.write(who.claude, progress(3, "acc-rcpt-new")), "E_RESERVED_EVENT_ID", 400);
      await refused(driver, room.write(who.dot, write("t", "next_step.set", 3, "rcpt-host",
        { action: "a", owner: "claude", trigger: "t" })), "E_RESERVED_EVENT_ID", 400);
      await refused(driver, room.write(who.dot, write("u", "task.created", 0, "rcpt-create", created("u").payload)), "E_RESERVED_EVENT_ID", 400);
      // Only the exact lower-case prefixes are reserved.
      for (const eventId of ["Rcpt-ok", "acc-ok", "xrcpt-ok"]) await room.write(who.claude, progress((await room.readTask(who.dot, { taskId: "t" })).version, eventId));
      // The host is told plainly that an older ordinary event holds its ID; nothing changes.
      await refused(driver, imports.record(who.dot, delivery({ receiptId: "rcpt-squat" })), "E_RECEIPT_ID_TAKEN", 409);
      await imports.record(who.dot, delivery());
      await refused(driver, imports.accept(who.dot, acceptance()), "E_RECEIPT_ID_TAKEN", 409);
      // A lead still gets the old answer, and a stored receipt is never overwritten.
      await refused(driver, room.write(who.claude, write("t", "handoff.observed", 7, "rcpt-squat", payloadOf(delivery({ receiptId: "rcpt-squat" })))),
        "E_IDEMPOTENCY_MISMATCH", 409);
      await refused(driver, room.write(who.claude, progress(7, "rcpt-duet-1")), "E_IDEMPOTENCY_MISMATCH", 409);
      // Recovery: record the same observed handoff under a new receipt ID and decide on that one.
      await imports.record(who.dot, delivery({ receiptId: "rcpt-duet-1b" }));
      const accepted = await imports.accept(who.dot, acceptance({ receiptId: "rcpt-duet-1b" }));
      assert.deepEqual([accepted.event.eventId, accepted.task.state], ["acc-rcpt-duet-1b", "assigned"]);

      // Flag off again: the old behavior is back.
      const again = await driver.reopen({});
      await again.room.write(again.who.claude, progress(accepted.task.version, "rcpt-after"));
    },

    async "a lead racing the host for a receipt or acceptance ID never takes it"() {
      const { room, other = room, who } = await driver.open({ observedHandoffs: true });
      const imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      const version = async () => (await room.readTask(who.dot, { taskId: "t" })).version;
      const lead = async eventId => other.write(who.claude, write("t", "progress.posted", await version(), eventId,
        { done: "a", current: "b", nextCheckpoint: "c" }));
      for (let i = 0; i < 6; i++) {
        const receiptId = "rcpt-race-" + i;
        const [host, rival] = await Promise.allSettled([imports.record(who.dot, delivery({ receiptId })), lead(receiptId)]);
        assert.equal(host.status, "fulfilled", String(host.reason?.code));
        assert.equal(rival.status, "rejected");
        assert.ok(["E_RESERVED_EVENT_ID", "E_IDEMPOTENCY_MISMATCH"].includes(rival.reason.code), rival.reason.code);
        const [decision, rivalAccept] = await Promise.allSettled([imports.accept(who.dot, acceptance({ receiptId })), lead("acc-" + receiptId)]);
        assert.equal(decision.status, "fulfilled", String(decision.reason?.code));
        assert.equal(rivalAccept.status, "rejected");
        assert.ok(["E_RESERVED_EVENT_ID", "E_IDEMPOTENCY_MISMATCH"].includes(rivalAccept.reason.code), rivalAccept.reason.code);
      }
      const stored = await driver.content();
      const types = Object.entries(stored).filter(([key]) => /:event:[0-9]+$/.test(key)).map(([, value]) => value.type);
      assert.deepEqual(types.filter(type => type === "progress.posted"), []);
      assert.equal(types.filter(type => type === "handoff.observed").length, 6);
      assert.equal(types.filter(type => type === "handoff.accepted").length, 6);
    },

    async "identical replays after a restart return the stored results"() {
      if (!driver.restart) return;
      const { room, who } = await driver.open({ observedHandoffs: true });
      let imports = createObservedHandoffImport({ room });
      await room.write(who.dot, created("t"));
      const first = await imports.record(who.dot, delivery());
      const accepted = await imports.accept(who.dot, acceptance());
      const before = await driver.content();
      const reopened = await driver.restart();
      imports = createObservedHandoffImport({ room: reopened.room });
      assert.deepEqual(await imports.record(reopened.who.dot, delivery()), first);
      assert.deepEqual(await imports.accept(reopened.who.dot, acceptance()), accepted);
      await refused(driver, imports.record(reopened.who.dot, delivery({ summary: "Changed" })), "E_IDEMPOTENCY_MISMATCH", 409);
      assert.deepEqual(await driver.content(), before);
    },
  };
}
