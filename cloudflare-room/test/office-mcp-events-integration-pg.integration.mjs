// Package I restart recovery with the events records on a real, private, synthetic PostgreSQL (unix socket,
// no TCP port): a report emitted before a crash is delivered after a database restart by a new runtime, once,
// with the same event id, and a reissued Dot credential still ends the subscription across the restart.
// The room itself is the in-memory P1 fixture. Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgEventsBackend } from "../src/office-mcp-events-store-pg.mjs";
import { DAY, claudeReports, deliveriesOf, eventPosts, seats, secret, session, subscribeParams, world }
  from "./contracts/mcp-events-integration-world.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}

test("MCP Events integration across a PostgreSQL restart", async t => {
  const cluster = await startCluster();
  const live = new Set();
  const track = pool => { live.add(pool); return pool; };
  const endPools = async () => { await Promise.all([...live].map(pool => { live.delete(pool); return pool.end(); })); };
  t.after(async () => { try { await endPools(); } finally { await cluster.remove(); } });
  await query(track(cluster.admin()), "CREATE DATABASE office_synthetic_test");
  await endPools();
  let pool = track(cluster.pool());
  const schema = await readFile(new URL("../schema/office-mcp-events-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);
  let backend = createPgEventsBackend({ pool });
  const eventsBackend = { transaction: work => backend.transaction(work) };
  const restart = async () => {
    await endPools();
    cluster.restart();
    pool = track(cluster.pool());
    backend = createPgEventsBackend({ pool });
  };

  await t.test("emitted before the crash, delivered after it, once", async () => {
    const w = await world({ eventsBackend });
    try {
      const bearer = await seats(w.room);
      const dot = await session(w.gateway, bearer.dot);
      await dot.rpc("events/subscribe", subscribeParams(secret()));
      await claudeReports(w.room, bearer, "t1");
      assert.equal((await w.runtime.source.sweep()).emitted, 1);
      const [queued] = await deliveriesOf(w);
      await restart();
      const after = w.runtimeOf();
      await after.tick();
      await w.runtimeOf().tick();
      const posts = eventPosts(w.transport);
      assert.equal(posts.length, 1);
      assert.equal(posts[0].headers["webhook-id"], queued.eventId);
      assert.equal((await after.source.sweep()).scanned, 0, "the sweep cursor survived the restart");
      // A reissue across a restart still ends the subscription.
      const renewed = (await w.room.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
      await claudeReports(w.room, { ...bearer, dot: renewed }, "t2", "b");
      await restart();
      await w.runtimeOf().tick();
      assert.equal(eventPosts(w.transport).length, 1);
      const reasons = (await deliveriesOf(w)).map(d => d.lastReason ?? d.state).sort();
      assert.deepEqual(reasons, ["acknowledged", "seat_changed"]);
    } finally { await w.room.cleanup(); }
  });
});
