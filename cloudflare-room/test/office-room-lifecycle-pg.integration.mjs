// The shared S3 lifecycle scenarios on a real, private, synthetic PostgreSQL
// with two independent pools. Needs ROOM_PG_BIN and a non-root user; see
// ROOM-STORAGE-PG.md.
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { CASES } from "./contracts/room-lifecycle-cases.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}

test("room lifecycle on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const live = new Set();
  const track = pool => { live.add(pool); return pool; };
  const endPools = async () => {
    const results = await Promise.allSettled([...live].map(pool => { live.delete(pool); return pool.end(); }));
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Could not close PostgreSQL test pools");
  };
  // Pools close before the server stops.
  t.after(async () => {
    try {
      await endPools();
    } finally {
      await cluster.remove();
    }
  });
  await query(track(cluster.admin()), "CREATE DATABASE office_synthetic_test");
  await endPools();
  const openPools = () => [track(cluster.pool()), track(cluster.pool())];
  let pools = openPools();
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pools[0], sql);
  const raw = (sql, values) => query(pools[0], sql, values);

  const driver = {
    openStore: via => scope => createPgRoomStoragePort({ pool: pools[via], ...scope }),
    async records(room) {
      const { rows } = await raw("SELECT record, value::text AS value FROM office_synthetic.room_records WHERE room_id = $1",
        ["room-syn-" + room]);
      return Object.fromEntries(rows.map(row => [row.record, JSON.parse(row.value)]));
    },
    // Immediate stop skips the checkpoint, so the server runs crash recovery; old pools are closed.
    async restart() {
      await endPools();
      cluster.restart();
      pools = openPools();
    },
  };

  for (const [name, run] of CASES) {
    await t.test("lifecycle: " + name, async () => {
      for (const table of ["room_records", "room_anchors"]) await raw("DELETE FROM office_synthetic." + table);
      await run(driver);
    });
  }
});
