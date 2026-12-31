// Composition root of the local SYNTHETIC runtime on Node: the loopback API, the
// background worker and the PostgreSQL room port. It adds no business rules.
// Default is health only. It runs no migration, holds no identity or credential,
// calls no provider and binds only 127.0.0.1 on an ephemeral port.

import { setTimeout as delay } from "node:timers/promises";
import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { createOfficeRoomAuthTaskPgFixture } from "./office-room-task-pg-fixture.mjs";
import { createPgRoomStoragePort } from "./office-room-storage-pg.mjs";
import { createRoomBackgroundWorker } from "./office-room-worker.mjs";
import { createPortablePgReadinessProbe } from "./portable-api-pg-readiness.mjs";
import { createPortableApiServer } from "./portable-api-server.mjs";

const OPERATIONS = ["write", "readTask", "readEvent", "readInbox", "ackInbox"];
const failure = (code, extra) => Object.assign(new Error(code), { code, ...extra });
const deadline = value => Number.isSafeInteger(value) && value >= 1 && value <= 60000;

/** Rejects after ms. The work itself is not cancelled. */
async function within(ms, work, code, extra) {
  const timer = new AbortController();
  try {
    return await Promise.race([work, delay(ms, undefined, { signal: timer.signal }).then(() => { throw failure(code, extra); })]);
  } finally {
    timer.abort();
  }
}

/**
 * `pool` serves the API and readiness, `workerPool` the worker (default: the same).
 * With ownsPools the runtime ends them; otherwise the caller does, after stop().
 * `contexts.resolve` and `resolveContext(authorization)` come from the server's
 * synthetic test harness; no principal is ever built from a request.
 */
export function createPortableRuntime({ enabled = false, pool, workerPool = pool, ownsPools = false, registry, contexts,
  resolveContext, taskLimits, workerLimits, now = Date.now, random = Math.random,
  sleep = (ms, signal) => delay(ms, undefined, { signal }), transport, startTimeoutMs = 2000, stopTimeoutMs = 10000 } = {}) {
  if (!deadline(startTimeoutMs) || !deadline(stopTimeoutMs)) throw new TypeError("Deadlines must be 1 to 60000 ms");
  const on = enabled === true;
  const pools = [...new Set([pool, workerPool])].filter(Boolean);
  if (ownsPools === true && pools.some(value => typeof value.end !== "function")) {
    throw new TypeError("An owned pool needs end()");
  }

  let server, worker, probe;
  if (!on) {
    // Health only: no probe, gate or worker exists, so nothing can connect.
    server = createPortableApiServer();
  } else {
    if (typeof contexts?.resolve !== "function") throw new TypeError("A server context source is required");
    probe = createPortablePgReadinessProbe({ pool });
    worker = createRoomBackgroundWorker({ openStore: scope => createPgRoomStoragePort({ pool: workerPool, ...scope }),
      registry, now, sleep, random, limits: workerLimits, ...(transport ? { transport } : {}), enabled: true });
    const gates = new Map(registry.map(({ officeId, roomId }) => [officeId + ":" + roomId,
      createOfficeRoomAuthTaskPgFixture({ pool, environment: "test", officeId, roomId, contexts, now,
        limits: taskLimits, enabled: true })]));
    // Only picks the room; that room's own gate checks the context again.
    const roomGate = Object.fromEntries(OPERATIONS.map(name => [name, async (context, input) => {
      const principal = contexts.resolve(context);
      const gate = principal && gates.get(principal.officeId + ":" + principal.roomId);
      if (!gate) throw new OfficeAuthError("E_FORBIDDEN", 403);
      return gate[name](context, input);
    }]));
    server = createPortableApiServer({ probeReadiness: probe, readinessTimeoutMs: Math.min(startTimeoutMs, 5000),
      syntheticEnabled: true, roomGate, resolveContext });
  }

  // node-postgres reports a lost idle connection as a pool event, and an unheard
  // one ends the process. The failing query or probe already reports the outage.
  if (on) for (const value of pools) value.on?.("error", () => {});

  let state = "new", starting, stopping, loop, fault;

  const endPools = () => ownsPools === true
    ? Promise.all(pools.map(value => value.end()))
    : Promise.resolve();

  async function launch() {
    if (on) {
      const abort = new AbortController();
      let ready = false;
      try {
        ready = await within(startTimeoutMs, probe({ signal: abort.signal }), "E_NOT_READY");
      } catch {
        abort.abort();
      }
      if (!ready) throw failure("E_NOT_READY");
    }
    // stop() may have been asked for while the database was checked.
    if (stopping) throw failure("E_STOPPED");
    const origin = await server.start();
    if (on) loop = worker.run().catch(error => { fault = error; });
    state = "running";
    return Object.freeze({ origin, mode: on ? "synthetic" : "health-only" });
  }

  function start() {
    if (state !== "new") return Promise.reject(failure("E_ALREADY_STARTED"));
    state = "starting";
    starting = launch().catch(async error => {
      if (!stopping) {
        state = "failed";
        await within(stopTimeoutMs, Promise.all([server.close(), endPools()]), "E_STOP_TIMEOUT", { stage: "failed start" })
          .catch(() => {});
      }
      throw error;
    });
    return starting;
  }

  /** Worker and HTTP drain together, then owned pools close. */
  function stop({ abort = false } = {}) {
    if (stopping) return stopping;
    const failed = state === "failed";
    stopping = (async () => {
      await starting?.catch(() => {});
      if (!failed && state === "failed") return;
      state = "stopping";
      const stages = [
        ["worker", async () => {
          if (!worker) return;
          await (abort ? worker.abort() : worker.stop());
          await loop;
        }],
        ["http", () => server.close()],
      ];
      // A stage that misses the deadline is reported; pools are still asked to end.
      const results = await Promise.allSettled(stages.map(([stage, run]) =>
        within(stopTimeoutMs, run(), "E_STOP_TIMEOUT", { stage })));
      if (!failed) {
        results.push(...await Promise.allSettled([within(stopTimeoutMs, endPools(), "E_STOP_TIMEOUT", { stage: "pools" })]));
      }
      state = "stopped";
      const error = results.find(result => result.status === "rejected")?.reason;
      if (error) throw error;
    })();
    return stopping;
  }

  return Object.freeze({
    start, stop,
    status: () => Object.freeze({ state, mode: on ? "synthetic" : "health-only", workerFault: fault !== undefined }),
  });
}
