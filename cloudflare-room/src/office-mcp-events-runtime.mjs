// Package I: the MCP Events pieces composed for one tenant's real-seat Test room,
// ready for a runtime to host. Default off; imported by no runtime, server or
// Docker entry point yet (the ops wiring is a later, separate change).
//
// It makes no network connection and chooses no transport of its own: the caller
// must inject both the HTTPS transport and the DNS resolver (G3's pinned ones in a
// real runtime, fakes in tests). No key is read here: the 32-byte sealing key for
// this tenant's signing secrets is passed in by the caller, who keeps it in an
// owner-only file.
//
//   route     -> createOfficeMcpGateway({ ..., events: route })
//   kick()    -> call after the Office write commits (the outbox's post-commit kick)
//   tick()    -> one sweep of Dot's inbox (emits reports) and one delivery pass
//   start()/stop() -> a loop of tick() every intervalMs, woken early by kick()

import { createOfficeMcpEvents, createSecretBox } from "./office-mcp-events.mjs";
import { createCallbackVerifier, createCompletionEmitter, createDeliveryWorker, createDestinationGuard, createReplay }
  from "./office-mcp-events-delivery.mjs";
import { createOfficeMcpEventsRoute } from "./office-mcp-events-route.mjs";
import { createEventsSeatAuthority } from "./office-mcp-events-seat-authority.mjs";
import { createCommittedReportCheck, createCompletionSource } from "./office-mcp-events-source.mjs";

const count = (value, min) => Number.isSafeInteger(value) && value >= min;

/**
 * createOfficeMcpEventsRuntime({ enabled, killSwitch, tenant, environment, officeId, roomId, openStore, checkpoint,
 *   eventsBackend, sealingKey, transport, resolve, limits: { events, delivery, batchSize, intervalMs }, now, sleep, random,
 *   callbackUrlMode })
 * callbackUrlMode: "test_plaintext" (default, the synthetic Test fixtures) or "sealed" (the callback URL is stored only
 * sealed; required before any real callback). See office-mcp-events.mjs.
 */
export function createOfficeMcpEventsRuntime({ enabled = false, killSwitch, tenant, environment, officeId, roomId, openStore, checkpoint,
  eventsBackend, sealingKey, transport, resolve, limits, now, sleep, random, callbackUrlMode = "test_plaintext" } = {}) {
  if (typeof transport?.post !== "function" || typeof resolve !== "function") {
    throw new TypeError("An injected transport and resolver are required; none is chosen here");
  }
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof sleep !== "function") {
    throw new TypeError("A kill switch, clock and sleep are required");
  }
  if (!count(limits?.batchSize, 1) || limits.batchSize > 100 || !count(limits?.intervalMs, 1000) || limits.intervalMs > 3600000) {
    throw new TypeError("Undecided limit: batchSize (1-100) and intervalMs (1 s - 1 h)");
  }
  const room = { tenant, environment, officeId, roomId };
  const extra = random === undefined ? {} : { random };
  const secretBox = createSecretBox(sealingKey);
  const guard = createDestinationGuard({ resolve });
  const verifier = createCallbackVerifier({ transport, guard, now, sleep, ...extra,
    limits: { timeoutMs: limits.delivery.timeoutMs, maxResponseBytes: limits.delivery.maxResponseBytes } });
  const authority = createEventsSeatAuthority({ enabled, openStore, checkpoint, ...room, now });
  const events = createOfficeMcpEvents({ enabled, killSwitch, backend: eventsBackend, secretBox, verifier, authority,
    replay: createReplay({ now }), ...room, limits: limits.events, now, callbackUrlMode });
  const route = createOfficeMcpEventsRoute({ events, binding: room });
  const confirmCommitted = createCommittedReportCheck({ enabled, openStore, ...room });
  const emitter = createCompletionEmitter({ enabled, killSwitch, backend: eventsBackend, confirmCommitted, ...room, now, ...extra });
  const source = createCompletionSource({ enabled, openStore, backend: eventsBackend, emitter, ...room, batchSize: limits.batchSize });
  const worker = createDeliveryWorker({ enabled, killSwitch, backend: eventsBackend, secretBox, transport, guard, authority, ...room,
    limits: limits.delivery, now, sleep, ...extra, callbackUrlMode });

  let chain = Promise.resolve();
  /** One sweep, then one delivery pass; ticks never overlap. A failed sweep still lets delivery run. */
  function tick() {
    const next = chain.then(async () => {
      let swept;
      try { swept = await source.sweep(); } catch (error) { swept = { error: error?.code ?? "E_SOURCE" }; }
      const delivered = await worker.runOnce();
      return { swept, delivered };
    });
    chain = next.catch(() => {});
    return next;
  }

  let loop = null, stopping = null, wake = null;
  function kick() { wake?.abort(); }
  function start() {
    if (loop) return loop;
    stopping = new AbortController();
    loop = (async () => {
      while (!stopping.signal.aborted) {
        await tick().catch(() => {});
        if (stopping.signal.aborted) break;
        wake = new AbortController();
        const both = AbortSignal.any([wake.signal, stopping.signal]);
        await sleep(limits.intervalMs, both);
      }
    })();
    return loop;
  }
  async function stop() {
    if (!loop) return;
    stopping.abort();
    await loop;
    loop = null;
  }
  return Object.freeze({ route, events, authority, emitter, source, worker, tick, kick, start, stop,
    stats: () => ({ events: events.stats(), emitter: emitter.stats(), worker: worker.stats() }) });
}
