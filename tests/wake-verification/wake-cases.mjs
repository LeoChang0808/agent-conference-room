// Shared wake scenarios: each drives the harness over a backend and judges the
// evidence. Positive: one causal wake. Negative: setup, premature, duplicate,
// unmatched, transport-only, poll in place of a wake, busy Dot, forged evidence.
import assert from "node:assert/strict";
import { LIMITS, createWakeWorld, until } from "./harness.mjs";
import { judgeWake } from "./wake-evidence.mjs";

const turn = () => new Promise(resolve => setImmediate(resolve));
async function drive(world, condition) {
  for (let i = 0; i < 3000 && !condition(); i++) {
    await new Promise(resolve => setTimeout(resolve, 1));
    const [next] = world.clock.pending();
    if (!condition() && next !== undefined && next <= LIMITS.minDelayMs) world.clock.advance(next);
  }
  assert.ok(condition(), "Not reached without an interval; pending " + JSON.stringify(world.clock.pending()));
}
const kinds = (source, kind) => (Array.isArray(source) ? source : source.events).filter(e => e.kind === kind);

async function started(driver, options) {
  const world = await createWakeWorld(driver, options);
  const loop = world.worker.run();
  await until(() => world.clock.pending().length === 1);
  await world.prepare();
  return { world, loop, stop: async () => { await world.worker.stop(); await loop; await world.dot.busy; } };
}

export const CASES = [
  ["a committed report causally wakes an idle Dot once, and the transport ACK alone is not the acceptance", async driver => {
    const { world, stop } = await started(driver);
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.bridge.acked === 1 && world.dot.idle() && kinds(world.events, "pull").length === 1);
    await stop();
    const evidence = await world.evidence();
    const verdict = judgeWake(evidence, id);
    assert.equal(verdict.verdict, "synthetic-causal-wake", JSON.stringify(verdict));
    assert.deepEqual(evidence.final.starts, { [result.event.seq]: 1 });
    assert.deepEqual(evidence.final.receipts, { [result.event.seq]: 1 });
    assert.deepEqual(evidence.final.readies, { [result.event.seq]: 1 });
    assert.deepEqual(evidence.events.map(e => e.kind), ["commit", "transport", "trigger", "turn-start", "pull", "turn-end"]);
    // The harness can only ever give the synthetic verdict. The same shape under a real mechanism
    // name is blocked unless that mechanism is explicitly supported; none is today.
    const named = { ...evidence, setup: { ...evidence.setup, wake: "test-mechanism" } };
    assert.deepEqual([judgeWake(named, id).verdict, judgeWake(named, id).code], ["blocked", "E_UNSUPPORTED_WAKE"]);
    assert.equal(judgeWake(named, id, { mechanisms: ["test-mechanism"] }).verdict, "causal-wake");
    // The same evidence without Dot's turn is transport-only: an ACK never accepts.
    const ackOnly = { ...evidence, events: evidence.events.filter(e => ["commit", "transport"].includes(e.kind)),
      final: { receipts: {}, starts: {}, readies: {} } };
    assert.deepEqual([judgeWake(ackOnly, id).verdict, judgeWake(ackOnly, id).code], ["transport-only", "E_ACK_IS_NOT_ACCEPTANCE"]);
    // A scheduled turn in the window (here one whose pull failed and started nothing) makes causality unprovable.
    const c = kinds(evidence, "commit")[0].t;
    const rival = { ...evidence, events: [...evidence.events, { t: c + 0.1, kind: "turn-start", turnId: "turn-s", triggerId: null,
      cause: "schedule", idle: true }, { t: c + 0.2, kind: "pull", turnId: "turn-s", started: [], ready: [] },
    { t: c + 0.3, kind: "turn-end", turnId: "turn-s" }].sort((x, y) => x.t - y.t) };
    assert.deepEqual([judgeWake(rival, id).verdict, judgeWake(rival, id).code], ["poll-fallback", "E_POLL_IN_WINDOW"]);
  }],

  ["setup: with no supported wake the bridge sends nothing, and a later poll is only a poll fallback", async driver => {
    const { world, stop } = await started(driver, { wake: "none" });
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.clock.pending().length === 1 && world.clock.pending()[0] === LIMITS.idleIntervalMs);
    let evidence = await world.evidence();
    assert.deepEqual([judgeWake(evidence, id).verdict, judgeWake(evidence, id).code], ["blocked", "E_NO_SUPPORTED_WAKE"]);
    assert.equal(kinds(evidence, "transport").length, 0);
    await world.dot.poll("schedule");
    await stop();
    evidence = await world.evidence();
    assert.deepEqual([judgeWake(evidence, id).verdict, judgeWake(evidence, id).code], ["poll-fallback", "E_NO_SUPPORTED_WAKE"]);
    assert.deepEqual(evidence.final.starts, { [result.event.seq]: 1 });
  }],

  ["setup: without Dot's grant nothing is hinted, pulled or started", async driver => {
    const world = await createWakeWorld(driver, { dotGrant: false });
    const loop = world.worker.run();
    await until(() => world.clock.pending().length === 1);
    await world.worker.stop();
    await loop;
    const evidence = await world.evidence();
    assert.deepEqual([judgeWake(evidence, world.deliveryIdOf(4)).verdict, judgeWake(evidence, world.deliveryIdOf(4)).code],
      ["blocked", "E_SETUP_GRANT"]);
    assert.equal(evidence.events.length, 0);
  }],

  ["premature: a trigger before the commit wakes Dot to nothing, and only the post-commit trigger counts", async driver => {
    const { world, stop } = await started(driver);
    // The next report will be seq 4 (three prepare events before it).
    const future = world.deliveryIdOf(4);
    await world.inject(future);
    await until(() => world.dot.idle() && kinds(world.events, "pull").length === 1);
    assert.deepEqual(kinds(world.events, "pull")[0].started, [], "an early trigger starts nothing");
    const result = await world.report();
    assert.equal(world.deliveryIdOf(result.event.seq), future);
    await drive(world, () => world.bridge.acked === 1 && world.dot.idle() && kinds(world.events, "pull").length === 2);
    await stop();
    const evidence = await world.evidence();
    const verdict = judgeWake(evidence, future);
    assert.equal(verdict.verdict, "synthetic-causal-wake", JSON.stringify(verdict));
    assert.ok(verdict.notes.includes("premature trigger trigger-1"));
    assert.equal(verdict.counts.trigger, "trigger-2");
    // If the early trigger had been the only one, nothing would count.
    const onlyEarly = { ...evidence, events: evidence.events.filter(e => !(e.t > kinds(evidence, "commit")[0].t)),
      final: { receipts: {}, starts: {}, readies: {} } };
    assert.ok(!judgeWake(onlyEarly, future).verdict.includes("causal-wake"));
    // A late turn that names the early trigger (already used by the first turn) is rejected.
    const lateCause = { ...evidence, events: evidence.events.map(e => e.kind === "turn-start" && e.triggerId === "trigger-2" ?
      { ...e, triggerId: "trigger-1" } : e) };
    assert.equal(judgeWake(lateCause, future).code, "E_TRIGGER_REPEATED");
  }],

  ["premature: a transport or an acceptance recorded before its commit rejects the run", async driver => {
    const { world, stop } = await started(driver);
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.bridge.acked === 1 && world.dot.idle() && kinds(world.events, "pull").length === 1);
    await stop();
    const evidence = await world.evidence();
    const commit = kinds(evidence, "commit")[0];
    const swap = (kind, t) => ({ ...evidence, events: evidence.events.map(e => e.kind === kind ? { ...e, t } : e)
      .sort((a, b) => a.t - b.t) });
    assert.equal(judgeWake(swap("transport", commit.t - 0.5), id).code, "E_PREMATURE_TRANSPORT");
    assert.equal(judgeWake(swap("commit", kinds(evidence, "turn-start")[0].t + 0.5), id).code, "E_PREMATURE_ACCEPT");
  }],

  ["duplicate: repeated hints, a replayed trigger and a restart still give exactly one acceptance", async driver => {
    const { world, stop } = await started(driver);
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.bridge.acked === 1 && world.dot.idle() && kinds(world.events, "pull").length === 1);
    // The worker's interval re-sends nothing once recovery has the seq; a replayed trigger pulls nothing new.
    world.worker.kick({ officeId: "office-syn-a", roomId: "room-syn-a" });
    await world.inject(id);
    await world.inject(id);
    await until(() => world.dot.idle() && kinds(world.events, "pull").length === 3);
    await stop();
    // A fresh worker and Dot over the same store (a restart) find nothing to do.
    const again = await createWakeWorld(driver, { grants: false });
    await again.inject(id);
    await until(() => again.dot.idle() && kinds(again.events, "pull").length === 1);
    assert.deepEqual(kinds(again.events, "pull")[0].started, []);
    const evidence = await world.evidence();
    const verdict = judgeWake(evidence, id);
    assert.equal(verdict.verdict, "synthetic-causal-wake", JSON.stringify(verdict));
    assert.equal(verdict.counts.triggers, 3);
    assert.deepEqual(kinds(evidence, "pull").map(p => p.started.length), [1, 0, 0]);
    assert.deepEqual(evidence.final.starts, { [result.event.seq]: 1 });
    // Evidence claiming a second start, in a turn or in the database, is rejected.
    const twice = { ...evidence, events: evidence.events.map((e, i, all) =>
      e.kind === "pull" && e === kinds(evidence, "pull")[1] ? { ...e, started: [result.event.seq] } : e) };
    assert.equal(judgeWake(twice, id).code, "E_DUPLICATE_EFFECT");
    assert.equal(judgeWake({ ...evidence, final: { ...evidence.final, starts: { [result.event.seq]: 2 } } }, id).code,
      "E_DUPLICATE_EFFECT");
  }],

  ["unmatched: triggers naming another room or no delivery never advance the task", async driver => {
    const { world, stop } = await started(driver);
    await world.inject("syn-delivery:office-syn-a:room-syn-b:dot:4");
    await world.inject(null, "manual");
    await until(() => world.dot.idle() && kinds(world.events, "pull").length === 2);
    await stop();
    const evidence = await world.evidence();
    assert.deepEqual(kinds(evidence, "pull").map(p => p.started), [[], []]);
    assert.deepEqual(evidence.final, { receipts: {}, starts: {}, readies: {} });
    const verdict = judgeWake(evidence, world.deliveryIdOf(4));
    assert.deepEqual([verdict.verdict, verdict.code], ["not-reached", "E_NO_COMMIT"]);
    assert.ok(verdict.notes.includes("unmatched trigger trigger-1"));
    // Evidence claiming a start with no commit behind it is rejected.
    const forged = { ...evidence, events: evidence.events.map(e => e.kind === "pull" && e.turnId === "turn-1" ? { ...e, started: [4] } : e),
      final: { receipts: { 4: 1 }, starts: { 4: 1 }, readies: {} } };
    assert.equal(judgeWake(forged, world.deliveryIdOf(4)).code, "E_UNMATCHED_EFFECT");
  }],

  ["a poll that reaches the report first is a poll fallback, even when a trigger follows", async driver => {
    const { world, stop } = await started(driver);
    world.bridge.held = new Promise(resolve => { world.bridge.release = resolve; });
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.bridge.calls === 1);
    await world.dot.poll("schedule");
    world.bridge.release();
    await drive(world, () => world.bridge.acked === 1 && world.dot.idle() && kinds(world.events, "pull").length === 2);
    await stop();
    const evidence = await world.evidence();
    assert.deepEqual(kinds(evidence, "pull").map(p => p.started.length), [1, 0]);
    assert.deepEqual([judgeWake(evidence, id).verdict, judgeWake(evidence, id).code], ["poll-fallback", "E_NOT_CAUSAL"]);
  }],

  ["a transport ACK while Dot is offline is transport-only until a poll picks it up", async driver => {
    const { world, stop } = await started(driver);
    world.dot.online = false;
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.bridge.acked === 1);
    await turn();
    let evidence = await world.evidence();
    assert.deepEqual([judgeWake(evidence, id).verdict, judgeWake(evidence, id).code], ["transport-only", "E_ACK_IS_NOT_ACCEPTANCE"]);
    world.dot.online = true;
    await world.dot.poll("manual");
    await stop();
    evidence = await world.evidence();
    assert.deepEqual([judgeWake(evidence, id).verdict, judgeWake(evidence, id).code], ["poll-fallback", "E_NOT_CAUSAL"]);
  }],

  ["a trigger that lands while Dot is busy is not a wake of an idle Dot", async driver => {
    const { world, stop } = await started(driver);
    // A manual turn starts before the report, pulls nothing, and is still open when the trigger arrives.
    let release;
    world.dot.holdEnd = new Promise(resolve => { release = resolve; });
    const busyTurn = world.dot.poll("manual");
    await until(() => kinds(world.events, "pull").length === 1);
    const result = await world.report();
    const id = world.deliveryIdOf(result.event.seq);
    await drive(world, () => world.bridge.acked === 1);
    release();
    await busyTurn;
    await until(() => world.dot.idle() && kinds(world.events, "pull").length === 2);
    await stop();
    const evidence = await world.evidence();
    assert.deepEqual(kinds(evidence, "pull").map(p => p.started.length), [0, 1]);
    assert.deepEqual(kinds(evidence, "turn-start").map(s => [s.cause, s.idle]), [["manual", true], ["event", false]]);
    const verdict = judgeWake(evidence, id);
    assert.deepEqual([verdict.verdict, verdict.code], ["poll-fallback", "E_NOT_IDLE"]);
  }],

  ["Dot's false pass and its variants are rejected: missing receipt or ready, thin turns, repeats, foreign ids", async () => {
    const id = "syn-delivery:office-syn-a:room-syn-a:dot:1";
    const base = wake => ({ schema: "ai-office.wake-evidence.v1", room: { officeId: "office-syn-a", roomId: "room-syn-a" },
      setup: { wake, dotGrantActive: true, triggerRegistered: true },
      events: [{ t: 1, kind: "commit", deliveryId: id, seq: 1 }, { t: 2, kind: "trigger", triggerId: "x", deliveryId: id, source: "event" },
        { t: 3, kind: "turn-start", turnId: "u", triggerId: "x", cause: "event", idle: true },
        { t: 4, kind: "pull", turnId: "u", started: [1], ready: [1] }, { t: 5, kind: "turn-end", turnId: "u" }],
      final: { receipts: { 1: 1 }, starts: { 1: 1 }, readies: { 1: 1 } } });
    const real = { mechanisms: ["test-mechanism"] };
    const code = (evidence, options = real) => judgeWake(evidence, id, options).code ?? judgeWake(evidence, id, options).verdict;
    const edit = (wake, change) => { const evidence = structuredClone(base(wake)); change(evidence); return evidence; };
    // The complete record passes only with a supported mechanism, and "simulated" stays synthetic.
    assert.equal(code(base("test-mechanism")), "causal-wake");
    assert.equal(code(base("simulated")), "synthetic-causal-wake");
    assert.equal(code(base("invented")), "E_UNSUPPORTED_WAKE");
    assert.equal(code(base("test-mechanism"), {}), "E_UNSUPPORTED_WAKE");
    // Dot's record: starts only in final, ready [], and no room.
    const dot = edit("invented", e => { e.events[3].ready = []; e.final = { starts: { 1: 1 } }; delete e.room; });
    assert.equal(code(dot), "E_SCHEMA");
    for (const [name, change, expected] of [
      ["final without receipts and readies", e => { e.final.receipts = {}; e.final.readies = {}; }, "E_FINAL_MISMATCH"],
      ["final without readies", e => { e.final.readies = {}; }, "E_FINAL_MISMATCH"],
      ["pull without ready", e => { e.events[3].ready = []; e.final.readies = {}; }, "E_READY_MISSING"],
      ["ready for another seq", e => { e.events[3].ready = [2]; }, "E_UNMATCHED_EFFECT"],
      ["missing turn-end", e => { e.events.pop(); }, "E_INCOMPLETE_TURN"],
      ["missing pull", e => { e.events.splice(3, 1); }, "E_INCOMPLETE_TURN"],
      ["second pull", e => { e.events.splice(4, 0, { t: 4, kind: "pull", turnId: "u", started: [], ready: [] }); }, "E_DUPLICATE_OBSERVATION"],
      ["repeated trigger id", e => { e.events.splice(2, 0, { t: 2, kind: "trigger", triggerId: "x", deliveryId: id, source: "event" }); },
        "E_TRIGGER_REPEATED"],
      ["repeated commit", e => { e.events.splice(1, 0, { t: 1, kind: "commit", deliveryId: id, seq: 1 }); }, "E_COMMIT_REPEATED"],
      ["commit of another room", e => { e.events[0].deliveryId = "syn-delivery:office-syn-a:room-syn-b:dot:1"; }, "E_COMMIT_MISMATCH"],
      ["event turn without a trigger", e => { e.events[2].triggerId = null; }, "E_TURN_CAUSE"],
      ["event turn naming a missing trigger", e => { e.events[2].triggerId = "y"; }, "E_TURN_CAUSE"],
      ["trigger before the commit", e => { const [trigger] = e.events.splice(1, 1); e.events.unshift({ ...trigger, t: 0.5 }); },
        "E_UNMATCHED_TRIGGER"],
      ["trigger for another delivery", e => { e.events[1].deliveryId = id.replace(/1$/, "2"); }, "E_UNMATCHED_TRIGGER"],
      ["extra field", e => { e.events[3].note = "ok"; }, "E_ENTRY"],
      ["missing field", e => { delete e.events[2].idle; }, "E_ENTRY"],
      ["wrong type", e => { e.events[2].idle = "true"; }, "E_ENTRY"],
      ["repeated seq in a pull", e => { e.events[3].started = [1, 1]; }, "E_ENTRY"],
      ["setup missing a field", e => { delete e.setup.triggerRegistered; }, "E_SETUP"],
      ["trigger not registered", e => { e.setup.triggerRegistered = false; }, "E_NO_SUPPORTED_WAKE"],
      ["final for an uncommitted seq", e => { e.final.starts[7] = 1; }, "E_UNMATCHED_EFFECT"],
      ["final count of two", e => { e.final.readies[1] = 2; }, "E_DUPLICATE_EFFECT"],
    ]) assert.equal(code(edit("test-mechanism", change)), expected, name);
  }],

  ["malformed or reordered evidence is rejected before any judgement", async () => {
    const shell = events => ({ schema: "ai-office.wake-evidence.v1", room: { officeId: "office-syn-a", roomId: "room-syn-a" },
      setup: { wake: "simulated", dotGrantActive: true, triggerRegistered: true }, events,
      final: { receipts: {}, starts: {}, readies: {} } });
    assert.equal(judgeWake({}, "x").code, "E_SCHEMA");
    const commit = (t, seq) => ({ t, kind: "commit", deliveryId: "syn-delivery:office-syn-a:room-syn-a:dot:" + seq, seq });
    assert.equal(judgeWake(shell([commit(2, 1), commit(1, 2)]), "x").code, "E_ORDER");
    assert.equal(judgeWake(shell([{ t: 1, kind: "turn-start", turnId: "a", triggerId: null, cause: "hint", idle: true }]), "x").code,
      "E_ENTRY");
    assert.equal(judgeWake(shell([{ t: 1, kind: "pull", turnId: "x", started: [], ready: [] }]), "x").code, "E_TURN_ORPHAN");
    assert.equal(judgeWake({ ...shell([]), room: { officeId: "office-syn-a", roomId: "bad room" } }, "x").code, "E_ROOM");
    assert.equal(judgeWake(shell([]), "bad id!").code, "E_DELIVERY_ID");
  }],
];
