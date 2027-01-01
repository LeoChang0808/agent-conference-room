// The wake scenarios on a real, private, synthetic PostgreSQL (the repository's
// test cluster on a Unix socket). Needs ROOM_PG_BIN and a non-root user; see
// cloudflare-room/ROOM-STORAGE-PG.md. No network, account or agent.
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { CASES } from "./wake-cases.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}

test("wake scenarios on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const live = new Set();
  const track = pool => { live.add(pool); return pool; };
  const endPools = async () => { await Promise.allSettled([...live].map(pool => { live.delete(pool); return pool.end(); })); };
  t.after(async () => {
    try {
      await endPools();
    } finally {
      await cluster.remove();
    }
  });
  await query(track(cluster.admin()), "CREATE DATABASE office_synthetic_test");
  await endPools();
  const pool = track(cluster.pool());
  const schema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pool, sql);
  const driver = {
    openStore: () => scope => createPgRoomStoragePort({ pool, ...scope }),
    async records(room) {
      const { rows } = await query(pool, "SELECT record, value::text AS value FROM office_synthetic.room_records WHERE room_id = $1",
        ["room-syn-" + room]);
      return Object.fromEntries(rows.map(row => [row.record, JSON.parse(row.value)]));
    },
  };
  for (const [name, run] of CASES) {
    await t.test("wake: " + name, async () => {
      for (const table of ["room_records", "room_anchors"]) await query(pool, "DELETE FROM office_synthetic." + table);
      await run(driver);
    });
  }
});
