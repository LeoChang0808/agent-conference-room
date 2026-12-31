// Lifecycle of the composition root with a scripted pool; no database.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createPortableRuntime } from "../src/portable-runtime.mjs";
import { createSyntheticRoomContextSource } from "../src/office-room-task-pg-fixture.mjs";
import { RUNTIME } from "./support/runtime-settings.mjs";

/** `ready` is what the schema query answers; "hang" never returns a client. */
function scripted(ready = "true") {
  const log = { connects: 0, ends: 0 };
  const pool = {
    async connect() {
      log.connects++;
      if (ready === "hang") return new Promise(() => {});
      if (ready === "down") throw new Error("Synthetic connection refused");
      return { release() {}, async query(sql) {
        return { command: sql.split(" ")[0], rowCount: 1, rows: sql.includes("AS ready") ? [{ ready }] : [] };
      } };
    },
    async end() { log.ends++; },
  };
  return { pool, log };
}
const settings = (pool, extra) => ({ ...RUNTIME, enabled: true, pool, contexts: createSyntheticRoomContextSource(),
  resolveContext: () => undefined, sleep: (_ms, signal) => new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })),
  ...extra });
const refused = origin => assert.rejects(fetch(origin + "/healthz"));

test("the default is health only and never connects", async () => {
  const { pool, log } = scripted();
  for (const enabled of [undefined, false, "true", 1]) {
    const runtime = createPortableRuntime({ pool, enabled });
    const { origin, mode } = await runtime.start();
    assert.equal(mode, "health-only");
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(origin + "/healthz")).status, 200);
    assert.equal((await fetch(origin + "/readyz")).status, 503);
    for (const path of ["/v1/tasks/write", "/v1/inbox/read"]) {
      assert.equal((await fetch(origin + path, { method: "POST", body: "{}" })).status, 404);
    }
    await runtime.stop();
    await refused(origin);
  }
  assert.deepEqual(log, { connects: 0, ends: 0 });
});

test("a database that is not ready fails the start, and only owned pools are ended", async () => {
  for (const ready of ["false", "down", "hang"]) {
    for (const ownsPools of [false, true]) {
      const { pool, log } = scripted(ready);
      const runtime = createPortableRuntime(settings(pool, { ownsPools, startTimeoutMs: 100 }));
      await assert.rejects(runtime.start(), { code: "E_NOT_READY" });
      assert.equal(runtime.status().state, "failed");
      assert.equal(log.ends, ownsPools ? 1 : 0);
      await runtime.stop();
      assert.equal(log.ends, ownsPools ? 1 : 0);
      // The readiness check is the only thing that may have used the database.
      assert.equal(log.connects, 1);
    }
  }
});

test("start runs once, stop is idempotent, and two pools are each ended once", async () => {
  const api = scripted(), background = scripted();
  const runtime = createPortableRuntime(settings(api.pool, { workerPool: background.pool, ownsPools: true }));
  const { origin, mode } = await runtime.start();
  assert.equal(mode, "synthetic");
  await assert.rejects(runtime.start(), { code: "E_ALREADY_STARTED" });
  assert.equal((await fetch(origin + "/readyz")).status, 200);
  const first = runtime.stop();
  assert.equal(runtime.stop(), first);
  await first;
  await refused(origin);
  assert.deepEqual([api.log.ends, background.log.ends, runtime.status().state], [1, 1, "stopped"]);
  await assert.rejects(runtime.start(), { code: "E_ALREADY_STARTED" });
});

test("stop before or during start leaves nothing listening", async () => {
  const early = scripted();
  const never = createPortableRuntime(settings(early.pool, { ownsPools: true }));
  await never.stop();
  assert.equal(early.log.ends, 1);
  await assert.rejects(never.start(), { code: "E_ALREADY_STARTED" });

  const during = scripted();
  const runtime = createPortableRuntime(settings(during.pool, { ownsPools: true }));
  const started = assert.rejects(runtime.start(), { code: "E_STOPPED" });
  await runtime.stop();
  await started;
  assert.deepEqual([during.log.ends, runtime.status().state], [1, "stopped"]);
});

test("a stop stage that hangs is reported by name", async () => {
  const { pool } = scripted();
  pool.end = () => new Promise(() => {});
  const runtime = createPortableRuntime(settings(pool, { ownsPools: true, stopTimeoutMs: 100 }));
  const { origin } = await runtime.start();
  await assert.rejects(runtime.stop(), { code: "E_STOP_TIMEOUT", stage: "pools" });
  await refused(origin);
});

test("a lost idle connection event does not end the process", async () => {
  const api = scripted(), background = scripted();
  const events = [new EventEmitter(), new EventEmitter()];
  [api, background].forEach((value, i) => { value.pool.on = events[i].on.bind(events[i]); });
  const runtime = createPortableRuntime(settings(api.pool, { workerPool: background.pool }));
  await runtime.start();
  // An EventEmitter throws on an "error" nobody listens to.
  for (const emitter of events) emitter.emit("error", new Error("Synthetic connection lost"));
  await runtime.stop();
  for (const emitter of events) emitter.emit("error", new Error("Synthetic connection lost"));
});

test("settings are checked before anything starts", () => {
  const { pool, log } = scripted();
  for (const change of [{ contexts: undefined }, { resolveContext: undefined }, { registry: [] }, { pool: undefined },
    { taskLimits: undefined }, { workerLimits: undefined }, { startTimeoutMs: 0 }, { stopTimeoutMs: 60001 }]) {
    assert.throws(() => createPortableRuntime(settings(pool, change)), TypeError, JSON.stringify(change));
  }
  assert.throws(() => createPortableRuntime({ pool: { connect() {} }, ownsPools: true }), TypeError);
  assert.equal(log.connects, 0);
});
