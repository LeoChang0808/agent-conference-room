import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { CASES } from "./contracts/room-meeting-cases.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql) {
  const client = await pool.connect();
  try { return await client.query(sql); }
  finally { client.release(); }
}

test("meeting contracts on a private PostgreSQL cluster", async t => {
  const cluster = await startCluster();
  let livePools = [];
  const track = pool => { livePools.push(pool); return pool; };
  async function closePools() {
    const closing = livePools;
    livePools = [];
    const results = await Promise.allSettled(closing.map(async pool => pool.end()));
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Could not close meeting test pools");
  }
  t.after(async () => {
    try { await closePools(); }
    finally { await cluster.remove(); }
  });
  await query(track(cluster.admin()), "CREATE DATABASE office_synthetic_test");
  await closePools();
  const openPools = () => [track(cluster.pool()), track(cluster.pool())];
  let pools = openPools();
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
    await query(pools[0], sql);
  }

  const driver = {
    openStore: via => scope => createPgRoomStoragePort({ ...scope, pool: pools[via] }),
    async snapshot() {
      const records = await query(pools[0], "SELECT environment, office_id, room_id, record, value::text AS value FROM office_synthetic.room_records ORDER BY 1, 2, 3, 4");
      const anchors = await query(pools[0], "SELECT environment, office_id, room_id FROM office_synthetic.room_anchors ORDER BY 1, 2, 3");
      return [records.rows, anchors.rows];
    },
    async restart() {
      await closePools();
      cluster.restart();
      pools = openPools();
    },
  };
  for (const [name, run] of CASES) {
    await t.test(name, async () => {
      await query(pools[0], "DELETE FROM office_synthetic.room_records");
      await query(pools[0], "DELETE FROM office_synthetic.room_anchors");
      await run(driver);
    });
  }
});
