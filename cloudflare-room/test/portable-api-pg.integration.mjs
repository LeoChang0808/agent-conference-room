import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { createPortableApiServer } from "../src/portable-api-server.mjs";
import { createPortablePgReadinessProbe } from "../src/portable-api-pg-readiness.mjs";
import { createOfficeRoomAuthTaskPgFixture, createOfficeRoomTaskPgFixture, createSyntheticRoomContextSource }
  from "../src/office-room-task-pg-fixture.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql) {
  const client = await pool.connect();
  try { return await client.query(sql); }
  finally { client.release(); }
}

const limits = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const write = (type, expectedVersion, payload = {}) => ({
  schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1,
  eventId: "e" + expectedVersion, expectedVersion, type, payload,
});
const created = write("task.created", 0, {
  title: "Synthetic HTTP task", assignee: "claude", dependsOn: [],
  acceptance: [{ id: "c", check: "inspect", evidence: "rows" }],
});
const reported = write("task.reported", 3, {
  checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [],
});

async function call(origin, path, input, selector) {
  const headers = input === undefined ? {} : { "Content-Type": "application/json" };
  if (selector !== undefined) headers.Authorization = selector;
  const response = await fetch(origin + path, {
    method: input === undefined ? "GET" : "POST", headers,
    body: input === undefined ? undefined : JSON.stringify(input),
    signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

test("portable HTTP over private PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set(), servers = new Set();
  const track = pool => { pools.add(pool); return pool; };
  async function closeAll(resources, close) {
    const results = await Promise.allSettled([...resources].map(async resource => {
      resources.delete(resource);
      await close(resource);
    }));
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Could not close synthetic HTTP/PG resources");
  }
  const closePools = () => closeAll(pools, pool => pool.end());
  const closeServers = () => closeAll(servers, server => server.close());
  t.after(async () => {
    try { await closeServers(); }
    finally {
      try { await closePools(); }
      finally { await cluster.remove(); }
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await closePools();
  const openPools = () => [track(cluster.pool()), track(cluster.pool())];
  let pair = openPools();

  const options = (pool, roomId = "room-syn-a") => ({
    pool, roomId, environment: "test", officeId: "office-syn-a", enabled: true,
    now: () => 1000, limits,
  });

  async function serve(pool, mappings) {
    const contexts = createSyntheticRoomContextSource();
    const selectors = new Map(Object.entries(mappings).map(([selector, principal]) => [selector, contexts.issue(principal)]));
    const server = createPortableApiServer({
      probeReadiness: createPortablePgReadinessProbe({ pool }), readinessTimeoutMs: 800,
      syntheticEnabled: true, roomGate: createOfficeRoomAuthTaskPgFixture({ ...options(pool), contexts }),
      resolveContext: selector => selectors.get(selector),
    });
    servers.add(server);
    return server.start();
  }

  const unavailable = { status: 503, body: { status: "unavailable" } };
  const ready = { status: 200, body: { status: "ok" } };
  let origins = await Promise.all(pair.map(pool => serve(pool, {})));
  await t.test("readiness checks actual column types and keys without migrating", async () => {
    assert.deepEqual(await call(origins[0], "/healthz"), ready);
    assert.deepEqual(await call(origins[0], "/readyz"), unavailable);
    const missing = await query(pair[0], "SELECT (to_regnamespace('office_synthetic') IS NULL)::text AS absent");
    assert.equal(missing.rows[0].absent, "true");

    const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean)) {
      await query(pair[0], sql);
    }
    for (const origin of origins) assert.deepEqual(await call(origin, "/readyz"), ready);

    await query(pair[0], "ALTER TABLE office_synthetic.room_records ALTER COLUMN value TYPE jsonb USING value::jsonb");
    assert.deepEqual(await call(origins[1], "/readyz"), unavailable);
    await query(pair[0], "ALTER TABLE office_synthetic.room_records ALTER COLUMN value TYPE json USING value::json");

    await query(pair[0], "ALTER TABLE office_synthetic.room_records DROP CONSTRAINT room_records_pkey");
    assert.deepEqual(await call(origins[1], "/readyz"), unavailable);
    await query(pair[0], "ALTER TABLE office_synthetic.room_records ADD PRIMARY KEY (environment, office_id, room_id, record)");
    assert.deepEqual(await call(origins[1], "/readyz"), ready);
  });

  await t.test("abort and SQL timeout release the probe connection", async () => {
    const pool = track(cluster.pool(1));
    const controller = new AbortController();
    controller.abort();
    const probe = createPortablePgReadinessProbe({ pool });
    assert.equal(await probe({ signal: controller.signal }), false);
    assert.equal(await probe(), true);

    let timeoutCode;
    const slowPool = { async connect() {
      const client = await pool.connect();
      return {
        on: (...args) => client.on(...args),
        off: (...args) => client.off(...args),
        release: destroy => client.release(destroy),
        async query(sql) {
          if (!sql.startsWith("\nWITH relations")) return client.query(sql);
          try { return await client.query("SELECT pg_sleep(1)"); }
          catch (error) { timeoutCode = error.code; throw error; }
        },
      };
    } };
    assert.equal(await createPortablePgReadinessProbe({ pool: slowPool })(), false);
    assert.equal(timeoutCode, "57014");
    // With max one client this fails if the timed-out probe kept its checkout.
    assert.equal(await probe(), true);
  });

  const principals = {};
  let savedReport;
  const snapshot = async () => (await query(pair[0], `
    SELECT record, value::text AS value FROM office_synthetic.room_records
    WHERE room_id = 'room-syn-a' AND record !~ '^audit[:-]'
    ORDER BY record`)).rows;
  await t.test("two HTTP replicas share task writes and recheck scoped grants", async () => {
    const setup = createOfficeRoomTaskPgFixture(options(pair[0]));
    const foreign = createOfficeRoomTaskPgFixture(options(pair[1], "room-syn-b"));
    for (const seat of ["dot", "claude"]) {
      principals[seat] = await setup.putGrant({ grantRef: "grant-syn-" + seat, kind: "agent", seat, expiresAt: 60000 });
    }
    const foreignPrincipal = await foreign.putGrant({ grantRef: "grant-syn-dot", kind: "agent", seat: "dot", expiresAt: 60000 });
    await closeServers();
    origins = await Promise.all(pair.map(pool => serve(pool, { ...principals, foreign: foreignPrincipal })));
    const [a, b] = origins, path = "/v1/tasks/write";
    const read = "/v1/tasks/read";
    const before = await snapshot();
    assert.equal((await call(a, path, created)).status, 401);
    assert.equal((await call(b, path, created, "foreign")).status, 403);
    assert.deepEqual(await snapshot(), before);
    assert.equal((await call(a, path, created, "dot")).status, 200);
    assert.equal((await call(b, read, { taskId: "t" }, "claude")).body.title, created.payload.title);
    assert.equal((await call(b, path, write("task.acknowledged", 1), "claude")).status, 200);
    assert.equal((await call(a, path, write("task.started", 2), "claude")).status, 200);
    const result = await call(b, path, reported, "claude");
    assert.equal(result.status, 200);
    assert.equal(result.body.task.state, "reported");
    savedReport = result.body;

    const committed = await snapshot();
    assert.deepEqual(await call(a, path, reported, "claude"), result);
    assert.deepEqual(await snapshot(), committed);
    await setup.revokeGrant({ grantRef: principals.claude.grantRef });
    const revoked = await snapshot();
    assert.equal((await call(b, path, reported, "claude")).status, 403);
    assert.equal((await call(a, read, { taskId: "t" }, "claude")).status, 403);
    assert.deepEqual(await snapshot(), revoked);
  });

  await t.test("stopped DB fails readiness and restarted replicas read committed state", async () => {
    const { rows } = await query(pair[0], "SHOW data_directory");
    const data = rows[0].data_directory, dir = dirname(data);
    const pgCtl = join(process.env.ROOM_PG_BIN, "pg_ctl");
    const run = args => execFileSync(pgCtl, ["-D", data, "-w", ...args], { stdio: "ignore" });

    await closeServers();
    await closePools();
    // Same private cluster, stopped with no existing client connections.
    run(["-m", "immediate", "stop"]);
    try {
      pair = openPools();
      origins = await Promise.all(pair.map(pool => serve(pool, {})));
      for (const origin of origins) {
        assert.deepEqual(await call(origin, "/healthz"), ready);
        assert.deepEqual(await call(origin, "/readyz"), unavailable);
      }
    } finally {
      run(["-l", join(dir, "log"), "-o", `-h '' -k '${dir}' -p 5432`, "start"]);
    }

    await closeServers();
    await closePools();
    pair = openPools();
    origins = await Promise.all(pair.map(pool => serve(pool, { "dot-after": principals.dot, "revoked-after": principals.claude })));
    for (const origin of origins) {
      assert.deepEqual(await call(origin, "/readyz"), ready);
      assert.equal((await call(origin, "/v1/tasks/read", { taskId: "t" }, "dot")).status, 401);
      assert.equal((await call(origin, "/v1/tasks/read", { taskId: "t" }, "revoked-after")).status, 403);
      const event = await call(origin, "/v1/events/read", { taskId: "t", attempt: 1, eventId: "e3" }, "dot-after");
      assert.deepEqual(event, { status: 200, body: savedReport.event });
    }
  });
  await t.test("immediate stop during pending transaction and readiness queries releases both checkouts", async () => {
    const before = await snapshot();
    const released = [];
    const transactionPool = track(cluster.pool(1)), readinessPool = track(cluster.pool(1));
    function observed(pool, label, matches) {
      return { async connect() {
        const client = await pool.connect();
        return {
          on: (...args) => client.on(...args),
          off: (...args) => client.off(...args),
          release(destroy) {
            released.push([label, destroy]);
            client.release(destroy);
          },
          query(sql, values) {
            if (matches(sql)) return client.query(`SELECT pg_sleep(5) /* synthetic-outage-${label} */`);
            // Only the fault query gets a longer test budget so the observer can see it.
            if (label === "probe" && sql.startsWith("SET LOCAL statement_timeout")) {
              return client.query("SET LOCAL statement_timeout = '5s'");
            }
            return client.query(sql, values);
          },
        };
      } };
    }

    const port = createPgRoomStoragePort(options(observed(transactionPool, "write", sql => sql.startsWith("SELECT value::text"))));
    const probe = createPortablePgReadinessProbe({ pool: observed(readinessPool, "probe", sql => sql.startsWith("\nWITH relations")) });
    const transaction = port.transaction(async tx => {
      await tx.put("seq", 999);
      await tx.get("seq");
    });
    const readiness = probe();
    const outcomes = Promise.allSettled([transaction, readiness]);
    let stopped = false;
    try {
      const deadline = performance.now() + 2000;
      let active = 0;
      do {
        const { rows } = await query(pair[0], `SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'active' AND wait_event = 'PgSleep'
            AND query IN ('SELECT pg_sleep(5) /* synthetic-outage-write */',
                          'SELECT pg_sleep(5) /* synthetic-outage-probe */')`);
        active = Number(rows[0].n);
        if (active === 2) break;
        await delay(10);
      } while (performance.now() < deadline);
      assert.equal(active, 2, "Both checked-out clients must be waiting inside PostgreSQL before the stop");
      cluster.stop();
      stopped = true;
      const [writeResult, probeResult] = await outcomes;
      assert.equal(writeResult.status, "rejected");
      assert.deepEqual(probeResult, { status: "fulfilled", value: false });
      assert.deepEqual(released.sort(), [["probe", true], ["write", true]]);
      assert.deepEqual(await call(origins[0], "/readyz"), unavailable);
    } finally {
      await outcomes;
      if (stopped) cluster.start();
    }

    assert.equal(await createPortablePgReadinessProbe({ pool: readinessPool })(), true);
    const recovered = createPgRoomStoragePort(options(transactionPool));
    assert.equal(await recovered.transaction(tx => tx.get("seq")), 4);
    assert.deepEqual(await snapshot(), before);
    const replay = await call(origins[0], "/v1/tasks/write", created, "dot-after");
    assert.equal(replay.status, 200);
    assert.equal(replay.body.event.seq, 1);
    assert.deepEqual(await call(origins[1], "/v1/tasks/write", created, "dot-after"), replay);
    assert.deepEqual(await snapshot(), before);
    const { rows } = await query(pair[0], `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
    assert.equal(rows[0].n, "0");
  });

});
