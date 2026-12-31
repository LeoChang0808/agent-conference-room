// Shared poll recovery and execution gate scenarios. Every backend runs them.
// The driver is the outbox one plus remove(room, record), which deletes a record.
import assert from "node:assert/strict";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createRoomOutboxDispatcher, createSyntheticRecipientSink } from "../../src/office-room-outbox.mjs";
import { createDotExecutionGate, createDotReportRecovery } from "../../src/office-room-recovery.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;
const TASK_LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
// Fixture values, not approved limits.
const PUSH = { batchSize: 50, maxAttempts: 2, leaseMs: 5000, deliveryTtlMs: 600000 };
const SEATS = { operator: null, dot: "dot", claude: "claude" };
const CORRUPT = { code: "E_OUTBOX_CORRUPT" }, FORBIDDEN = { code: "E_FORBIDDEN" };
const scope = room => ({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-" + room });

async function world(driver, room = "a", clock = { value: NOW }) {
  const base = via => ({ openStore: driver.openStore(via), ...scope(room), now: () => clock.value, enabled: true });
  const service = createRoomTaskService({ ...base(0), limits: TASK_LIMITS });
  const who = {};
  for (const [name, seat] of Object.entries(SEATS)) {
    who[name] = await service.putGrant({ grantRef: "grant-syn-" + name, kind: seat ? "agent" : "operator", seat, expiresAt: NOW + HOUR });
  }
  const dot = (via, limits) => ({ ...base(via), grantRef: "grant-syn-dot", limits });
  const recovery = (via = 0, batchSize = 50) => createDotReportRecovery(dot(via, { batchSize }));
  const gate = (via = 0, batchSize = 50) => createDotExecutionGate(dot(via, { batchSize }));
  const push = (via = 0) => ({ ...dot(via, PUSH), recipient: "dot" });
  const dispatcher = via => createRoomOutboxDispatcher(push(via));
  const sink = via => createSyntheticRecipientSink(push(via));
  const write = (name, taskId, type, expectedVersion, payload = {}, attempt = 1) => service.write(who[name], { schema: "ai-office.write.v1",
    synthetic: true, taskId, attempt, eventId: "e" + expectedVersion, expectedVersion, type, payload });
  const reportPayload = { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] };
  /** Dot's inbox gets acknowledged, started and reported; only the last is a report. */
  async function report(taskId = "t") {
    await write("dot", taskId, "task.created", 0,
      { title: "A", assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
    await write("claude", taskId, "task.acknowledged", 1);
    await write("claude", taskId, "task.started", 2);
    return write("claude", taskId, "task.reported", 3, reportPayload);
  }
  const verify = (taskId = "t") => write("dot", taskId, "task.verified", 4, { schema: "ai-office.verification.v1",
    synthetic: true, reportEventId: "e3", checks: [{ criterionId: "c", result: "pass", method: "Compare" }] });
  /** Send the first report back and report again as attempt 2 (event e7). */
  async function redo(taskId = "t") {
    await write("dot", taskId, "task.needs_work", 4, { reason: "r", reportEventId: "e3" });
    await write("claude", taskId, "task.acknowledged", 5, {}, 2);
    await write("claude", taskId, "task.started", 6, {}, 2);
    await write("claude", taskId, "task.reported", 7, reportPayload, 2);
  }
  return { service, who, clock, recovery, gate, dispatcher, sink, write, report, verify, redo };
}

const keys = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).sort();
const logical = records => ["receipt:", "start:", "ready:"].map(prefix => keys(records, prefix).length);
const reconcile = (w, via = 0) => w.recovery(via).reconcile();
const prepare = (w, via = 0) => w.gate(via).prepare();
const push = (w, via = 0) => w.dispatcher(via).runOnce(message => w.sink(via).receive(message));
const dead = async w => {
  const broken = () => { throw new Error("Synthetic recipient down"); };
  for (let i = 0; i < PUSH.maxAttempts; i++) await w.dispatcher(0).runOnce(broken);
};

function wrapped(driver, around) {
  return { ...driver, openStore: via => options => {
    const port = driver.openStore(via)(options);
    return { transaction: work => around(work, port.transaction.bind(port)) };
  } };
}
/** The same room through another store, without creating grants again. */
const through = (driver, clock, batchSize = 50) => ({ openStore: driver.openStore(1), ...scope("a"), now: () => clock.value,
  enabled: true, grantRef: "grant-syn-dot", limits: { batchSize } });

export const CASES = [
  ["a report that push gave up on is recovered and prepared exactly once", async driver => {
    const w = await world(driver);
    await w.report();
    await dead(w);
    let records = await driver.records("a");
    assert.equal(records["dispatch:4:dot"].state, "dead");
    assert.deepEqual(logical(records), [0, 0, 0]);
    assert.deepEqual(await reconcile(w), { seqs: [4], more: false });
    assert.deepEqual(await prepare(w, 1), { seqs: [4], more: false });
    for (const via of [0, 1]) {
      assert.deepEqual(await reconcile(w, via), { seqs: [], more: false });
      assert.deepEqual(await prepare(w, via), { seqs: [], more: false });
    }
    records = await driver.records("a");
    assert.deepEqual(logical(records), [1, 1, 1]);
    assert.deepEqual([records["ready:t:1:e3"].seq, records["ready:t:1:e3"].deliveryId],
      [4, "syn-delivery:office-syn-a:room-syn-a:dot:4"]);
    assert.equal(records["dispatch:4:dot"].state, "dead");
  }],
  ["an expired delivery hint does not suppress a current report", async driver => {
    const w = await world(driver);
    await w.report();
    const [, , held] = await w.dispatcher(0).claim();
    const message = { deliveryId: held.deliveryId, position: held.position, seq: held.seq };
    w.clock.value += PUSH.deliveryTtlMs;
    await assert.rejects(w.sink(0).receive(message), { code: "E_DELIVERY_EXPIRED" });
    await w.dispatcher(0).claim();
    assert.equal((await driver.records("a"))["dispatch:4:dot"].reason, "expired");
    assert.deepEqual((await reconcile(w)).seqs, [4]);
    assert.deepEqual(await w.sink(1).receive(message), { duplicate: true, started: false });
    assert.deepEqual((await prepare(w)).seqs, [4]);
    assert.deepEqual(logical(await driver.records("a")), [1, 1, 1]);
  }],
  ["concurrent poll and push start and prepare each report once", async driver => {
    const w = await world(driver);
    for (const taskId of ["t1", "t2", "t3"]) await w.report(taskId);
    const prepared = [];
    const claim = via => prepare(w, via).then(result => prepared.push(...result.seqs));
    await Promise.all([push(w, 0), reconcile(w, 1), claim(0), push(w, 1), reconcile(w, 0), claim(1), reconcile(w, 1)]);
    await Promise.all([claim(0), claim(1), claim(0), claim(1)]);
    // Every report was claimed by exactly one of the racing calls.
    assert.deepEqual(prepared.sort((x, y) => x - y), [4, 8, 12]);
    const records = await driver.records("a");
    assert.deepEqual(keys(records, "start:"), ["start:t1:1:e3", "start:t2:1:e3", "start:t3:1:e3"]);
    assert.equal(keys(records, "ready:").length, 3);
    assert.equal(keys(records, "receipt:").filter(key => ["receipt:4:dot", "receipt:8:dot", "receipt:12:dot"].includes(key)).length, 3);
  }],
  ["a lost ACK or commit reply creates no second start or marker", async driver => {
    const w = await world(driver);
    await w.report();
    // Push records the report but its ACK never arrives.
    for (const { deliveryId, position, seq } of await w.dispatcher(0).claim()) {
      await w.sink(0).receive({ deliveryId, position, seq });
    }
    const lossy = wrapped(driver, async (work, transaction) => {
      await transaction(work);
      throw new Error("Synthetic lost reply");
    });
    await assert.rejects(createDotReportRecovery(through(lossy, w.clock)).reconcile(), /lost reply/);
    await assert.rejects(createDotExecutionGate(through(lossy, w.clock)).prepare(), /lost reply/);
    const committed = await driver.records("a");
    assert.deepEqual(logical(committed), [3, 1, 1]);
    w.clock.value += PUSH.leaseMs;
    await push(w, 1);
    assert.deepEqual((await reconcile(w)).seqs, []);
    assert.deepEqual((await prepare(w)).seqs, []);
    const records = await driver.records("a");
    assert.deepEqual(logical(records), [3, 1, 1]);
    assert.deepEqual(records["ready:t:1:e3"], committed["ready:t:1:e3"]);
  }],
  ["reading and acknowledging the inbox neither skips recovery nor is moved by it", async driver => {
    const w = await world(driver);
    await w.report();
    const page = await w.service.readInbox(w.who.dot, { cursor: null, limit: 10 });
    await w.service.ackInbox(w.who.dot, { ackCursor: page.items.at(-1).ackCursor });
    const inbox = records => Object.fromEntries(Object.entries(records).filter(([key]) => key.startsWith("inbox:")));
    const before = inbox(await driver.records("a"));
    assert.deepEqual((await reconcile(w)).seqs, [4]);
    assert.deepEqual((await prepare(w)).seqs, [4]);
    assert.deepEqual(inbox(await driver.records("a")), before);
  }],
  ["the gate waits for acceptance and does not pass an unaccepted report", async driver => {
    const w = await world(driver);
    await w.report();
    assert.deepEqual(await prepare(w), { seqs: [], more: true });
    assert.equal((await driver.records("a"))["execution-cursor:dot"].position, 2);
    await reconcile(w);
    assert.deepEqual(await prepare(w), { seqs: [4], more: false });
    assert.equal((await driver.records("a"))["execution-cursor:dot"].position, 3);
  }],
  ["decided, superseded and cancelled work never starts", async driver => {
    const w = await world(driver);
    // Verified before anything accepted it.
    await w.report("early");
    await w.verify("early");
    // Accepted, then verified before the gate claimed it.
    await w.report("late");
    await reconcile(w);
    await w.verify("late");
    // Sent back: only the second attempt's report may run.
    await w.report("again");
    await w.redo("again");
    await w.report("gone");
    await w.write("dot", "gone", "task.cancelled", 4, { reason: "x" });
    await reconcile(w);
    await prepare(w);
    const records = await driver.records("a");
    assert.deepEqual(keys(records, "start:"), ["start:again:2:e7", "start:late:1:e3"]);
    assert.deepEqual(keys(records, "ready:"), ["ready:again:2:e7"]);
    assert.deepEqual(await reconcile(w), { seqs: [], more: false });
  }],
  ["revocation and expiry stop both walks without moving or writing", async driver => {
    const w = await world(driver);
    await w.report();
    w.clock.value = NOW + HOUR;
    let before = await driver.records("a");
    await assert.rejects(reconcile(w), FORBIDDEN);
    await assert.rejects(prepare(w), FORBIDDEN);
    assert.deepEqual(await driver.records("a"), before);
    w.clock.value = NOW;
    await reconcile(w);
    // Revoked after the start and before the claim: nothing becomes ready.
    await w.service.revokeGrant({ grantRef: "grant-syn-dot" });
    before = await driver.records("a");
    await assert.rejects(prepare(w), FORBIDDEN);
    await assert.rejects(reconcile(w), FORBIDDEN);
    assert.deepEqual(await driver.records("a"), before);
    const other = createDotReportRecovery({ ...through(driver, w.clock), grantRef: "grant-syn-claude" });
    await assert.rejects(other.reconcile(), FORBIDDEN);
  }],
  ["bounded passes resume after a restart and skip nothing", async driver => {
    const w = await world(driver);
    for (const taskId of ["t1", "t2", "t3"]) await w.report(taskId);
    const started = [], ready = [];
    for (let pass = 0; pass < 5; pass++) {
      const one = await w.recovery(pass % 2, 2).reconcile();
      assert.ok(one.seqs.length <= 1);
      assert.equal(one.more, pass < 4);
      started.push(...one.seqs);
      await driver.restart();
      const two = await w.gate((pass + 1) % 2, 2).prepare();
      ready.push(...two.seqs);
      await driver.restart();
    }
    assert.deepEqual([started, ready], [[4, 8, 12], [4, 8, 12]]);
    const records = await driver.records("a");
    for (const name of ["recovery", "execution"]) {
      assert.deepEqual([records[name + "-cursor:dot"].position, records[name + "-cursor:dot"].seq], [9, 12]);
    }
    assert.deepEqual(logical(records), [3, 3, 3]);
  }],
  ["rooms keep their own cursors and markers", async driver => {
    const clock = { value: NOW };
    const a = await world(driver, "a", clock), b = await world(driver, "b", clock);
    await a.report();
    await reconcile(a);
    await prepare(a);
    assert.deepEqual(await reconcile(b), { seqs: [], more: false });
    assert.deepEqual(keys(await driver.records("b"), "re"), []);
    await b.report();
    assert.deepEqual((await reconcile(b)).seqs, [4]);
  }],
  ["a failed write leaves nothing and the next pass does it once", async driver => {
    for (const [walk, prefix] of [["reconcile", "receipt:"], ["reconcile", "start:"], ["reconcile", "recovery-cursor:"],
      ["prepare", "ready:"], ["prepare", "execution-cursor:"]]) {
      await driver.reset();
      const w = await world(driver);
      await w.report();
      if (walk === "prepare") await reconcile(w);
      const failing = wrapped(driver, (work, transaction) => transaction(tx => work({
        get: record => tx.get(record),
        async put(record, value) {
          await tx.put(record, value);
          if (record.startsWith(prefix)) throw new Error("Synthetic fault");
        },
      })));
      const factory = walk === "reconcile" ? createDotReportRecovery : createDotExecutionGate;
      const before = await driver.records("a");
      await assert.rejects(factory(through(failing, w.clock))[walk](), /Synthetic fault/, prefix);
      assert.deepEqual(await driver.records("a"), before, prefix);
      await reconcile(w);
      await prepare(w);
      assert.deepEqual(logical(await driver.records("a")), [1, 1, 1]);
    }
  }],
  ["damaged, null or missing state stops the walk and writes nothing", async driver => {
    const w = await world(driver);
    await w.report();
    await w.report("u");
    await reconcile(w);
    await prepare(w);
    await w.report("v");
    const good = await driver.records("a");
    const refuse = async (walk, label) => {
      const before = await driver.records("a");
      await assert.rejects(walk === "reconcile" ? reconcile(w, 1) : prepare(w, 1), CORRUPT, label);
      assert.deepEqual(await driver.records("a"), before, label);
    };
    for (const [walk, name] of [["reconcile", "recovery-cursor:dot"], ["prepare", "execution-cursor:dot"]]) {
      const cursor = good[name];
      assert.deepEqual([cursor.position, cursor.seq], [6, 8]);
      for (const bad of [null, {}, { ...cursor, seq: 7 }, { ...cursor, position: 0 }, { ...cursor, position: 99 },
        { ...cursor, position: "6" }, { ...cursor, roomId: "room-syn-b" }, { ...cursor, schema: "other" }, { ...cursor, extra: 1 },
        // Jumped over the current report at position 9, which nothing has accepted.
        { ...cursor, position: 9, seq: 12 }]) {
        await driver.seed("a", name, bad);
        await refuse(walk, name + " " + JSON.stringify(bad));
      }
      await driver.seed("a", name, cursor);
    }
    // Records behind the anchor, and ahead of the cursor.
    await reconcile(w);
    const accepted = await driver.records("a");
    const marker = accepted["start:v:1:e3"];
    for (const bad of [null, { ...marker, seq: 4 }, { ...marker, taskId: "u" }, { ...marker, recipient: "claude" }]) {
      await driver.seed("a", "start:v:1:e3", bad);
      await refuse("prepare", "start " + JSON.stringify(bad));
    }
    await driver.seed("a", "start:v:1:e3", marker);
    for (const missing of ["receipt:12:dot", "start:v:1:e3"]) {
      await driver.remove("a", missing);
      await refuse("prepare", "missing " + missing);
      await driver.seed("a", missing, accepted[missing]);
    }
    await prepare(w);
    const done = await driver.records("a");
    const ready = done["ready:v:1:e3"];
    for (const bad of [null, { ...ready, seq: 4 }, { ...ready, readyAt: "soon" }, { ...ready, readyAt: new Date(NOW - 1).toISOString() }]) {
      await driver.seed("a", "ready:v:1:e3", bad);
      await refuse("prepare", "ready " + JSON.stringify(bad));
    }
    await driver.seed("a", "ready:v:1:e3", ready);
    for (const missing of ["start:v:1:e3", "task:v", "event:12"]) {
      await driver.remove("a", missing);
      await refuse("prepare", "missing " + missing);
      await driver.seed("a", missing, done[missing]);
    }
    await driver.seed("a", "dispatch:12:dot", { damaged: true });
    await driver.remove("a", "recovery-cursor:dot");
    await refuse("reconcile", "damaged dispatch entry");
  }],
  ["off unless enabled, with server-chosen settings and no arguments", async driver => {
    const openStore = () => ({ transaction() { throw new Error("Disabled recovery touched storage"); } });
    const options = { openStore, ...scope("a"), now: () => NOW, grantRef: "grant-syn-dot", limits: { batchSize: 1 } };
    for (const enabled of [undefined, false, "true", 1]) {
      for (const call of [createDotReportRecovery({ ...options, enabled }).reconcile(),
        createDotExecutionGate({ ...options, enabled }).prepare()]) await assert.rejects(call, { code: "E_FEATURE_DISABLED" });
    }
    for (const factory of [createDotReportRecovery, createDotExecutionGate]) {
      for (const change of [{ grantRef: "x" }, { limits: { batchSize: 51 } }, { limits: { batchSize: 0 } },
        { limits: PUSH }, { limits: undefined }]) assert.throws(() => factory({ ...options, ...change }), TypeError);
    }
    assert.deepEqual(Object.values(createDotReportRecovery(options)).map(f => f.length), [0]);
    assert.deepEqual(Object.values(createDotExecutionGate(options)).map(f => f.length), [0]);
    assert.deepEqual(await driver.records("a"), {});
  }],
];
