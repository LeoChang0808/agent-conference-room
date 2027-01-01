// G1 scenarios on a real, private, synthetic PostgreSQL (unix socket, no TCP port),
// plus persistence across a server restart and competing subscribers on two pools.
// Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgEventsBackend } from "../src/office-mcp-events-store-pg.mjs";
import { subscriptionKey } from "../src/office-mcp-events.mjs";
import { CASES, harness } from "./contracts/mcp-events-cases.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}

test("MCP Events subscriptions on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const live = new Set();
  const track = pool => { live.add(pool); return pool; };
  const endPools = async () => { await Promise.all([...live].map(pool => { live.delete(pool); return pool.end(); })); };
  t.after(async () => { try { await endPools(); } finally { await cluster.remove(); } });
  await query(track(cluster.admin()), "CREATE DATABASE office_synthetic_test");
  await endPools();
  let pools = [track(cluster.pool()), track(cluster.pool())];
  const schema = await readFile(new URL("../schema/office-mcp-events-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pools[0], sql);
  const reset = () => query(pools[0], "DELETE FROM office_mcp_events.records");

  for (const [name, run] of CASES) {
    await t.test("events: " + name, async () => {
      await reset();
      await run({ backend: () => createPgEventsBackend({ pool: pools[0] }) });
    });
  }

  await t.test("subscriptions and their sealed secrets survive a restart", async () => {
    await reset();
    const h = harness(createPgEventsBackend({ pool: pools[0] }));
    const id = (await h.sub(h.params())).result.id;
    const before = await h.get(subscriptionKey(id));
    await endPools();
    cluster.restart();
    pools = [track(cluster.pool()), track(cluster.pool())];
    const after = await createPgEventsBackend({ pool: pools[1] }).transaction(tx => tx.get(subscriptionKey(id)));
    assert.deepEqual(after, before);
    const { rows } = await query(pools[0], "SELECT value::text AS v FROM office_mcp_events.records");
    assert.ok(rows.every(row => !row.v.includes("whsec_")), "no clear secret in the table");
  });

  await t.test("competing subscribers on two pools keep the owner index exact", async () => {
    await reset();
    const a = harness(createPgEventsBackend({ pool: pools[0] }));
    const b = harness(createPgEventsBackend({ pool: pools[1] }));
    const answers = await Promise.all([1, 2, 3, 4, 5].map(n => (n % 2 ? a : b).sub((n % 2 ? a : b).params({ params: { arguments: { taskId: "task-c" + n } } }))));
    assert.equal(answers.filter(x => x.result).length, 3);
    assert.equal(answers.filter(x => x.error?.data?.reason === "subscription_limit").length, 2);
    const index = await a.get("own:" + a.events.owner);
    assert.equal(index.ids.length, 3);
    assert.equal((await a.records("sub:")).length, 3);
  });
});
