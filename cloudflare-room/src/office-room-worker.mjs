// Platform neutral background orchestration of the room outbox dispatcher, poll
// recovery and execution gate. Synthetic, default off, imported by no Worker or
// server. Delivery goes to the synthetic sink only; nothing is woken or run, and
// a ready marker means readiness and nothing more.
//
// The server passes the registry of rooms when it builds the worker; no call
// names a room. Clock, sleep and randomness are injected. All side effects
// happen between the components' transactions, never inside one.
//
// Due times and failure counts live in this instance. Instances share nothing
// but the store, where leases, receipts, markers and cursors stop duplicates.

import { createRoomOutboxDispatcher, createSyntheticRecipientSink, integer, LIMIT_BOUNDS } from "./office-room-outbox.mjs";
import { createDotExecutionGate, createDotReportRecovery } from "./office-room-recovery.mjs";

const DAY = 86400000;
const BOUNDS = {
  maxRooms: 100, batchSize: LIMIT_BOUNDS.batchSize,
  maxAttempts: LIMIT_BOUNDS.maxAttempts, leaseMs: LIMIT_BOUNDS.leaseMs, deliveryTtlMs: LIMIT_BOUNDS.deliveryTtlMs,
  deliveryTimeoutMs: LIMIT_BOUNDS.leaseMs, minDelayMs: DAY, idleIntervalMs: DAY, baseBackoffMs: DAY, maxBackoffMs: DAY,
};
const MAX_REGISTRY = 100;
const ROOM_KEYS = ["officeId", "roomId", "grantRef"];
const exact = (value, keys) => value !== null && typeof value === "object" && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const stopped = code => Object.assign(new Error(code), { code });

/**
 * `sleep(ms, signal)` settles after ms or when the signal aborts.
 * `transport(message, receive, signal)` stands in for the push hint. The default
 * hands the message straight to the synthetic sink's receive.
 */
export function createRoomBackgroundWorker({ openStore, registry, now, sleep, random, limits,
  transport = (message, receive) => receive(message), enabled = false } = {}) {
  if (![openStore, now, sleep, random, transport].every(value => typeof value === "function")) {
    throw new TypeError("A store opener, clock, sleep, randomness and transport are required");
  }
  if (!exact(limits, Object.keys(BOUNDS)) ||
    !Object.entries(BOUNDS).every(([name, max]) => integer(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  // A delivery must end inside its lease, and no delay may let the loop spin.
  if (!(limits.deliveryTimeoutMs < limits.leaseMs && limits.minDelayMs <= limits.idleIntervalMs &&
    limits.minDelayMs <= limits.baseBackoffMs && limits.baseBackoffMs <= limits.maxBackoffMs)) {
    throw new TypeError("Delays must satisfy timeout < lease and minimum <= interval and backoff <= maximum");
  }
  if (!Array.isArray(registry) || registry.length < 1 || registry.length > MAX_REGISTRY ||
    !registry.every(entry => exact(entry, ROOM_KEYS)) ||
    new Set(registry.map(entry => entry.officeId + ":" + entry.roomId)).size !== registry.length) {
    throw new TypeError("The server registry must list 1 to 100 distinct rooms");
  }

  const rooms = registry.map(({ officeId, roomId, grantRef }) => {
    // Building a component validates the scope and opens no connection.
    const base = { openStore, environment: "test", officeId, roomId, grantRef, now, enabled };
    const { batchSize, maxAttempts, leaseMs, deliveryTtlMs } = limits;
    const push = { ...base, recipient: "dot", limits: { batchSize, maxAttempts, leaseMs, deliveryTtlMs } };
    return {
      officeId, roomId,
      dispatcher: createRoomOutboxDispatcher(push),
      sink: createSyntheticRecipientSink(push),
      recovery: createDotReportRecovery({ ...base, limits: { batchSize } }),
      gate: createDotExecutionGate({ ...base, limits: { batchSize } }),
      dueAt: 0, served: 0, failures: 0,
    };
  });

  const stopping = new AbortController(), aborting = new AbortController();
  let serving = 0, running = null, looping = false;

  /** One delivery hint, bounded in time. It leaves no open sink transaction behind. */
  async function deliver(room, message, signal) {
    if (signal.aborted) throw stopped("E_WORKER_ABORTED");
    let closed = false;
    const open = new Set();
    const receive = value => {
      // A transport that answers after the worker gave up cannot touch the store.
      if (closed || signal.aborted) return Promise.reject(stopped("E_DELIVERY_CLOSED"));
      const result = room.sink.receive(value);
      const done = result.then(() => {}, () => {});
      open.add(done);
      done.then(() => open.delete(done));
      return result;
    };
    const timer = new AbortController();
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(stopped("E_WORKER_ABORTED"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const timeout = Promise.resolve(sleep(limits.deliveryTimeoutMs, timer.signal)).then(() => {
      if (!timer.signal.aborted) throw stopped("E_DELIVERY_TIMEOUT");
    });
    try {
      await Promise.race([Promise.resolve().then(() => transport(message, receive, signal)), timeout, aborted]);
    } finally {
      closed = true;
      timer.abort();
      signal.removeEventListener("abort", onAbort);
      await Promise.all(open);
    }
  }

  /** Push, then recovery, then the gate. A thrown step ends this room's pass only. */
  async function pass(room, signal) {
    const result = { officeId: room.officeId, roomId: room.roomId, status: "ok", pushed: 0, started: 0, ready: 0 };
    let more = false, undelivered = false;
    try {
      const outcomes = await room.dispatcher.runOnce(message => deliver(room, message, signal));
      if (outcomes.some(outcome => outcome.state === "corrupt")) throw stopped("E_OUTBOX_CORRUPT");
      result.pushed = outcomes.filter(outcome => outcome.state === "delivered").length;
      // Recovery still runs: the inbox does not depend on the hint arriving.
      undelivered = result.pushed !== outcomes.length;
      more = outcomes.length === limits.batchSize;

      if (signal.aborted) return { ...result, status: "aborted" };
      const recovered = await room.recovery.reconcile();
      result.started = recovered.seqs.length;

      if (signal.aborted) return { ...result, status: "aborted" };
      const prepared = await room.gate.prepare();
      result.ready = prepared.seqs.length;
      more ||= recovered.more || prepared.more;
    } catch (error) {
      result.status = "failed";
      result.code = typeof error?.code === "string" ? error.code : "E_ROOM_PASS";
    }
    if (signal.aborted) return { ...result, status: "aborted" };
    if (result.status === "ok" && undelivered) Object.assign(result, { status: "failed", code: "E_UNDELIVERED" });
    schedule(room, result.status === "ok", more);
    return result;
  }

  function schedule(room, ok, more) {
    if (ok) {
      room.failures = 0;
      room.dueAt = now() + (more ? limits.minDelayMs : limits.idleIntervalMs);
      return;
    }
    room.failures = Math.min(room.failures + 1, 30);
    const ceiling = Math.min(limits.maxBackoffMs, limits.baseBackoffMs * 2 ** (room.failures - 1));
    // Equal jitter: between half the ceiling and the ceiling, never below the minimum.
    const roll = Number(random());
    const fraction = roll >= 0 && roll <= 1 ? roll : 1;
    room.dueAt = now() + Math.max(limits.minDelayMs, Math.floor(ceiling / 2 + fraction * ceiling / 2));
  }

  const nextDueAt = () => Math.min(...rooms.map(room => room.dueAt));
  const skipped = reason => ({ skipped: reason, rooms: [] });

  async function serve(signal) {
    // Least recently served first, so a busy or failing room cannot starve the others.
    const due = rooms.filter(room => room.dueAt <= now()).sort((a, b) => a.served - b.served).slice(0, limits.maxRooms);
    const results = [];
    for (const room of due) {
      if (signal.aborted || stopping.signal.aborted) break;
      room.served = ++serving;
      results.push(await pass(room, signal));
    }
    return { rooms: results, nextDueAt: nextDueAt() };
  }

  /** One bounded round. A call made while a round runs does nothing. */
  function tick({ signal } = {}) {
    if (enabled !== true) return Promise.resolve(skipped("disabled"));
    if (stopping.signal.aborted || signal?.aborted) return Promise.resolve(skipped("stopped"));
    if (running) return Promise.resolve(skipped("busy"));
    const combined = signal ? AbortSignal.any([signal, aborting.signal]) : aborting.signal;
    running = serve(combined).finally(() => { running = null; });
    return running;
  }

  /** Ticks until stopped, aborted or maxTicks. It always sleeps at least minDelayMs. */
  async function run({ signal, maxTicks = Infinity, onTick } = {}) {
    if (enabled !== true) return { ticks: 0, reason: "disabled" };
    if (looping) throw stopped("E_WORKER_BUSY");
    looping = true;
    const wake = AbortSignal.any([stopping.signal, ...(signal ? [signal] : [])]);
    let ticks = 0;
    try {
      while (!wake.aborted && ticks < maxTicks) {
        const result = await tick({ signal });
        if (!result.skipped) {
          ticks++;
          onTick?.(result);
        }
        if (wake.aborted || ticks >= maxTicks) break;
        try {
          await sleep(Math.max(limits.minDelayMs, nextDueAt() - now()), wake);
        } catch (error) {
          // A sleep may reject when woken; any other failure ends the run.
          if (!wake.aborted) throw error;
        }
      }
    } finally {
      looping = false;
    }
    return { ticks, reason: wake.aborted ? "stopped" : "max-ticks" };
  }

  /** Graceful: the room in progress finishes, no further room starts. */
  async function stop() {
    stopping.abort();
    await running?.catch(() => {});
  }
  /**
   * No further step or delivery starts. Open transactions still end by themselves,
   * and already leased positions are still released before this resolves.
   */
  async function abort() {
    aborting.abort();
    await stop();
  }

  return Object.freeze({ tick, run, stop, abort });
}
