import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createSyntheticQuotaPgView } from "../src/office-quota-pg.mjs";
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
});
