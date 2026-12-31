// Shared outbox dispatch scenarios. Every backend runs the same ones.
//
// A driver serves one backing store:
//   openStore(via)          -> openStore(scope) for instance 0 or 1
//   records(room)           -> { record: value } of room a or b
//   seed(room, record, v)   raw write, synthetic damage only
//   reset() / restart()     empty store / as real a restart as the backend allows
import assert from "node:assert/strict";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createRoomOutboxDispatcher, createSyntheticRecipientSink } from "../../src/office-room-outbox.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000, POLL = 60000;
const TASK_LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
// Fixture values, not approved limits.
export const LIMITS = { batchSize: 10, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000 };
const SEATS = { operator: null, dot: "dot", claude: "claude", grok: "grok" };
const STALE = { code: "E_STALE_LEASE" }, CORRUPT = { code: "E_OUTBOX_CORRUPT" }, FORBIDDEN = { code: "E_FORBIDDEN" };
const scope = room => ({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-" + room });

async function world(driver, room = "a", clock = { value: NOW }) {
  const base = (via = 0) => ({ openStore: driver.openStore(via), ...scope(room), now: () => clock.value, enabled: true });
  const service = createRoomTaskService({ ...base(), limits: TASK_LIMITS });
  const who = {};
  for (const [name, seat] of Object.entries(SEATS)) {
    who[name] = await service.putGrant({ grantRef: "grant-syn-" + name, kind: seat ? "agent" : "operator", seat, expiresAt: NOW + HOUR });
  }
  const config = (via, { recipient = "dot", ...limits } = {}) =>
    ({ ...base(via), recipient, grantRef: "grant-syn-" + recipient, limits: { ...LIMITS, ...limits } });
  const dispatcher = (via = 0, options) => createRoomOutboxDispatcher(config(via, options));
  const sink = (via = 0, options) => createSyntheticRecipientSink(config(via, options));
  const write = (name, taskId, type, expectedVersion, payload = {}) => service.write(who[name], {
    schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId: "e" + expectedVersion, expectedVersion, type, payload });
  /** Assigned, acknowledged, started and reported: dot's inbox gets the last three. */
  async function report(taskId = "t") {
    await write("dot", taskId, "task.created", 0,
      { title: "A", assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
    await write("claude", taskId, "task.acknowledged", 1);
    await write("claude", taskId, "task.started", 2);
    return write("claude", taskId, "task.reported", 3,
      { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] });
  }
  const verify = (taskId = "t") => write("dot", taskId, "task.verified", 4, { schema: "ai-office.verification.v1",
    synthetic: true, reportEventId: "e3", checks: [{ criterionId: "c", result: "pass", method: "Compare" }] });
  return { service, who, clock, dispatcher, sink, write, report, verify };
}
const count = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).length;
const states = records => Object.entries(records).filter(([key]) => key.startsWith("dispatch:")).map(([, value]) => value.state).sort();
const deliverTo = sink => message => sink.receive(message);
const run = (w, via = 0) => w.dispatcher(via).runOnce(deliverTo(w.sink(via)));

/** A store whose transactions pass through `around(work, transaction)`. */
function wrapped(driver, via, around) {
  return { ...driver, openStore: n => scopeOptions => {
    const port = driver.openStore(n)(scopeOptions);
    return n === via ? { transaction: work => around(work, port.transaction.bind(port)) } : port;
  } };
}

export const CASES = [
  ["a committed report reaches Dot and starts acceptance once before the next periodic poll", async driver => {
    const w = await world(driver);
    const lastPoll = w.clock.value;
    const reported = await w.report();
    w.clock.value += 1000;
    assert.deepEqual((await run(w)).map(outcome => outcome.state), ["delivered", "delivered", "delivered"]);
    const records = await driver.records("a");
    const marker = records["start:t:1:e3"];
    assert.equal(count(records, "start:"), 1);
    assert.equal(count(records, "receipt:"), 3);
    assert.deepEqual([marker.seq, marker.recipient, marker.deliveryId],
      [reported.event.seq, "dot", "syn-delivery:office-syn-a:room-syn-a:dot:4"]);
    assert.ok(Date.parse(marker.startedAt) < lastPoll + POLL);
    // The poll still lists the event; repeating the delivery to the sink is deduped.
    // The poll path itself is not wired to the sink.
    w.clock.value = lastPoll + POLL;
    const page = await w.service.readInbox(w.who.dot, { cursor: null, limit: 10 });
    assert.deepEqual(page.items.map(item => item.seq), [2, 3, 4]);
    assert.deepEqual(await w.sink().receive({ deliveryId: marker.deliveryId, position: 3, seq: 4 }), { duplicate: true, started: false });
    assert.deepEqual(await run(w), []);
    assert.deepEqual(await driver.records("a").then(all => all["start:t:1:e3"]), marker);
  }],
  ["a lost ACK is delivered again and still starts once", async driver => {
    const w = await world(driver);
    await w.report();
    const dispatcher = w.dispatcher(), sink = w.sink();
    const first = await dispatcher.claim();
    for (const claimed of first) await sink.receive({ deliveryId: claimed.deliveryId, position: claimed.position, seq: claimed.seq });
    // No ACK. Nothing is offered again while the lease holds.
    assert.deepEqual(await dispatcher.claim(), []);
    w.clock.value += LIMITS.leaseMs;
    const again = await w.dispatcher(1).claim();
    assert.deepEqual(again.map(c => [c.deliveryId, c.attempt]), first.map(c => [c.deliveryId, 2]));
    for (const claimed of again) {
      const { deliveryId, position, seq } = claimed;
      assert.deepEqual(await w.sink(1).receive({ deliveryId, position, seq }), { duplicate: true, started: false });
      await w.dispatcher(1).ack(claimed);
      assert.deepEqual(await w.dispatcher(1).ack(claimed), { state: "delivered" });
    }
    assert.equal(count(await driver.records("a"), "start:"), 1);
    assert.deepEqual(states(await driver.records("a")), ["delivered", "delivered", "delivered"]);
  }],
  ["a lost commit reply at claim, receipt or ACK loses and duplicates nothing", async driver => {
    for (const nth of [1, 2, 3]) {
      await driver.reset();
      const w = await world(driver);
      await w.report();
      // Transactions of the dispatcher and sink on instance 1: claim, then receive and ack per event.
      let calls = 0;
      const lossy = wrapped(driver, 1, async (work, transaction) => {
        const result = await transaction(work);
        if (++calls === (nth === 1 ? 1 : nth === 2 ? 6 : 7)) throw new Error("Synthetic lost reply");
        return result;
      });
      const broken = { openStore: lossy.openStore(1), ...scope("a"), now: () => w.clock.value, enabled: true,
        recipient: "dot", grantRef: "grant-syn-dot", limits: LIMITS };
      const pass = createRoomOutboxDispatcher(broken).runOnce(deliverTo(createSyntheticRecipientSink(broken)));
      if (nth === 1) await assert.rejects(pass, /lost reply/);
      else await pass;
      w.clock.value += LIMITS.leaseMs;
      await run(w);
      await run(w);
      const records = await driver.records("a");
      assert.equal(count(records, "start:"), 1, "call " + nth);
      assert.equal(count(records, "receipt:"), 3);
      assert.deepEqual(states(records), ["delivered", "delivered", "delivered"]);
    }
  }],
  ["only the current lease can settle a delivery", async driver => {
    const w = await world(driver);
    await w.report();
    const dispatcher = w.dispatcher();
    const [old] = await dispatcher.claim();
    const { deliveryId, position, seq } = old;
    await assert.rejects(dispatcher.ack(old), { code: "E_NO_RECEIPT" });
    await w.sink().receive({ deliveryId, position, seq });
    for (const forged of [{ ...old, token: "00000000-0000-0000-0000-000000000000" }, { ...old, attempt: 2 },
      { ...old, seq: old.seq + 1 }, { ...old, deliveryId: old.deliveryId + "x" },
      { ...old, extra: true }, { ...old, [Symbol("extra")]: true }, { ...old, position: 2 }, { ...old, position: 99 }, { ...old, position: 0 }, {}, undefined]) {
      await assert.rejects(dispatcher.ack(forged), STALE);
      await assert.rejects(dispatcher.release(forged), STALE);
    }
    // Expired, though nobody else has claimed it yet.
    w.clock.value += LIMITS.leaseMs;
    await assert.rejects(dispatcher.ack(old), STALE);
    const [fresh] = await w.dispatcher(1).claim();
    assert.equal(fresh.attempt, 2);
    assert.notEqual(fresh.token, old.token);
    await assert.rejects(dispatcher.ack(old), STALE);
    await assert.rejects(dispatcher.release(old), STALE);
    assert.deepEqual(await w.dispatcher(1).ack(fresh), { state: "delivered" });
    assert.deepEqual(await dispatcher.ack(fresh), { state: "delivered" });
    await assert.rejects(dispatcher.ack({ ...fresh, seq: fresh.seq + 1 }), STALE);
    await assert.rejects(dispatcher.ack(old), STALE);
    await assert.rejects(w.dispatcher(1).release(fresh), STALE);
  }],
  ["competing workers never hold the same lease and end with one of each", async driver => {
    const w = await world(driver);
    for (const taskId of ["t1", "t2", "t3"]) await w.report(taskId);
    const claims = (await Promise.all([0, 1, 0, 1, 0, 1].map(via => w.dispatcher(via).claim()))).flat();
    assert.equal(claims.length, 9);
    assert.equal(new Set(claims.map(c => c.deliveryId)).size, 9);
    const results = await Promise.all([...claims, ...claims].map(({ deliveryId, position, seq }, i) =>
      w.sink(i % 2).receive({ deliveryId, position, seq })));
    assert.equal(results.filter(r => r.started).length, 3);
    assert.equal(results.filter(r => !r.duplicate).length, 9);
    await Promise.all(claims.map((claimed, i) => w.dispatcher(i % 2).ack(claimed)));
    const records = await driver.records("a");
    assert.deepEqual([count(records, "start:"), count(records, "receipt:")], [3, 9]);
    assert.deepEqual(await run(w), []);
  }],
  ["batches are bounded and every position is reached", async driver => {
    const w = await world(driver);
    for (const taskId of ["t1", "t2"]) await w.report(taskId);
    const dispatcher = w.dispatcher(0, { batchSize: 2 }), seen = [];
    for (let pass = 0; pass < 3; pass++) {
      const outcomes = await dispatcher.runOnce(deliverTo(w.sink()));
      assert.equal(outcomes.length, 2);
      seen.push(...outcomes.map(outcome => outcome.seq));
      // The next pass moves the cursor past what is now settled, then claims the next window.
      await dispatcher.claim().then(async claims => {
        for (const { deliveryId, position, seq } of claims) {
          await w.sink().receive({ deliveryId, position, seq });
          seen.push(seq);
        }
        for (const claimed of claims) await dispatcher.ack(claimed);
        assert.ok(claims.length <= 2);
      });
    }
    assert.deepEqual(seen.sort((a, b) => a - b), [2, 3, 4, 6, 7, 8]);
    await dispatcher.claim();
    assert.equal((await driver.records("a"))["dispatch-cursor:dot"].position, 6);
  }],
  ["retries and delivery age are bounded, and the inbox keeps what was given up", async driver => {
    const w = await world(driver);
    await w.report();
    const dispatcher = w.dispatcher(), broken = () => { throw new Error("Synthetic recipient down"); };
    for (const state of ["retry", "retry", "dead"]) {
      assert.deepEqual((await dispatcher.runOnce(broken)).map(o => o.state), [state, state, state]);
    }
    assert.deepEqual(await dispatcher.runOnce(broken), []);
    assert.equal((await driver.records("a"))["dispatch-cursor:dot"].position, 3);
    assert.equal((await w.service.readInbox(w.who.dot, { cursor: null, limit: 10 })).items.length, 3);
    // A worker that dies never releases; its lease expiring uses up an attempt too.
    await driver.reset();
    const crashed = await world(driver);
    await crashed.report();
    for (let attempt = 1; attempt <= LIMITS.maxAttempts; attempt++) {
      assert.equal((await crashed.dispatcher().claim()).length, 3);
      crashed.clock.value += LIMITS.leaseMs;
    }
    assert.deepEqual(await crashed.dispatcher().claim(), []);
    assert.deepEqual(states(await driver.records("a")), ["dead", "dead", "dead"]);
    // Too old: never offered, and a late message is refused.
    await driver.reset();
    const late = await world(driver);
    await late.report();
    const [held] = await late.dispatcher().claim();
    late.clock.value += LIMITS.deliveryTtlMs;
    const { deliveryId, position, seq } = held;
    await assert.rejects(late.sink().receive({ deliveryId, position, seq }), { code: "E_DELIVERY_EXPIRED" });
    assert.deepEqual(await late.dispatcher().claim(), []);
    const records = await driver.records("a");
    assert.deepEqual(states(records), ["dead", "dead", "dead"]);
    assert.equal(records["dispatch:2:dot"].reason, "expired");
    assert.equal(count(records, "receipt:"), 0);
  }],
  ["a receipt that exists is never recorded as given up", async driver => {
    const w = await world(driver);
    await w.report();
    for (const { deliveryId, position, seq } of await w.dispatcher().claim()) await w.sink().receive({ deliveryId, position, seq });
    w.clock.value += LIMITS.deliveryTtlMs;
    assert.deepEqual(await w.dispatcher().claim(), []);
    assert.deepEqual(states(await driver.records("a")), ["delivered", "delivered", "delivered"]);
  }],
  ["revocation and expiry are rechecked at dispatch and at receipt", async driver => {
    const w = await world(driver);
    await w.report();
    const [held] = await w.dispatcher().claim();
    const { deliveryId, position, seq } = held;
    await w.service.revokeGrant({ grantRef: "grant-syn-dot" });
    const before = await driver.records("a");
    await assert.rejects(w.sink().receive({ deliveryId, position, seq }), FORBIDDEN);
    w.clock.value += LIMITS.leaseMs;
    await assert.rejects(w.dispatcher().claim(), FORBIDDEN);
    await assert.rejects(run(w), FORBIDDEN);
    assert.deepEqual(await driver.records("a"), before);
    // Revoked after the receipt: the replay is refused as well.
    await driver.reset();
    const other = await world(driver);
    await other.report();
    const [first] = await other.dispatcher().claim();
    const message = { deliveryId: first.deliveryId, position: first.position, seq: first.seq };
    await other.sink().receive(message);
    await other.service.revokeGrant({ grantRef: "grant-syn-dot" });
    await assert.rejects(other.sink().receive(message), FORBIDDEN);
    await driver.reset();
    const expired = await world(driver);
    await expired.report();
    expired.clock.value = NOW + HOUR;
    await assert.rejects(expired.dispatcher().claim(), FORBIDDEN);
    await assert.rejects(expired.sink().receive(message), FORBIDDEN);
    // A grant for another seat does not authorise this recipient.
    await driver.reset();
    await world(driver);
    const wrong = createSyntheticRecipientSink({ openStore: driver.openStore(0), ...scope("a"), now: () => NOW, enabled: true,
      recipient: "dot", grantRef: "grant-syn-claude", limits: LIMITS });
    await assert.rejects(wrong.receive(message), FORBIDDEN);
  }],
  ["another recipient or room cannot take a delivery", async driver => {
    const clock = { value: NOW };
    const a = await world(driver, "a", clock), b = await world(driver, "b", clock);
    await a.report();
    const [held] = await a.dispatcher().claim();
    const message = { deliveryId: held.deliveryId, position: held.position, seq: held.seq };
    const before = await driver.records("a");
    const mismatch = { code: "E_DELIVERY_MISMATCH" };
    await assert.rejects(a.sink(0, { recipient: "claude" }).receive(message), mismatch);
    await assert.rejects(b.sink().receive(message), mismatch);
    for (const bad of [{ ...message, seq: 3 }, { ...message, position: 2 }, { ...message, position: 99 },
      { ...message, deliveryId: message.deliveryId.replace("room-syn-a", "room-syn-b") }, { ...message, roomId: "room-syn-a" },
      { ...message, recipient: "dot" }, {}, undefined]) await assert.rejects(a.sink().receive(bad), mismatch);
    assert.deepEqual(await driver.records("a"), before);
    assert.deepEqual(await b.dispatcher().claim(), []);
    // Claude has one delivery of its own, the assignment, and it starts no acceptance.
    const claude = a.dispatcher(0, { recipient: "claude" });
    assert.deepEqual((await claude.runOnce(deliverTo(a.sink(0, { recipient: "claude" })))).map(o => o.seq), [1]);
    assert.equal(count(await driver.records("a"), "start:"), 0);
    assert.equal(count(await driver.records("b"), "receipt:"), 0);
  }],
  ["a report that was already verified is received without a new start", async driver => {
    const w = await world(driver);
    await w.report();
    await w.verify();
    assert.equal((await run(w)).length, 3);
    const records = await driver.records("a");
    assert.deepEqual([count(records, "receipt:"), count(records, "start:")], [3, 0]);
  }],
  ["only a report event can start acceptance, whatever the task record points at", async driver => {
    const w = await world(driver);
    await w.report();
    const task = (await driver.records("a"))["task:t"];
    // A well-formed but wrong task record names the "started" event as its report.
    await driver.seed("a", "task:t", { ...task, value: { ...task.value, reportEventId: "e2" } });
    assert.deepEqual((await run(w)).map(o => o.state), ["delivered", "delivered", "delivered"]);
    assert.equal(count(await driver.records("a"), "start:"), 0);
  }],
  ["a failed write during claim, receipt, ACK or release changes nothing", async driver => {
    for (const [operation, prefixes] of [["claim", ["dispatch:", "dispatch-cursor:"]], ["receive", ["receipt:", "start:"]],
      ["ack", ["dispatch:"]], ["release", ["dispatch:"]]]) {
      for (const prefix of prefixes) {
        await driver.reset();
        const w = await world(driver);
        await w.report();
        let claimed;
        if (operation === "claim" && prefix === "dispatch-cursor:") {
          await run(w);
          await w.report("u");
        } else if (operation !== "claim") {
          claimed = (await w.dispatcher().claim()).at(-1);
          if (operation === "ack") {
            await w.sink().receive({ deliveryId: claimed.deliveryId, position: claimed.position, seq: claimed.seq });
          }
        }
        const failing = wrapped(driver, 1, (work, transaction) => transaction(tx => work({
          get: record => tx.get(record),
          async put(record, value) {
            await tx.put(record, value);
            if (record.startsWith(prefix)) throw new Error("Synthetic fault");
          },
        })));
        const options = { openStore: failing.openStore(1), ...scope("a"), now: () => w.clock.value, enabled: true,
          recipient: "dot", grantRef: "grant-syn-dot", limits: LIMITS };
        const dispatcher = createRoomOutboxDispatcher(options);
        const before = await driver.records("a");
        const call = operation === "claim" ? dispatcher.claim()
          : operation === "receive" ? createSyntheticRecipientSink(options).receive(
            { deliveryId: claimed.deliveryId, position: claimed.position, seq: claimed.seq })
            : dispatcher[operation](claimed);
        await assert.rejects(call, /Synthetic fault/, operation + " " + prefix);
        assert.deepEqual(await driver.records("a"), before, operation + " " + prefix);
      }
    }
  }],
  ["damaged or foreign records stop the pass and write nothing", async driver => {
    const w = await world(driver);
    await w.report();
    const held = await w.dispatcher().claim();
    const report = held.at(-1);
    const message = { deliveryId: report.deliveryId, position: report.position, seq: report.seq };
    await w.sink().receive(message);
    const good = await driver.records("a");
    w.clock.value += LIMITS.leaseMs;
    const damage = [
      ["inbox:dot", { last: "3", delivered: 0, highWater: 0 }], ["inbox:dot", null],
      ["inbox:dot:3", { ...good["inbox:dot:3"], seq: 3 }], ["inbox:dot:3", { ...good["inbox:dot:3"], eventRef: { taskId: "t:x", attempt: 1, eventId: "e3" } }],
      ["seq", 1], ["event:4", { ...good["event:4"], seq: 5 }], ["event:4", { ...good["event:4"], committedAt: "soon" }],
      ["event:4", { ...good["event:4"], taskId: "u" }], ["event:4", { ...good["event:4"], attempt: 2 }],
      ["event:4", { ...good["event:4"], eventId: "e9" }],
      ["event:4", null], ["idem:t:1:e3", { ...good["idem:t:1:e3"], result: { event: { seq: 2, type: "task.reported" } } }],
      ["outbox:4:dot", { ...good["outbox:4:dot"], recipient: "claude" }], ["outbox:4:dot", { damaged: true }],
      ["dispatch:4:dot", { ...good["dispatch:4:dot"], roomId: "room-syn-b" }],
      ["dispatch:4:dot", { ...good["dispatch:4:dot"], state: "done" }],
      ["dispatch:4:dot", { ...good["dispatch:4:dot"], deliveryId: "syn-delivery:x" }],
      ["dispatch-cursor:dot", { position: 3 }], ["dispatch-cursor:dot", null],
      ["dispatch-cursor:dot", { schema: "ai-office.dispatch-cursor.v1", synthetic: true,
        officeId: "office-syn-a", roomId: "room-syn-a", recipient: "dot", position: 3 }],
      ["receipt:4:dot", { ...good["receipt:4:dot"], recipient: "claude" }], ["receipt:4:dot", null],
    ];
    for (const [record, value] of damage) {
      await driver.seed("a", record, value);
      const before = await driver.records("a");
      // Receipts are only read when a delivery is received, settled or given up.
      const call = record.startsWith("receipt:") ? w.sink().receive(message) : w.dispatcher().claim();
      await assert.rejects(call, CORRUPT, record + " " + JSON.stringify(value));
      assert.deepEqual(await driver.records("a"), before, record);
      if (good[record] !== undefined) await driver.seed("a", record, good[record]);
      else await driver.seed("a", record, { schema: "ai-office.dispatch-cursor.v1", synthetic: true,
        officeId: "office-syn-a", roomId: "room-syn-a", recipient: "dot", position: 0 });
    }
    assert.equal((await run(w)).length, 3);
    // A start marker without its receipt is damage, not a reason to start again.
    await driver.reset();
    const other = await world(driver);
    await other.report();
    await driver.seed("a", "start:t:1:e3", { damaged: true });
    const [, , third] = await other.dispatcher().claim();
    const before = await driver.records("a");
    await assert.rejects(other.sink().receive({ deliveryId: third.deliveryId, position: 3, seq: 4 }), CORRUPT);
    assert.deepEqual(await driver.records("a"), before);
    other.clock.value += LIMITS.leaseMs;
    assert.deepEqual((await run(other)).map(o => o.state), ["delivered", "delivered", "corrupt"]);
    assert.deepEqual((await driver.records("a"))["start:t:1:e3"], { damaged: true });
  }],
  ["a cursor cannot advance past a position with no dispatch entry", async driver => {
    const w = await world(driver);
    await w.report();
    await driver.seed("a", "dispatch-cursor:dot", { schema: "ai-office.dispatch-cursor.v1", synthetic: true,
      officeId: "office-syn-a", roomId: "room-syn-a", recipient: "dot", position: 2 });
    const before = await driver.records("a");
    await assert.rejects(w.dispatcher(1).claim(), CORRUPT);
    assert.deepEqual(await driver.records("a"), before);
  }],
  ["report receipt replay validates the durable start marker", async driver => {
    const w = await world(driver);
    await w.report();
    const { deliveryId, position, seq } = (await w.dispatcher().claim()).at(-1);
    const message = { deliveryId, position, seq };
    const key = "start:t:1:e3";
    await driver.seed("a", "receipt:4:dot", { schema: "ai-office.receipt.v1", synthetic: true,
      officeId: "office-syn-a", roomId: "room-syn-a", recipient: "dot", seq, deliveryId,
      receivedAt: new Date(NOW).toISOString() });
    const before = await driver.records("a");
    await assert.rejects(w.sink(1).receive(message), CORRUPT);
    assert.deepEqual(await driver.records("a"), before);

    // Once decided, the receipt may legitimately have no marker.
    await w.verify();
    assert.deepEqual(await w.sink(1).receive(message), { duplicate: true, started: false });
    const marker = { schema: "ai-office.acceptance-start.v1", synthetic: true,
      officeId: "office-syn-a", roomId: "room-syn-a", recipient: "dot", taskId: "t", attempt: 1,
      reportEventId: "e3", seq, deliveryId, startedAt: before["receipt:4:dot"].receivedAt };
    for (const damaged of [null, ...[{ taskId: "u" }, { attempt: 2 }, { reportEventId: "e2" }, { seq: 3 },
      { deliveryId: "wrong" }, { officeId: "office-syn-b" }, { roomId: "room-syn-b" }, { recipient: "claude" },
      { startedAt: "soon" }, { startedAt: new Date(NOW + 1).toISOString() }].map(change => ({ ...marker, ...change }))]) {
      await driver.seed("a", key, damaged);
      const stored = await driver.records("a");
      await assert.rejects(w.sink(1).receive(message), CORRUPT);
      assert.deepEqual(await driver.records("a"), stored);
    }
    await driver.seed("a", key, marker);
    assert.deepEqual(await w.sink(1).receive(message), { duplicate: true, started: false });
  }],
  ["a restart keeps leases, receipts and the single start", async driver => {
    const w = await world(driver);
    await w.report();
    const claims = await w.dispatcher().claim();
    const { deliveryId, position, seq } = claims[2];
    await w.sink().receive({ deliveryId, position, seq });
    const before = await driver.records("a");
    await driver.restart();
    assert.deepEqual(await driver.records("a"), before);
    // The lease survived, so a new worker waits for it to expire.
    assert.deepEqual(await w.dispatcher(1).claim(), []);
    w.clock.value += LIMITS.leaseMs;
    assert.deepEqual((await run(w, 1)).map(o => o.state), ["delivered", "delivered", "delivered"]);
    const records = await driver.records("a");
    assert.deepEqual([count(records, "receipt:"), count(records, "start:")], [3, 1]);
  }],
  ["off unless enabled, and the server must choose every setting", async driver => {
    const openStore = () => ({ transaction() { throw new Error("Disabled outbox touched storage"); } });
    const options = { openStore, ...scope("a"), now: () => NOW, recipient: "dot", grantRef: "grant-syn-dot", limits: LIMITS };
    for (const enabled of [undefined, false, "true", 1]) {
      const dispatcher = createRoomOutboxDispatcher({ ...options, enabled }), sink = createSyntheticRecipientSink({ ...options, enabled });
      for (const call of [dispatcher.claim(), dispatcher.ack({}), dispatcher.release({}), dispatcher.runOnce(() => {}), sink.receive({})]) {
        await assert.rejects(call, { code: "E_FEATURE_DISABLED" });
      }
    }
    for (const change of [{ recipient: "mallory" }, { grantRef: "grant-real" }, { now: 1 }, { limits: undefined },
      { limits: { ...LIMITS, batchSize: 51 } }, { limits: { ...LIMITS, maxAttempts: 0 } }, { limits: { ...LIMITS, extra: 1 } },
      { limits: { ...LIMITS, leaseMs: Infinity } }]) {
      assert.throws(() => createRoomOutboxDispatcher({ ...options, ...change }), TypeError);
    }
    const dispatcher = createRoomOutboxDispatcher({ ...options, enabled: true });
    assert.equal(dispatcher.claim.length, 0);
    assert.deepEqual(await driver.records("a"), {});
  }],
];
