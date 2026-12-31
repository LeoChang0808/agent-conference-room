import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createSyntheticQuotaPgIngest, createSyntheticQuotaPgView } from "../src/office-quota-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); }
  finally { client.release(); }
}

test("synthetic quota repository over private PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  async function closePools() {
    const closing = [...pools];
    pools.clear();
    const results = await Promise.allSettled(closing.map(async pool => pool.end()));
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Quota test pool cleanup failed");
  }
  t.after(async () => {
    try { await closePools(); }
    finally { await cluster.remove(); }
  });
  await query(track(cluster.admin()), "CREATE DATABASE office_synthetic_test");
  await closePools();
  let pool = track(cluster.pool());
  const schema = await readFile(new URL("../schema/office-quota-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);

  const scope = { environment: "test", officeId: "office-syn-a", workspace: "personal",
    accountId: "account-syn-a", connectionId: "connection-syn-a", provider: "provider-syn-a",
    seat: "dot", billing: "subscription", poolId: "pool-syn-a" };
  const unknown = { synthetic: true, status: "unknown", windows: [] };
  const read = async binding => {
    const context = Object.freeze({});
    return createSyntheticQuotaPgView({ pool, scope: binding, resolveContext: key => key === context ? binding : undefined,
      now: () => "2030-01-01T04:30:00Z", enabled: true }).read(context);
  };
  // All writes below occur only in the test harness; there is no ingestion API.
  const seed = (binding, remaining, source = "official", window = "short", overrides = {}) =>
    query(pool, "INSERT INTO office_quota_synthetic.readings VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)",
      [...Object.values(binding), window, source, JSON.stringify({ readingId: "reading-a", unit: "percent",
        limit: 100, remaining, observedAt: "2030-01-01T04:00:00Z", staleAfter: "2030-01-01T05:00:00Z",
        resetKind: "none", resetsAt: null, ...overrides })]);

  await t.test("exact persisted scope isolates each authorized identity and survives restart", async () => {
    assert.deepEqual(await read(scope), unknown);
    await seed(scope, 40);
    await seed(scope, 30, "lead_self_report");
    await seed(scope, 0, "official", "weekly");
    for (const change of [{ workspace: "company" }, { accountId: "account-syn-b" }, { officeId: "office-syn-b" },
      { connectionId: "connection-syn-b" }, { seat: "grok" }, { provider: "provider-syn-b" }, { billing: "api" }, { poolId: "pool-syn-b" }]) {
      const other = { ...scope, ...change };
      assert.deepEqual(await read(other), unknown);
      await seed(other, 99);
      assert.equal((await read(other)).windows[0].primary.remaining, 99);
      assert.equal((await read(scope)).windows[0].primary.remaining, 40);
    }
    await assert.rejects(seed({ ...scope, environment: "production" }, 80), { code: "23514" });
    const before = await read(scope);
    assert.equal(before.windows.length, 2);
    assert.equal(before.windows[0].sourceDisagreement.present, true);
    assert.equal(before.windows[1].primary.exhausted, true);
    await closePools();
    cluster.restart();
    pool = track(cluster.pool());
    assert.deepEqual(await read(scope), before);
  });

  await t.test("stopped database returns unknown and the same pool reads after recovery", async () => {
    const before = await read(scope);
    assert.equal(before.status, "read");
    cluster.stop();
    try {
      assert.deepEqual(await read(scope), unknown);
    } finally {
      cluster.start();
    }
    assert.deepEqual(await read(scope), before);
    const { rows } = await query(pool, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
    assert.equal(rows[0].n, "0");
  });

  await t.test("malformed stored evidence fails closed without rewriting it", async () => {
    await seed(scope, 50, "manual_snapshot", "bad", { observedAt: "invalid" });
    const sql = "SELECT reading::text AS reading FROM office_quota_synthetic.readings WHERE window_id = 'bad'";
    const before = (await query(pool, sql)).rows;
    assert.deepEqual(await read(scope), unknown);
    assert.deepEqual((await query(pool, sql)).rows, before);
  });
  const ingestionScope = { ...scope, poolId: "pool-syn-ingestion" };
  const observation = (windowId = "short", remaining = 20, observedAt = "2030-01-01T04:00:00Z") =>
    ({ windowId, reading: { readingId: "reading-a", unit: "percent", limit: 100, remaining, observedAt,
      staleAfter: "2030-01-01T05:00:00Z", resetKind: "none", resetsAt: null } });
  function writer(backend, sourceKind = "official", binding = ingestionScope, target = ingestionScope) {
    const context = Object.freeze({});
    const ingest = createSyntheticQuotaPgIngest({ pool: backend, scope: target, sourceKind, enabled: true,
      resolveContext: key => key === context ? { ...binding, sourceKind } : undefined,
      now: () => "2030-01-01T04:30:00Z", maxObservationAgeMs: 3600000 });
    return input => ingest.submit(context, input);
  }

  await t.test("concurrent evidence writes enforce ordering, provenance and the shared window cap", async () => {
    const otherPool = track(cluster.pool());
    const a = writer(pool), b = writer(otherPool);
    const variants = [observation(), observation("short", 30)];
    const results = await Promise.all([a(variants[0]), b(variants[1])]);
    assert.deepEqual(results.map(result => result.status).sort(), ["rejected", "stored"]);
    assert.equal(results.find(result => result.status === "rejected").reason, "conflict");
    const winner = variants[results.findIndex(result => result.status === "stored")];
    assert.deepEqual(await b({ ...winner, reading: { ...winner.reading, observedAt: "2030-01-01T12:00:00+08:00" } }),
      { status: "unchanged" });
    assert.equal((await a(observation("short", 15, "2030-01-01T03:59:59Z"))).reason, "older");
    assert.equal((await a(observation("other", 15, "2030-01-01T03:29:59Z"))).reason, "too_old");
    assert.deepEqual(await a(observation("short", 10, "2030-01-01T04:10:00Z")), { status: "stored" });
    const self = writer(otherPool, "lead_self_report");
    assert.deepEqual(await self(observation()), { status: "stored" });
    const projected = (await read(ingestionScope)).windows[0];
    assert.equal(projected.primary.remaining, 10);
    assert.equal(projected.readings.length, 2);
    assert.equal(projected.sourceDisagreement.present, true);
    for (const field of Object.keys(ingestionScope)) {
      const foreign = { ...ingestionScope, [field]: ingestionScope[field] + "-foreign" };
      assert.equal((await writer(otherPool, "official", foreign)(observation("forged"))).reason, "forbidden", field);
    }
    for (let i = 0; i < 6; i++) assert.equal((await a(observation("w" + i))).status, "stored");
    const capped = await Promise.all([a(observation("extra-a")), self(observation("extra-b"))]);
    assert.deepEqual(capped.map(result => result.status).sort(), ["rejected", "stored"]);
    assert.equal(capped.find(result => result.status === "rejected").reason, "window_limit");
    assert.equal((await read(ingestionScope)).windows.length, 8);
  });

  await t.test("rollback and real outage preserve the previous reading and permit exact replay after restart", async () => {
    const prior = await read(ingestionScope);
    const modified = observation("short", 5, "2030-01-01T04:15:00Z");
    const faultPool = { async connect() {
      const client = await pool.connect();
      return {
        on: (...args) => client.on(...args), off: (...args) => client.off(...args),
        release: destroy => client.release(destroy),
        async query(sql, values) {
          const result = await client.query(sql, values);
          if (sql.startsWith("INSERT INTO office_quota_synthetic.readings")) throw new Error("Fault after staging write");
          return result;
        },
      };
    } };
    assert.deepEqual(await writer(faultPool)(modified), { status: "unavailable" });
    assert.deepEqual(await read(ingestionScope), prior);
    cluster.stop();
    try {
      assert.deepEqual(await writer(pool)(modified), { status: "unavailable" });
      assert.deepEqual(await read(ingestionScope), unknown);
    } finally { cluster.start(); }
    assert.deepEqual(await read(ingestionScope), prior);
    assert.deepEqual(await writer(pool)(modified), { status: "stored" });
    await closePools();
    cluster.restart();
    pool = track(cluster.pool());
    assert.deepEqual(await writer(pool)(modified), { status: "unchanged" });
    const { windows } = await read(ingestionScope);
    assert.equal(windows.find(window => window.windowId === "short").primary.remaining, 5);
    const { rows } = await query(pool, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
    assert.equal(rows[0].n, "0");
  });

  await t.test("corruption in another source and window blocks every write to that pool only", async () => {
    const damaged = { ...ingestionScope, poolId: "pool-syn-damaged" };
    const healthy = { ...ingestionScope, poolId: "pool-syn-healthy" };
    await seed(damaged, 40);
    await seed(damaged, 30, "manual_snapshot", "other", { observedAt: "bad" });
    const state = () => query(pool, `SELECT window_id, source_kind, reading::text, xmin::text AS revision
      FROM office_quota_synthetic.readings WHERE pool_id = $1 ORDER BY window_id, source_kind`, [damaged.poolId]);
    const before = (await state()).rows;
    assert.deepEqual(await read(damaged), unknown);
    const submit = writer(pool, "official", damaged, damaged);
    assert.deepEqual(await submit(observation("short", 5, "2030-01-01T04:15:00Z")), { status: "unavailable" });
    assert.deepEqual(await submit(observation("new")), { status: "unavailable" });
    assert.deepEqual((await state()).rows, before);
    assert.deepEqual(await writer(pool, "official", healthy, healthy)(observation()), { status: "stored" });
    assert.equal((await read(healthy)).windows[0].primary.remaining, 20);
  });

  await t.test("a lost response after actual COMMIT replays without a second logical write", async () => {
    const binding = { ...ingestionScope, poolId: "pool-syn-uncertain" };
    let committed = false;
    const lostReply = { async connect() {
      const client = await pool.connect();
      return {
        on: (...args) => client.on(...args), off: (...args) => client.off(...args),
        release: destroy => client.release(destroy),
        async query(sql, values) {
          const result = await client.query(sql, values);
          if (sql === "COMMIT" && result.command === "COMMIT") {
            committed = true;
            throw new Error("Synthetic lost response after committed write");
          }
          return result;
        },
      };
    } };
    const input = observation();
    assert.deepEqual(await writer(lostReply, "official", binding, binding)(input), { status: "unavailable" });
    assert.equal(committed, true);
    const rows = async () => (await query(pool, `SELECT reading::text, xmin::text AS revision
      FROM office_quota_synthetic.readings WHERE pool_id = $1`, [binding.poolId])).rows;
    const before = await rows();
    assert.equal(before.length, 1);
    assert.equal((await read(binding)).windows[0].primary.remaining, 20);
    assert.deepEqual(await writer(pool, "official", binding, binding)(input), { status: "unchanged" });
    assert.deepEqual(await rows(), before);
  });

});
