import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createSyntheticQuotaPgIngest } from "../src/office-quota-pg.mjs";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { exerciseOfficePreview } from "./support/office-preview-scenario.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql) {
  const client = await pool.connect();
  try { return await client.query(sql); }
  finally { client.release(); }
}

test("Office preview over disposable PostgreSQL on the same listener through outage and recovery", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      const results = await Promise.allSettled([...pools].map(async pool => pool.end()));
      if (results.some(result => result.status === "rejected")) throw new Error("PG pool close failed");
    } finally { await cluster.remove(); }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  const pool = track(cluster.pool());
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);
  const quotaSchema = await readFile(new URL("../schema/office-quota-postgres.sql", import.meta.url), "utf8");
  for (const sql of quotaSchema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);
  const now = () => "2030-01-01T04:30:00Z";
  const contexts = new WeakMap();
  const resolveContext = key => contexts.get(key);
  const dot = { environment: "test", officeId: "office-syn-a", workspace: "personal", accountId: "account-syn-a",
    connectionId: "connection-syn-a", provider: "provider-syn-a", seat: "dot", billing: "subscription", poolId: "pool-syn-a" };
  const cards = [dot, { ...dot, billing: "api", poolId: "pool-syn-b" },
    { ...dot, seat: "claude", accountId: "account-syn-b", poolId: "pool-syn-c" }].map(scope => {
    const context = {};
    contexts.set(context, scope);
    const windowLabels = scope === dot ? { "window-private-a": "five_hour", "window-private-b": "weekly" } : undefined;
    return { scope, context, windowLabels };
  });
  async function seed(scope, sourceKind, windowId, fields) {
    const context = {};
    contexts.set(context, { ...scope, sourceKind });
    const writer = createSyntheticQuotaPgIngest({ scope, sourceKind, pool, now, resolveContext,
      maxObservationAgeMs: 3600000, enabled: true });
    assert.deepEqual(await writer.submit(context, { windowId, reading: {
      readingId: "reading-private", unit: "percent", limit: 100, remaining: 40, observedAt: "2030-01-01T04:00:00Z",
      staleAfter: "2030-01-01T05:00:00Z", resetKind: "rolling", resetsAt: "2030-01-01T06:00:00Z", ...fields,
    } }), { status: "stored" });
  }
  await seed(dot, "official", "window-private-a", {});
  await seed(dot, "lead_self_report", "window-private-a", { remaining: 0 });
  await seed(dot, "manual_snapshot", "window-private-b", { staleAfter: "2030-01-01T04:30:00Z" });
  await seed(dot, "official", "window-private-c", { staleAfter: null });
  await seed(dot, "official", "window-private-d", { remaining: null });
  await seed({ ...dot, workspace: "company" }, "official", "window-private-a", { remaining: 99 });
  await seed({ ...dot, accountId: "account-syn-unmapped" }, "official", "window-private-a", { remaining: 98 });
  await seed(cards[1].scope, "official", "window-private-api", { remaining: 12 });
  const quotaFixture = {
    config: { workspace: "personal", cards, pool, resolveContext, now },
    check(result) {
      assert.deepEqual(result.map(({ seat, billing, workspace }) => [seat, billing, workspace]), [
        ["dot", "subscription", "personal"], ["dot", "api", "personal"], ["claude", "subscription", "personal"],
      ]);
      assert.deepEqual(result[0].windows.map(window => window.readings.map(row => [row.source, row.state, row.exhausted, row.remaining])), [
        [["lead_self_report", "known", true, 0], ["official", "known", false, 40]],
        [["manual_snapshot", "stale", false, 40]], [["official", "freshness_unknown", false, 40]],
        [["official", "unknown", false, null]],
      ]);
      assert.deepEqual(result[1].windows.map(window => window.readings.map(row => row.remaining)), [[12]]);
      assert.deepEqual(result[2].windows, []);
      assert.deepEqual(result[0].windows.map(window => window.label), ["five_hour", "weekly", null, null]);
      assert.deepEqual(result[0].windows[0].readings.map(reading => reading.observedAt),
        ["2030-01-01T04:00:00.000Z", "2030-01-01T04:00:00.000Z"]);
      assert.equal(result.some(card => card.seat === "grok"), false);
    },
    async duringOutage(work) {
      await query(pool, "ALTER TABLE office_quota_synthetic.readings RENAME TO hidden_readings");
      try { await work(); }
      finally { await query(pool, "ALTER TABLE office_quota_synthetic.hidden_readings RENAME TO readings"); }
    },
  };
  await t.test("shared read-only HTTP contract", child => exerciseOfficePreview(child,
    scope => createPgRoomStoragePort({ ...scope, pool }), async work => {
      cluster.stop();
      try { await work(); }
      finally { cluster.start(); }
    }, quotaFixture));
});
