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
//
// Hint mode (the `hints` option, default absent) replaces the pass: a read-only
// probe of Dot's inbox and at most one hint { deliveryId, seq } per room. It
// writes nothing, so a delivered hint, or its acknowledgement, is never a
// receipt, a start or a wake; Dot records work only by pulling the inbox itself.
// Only in hint mode, `kick(room)` makes a room due now and wakes a sleeping run
// loop; kicks coalesce, and runs still start at least minDelayMs apart. A lost
// kick only delays the hint until the room's next interval.

import { createRoomOutboxDispatcher, createSyntheticRecipientSink, integer, LIMIT_BOUNDS } from "./office-room-outbox.mjs";
import { createDotExecutionGate, createDotRecoveryProbe, createDotReportRecovery } from "./office-room-recovery.mjs";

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
  transport = (message, receive) => receive(message), hints, enabled = false } = {}) {
  if (![openStore, now, sleep, random, transport].every(value => typeof value === "function")) {
    throw new TypeError("A store opener, clock, sleep, randomness and transport are required");
  }
  if (hints !== undefined && typeof hints !== "function") throw new TypeError("hints must be a function when given");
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
    const state = { officeId, roomId, dueAt: 0, served: 0, failures: 0, kicked: false };
    // Hint mode builds no component that can write.
    if (hints) return { ...state, probe: createDotRecoveryProbe({ ...base, limits: { batchSize } }) };
    const push = { ...base, recipient: "dot", limits: { batchSize, maxAttempts, leaseMs, deliveryTtlMs } };
    return {
      ...state,
      dispatcher: createRoomOutboxDispatcher(push),
      sink: createSyntheticRecipientSink(push),
      recovery: createDotReportRecovery({ ...base, limits: { batchSize } }),
      gate: createDotExecutionGate({ ...base, limits: { batchSize } }),
    };
  });

  const stopping = new AbortController(), aborting = new AbortController();
  let serving = 0, running = null, looping = false, kicks = new AbortController();

  /** Settles with the call, or rejects on timeout or abort; the timer is always cleared. */
  async function bounded(call, signal) {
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
      return await Promise.race([Promise.resolve().then(call), timeout, aborted]);
    } finally {
      timer.abort();
      signal.removeEventListener("abort", onAbort);
    }
  }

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
    try {
      await bounded(() => transport(message, receive, signal), signal);
    } finally {
      closed = true;
      await Promise.all(open);
    }
  }

  /**
   * Hint mode: read, then at most one bounded hint. Whatever the receiver answers
   * means only that the hint arrived; nothing is written either way.
   */
  async function hintPass(room, signal) {
    const result = { officeId: room.officeId, roomId: room.roomId, status: "ok", hinted: 0 };
    room.kicked = false;
    try {
      const hint = await room.probe.pending();
      if (hint && !signal.aborted) {
        try {
          await bounded(() => hints(hint, signal), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          throw stopped("E_HINT_UNDELIVERED");
        }
        result.hinted = 1;
      }
    } catch (error) {
      result.status = "failed";
      result.code = typeof error?.code === "string" ? error.code : "E_ROOM_PASS";
    }
    if (signal.aborted) return { officeId: room.officeId, roomId: room.roomId, status: "aborted", hinted: result.hinted };
    schedule(room, result.status === "ok", false);
    return result;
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
      // A kick that arrived during the pass may follow a commit the probe did not see.
      room.dueAt = now() + (more || room.kicked ? limits.minDelayMs : limits.idleIntervalMs);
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
      results.push(await (hints ? hintPass(room, signal) : pass(room, signal)));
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

  /**
   * Hint mode only. Makes one registered room due now and wakes a sleeping run
   * loop. It never waits, reads or throws, so a committed write cannot fail on
   * it. A room in failure backoff keeps its backoff.
   */
  function kick(ref) {
    if (enabled !== true) return "disabled";
    if (!hints) return "not-hint-mode";
    if (stopping.signal.aborted) return "stopped";
    const room = exact(ref, ["officeId", "roomId"]) &&
      rooms.find(item => item.officeId === ref.officeId && item.roomId === ref.roomId);
    if (!room) return "unknown-room";
    if (room.failures > 0) return "backoff";
    room.kicked = true;
    room.dueAt = Math.min(room.dueAt, now());
    const coalesced = kicks.signal.aborted;
    kicks.abort();
    return coalesced ? "coalesced" : "kicked";
  }

  /** Settles after ms or when woken; a sleep may reject when woken, any other failure ends the run. */
  async function nap(ms, signal) {
    try {
      await sleep(ms, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  /**
   * Ticks until stopped, aborted or maxTicks. It always sleeps at least minDelayMs
   * after a tick; in hint mode a kick can end only the rest of a longer sleep.
   */
  async function run({ signal, maxTicks = Infinity, onTick } = {}) {
    if (enabled !== true) return { ticks: 0, reason: "disabled" };
    if (looping) throw stopped("E_WORKER_BUSY");
    looping = true;
    const wake = AbortSignal.any([stopping.signal, ...(signal ? [signal] : [])]);
    let ticks = 0;
    try {
      while (!wake.aborted && ticks < maxTicks) {
        // Kicks from here on, during the tick included, wake the next sleep once.
        kicks = new AbortController();
        const result = await tick({ signal });
        if (!result.skipped) {
          ticks++;
          onTick?.(result);
        }
        if (wake.aborted || ticks >= maxTicks) break;
        const floor = now() + limits.minDelayMs;
        const woken = hints ? AbortSignal.any([wake, kicks.signal]) : wake;
        await nap(Math.max(floor, nextDueAt()) - now(), woken);
        // Only a kick can end the sleep early; the rest of the minimum gap still passes.
        if (hints && !wake.aborted && floor > now()) await nap(floor - now(), wake);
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

  return Object.freeze({ tick, run, stop, abort, kick });
}

/**
 * Wraps a task service or gate so that each write that committed, or whose commit
 * is unknown, rings `kick()` afterwards. The kick is a hint: its failure never
 * reaches the caller, and the write's own result or error is returned unchanged.
 * The server binds the room in `kick`; nothing in the request chooses it.
 */
export function withPostCommitKick(target, kick) {
  if (typeof target?.write !== "function" || typeof kick !== "function") {
    throw new TypeError("A target with write() and a kick function are required");
  }
  const ring = () => {
    try {
      kick();
    } catch {
      // Recovery at the next interval covers a kick that failed.
    }
  };
  return Object.freeze({
    ...target,
    async write(...args) {
      let result;
      try {
        result = await target.write(...args);
      } catch (error) {
        if (error?.code === "E_COMMIT_UNKNOWN") ring();
        throw error;
      }
      ring();
      return result;
    },
  });
}
