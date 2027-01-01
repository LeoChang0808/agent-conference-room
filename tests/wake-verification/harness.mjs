// Local, isolated wake harness over the current Office modules: the task service,
// the post-commit kick, the hint-mode background worker, and Dot's own poll
// recovery and execution gate. Only two things are simulated:
//
//   - the wake bridge, the one place a supported real mechanism would plug in
//     (it turns a hint into a trigger for Dot; its answer is the transport ACK);
//   - the Dot host, which has no timer: it takes a turn only on a trigger, or when
//     a test calls poll() (a "schedule" or "manual" turn, never counted as a wake).
//
// Every step is written to an evidence record that wake-evidence.mjs judges.
// Logical time: each record gets the next integer, so the order is exact.
// Nothing here opens a socket, sends a message or reaches an agent.
import { createDotExecutionGate, createDotReportRecovery } from "../../cloudflare-room/src/office-room-recovery.mjs";
import { createRoomTaskService } from "../../cloudflare-room/src/office-room-task-service.mjs";
import { createRoomBackgroundWorker, withPostCommitKick } from "../../cloudflare-room/src/office-room-worker.mjs";
import { SCHEMA } from "./wake-evidence.mjs";

export const NOW = Date.parse("2030-01-01T00:00:00Z");
export const OFFICE = "office-syn-a";
const HOUR = 3600000;
const TASK_LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
// Fixture values, not approved limits.
export const LIMITS = { maxRooms: 10, batchSize: 10, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000,
  deliveryTimeoutMs: 1000, minDelayMs: 100, idleIntervalMs: 30000, baseBackoffMs: 1000, maxBackoffMs: 8000 };

/** A clock whose timers fire only when the test advances it. */
export function fakeClock() {
  const timers = new Set();
  const clock = {
    value: NOW,
    now: () => clock.value,
    sleep(ms, signal) {
      return new Promise(resolve => {
        if (signal?.aborted) return resolve();
        const timer = { at: clock.value + ms };
        const done = () => { timers.delete(timer); signal?.removeEventListener("abort", done); resolve(); };
        timer.fire = done;
        signal?.addEventListener("abort", done, { once: true });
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

export async function until(condition, message = "Condition was not reached") {
  for (let i = 0; i < 3000 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 1));
  if (!condition()) throw new Error(message);
}

/**
 * One room, one Dot, one evidence record. `driver` gives openStore() and records(room)
 * (see wake.test.mjs). `wake` names the mechanism in setup: "none" means no supported
 * causal wake is configured, and the bridge then delivers nothing.
 */
export async function createWakeWorld(driver, { room = "a", wake = "simulated", triggerRegistered = wake !== "none",
  dotGrant = true, grants = true } = {}) {
  const clock = fakeClock();
  const roomId = "room-syn-" + room;
  const events = [];
  let t = 0, triggers = 0, turns = 0;
  const record = (kind, fields) => { events.push({ t: ++t, kind, ...fields }); };
  const deliveryIdOf = seq => `syn-delivery:${OFFICE}:${roomId}:dot:${seq}`;

  const service = createRoomTaskService({ openStore: driver.openStore(), environment: "test", officeId: OFFICE, roomId,
    now: clock.now, limits: TASK_LIMITS, enabled: true });
  const who = {};
  for (const seat of grants ? ["dot", "claude"] : []) {
    if (seat === "dot" && !dotGrant) continue;
    who[seat] = await service.putGrant({ grantRef: "grant-syn-" + seat, kind: "agent", seat, expiresAt: NOW + HOUR });
  }
  const write = (target, by, taskId, type, expectedVersion, payload = {}) => target.write(who[by], {
    schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId: "e" + expectedVersion, expectedVersion, type, payload });

  // Dot's side: its own grant, its own recovery and gate; no timer.
  const base = { openStore: driver.openStore(), environment: "test", officeId: OFFICE, roomId, grantRef: "grant-syn-dot",
    now: clock.now, enabled: true, limits: { batchSize: LIMITS.batchSize } };
  const recovery = createDotReportRecovery(base), gate = createDotExecutionGate(base);
  // holdEnd: a promise the next turn waits on after its pull, to keep Dot busy.
  const dot = { online: true, busy: null, failures: [], holdEnd: null };
  async function pull(turnId) {
    const started = [], ready = [];
    for (let more = true; more;) { const r = await recovery.reconcile(); started.push(...r.seqs); more = r.more; }
    for (let more = true; more;) { const r = await gate.prepare(); ready.push(...r.seqs); more = r.more; }
    record("pull", { turnId, started, ready });
  }
  function takeTurn(cause, triggerId) {
    const idle = dot.busy === null;
    const turnId = "turn-" + ++turns;
    const run = async () => {
      record("turn-start", { turnId, triggerId, cause, idle });
      try {
        await pull(turnId);
      } catch (error) {
        dot.failures.push(error?.code ?? String(error));
      } finally {
        const hold = dot.holdEnd;
        dot.holdEnd = null;
        if (hold) await hold;
        record("turn-end", { turnId });
      }
    };
    // A trigger that lands during a turn starts its own turn after it, marked not idle.
    const previous = dot.busy ?? Promise.resolve();
    const mine = previous.then(run);
    dot.busy = mine.finally(() => { if (dot.busy === tracked) dot.busy = null; });
    const tracked = dot.busy;
    return mine;
  }
  dot.trigger = ({ deliveryId, source = "event" }) => {
    const triggerId = "trigger-" + ++triggers;
    record("trigger", { triggerId, deliveryId, source });
    if (dot.online) takeTurn(source, triggerId);
    return triggerId;
  };
  dot.poll = cause => takeTurn(cause, null);
  dot.idle = () => dot.busy === null;

  // The bridge: the transport ACK is its answer. With wake "none" nothing is delivered.
  const bridge = { online: true, calls: 0, acked: 0, held: null };
  bridge.deliver = async hint => {
    if (wake === "none" || !triggerRegistered) return { delivered: false };
    bridge.calls++;
    if (bridge.held) await bridge.held;
    const ack = bridge.online;
    record("transport", { deliveryId: hint.deliveryId, ack });
    if (!ack) throw new Error("Synthetic bridge offline");
    bridge.acked++;
    dot.trigger({ deliveryId: hint.deliveryId, source: "event" });
    return { delivered: true };
  };

  // The server's write path: commit is recorded when the write returns, before the kick rings.
  const recording = { ...service, async write(...args) {
    const result = await service.write(...args);
    if (result?.event?.type === "task.reported") record("commit", { deliveryId: deliveryIdOf(result.event.seq), seq: result.event.seq });
    return result;
  } };
  const worker = createRoomBackgroundWorker({ openStore: driver.openStore(), registry: [{ officeId: OFFICE, roomId,
    grantRef: "grant-syn-dot" }], now: clock.now, sleep: clock.sleep, random: () => 0.5, limits: LIMITS, enabled: true,
  hints: hint => bridge.deliver(hint) });
  const kicking = withPostCommitKick(recording, () => worker.kick({ officeId: OFFICE, roomId }));

  const world = {
    clock, dot, bridge, worker, events, deliveryIdOf,
    prepare: async (taskId = "t") => {
      await write(service, "dot", taskId, "task.created", 0,
        { title: "A", assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
      await write(service, "claude", taskId, "task.acknowledged", 1);
      await write(service, "claude", taskId, "task.started", 2);
    },
    report: (taskId = "t") => write(kicking, "claude", taskId, "task.reported", 3,
      { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] }),
    /** A trigger from outside the Office path (forged, stale or for another room). */
    inject: (deliveryId, source = "event") => dot.trigger({ deliveryId, source }),
    async evidence() {
      const records = await driver.records(room);
      const final = { receipts: {}, starts: {}, readies: {} };
      for (const [key, value] of Object.entries(records)) {
        const bucket = key.startsWith("receipt:") ? "receipts" : key.startsWith("start:") ? "starts" : key.startsWith("ready:") ? "readies" : null;
        if (bucket) final[bucket][value.seq] = (final[bucket][value.seq] ?? 0) + 1;
      }
      return { schema: SCHEMA, room: { officeId: OFFICE, roomId }, setup: { wake, dotGrantActive: dotGrant, triggerRegistered },
        events: [...events], final };
    },
  };
  return world;
}
