// G2 scenarios on a real, private, synthetic PostgreSQL (unix socket, no TCP port), plus
// durability across a server restart and two competing workers on independent pools.
// Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md. Resolver and transport are mocks.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgEventsBackend } from "../src/office-mcp-events-store-pg.mjs";
import { CASES, harness, mockTransport } from "./contracts/mcp-events-delivery-cases.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
const sentEvents = transport => transport.sent.filter(entry => JSON.parse(entry.body.toString()).type !== "verification");

test("MCP Events delivery on a real PostgreSQL", async t => {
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
    await t.test("delivery: " + name, async () => {
      await reset();
      await run({ backend: () => createPgEventsBackend({ pool: pools[0] }) });
    });
  }

  await t.test("a queued delivery survives a restart and goes out with the same event id", async () => {
    await reset();
    const transport = mockTransport();
    let backend = createPgEventsBackend({ pool: pools[0] });
    const clock = { now: 1_800_000_000_000 };
    const before = harness({ transaction: work => backend.transaction(work) }, { transport, clock });
    await before.subscribe();
    const { eventId } = await before.commit("task-restart", "evt-office-1");
    transport.script.push(503);
    await before.worker().runOnce();
    await endPools();
    cluster.restart();
    pools = [track(cluster.pool()), track(cluster.pool())];
    backend = createPgEventsBackend({ pool: pools[1] });
    clock.now += 1000;
    assert.deepEqual(await before.worker().runOnce(), { claimed: 1, written: 1 });
    const sent = sentEvents(transport);
    assert.deepEqual(sent.map(entry => entry.headers["webhook-id"]), [eventId, eventId]);
    assert.equal((await before.deliveries())[0].state, "acknowledged");
    const again = await before.emitter.emit({ taskId: "task-restart", officeEventId: "evt-office-1" });
    assert.deepEqual(again, { emitted: false, duplicate: true, eventId }, "the source record survived too");
  });

  await t.test("two workers on independent pools send each delivery exactly once", async () => {
    await reset();
    const transport = mockTransport();
    const clock = { now: 1_800_000_000_000 };
    const one = harness(createPgEventsBackend({ pool: pools[0] }), { transport, clock });
    await one.subscribe();
    const ids = [];
    for (let n = 0; n < 12; n++) ids.push((await one.commit("task-c" + n, "evt-office-" + n)).eventId);
    const a = one.worker();
    const other = harness(createPgEventsBackend({ pool: pools[1] }), { transport, clock });
    // The second worker shares the first one's secret box through its own instance over pool 1.
    const b = other.worker({ secretBox: one.secretBox });
    const results = await Promise.all([a.runOnce(), b.runOnce(), a.runOnce(), b.runOnce()]);
    assert.equal(results.reduce((sum, r) => sum + r.claimed, 0), 12);
    const sent = sentEvents(transport).map(entry => entry.headers["webhook-id"]);
    assert.equal(sent.length, 12);
    assert.deepEqual([...new Set(sent)].sort(), [...ids].sort());
    assert.ok((await one.deliveries()).every(d => d.state === "acknowledged" && d.attempts === 1));
  });
});
