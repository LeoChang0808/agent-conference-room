// Shared background worker scenarios. Every backend runs them with the outbox
// driver. Clock, timers and randomness are fake; only the store is real.
import assert from "node:assert/strict";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createRoomBackgroundWorker } from "../../src/office-room-worker.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;
const TASK_LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
// Fixture values, not approved limits.
export const LIMITS = { maxRooms: 10, batchSize: 10, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000,
  deliveryTimeoutMs: 1000, minDelayMs: 100, idleIntervalMs: 30000, baseBackoffMs: 1000, maxBackoffMs: 8000 };
const entry = room => ({ officeId: "office-syn-a", roomId: "room-syn-" + room, grantRef: "grant-syn-dot" });
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(condition) {
  for (let i = 0; i < 2000 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(condition(), "Condition was not reached");
}

/** A clock whose timers only fire when a test advances it. */
function fakeClock() {
  const timers = new Set();
  const clock = {
    value: NOW, waits: [],
    now: () => clock.value,
    sleep(ms, signal) {
      clock.waits.push(ms);
      return new Promise(resolve => {
        if (signal.aborted) return resolve();
        const timer = { at: clock.value + ms, ms };
        const done = () => { timers.delete(timer); signal.removeEventListener("abort", done); resolve(); };
        timer.fire = done;
        signal.addEventListener("abort", done, { once: true });
        timers.add(timer);
      });
    },
    advance(ms) {
      clock.value += ms;
      for (const timer of [...timers]) if (timer.at <= clock.value) timer.fire();
    },
    pending: () => [...timers].map(timer => timer.ms),
  };
  return clock;
}

async function world(driver, names = ["a"]) {
  const clock = fakeClock(), rooms = {};
  for (const name of names) {
    const service = createRoomTaskService({ openStore: driver.openStore(0), environment: "test", officeId: "office-syn-a",
      roomId: "room-syn-" + name, now: clock.now, limits: TASK_LIMITS, enabled: true });
    const who = {};
    for (const [seatName, seat] of Object.entries({ dot: "dot", claude: "claude" })) {
      who[seatName] = await service.putGrant({ grantRef: "grant-syn-" + seatName, kind: "agent", seat, expiresAt: NOW + HOUR });
    }
    const write = (by, taskId, type, expectedVersion, payload = {}) => service.write(who[by], { schema: "ai-office.write.v1",
      synthetic: true, taskId, attempt: 1, eventId: "e" + expectedVersion, expectedVersion, type, payload });
    /** Dot's inbox gets three positions; only the report starts work. */
    const report = async (taskId = "t") => {
      await write("dot", taskId, "task.created", 0,
        { title: "A", assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
      await write("claude", taskId, "task.acknowledged", 1);
      await write("claude", taskId, "task.started", 2);
      await write("claude", taskId, "task.reported", 3,
        { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] });
    };
    rooms[name] = { service, report };
  }
  const worker = ({ via = 0, only = names, limits, ...options } = {}) => createRoomBackgroundWorker({
    openStore: driver.openStore(via), registry: only.map(entry), now: clock.now, sleep: clock.sleep,
    random: () => 0.5, limits: { ...LIMITS, ...limits }, enabled: true, ...options });
  return { clock, rooms, worker };
}

const count = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).length;
const marks = records => [count(records, "receipt:"), count(records, "start:"), count(records, "ready:")];
const summary = result => result.rooms.map(room => `${room.roomId.slice(-1)}:${room.status}${room.code ? ":" + room.code : ""}`);
function wrapped(driver, around) {
  return { ...driver, openStore: via => options => {
    const port = driver.openStore(via)(options);
    return { transaction: work => around(options, work, port.transaction.bind(port)) };
  } };
}

export const CASES = [
  ["off unless enabled: nothing is read, delivered or slept", async driver => {
    let transactions = 0;
    const counting = wrapped(driver, (_options, work, transaction) => { transactions++; return transaction(work); });
    const clock = fakeClock();
    for (const enabled of [undefined, false, "true", 1]) {
      const worker = createRoomBackgroundWorker({ openStore: counting.openStore(0), registry: [entry("a")], now: clock.now,
        sleep: clock.sleep, random: () => 0, limits: LIMITS, enabled, transport: () => assert.fail("Delivered while off") });
      assert.deepEqual(await worker.tick(), { skipped: "disabled", rooms: [] });
      assert.deepEqual(await worker.run(), { ticks: 0, reason: "disabled" });
    }
    assert.equal(transactions, 0);
    assert.deepEqual(clock.waits, []);
  }],
  ["one tick delivers, then has nothing left until the next interval", async driver => {
    const w = await world(driver);
    await w.rooms.a.report();
    const worker = w.worker();
    const first = await worker.tick();
    assert.deepEqual([summary(first), first.rooms[0].pushed, first.rooms[0].ready], [["a:ok"], 3, 1]);
    assert.equal(first.nextDueAt, NOW + LIMITS.idleIntervalMs);
    assert.deepEqual(marks(await driver.records("a")), [3, 1, 1]);
    assert.deepEqual(await worker.tick(), { rooms: [], nextDueAt: first.nextDueAt });
    w.clock.advance(LIMITS.idleIntervalMs);
    const later = await worker.tick();
    assert.deepEqual([summary(later), later.rooms[0].pushed, later.rooms[0].ready], [["a:ok"], 0, 0]);
  }],
  ["a lost or failed hint is recovered in the same pass and never duplicated", async driver => {
    for (const transport of [async () => {}, () => { throw new Error("Synthetic transport down"); }]) {
      await driver.reset();
      const w = await world(driver);
      await w.rooms.a.report();
      const result = await w.worker({ transport }).tick();
      assert.deepEqual([summary(result), result.rooms[0].started, result.rooms[0].ready], [["a:failed:E_UNDELIVERED"], 1, 1]);
      assert.deepEqual(marks(await driver.records("a")), [1, 1, 1]);
      w.clock.advance(LIMITS.leaseMs);
      await w.worker().tick();
      assert.deepEqual(marks(await driver.records("a")), [3, 1, 1]);
    }
  }],
  ["a worker that dies after leasing is replaced without a second start", async driver => {
    const w = await world(driver);
    await w.rooms.a.report();
    let held;
    const first = w.worker({ transport: (message, receive) => { held = { message, receive }; return new Promise(() => {}); } });
    const tick = first.tick();
    await until(() => held);
    await first.abort();
    assert.deepEqual(summary(await tick), ["a:aborted"]);
    // Nothing of the aborted worker can write afterwards.
    await assert.rejects(held.receive(held.message), { code: "E_DELIVERY_CLOSED" });
    assert.deepEqual(marks(await driver.records("a")), [0, 0, 0]);
    assert.deepEqual(await first.tick(), { skipped: "stopped", rooms: [] });
    await driver.restart();
    w.clock.advance(LIMITS.leaseMs);
    const second = await w.worker({ via: 1 }).tick();
    assert.deepEqual(summary(second), ["a:ok"]);
    assert.deepEqual(marks(await driver.records("a")), [3, 1, 1]);
  }],
  ["two instances over the same rooms start and prepare each report once", async driver => {
    const w = await world(driver, ["a", "b"]);
    for (const room of ["a", "b"]) for (const taskId of ["t1", "t2"]) await w.rooms[room].report(taskId);
    const workers = [w.worker({ via: 0 }), w.worker({ via: 1 })];
    for (let round = 0; round < 4; round++) {
      await Promise.all(workers.map(worker => worker.tick()));
      w.clock.advance(LIMITS.idleIntervalMs);
    }
    for (const room of ["a", "b"]) assert.deepEqual(marks(await driver.records(room)), [6, 2, 2]);
  }],
  ["rooms take turns, and a room with a backlog cannot starve the others", async driver => {
    const w = await world(driver, ["a", "b", "c", "d", "e"]);
    for (const taskId of ["t1", "t2", "t3", "t4"]) await w.rooms.a.report(taskId);
    const worker = w.worker({ limits: { maxRooms: 2, batchSize: 1 } });
    const order = [];
    for (let i = 0; i < 8; i++) {
      const result = await worker.tick();
      assert.ok(result.rooms.length <= 2);
      for (const room of result.rooms) {
        assert.ok(room.pushed <= 1 && room.started <= 1 && room.ready <= 1);
        order.push(room.roomId.slice(-1));
      }
      w.clock.advance(LIMITS.minDelayMs);
    }
    assert.deepEqual(order.slice(0, 5), ["a", "b", "c", "d", "e"]);
    // Only room a has more work; the others wait for their interval, then rejoin in turn.
    assert.deepEqual(order.slice(5), Array(order.length - 5).fill("a"));
    w.clock.advance(LIMITS.idleIntervalMs);
    const next = [];
    for (let i = 0; i < 3; i++) next.push(...summary(await worker.tick()).map(text => text[0]));
    assert.deepEqual(next, ["b", "c", "d", "e", "a"]);
  }],
  ["a damaged room fails alone and backs off within bounds until repaired", async driver => {
    const w = await world(driver, ["a", "b", "c"]);
    for (const room of ["a", "b", "c"]) await w.rooms[room].report();
    const cursor = { damaged: true };
    await driver.seed("b", "dispatch-cursor:dot", cursor);
    const before = await driver.records("b");
    for (const [random, delays] of [[() => 0, [500, 1000, 2000, 4000, 4000]], [() => 1, [1000, 2000, 4000, 8000, 8000]],
      [() => NaN, [1000, 2000, 4000, 8000, 8000]]]) {
      const worker = w.worker({ random, only: ["b"] });
      for (const delay of delays) {
        const result = await worker.tick();
        assert.deepEqual(summary(result), ["b:failed:E_OUTBOX_CORRUPT"]);
        assert.equal(result.nextDueAt - w.clock.value, delay);
        w.clock.advance(delay - 1);
        assert.deepEqual((await worker.tick()).rooms, []);
        w.clock.advance(1);
      }
    }
    assert.deepEqual(await driver.records("b"), before);
    const worker = w.worker();
    assert.deepEqual(summary(await worker.tick()), ["a:ok", "b:failed:E_OUTBOX_CORRUPT", "c:ok"]);
    for (const room of ["a", "c"]) assert.deepEqual(marks(await driver.records(room)), [3, 1, 1]);
    // Repaired: it succeeds and the backoff starts over.
    await driver.remove("b", "dispatch-cursor:dot");
    w.clock.advance(LIMITS.maxBackoffMs);
    assert.deepEqual(summary(await worker.tick()), ["b:ok"]);
    await driver.seed("b", "dispatch-cursor:dot", cursor);
    w.clock.advance(LIMITS.idleIntervalMs);
    const again = await worker.tick();
    assert.equal(again.rooms.find(room => room.roomId === "room-syn-b").status, "failed");
    assert.equal(again.nextDueAt - w.clock.value, 750);
  }],
  ["damage that only the receiving side reads is still reported for the room", async driver => {
    const w = await world(driver);
    await w.rooms.a.report();
    // Verified before delivery: recovery and the gate skip this report, the sink still reads its marker.
    await w.rooms.a.service.write(
      await w.rooms.a.service.putGrant({ grantRef: "grant-syn-operator", kind: "operator", seat: null, expiresAt: NOW + HOUR }),
      { schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId: "e4", expectedVersion: 4,
        type: "task.verified", payload: { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "e3",
          checks: [{ criterionId: "c", result: "pass", method: "Compare" }] } });
    await driver.seed("a", "start:t:1:e3", { damaged: true });
    assert.deepEqual(summary(await w.worker().tick()), ["a:failed:E_OUTBOX_CORRUPT"]);
    assert.deepEqual((await driver.records("a"))["start:t:1:e3"], { damaged: true });
    assert.equal(count(await driver.records("a"), "ready:"), 0);
  }],
  ["a revoked or expired recipient is neither dispatched nor prepared", async driver => {
    const w = await world(driver, ["a", "b"]);
    for (const room of ["a", "b"]) await w.rooms[room].report();
    await w.rooms.a.service.revokeGrant({ grantRef: "grant-syn-dot" });
    const before = await driver.records("a");
    const worker = w.worker();
    assert.deepEqual(summary(await worker.tick()), ["a:failed:E_FORBIDDEN", "b:ok"]);
    assert.deepEqual(await driver.records("a"), before);
    w.clock.advance(HOUR);
    const rest = await driver.records("b");
    assert.deepEqual(summary(await worker.tick()), ["a:failed:E_FORBIDDEN", "b:failed:E_FORBIDDEN"]);
    assert.deepEqual(await driver.records("b"), rest);
  }],
  ["the loop never spins, and stop wakes a sleeping worker", async driver => {
    const w = await world(driver, ["a", "b"]);
    // Every pass fails, and only one room fits in a tick.
    for (const room of ["a", "b"]) await driver.seed(room, "dispatch-cursor:dot", null);
    const worker = w.worker({ limits: { maxRooms: 1 }, random: () => 0 });
    const ticks = [];
    const loop = worker.run({ onTick: result => ticks.push(summary(result)[0]) });
    await assert.rejects(worker.run(), { code: "E_WORKER_BUSY" });
    for (let i = 1; i <= 4; i++) {
      await until(() => ticks.length === i && w.clock.pending().length === 1);
      const [wait] = w.clock.pending();
      assert.ok(wait >= LIMITS.minDelayMs, "slept " + wait);
      // No further tick happens until the timer fires.
      await turn();
      assert.equal(ticks.length, i);
      w.clock.advance(wait);
    }
    await until(() => ticks.length === 5 && w.clock.pending().length === 1);
    await worker.stop();
    assert.deepEqual(await loop, { ticks: 5, reason: "stopped" });
    assert.deepEqual(w.clock.pending(), []);
    assert.deepEqual(ticks.slice(0, 4).map(text => text[0]), ["a", "b", "a", "b"]);
    // A bounded run ends by itself, and an outside signal ends one that sleeps.
    assert.deepEqual(await w.worker().run({ maxTicks: 1 }), { ticks: 1, reason: "max-ticks" });
    const controller = new AbortController();
    const bounded = w.worker().run({ signal: controller.signal });
    await until(() => w.clock.pending().length === 1);
    controller.abort();
    assert.deepEqual(await bounded, { ticks: 1, reason: "stopped" });
    // A sleep that rejects when woken, as timers/promises does, still ends the run cleanly.
    const rejecting = w.worker({ sleep: (_ms, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
    }) });
    let ran = 0;
    const loopTwo = rejecting.run({ onTick: () => { ran++; } });
    await until(() => ran === 1);
    await turn();
    await rejecting.stop();
    assert.deepEqual(await loopTwo, { ticks: 1, reason: "stopped" });
    await assert.rejects(w.worker({ sleep: () => Promise.reject(new Error("Synthetic timer fault")) }).run(), /timer fault/);
  }],
  ["one instance never overlaps itself, and stop lets the current room finish", async driver => {
    const w = await world(driver, ["a", "b"]);
    for (const room of ["a", "b"]) await w.rooms[room].report();
    let release, waiting = false;
    const gate = new Promise(resolve => { release = resolve; });
    const worker = w.worker({ transport: async (message, receive) => {
      waiting = true;
      await gate;
      return receive(message);
    } });
    const tick = worker.tick();
    await until(() => waiting);
    assert.deepEqual(await worker.tick(), { skipped: "busy", rooms: [] });
    let stoppedYet = false;
    const stop = worker.stop().then(() => { stoppedYet = true; });
    await turn();
    assert.equal(stoppedYet, false);
    release();
    await stop;
    assert.deepEqual(summary(await tick), ["a:ok"]);
    assert.deepEqual(marks(await driver.records("a")), [3, 1, 1]);
    assert.deepEqual(marks(await driver.records("b")), [0, 0, 0]);
    assert.deepEqual(await worker.tick(), { skipped: "stopped", rooms: [] });
  }],
  ["a hung delivery times out without blocking other rooms or writing later", async driver => {
    const w = await world(driver, ["a", "b"]);
    for (const room of ["a", "b"]) await w.rooms[room].report();
    const late = [];
    const worker = w.worker({ limits: { batchSize: 3 }, transport: (message, receive) => {
      if (!message.deliveryId.includes("room-syn-a")) return receive(message);
      late.push(() => receive(message));
      return new Promise(() => {});
    } });
    const tick = worker.tick();
    for (let i = 1; i <= 3; i++) {
      await until(() => late.length === i);
      w.clock.advance(LIMITS.deliveryTimeoutMs);
    }
    const result = await tick;
    assert.deepEqual(summary(result), ["a:failed:E_UNDELIVERED", "b:ok"]);
    const records = await driver.records("a");
    assert.deepEqual(marks(records), [1, 1, 1]);
    for (const call of late) await assert.rejects(call(), { code: "E_DELIVERY_CLOSED" });
    assert.deepEqual(await driver.records("a"), records);
  }],
  ["a tick's own signal stops that tick only", async driver => {
    const w = await world(driver, ["a", "b"]);
    for (const room of ["a", "b"]) await w.rooms[room].report();
    const controller = new AbortController();
    const worker = w.worker({ transport: (message, receive) => { controller.abort(); return receive(message); } });
    assert.deepEqual(summary(await worker.tick({ signal: controller.signal })), ["a:aborted"]);
    assert.deepEqual(marks(await driver.records("a")), [0, 0, 0]);
    assert.deepEqual(await worker.tick({ signal: controller.signal }), { skipped: "stopped", rooms: [] });
    w.clock.advance(LIMITS.leaseMs);
    assert.deepEqual(summary(await worker.tick()), ["b:ok", "a:ok"]);
    assert.deepEqual(marks(await driver.records("a")), [3, 1, 1]);
  }],
  ["the server must choose the registry and every limit", async driver => {
    const clock = fakeClock();
    const options = { openStore: driver.openStore(0), registry: [entry("a")], now: clock.now, sleep: clock.sleep,
      random: () => 0, limits: LIMITS };
    createRoomBackgroundWorker(options);
    for (const change of [{ registry: [] }, { registry: [entry("a"), entry("a")] }, { registry: [{ ...entry("a"), extra: 1 }] },
      { registry: Array.from({ length: 101 }, (_, i) => entry("r" + i)) }, { registry: [{ ...entry("a"), roomId: "room-a" }] },
      { registry: [{ ...entry("a"), grantRef: "real" }] }, { sleep: undefined }, { random: 1 }, { transport: 1 },
      { limits: undefined }, { limits: { ...LIMITS, extra: 1 } }, { limits: { ...LIMITS, maxRooms: 101 } },
      { limits: { ...LIMITS, batchSize: 51 } }, { limits: { ...LIMITS, minDelayMs: 0 } },
      { limits: { ...LIMITS, deliveryTimeoutMs: LIMITS.leaseMs } }, { limits: { ...LIMITS, idleIntervalMs: 99 } },
      { limits: { ...LIMITS, baseBackoffMs: 99 } }, { limits: { ...LIMITS, maxBackoffMs: 999 } }]) {
      assert.throws(() => createRoomBackgroundWorker({ ...options, ...change }), TypeError, JSON.stringify(change));
    }
    assert.deepEqual(await driver.records("a"), {});
  }],
];
