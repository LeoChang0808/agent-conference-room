// Shared post-commit kick and hint scenarios. Every backend runs them with the
// outbox driver. Clock, timers and randomness are fake; only the store is real.
//
// The receiver is simulated: an idle "Dot" with no poll timer of its own. A hint
// only tells it that the room has news; the hint's acknowledgement writes nothing.
// Dot records work by pulling its own inbox (poll recovery and the execution
// gate) under its own grant. Nothing here wakes a real agent or host.
import assert from "node:assert/strict";
import { createDotExecutionGate, createDotReportRecovery } from "../../src/office-room-recovery.mjs";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createRoomBackgroundWorker, withPostCommitKick } from "../../src/office-room-worker.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;
const OFFICE = "office-syn-a";
const TASK_LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
// Fixture values, not approved limits.
export const LIMITS = { maxRooms: 10, batchSize: 10, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000,
  deliveryTimeoutMs: 1000, minDelayMs: 100, idleIntervalMs: 30000, baseBackoffMs: 1000, maxBackoffMs: 8000 };
const ref = room => ({ officeId: OFFICE, roomId: "room-syn-" + room });
const entry = room => ({ ...ref(room), grantRef: "grant-syn-dot" });
const turn = () => new Promise(resolve => setImmediate(resolve));
async function until(condition, message = "Condition was not reached") {
  for (let i = 0; i < 2000 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(condition(), message);
}

/** A clock whose timers only fire when a test advances it. */
function fakeClock() {
  const timers = new Set();
  const clock = {
    value: NOW,
    now: () => clock.value,
    sleep(ms, signal) {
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
    pending: () => [...timers].map(timer => timer.at - clock.value).sort((a, b) => a - b),
  };
  return clock;
}

const count = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).length;
const marks = records => [count(records, "receipt:"), count(records, "start:"), count(records, "ready:")];
const summary = result => result.rooms.map(room => `${room.roomId.slice(-1)}:${room.status}${room.code ? ":" + room.code : ""}`);

/**
 * The simulated receiving host for Dot. `hint()` answers at once (the "2xx") and,
 * when it is online and taking turns, starts at most one turn at a time; hints
 * that arrive during a turn fold into one more turn. It has no timer: `poll()` is
 * the fallback a test calls explicitly.
 */
function simulatedDot(driver, clock, room, { via = 0 } = {}) {
  const base = { openStore: driver.openStore(via), environment: "test", officeId: OFFICE, roomId: "room-syn-" + room,
    grantRef: "grant-syn-dot", now: clock.now, enabled: true, limits: { batchSize: LIMITS.batchSize } };
  const recovery = createDotReportRecovery(base), gate = createDotExecutionGate(base);
  const host = { online: true, turns: true, trace: [], busy: null, again: false, polls: 0 };
  async function pull(cause) {
    const started = [], ready = [];
    for (let more = true; more;) {
      const r = await recovery.reconcile();
      started.push(...r.seqs);
      more = r.more;
    }
    for (let more = true; more;) {
      const r = await gate.prepare();
      ready.push(...r.seqs);
      more = r.more;
    }
    host.trace.push(["turn", cause, started, ready]);
  }
  function begin(cause) {
    if (host.busy) {
      host.again = true;
      return host.busy;
    }
    host.busy = (async () => {
      try {
        do {
          host.again = false;
          await pull(cause);
        } while (host.again);
      } catch (error) {
        host.trace.push(["turn-failed", cause, error.code ?? error.message]);
      } finally {
        host.busy = null;
      }
    })();
    return host.busy;
  }
  host.hint = message => {
    // The hint names a delivery and a sequence, nothing else.
    assert.deepEqual(Object.keys(message).sort(), ["deliveryId", "seq"]);
    assert.equal(message.deliveryId, `syn-delivery:${OFFICE}:room-syn-${room}:dot:${message.seq}`);
    if (!host.online) throw new Error("Synthetic receiver offline");
    host.trace.push(["hint", message.seq]);
    if (host.turns) begin("hint");
    return { hintReceived: true };
  };
  host.poll = async () => {
    host.polls++;
    await begin("poll");
  };
  host.idle = () => host.busy === null;
  host.hints = () => host.trace.filter(item => item[0] === "hint").length;
  host.started = () => host.trace.filter(item => item[0] === "turn").flatMap(item => item[2]);
  return host;
}

async function world(driver, names = ["a"]) {
  const clock = fakeClock(), rooms = {};
  for (const name of names) {
    const open = () => createRoomTaskService({ openStore: driver.openStore(0), environment: "test", officeId: OFFICE,
      roomId: "room-syn-" + name, now: clock.now, limits: TASK_LIMITS, enabled: true });
    let service = open();
    const who = {};
    for (const seat of ["dot", "claude"]) {
      who[seat] = await service.putGrant({ grantRef: "grant-syn-" + seat, kind: "agent", seat, expiresAt: NOW + HOUR });
    }
    const write = (target, by, taskId, type, expectedVersion, payload = {}) => target.write(who[by], {
      schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId: "e" + expectedVersion, expectedVersion,
      type, payload });
    /** Everything up to the report, written without a kick. */
    const prepare = async (taskId = "t") => {
      await write(service, "dot", taskId, "task.created", 0,
        { title: "A", assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
      await write(service, "claude", taskId, "task.acknowledged", 1);
      await write(service, "claude", taskId, "task.started", 2);
    };
    /** The report alone, through `target` (the plain service or a kicking wrapper). */
    const report = (target, taskId = "t") => write(target, "claude", taskId, "task.reported", 3,
      { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] });
    rooms[name] = {
      get service() { return service; },
      // After a restart the server builds its service again over the new pools.
      rebuild() { service = open(); },
      prepare, report,
    };
  }
  const worker = ({ via = 0, only = names, limits, ...options } = {}) => createRoomBackgroundWorker({
    openStore: driver.openStore(via), registry: only.map(entry), now: clock.now, sleep: clock.sleep,
    random: () => 0.5, limits: { ...LIMITS, ...limits }, enabled: true, ...options });
  return { clock, rooms, worker };
}

/** Advances the fake clock only over the loop's minimum gap, never an interval. */
async function drive(clock, condition) {
  for (let i = 0; i < 2000 && !condition(); i++) {
    await new Promise(resolve => setTimeout(resolve, 1));
    const [next] = clock.pending();
    if (!condition() && next !== undefined && next <= LIMITS.minDelayMs) clock.advance(next);
  }
  assert.ok(condition(), "Not reached without waiting an interval; pending " + JSON.stringify(clock.pending()));
}

function counting(driver) {
  let transactions = 0;
  return {
    get transactions() { return transactions; },
    openStore: via => options => {
      const port = driver.openStore(via)(options);
      return { transaction: work => { transactions++; return port.transaction(work); } };
    },
  };
}

export const CASES = [
  ["off unless enabled, and kicks exist only in hint mode", async driver => {
    const clock = fakeClock(), counted = counting(driver);
    const options = { openStore: counted.openStore(0), registry: [entry("a")], now: clock.now, sleep: clock.sleep,
      random: () => 0, limits: LIMITS, hints: () => assert.fail("Hinted while off") };
    for (const enabled of [undefined, false, "true", 1]) {
      const worker = createRoomBackgroundWorker({ ...options, enabled });
      assert.equal(worker.kick(ref("a")), "disabled");
      assert.deepEqual(await worker.tick(), { skipped: "disabled", rooms: [] });
      assert.deepEqual(await worker.run(), { ticks: 0, reason: "disabled" });
    }
    const legacy = createRoomBackgroundWorker({ ...options, hints: undefined, enabled: true });
    assert.equal(legacy.kick(ref("a")), "not-hint-mode");
    assert.equal(counted.transactions, 0);
    assert.deepEqual(clock.pending(), []);
    for (const hints of [1, "hint", {}]) {
      assert.throws(() => createRoomBackgroundWorker({ ...options, hints, enabled: true }), TypeError);
    }
    for (const [target, kick] of [[undefined, () => {}], [{}, () => {}], [{ write: () => {} }, undefined]]) {
      assert.throws(() => withPostCommitKick(target, kick), TypeError);
    }
    assert.deepEqual(await driver.records("a"), {});
  }],
  ["a committed report wakes a sleeping loop, and an idle Dot takes one turn without polling", async driver => {
    const w = await world(driver);
    const dot = simulatedDot(driver, w.clock, "a");
    const worker = w.worker({ hints: dot.hint });
    const kicks = [], ticks = [];
    const kicking = withPostCommitKick(w.rooms.a.service, () => kicks.push(worker.kick(ref("a"))));
    const loop = worker.run({ onTick: result => ticks.push([w.clock.value, summary(result), result.rooms[0]?.hinted]) });
    await until(() => ticks.length === 1 && w.clock.pending().length === 1);
    assert.deepEqual(ticks[0], [NOW, ["a:ok"], 0]);
    // Only the loop's interval is pending: the simulated Dot has no timer.
    assert.deepEqual(w.clock.pending(), [LIMITS.idleIntervalMs]);
    // Writes without a kick leave the loop asleep.
    await w.rooms.a.prepare();
    await turn();
    assert.equal(ticks.length, 1);
    w.clock.advance(500);
    const result = await w.rooms.a.report(kicking);
    assert.equal(result.event.type, "task.reported");
    assert.deepEqual(kicks, ["kicked"]);
    await until(() => ticks.length === 2 && dot.idle() && dot.started().length === 1 && w.clock.pending().length === 1);
    assert.deepEqual(ticks[1], [NOW + 500, ["a:ok"], 1]);
    const records = await driver.records("a");
    assert.deepEqual(marks(records), [1, 1, 1]);
    const [, , started, ready] = dot.trace.find(item => item[0] === "turn");
    // The hint named the committed report; the start came from Dot's own turn.
    assert.deepEqual(started, [result.event.seq]);
    assert.deepEqual(dot.trace.map(item => item.slice(0, 2)), [["hint", result.event.seq], ["turn", "hint"]]);
    assert.deepEqual(ready, started);
    assert.equal(dot.polls, 0);
    // Nothing else is due until the interval.
    assert.deepEqual(w.clock.pending(), [LIMITS.idleIntervalMs]);
    await worker.stop();
    assert.deepEqual(await loop, { ticks: 2, reason: "stopped" });
    assert.equal(worker.kick(ref("a")), "stopped");
  }],
  ["kicks coalesce, and never bring two ticks closer than minDelayMs", async driver => {
    const w = await world(driver);
    const held = [];
    const worker = w.worker({ hints: () => new Promise(resolve => held.push(resolve)) });
    const ticks = [];
    const loop = worker.run({ onTick: result => ticks.push([w.clock.value, summary(result)]) });
    await until(() => ticks.length === 1 && w.clock.pending().length === 1);
    await w.rooms.a.prepare();
    await w.rooms.a.report(w.rooms.a.service);
    w.clock.advance(1000);
    assert.deepEqual([worker.kick(ref("a")), worker.kick(ref("a")), worker.kick(ref("a"))], ["kicked", "coalesced", "coalesced"]);
    assert.deepEqual([worker.kick(ref("b")), worker.kick({ ...ref("a"), extra: 1 }), worker.kick(undefined)],
      ["unknown-room", "unknown-room", "unknown-room"]);
    await until(() => held.length === 1);
    // Kicks during the tick fold into one follow-up, held back to the minimum gap.
    assert.deepEqual([worker.kick(ref("a")), worker.kick(ref("a"))], ["kicked", "coalesced"]);
    held.shift()();
    await until(() => ticks.length === 2 && w.clock.pending().length === 1);
    assert.deepEqual(w.clock.pending(), [LIMITS.minDelayMs]);
    w.clock.advance(LIMITS.minDelayMs - 1);
    await turn();
    assert.equal(ticks.length, 2);
    w.clock.advance(1);
    await until(() => held.length === 1);
    held.shift()();
    await until(() => ticks.length === 3 && w.clock.pending().length === 1);
    assert.deepEqual(w.clock.pending(), [LIMITS.idleIntervalMs]);
    const times = ticks.map(([at]) => at);
    assert.deepEqual(times, [NOW, NOW + 1000, NOW + 1000 + LIMITS.minDelayMs]);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= LIMITS.minDelayMs);
    await worker.stop();
    assert.deepEqual(await loop, { ticks: 3, reason: "stopped" });
    // The hint path wrote nothing at all.
    assert.deepEqual(marks(await driver.records("a")), [0, 0, 0]);
  }],
  ["a hint and its acknowledgement write nothing; only Dot's own pull starts the work", async driver => {
    const w = await world(driver);
    const dot = simulatedDot(driver, w.clock, "a");
    dot.turns = false;
    await w.rooms.a.prepare();
    await w.rooms.a.report(w.rooms.a.service);
    const before = await driver.records("a");
    const worker = w.worker({ hints: dot.hint });
    for (let i = 0; i < 3; i++) {
      const result = await worker.tick();
      assert.deepEqual([summary(result), result.rooms[0].hinted], [["a:ok"], 1]);
      assert.deepEqual(await driver.records("a"), before);
      w.clock.advance(LIMITS.idleIntervalMs);
    }
    assert.equal(dot.hints(), 3);
    assert.deepEqual(marks(before), [0, 0, 0]);
    // The fallback: Dot polls by itself.
    await dot.poll();
    assert.deepEqual(marks(await driver.records("a")), [1, 1, 1]);
    // Replayed hints and more polls find nothing new.
    dot.turns = true;
    for (let i = 0; i < 2; i++) {
      await worker.tick();
      w.clock.advance(LIMITS.idleIntervalMs);
      await until(() => dot.idle());
      await dot.poll();
    }
    assert.deepEqual(marks(await driver.records("a")), [1, 1, 1]);
    assert.equal(dot.started().length, 1);
    // Once Dot's recovery cursor has passed the inbox, there is nothing to hint.
    const hints = dot.hints();
    const quiet = await worker.tick();
    assert.deepEqual([summary(quiet), quiet.rooms[0].hinted], [["a:ok"], 0]);
    assert.equal(dot.hints(), hints);
  }],
  ["a lost kick, a failed hint or a hung receiver only adds delay", async driver => {
    const w = await world(driver, ["a", "b"]);
    const dots = { a: simulatedDot(driver, w.clock, "a"), b: simulatedDot(driver, w.clock, "b") };
    const worker = w.worker({ hints: (message, signal) => dots[message.deliveryId.includes("room-syn-a:") ? "a" : "b"].hint(message, signal) });
    assert.deepEqual(summary(await worker.tick()), ["a:ok", "b:ok"]);
    // A kick that throws never reaches the writer, and the report still commits.
    for (const room of ["a", "b"]) await w.rooms[room].prepare();
    const broken = withPostCommitKick(w.rooms.a.service, () => { throw new Error("Synthetic kick fault"); });
    await w.rooms.a.report(broken);
    assert.deepEqual((await worker.tick()).rooms, []);
    // Room b's receiver is disconnected when its turn comes.
    dots.b.online = false;
    await w.rooms.b.report(w.rooms.b.service);
    w.clock.advance(LIMITS.idleIntervalMs);
    const first = await worker.tick();
    assert.deepEqual(summary(first), ["a:ok", "b:failed:E_HINT_UNDELIVERED"]);
    await until(() => dots.a.idle() && dots.a.started().length === 1);
    assert.equal(first.nextDueAt - w.clock.value, LIMITS.baseBackoffMs * 0.75);
    // A kick does not cut a failure backoff short.
    assert.equal(worker.kick(ref("b")), "backoff");
    assert.deepEqual((await worker.tick()).rooms, []);
    // Reconnected: the next try hints and Dot pulls once.
    dots.b.online = true;
    w.clock.advance(LIMITS.baseBackoffMs);
    assert.deepEqual(summary(await worker.tick()), ["b:ok"]);
    await until(() => dots.b.idle() && dots.b.started().length === 1);
    for (const room of ["a", "b"]) assert.deepEqual(marks(await driver.records(room)), [1, 1, 1]);
    // A receiver that never answers times out, and its late answer changes nothing.
    await w.rooms.a.prepare("t2");
    await w.rooms.a.report(w.rooms.a.service, "t2");
    let late;
    const hung = w.worker({ only: ["a"], hints: message => { late = message; return new Promise(() => {}); } });
    const tick = hung.tick();
    await until(() => late);
    w.clock.advance(LIMITS.deliveryTimeoutMs);
    assert.deepEqual(summary(await tick), ["a:failed:E_HINT_UNDELIVERED"]);
    assert.deepEqual(marks(await driver.records("a")), [1, 1, 1]);
    dots.a.hint(late);
    await until(() => dots.a.idle() && dots.a.started().length === 2);
    assert.deepEqual(marks(await driver.records("a")), [2, 2, 2]);
  }],
  ["a commit whose outcome is unknown still kicks, and a failed write does not", async () => {
    const rung = [];
    for (const [code, kicks] of [["E_COMMIT_UNKNOWN", 1], ["E_NOT_COMMITTED", 0], ["E_FORBIDDEN", 0], [undefined, 0]]) {
      const target = { write: async () => { throw Object.assign(new Error(code ?? "plain"), code ? { code } : {}); },
        readTask: () => "kept" };
      let rings = 0;
      const wrapped = withPostCommitKick(target, () => { rings++; });
      await assert.rejects(wrapped.write({}, {}), error => error.code === code);
      assert.equal(rings, kicks, String(code));
      assert.equal(wrapped.readTask(), "kept");
      rung.push(rings);
    }
    const result = { committed: true };
    let order = [];
    const wrapped = withPostCommitKick({ write: async () => { order.push("write"); return result; } }, () => order.push("kick"));
    assert.equal(await wrapped.write(), result);
    assert.deepEqual(order, ["write", "kick"]);
    assert.ok(Object.isFrozen(wrapped));
    assert.deepEqual(rung, [1, 0, 0, 0]);
  }],
  ["restart, competing instances and replayed hints start each report once", async driver => {
    const w = await world(driver, ["a"]);
    await w.rooms.a.prepare();
    await w.rooms.a.report(w.rooms.a.service);
    // The first instance dies while its hint is in flight; the hint never arrives.
    let inFlight;
    const dying = w.worker({ hints: message => { inFlight = message; return new Promise(() => {}); } });
    const tick = dying.tick();
    await until(() => inFlight);
    await dying.abort();
    assert.deepEqual(summary(await tick), ["a:aborted"]);
    assert.equal(dying.kick(ref("a")), "stopped");
    assert.deepEqual(marks(await driver.records("a")), [0, 0, 0]);
    await driver.restart();
    w.rooms.a.rebuild();
    // Two fresh instances over different pools, one simulated Dot per pool.
    const dots = [simulatedDot(driver, w.clock, "a", { via: 0 }), simulatedDot(driver, w.clock, "a", { via: 1 })];
    const workers = dots.map((dot, via) => w.worker({ via, hints: dot.hint }));
    await Promise.all(workers.map(worker => worker.tick()));
    await until(() => dots.every(dot => dot.idle()) && dots.every(dot => dot.hints() === 1));
    // The lost hint arrives late, and both hosts poll as well.
    dots[0].hint(inFlight);
    await Promise.all(dots.map(dot => dot.poll()));
    await until(() => dots.every(dot => dot.idle()));
    assert.deepEqual(marks(await driver.records("a")), [1, 1, 1]);
    assert.equal(dots.flatMap(dot => dot.started()).length, 1);
    assert.ok(dots.every(dot => !dot.trace.some(item => item[0] === "turn-failed")));
    // A later kicked report after another restart is also started once.
    await driver.restart();
    w.rooms.a.rebuild();
    const dot = simulatedDot(driver, w.clock, "a", { via: 1 });
    const worker = w.worker({ via: 1, hints: dot.hint });
    const loop = worker.run();
    await until(() => w.clock.pending().length === 1);
    await w.rooms.a.prepare("t2");
    w.clock.advance(LIMITS.minDelayMs);
    await w.rooms.a.report(withPostCommitKick(w.rooms.a.service, () => worker.kick(ref("a"))), "t2");
    await drive(w.clock, () => dot.started().length === 1 && dot.idle());
    assert.deepEqual(marks(await driver.records("a")), [2, 2, 2]);
    await worker.stop();
    await loop;
  }],
  ["a revoked Dot grant or damaged recovery cursor gets no hint and no write", async driver => {
    const w = await world(driver, ["a", "b", "c"]);
    const hinted = [];
    for (const room of ["a", "b", "c"]) {
      await w.rooms[room].prepare();
      await w.rooms[room].report(w.rooms[room].service);
    }
    await w.rooms.a.service.revokeGrant({ grantRef: "grant-syn-dot" });
    await driver.seed("b", "recovery-cursor:dot", { damaged: true });
    // Well formed, but its anchor names another committed sequence.
    await driver.seed("c", "recovery-cursor:dot", { schema: "ai-office.recovery-cursor.v1", synthetic: true,
      officeId: OFFICE, roomId: "room-syn-c", recipient: "dot", position: 1, seq: 1 });
    const before = { a: await driver.records("a"), b: await driver.records("b"), c: await driver.records("c") };
    const worker = w.worker({ hints: message => { hinted.push(message); } });
    assert.deepEqual(summary(await worker.tick()),
      ["a:failed:E_FORBIDDEN", "b:failed:E_OUTBOX_CORRUPT", "c:failed:E_OUTBOX_CORRUPT"]);
    assert.deepEqual(hinted, []);
    assert.deepEqual([worker.kick(ref("a")), worker.kick(ref("b")), worker.kick(ref("c"))], ["backoff", "backoff", "backoff"]);
    for (const room of ["a", "b", "c"]) assert.deepEqual(await driver.records(room), before[room]);
    // Once the room is repaired, the next try hints.
    await driver.remove("b", "recovery-cursor:dot");
    w.clock.advance(LIMITS.maxBackoffMs);
    assert.deepEqual(summary(await worker.tick()), ["a:failed:E_FORBIDDEN", "b:ok", "c:failed:E_OUTBOX_CORRUPT"]);
    assert.deepEqual(hinted.map(hint => hint.deliveryId.split(":")[2]), ["room-syn-b"]);
  }],
  ["a kick wakes only its own room", async driver => {
    const w = await world(driver, ["a", "b"]);
    const dots = { a: simulatedDot(driver, w.clock, "a"), b: simulatedDot(driver, w.clock, "b") };
    const worker = w.worker({ hints: message => dots[message.deliveryId.includes("room-syn-a:") ? "a" : "b"].hint(message) });
    for (const room of ["a", "b"]) {
      await w.rooms[room].prepare();
      await w.rooms[room].report(w.rooms[room].service);
    }
    assert.deepEqual(summary(await worker.tick()), ["a:ok", "b:ok"]);
    await until(() => dots.a.idle() && dots.b.idle() && dots.a.started().length === 1 && dots.b.started().length === 1);
    await w.rooms.b.prepare("t2");
    w.clock.advance(LIMITS.minDelayMs);
    await w.rooms.b.report(withPostCommitKick(w.rooms.b.service, () => worker.kick(ref("b"))), "t2");
    const result = await worker.tick();
    assert.deepEqual(summary(result), ["b:ok"]);
    await until(() => dots.b.idle() && dots.b.started().length === 2);
    assert.deepEqual([dots.a.hints(), dots.b.hints()], [1, 2]);
    assert.deepEqual(marks(await driver.records("a")), [1, 1, 1]);
    assert.deepEqual(marks(await driver.records("b")), [2, 2, 2]);
  }],
];
