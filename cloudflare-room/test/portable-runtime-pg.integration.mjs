// The whole synthetic runtime end to end: real loopback HTTP, a real private
// PostgreSQL with separate API and worker pools, and the worker running itself.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPortableRuntime } from "../src/portable-runtime.mjs";
import { call, flow, STEPS } from "./support/runtime-client.mjs";
import { identities } from "./support/runtime-harness.mjs";
import { RUNTIME } from "./support/runtime-settings.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}
async function until(condition, label) {
  const end = performance.now() + 8000;
  while (!await condition()) {
    assert.ok(performance.now() < end, "Not reached: " + label);
    await delay(20);
  }
}
/** The worker's timers fire only when the test lets scheduled time pass. */
function scheduler() {
  const timers = new Set();
  const clock = {
    value: Date.parse("2030-01-01T00:00:00Z"), sleeps: 0,
    now: () => clock.value,
    sleep: (ms, signal) => new Promise(resolve => {
      if (signal.aborted) return resolve();
      clock.sleeps++;
      const timer = { at: clock.value + ms, fire: () => { timers.delete(timer); resolve(); } };
      signal.addEventListener("abort", timer.fire, { once: true });
      timers.add(timer);
    }),
    pass(ms = RUNTIME.workerLimits.idleIntervalMs) {
      clock.value += ms;
      for (const timer of [...timers]) if (timer.at <= clock.value) timer.fire();
    },
  };
  return clock;
}
/** A pool whose queries can be held, to keep a request in flight. */
function held(pool) {
  const wrapper = {
    gate: null, waiting: 0,
    async connect() {
      const client = await pool.connect();
      return { on: (...a) => client.on?.(...a), off: (...a) => client.off?.(...a), release: destroy => client.release(destroy),
        async query(sql, values) {
          if (wrapper.gate && sql.startsWith("BEGIN ISOLATION")) { wrapper.waiting++; await wrapper.gate; }
          return client.query(sql, values);
        } };
    },
    end: () => pool.end(),
  };
  return wrapper;
}

test("the synthetic runtime end to end", async t => {
  const cluster = await startCluster();
  const live = new Set();
  const track = pool => { live.add(pool); return pool; };
  const runtimes = new Set();
  let down = false;
  t.after(async () => {
    try {
      if (down) cluster.start();
      await Promise.allSettled([...runtimes].map(runtime => runtime.stop({ abort: true })));
      await Promise.allSettled([...live].map(pool => pool.end()));
    } finally {
      await cluster.remove();
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  live.delete(admin);
  const observer = track(cluster.pool(2));
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  const migrate = async () => {
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(observer, sql);
  };
  /** Stored records of one room, or how many there are of each delivery marker. */
  const records = async (room = "a") => {
    const { rows } = await query(observer, "SELECT record, value::text AS value FROM office_synthetic.room_records WHERE room_id = $1",
      ["room-syn-" + room]);
    return Object.fromEntries(rows.map(row => [row.record, JSON.parse(row.value)]));
  };
  const marks = async room => {
    const keys = Object.keys(await records(room));
    return ["receipt:", "start:", "ready:"].map(prefix => keys.filter(key => key.startsWith(prefix)).length);
  };
  const clock = scheduler();
  async function launch(who, extra = {}) {
    const pools = [track(cluster.pool()), track(cluster.pool())];
    const runtime = createPortableRuntime({ ...RUNTIME, contexts: who.contexts, resolveContext: who.resolveContext,
      enabled: true, pool: pools[0], workerPool: pools[1], ownsPools: true, now: clock.now, sleep: clock.sleep, ...extra });
    runtimes.add(runtime);
    const { origin } = await runtime.start();
    return { runtime, origin };
  }
  const fresh = async () => {
    await query(observer, "DELETE FROM office_synthetic.room_records");
    await query(observer, "DELETE FROM office_synthetic.room_anchors");
    return identities(observer, clock.now);
  };
  /** Let scheduled time pass until the worker has produced the expected markers. */
  const settle = (expected, room) => until(async () => {
    clock.pass();
    return JSON.stringify(await marks(room)) === JSON.stringify(expected);
  }, "markers " + expected);
  const rounds = async count => {
    for (let i = 0; i < count; i++) {
      const before = clock.sleeps;
      clock.pass(RUNTIME.workerLimits.leaseMs);
      await until(() => clock.sleeps > before, "another worker round");
    }
  };
  const stop = async running => {
    await running.runtime.stop();
    runtimes.delete(running.runtime);
    await assert.rejects(fetch(running.origin + "/healthz"));
  };

  t.beforeEach(async () => {
    await Promise.all([...runtimes].map(runtime => runtime.stop({ abort: true })));
    runtimes.clear();
  });

  await t.test("a database without the schema fails closed, with nothing listening", async () => {
    const pool = track(cluster.pool());
    const runtime = createPortableRuntime({ ...RUNTIME, enabled: true, pool, ownsPools: true,
      contexts: { resolve: () => undefined }, resolveContext: () => undefined });
    await assert.rejects(runtime.start(), { code: "E_NOT_READY" });
    assert.equal(runtime.status().state, "failed");
    const tables = await query(observer, "SELECT count(*)::text AS n FROM pg_tables WHERE schemaname = 'office_synthetic'");
    assert.equal(tables.rows[0].n, "0");
  });
  await migrate();

  await t.test("two identities report over HTTP and the worker alone prepares it once", async () => {
    const who = await fresh();
    const running = await launch(who);
    assert.equal((await fetch(running.origin + "/readyz")).status, 200);
    await flow(running.origin, "a");
    await settle([3, 1, 1]);
    await rounds(3);
    assert.deepEqual(await marks("a"), [3, 1, 1]);
    assert.deepEqual(await marks("b"), [0, 0, 0]);
    const inbox = await call(running.origin, "dot-a", "/v1/inbox/read", { cursor: null, limit: 10 });
    assert.deepEqual(inbox.body.items.map(item => item.seq), [2, 3, 4]);
    // The other room sees none of it, and unknown callers get nothing.
    assert.equal((await call(running.origin, "dot-b", "/v1/tasks/read", { taskId: "t" })).status, 404);
    assert.equal((await call(running.origin, "dot-c", "/v1/tasks/read", { taskId: "t" })).status, 401);
    await stop(running);
  });

  await t.test("a lost or duplicated hint still leaves one marker", async () => {
    for (const transport of [async () => {}, async (message, receive) => { await receive(message); await receive(message); },
      async () => { throw new Error("Synthetic transport down"); }]) {
      const who = await fresh();
      const running = await launch(who, { transport });
      await flow(running.origin, "a");
      await until(async () => { clock.pass(); return (await marks("a"))[2] === 1; }, "ready");
      await rounds(4);
      const [receipts, starts, ready] = await marks("a");
      assert.deepEqual([starts, ready], [1, 1]);
      assert.ok(receipts === 1 || receipts === 3);
      await stop(running);
    }
  });

  await t.test("a database outage is visible, recovers, and repeats nothing", async () => {
    const who = await fresh();
    const running = await launch(who);
    await flow(running.origin, "a", 3);
    await settle([2, 0, 0]);
    cluster.stop();
    down = true;
    assert.equal((await fetch(running.origin + "/readyz")).status, 503);
    assert.equal((await fetch(running.origin + "/healthz")).status, 200);
    assert.equal((await call(running.origin, "claude-a", "/v1/tasks/write", STEPS[3][1])).status, 500);
    await rounds(2);
    assert.equal(running.runtime.status().state, "running");
    cluster.start();
    down = false;
    await until(async () => (await fetch(running.origin + "/readyz")).status === 200, "ready again");
    const task = await call(running.origin, "dot-a", "/v1/tasks/read", { taskId: "t" });
    assert.deepEqual([task.status, task.body.state, task.body.version], [200, "in_progress", 3]);
    // The same request after the outage, sent twice, commits once.
    const first = await call(running.origin, "claude-a", "/v1/tasks/write", STEPS[3][1]);
    const again = await call(running.origin, "claude-a", "/v1/tasks/write", STEPS[3][1]);
    assert.deepEqual([first.status, again.body], [200, first.body]);
    await settle([3, 1, 1]);
    const before = await records();
    await stop(running);
    // A new process over the same database reads it back and adds nothing.
    const restarted = await launch(who);
    await rounds(3);
    assert.equal((await call(restarted.origin, "dot-a", "/v1/tasks/read", { taskId: "t" })).body.state, "reported");
    for (const key of Object.keys(before).filter(key => /^(receipt|start|ready):/.test(key))) {
      assert.deepEqual((await records())[key], before[key]);
    }
    assert.deepEqual(await marks("a"), [3, 1, 1]);
    await stop(restarted);
  });

  await t.test("a revoked identity cannot start work, and a revoked recipient gets no marker", async () => {
    const who = await fresh();
    const running = await launch(who);
    await flow(running.origin, "a", 2);
    await who.rooms.a.revokeGrant({ grantRef: "grant-syn-claude" });
    assert.equal((await call(running.origin, "claude-a", "/v1/tasks/write", STEPS[2][1])).status, 403);
    assert.equal((await records())["task:t"].value.state, "acknowledged");
    await rounds(3);
    assert.deepEqual((await marks("a")).slice(1), [0, 0]);
    await stop(running);
  });

  await t.test("a recipient revoked after the report gets no receipt and no marker", async () => {
    const who = await fresh();
    // The worker is held off between rounds because its clock is not advanced.
    const before = clock.sleeps;
    const running = await launch(who);
    await until(() => clock.sleeps > before, "first round");
    await flow(running.origin, "b");
    await who.rooms.b.revokeGrant({ grantRef: "grant-syn-dot" });
    assert.equal((await call(running.origin, "dot-b", "/v1/tasks/read", { taskId: "t" })).status, 403);
    await rounds(3);
    assert.deepEqual(await marks("b"), [0, 0, 0]);
    assert.equal((await records("b"))["task:t"].value.state, "reported");
    await stop(running);
  });

  await t.test("stop drains the request in flight, then closes its pools", async () => {
    const who = await fresh();
    const apiPool = held(track(cluster.pool()));
    live.add(apiPool);
    const running = await launch(who, { pool: apiPool });
    let release;
    apiPool.gate = new Promise(resolve => { release = resolve; });
    const request = call(running.origin, "dot-a", "/v1/tasks/write", STEPS[0][1]);
    await until(() => apiPool.waiting === 1, "request in flight");
    let stopped = false;
    const stopping = running.runtime.stop().then(() => { stopped = true; });
    await delay(100);
    assert.equal(stopped, false);
    release();
    assert.equal((await request).status, 200);
    await stopping;
    runtimes.delete(running.runtime);
    await assert.rejects(fetch(running.origin + "/healthz"));
    const open = await query(observer, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`);
    assert.equal(open.rows[0].n, "0");
  });

  await t.test("abort ends a runtime whose delivery hint never returns", async () => {
    const who = await fresh();
    let hung = false;
    const running = await launch(who, { transport: () => { hung = true; return new Promise(() => {}); } });
    await flow(running.origin, "a");
    await until(() => { clock.pass(); return hung; }, "hung delivery");
    await running.runtime.stop({ abort: true });
    runtimes.delete(running.runtime);
    assert.deepEqual(await marks("a"), [0, 0, 0]);
  });

  await t.test("a separate process runs the flow and exits by itself", async () => {
    // The child creates its own grants, so it needs empty rooms.
    await query(observer, "DELETE FROM office_synthetic.room_records");
    await query(observer, "DELETE FROM office_synthetic.room_anchors");
    const script = fileURLToPath(new URL("./support/runtime-smoke.mjs", import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [script, cluster.host], { timeout: 30000 });
    assert.deepEqual(JSON.parse(stdout), { ready: 1, state: "stopped" });
  });
});
