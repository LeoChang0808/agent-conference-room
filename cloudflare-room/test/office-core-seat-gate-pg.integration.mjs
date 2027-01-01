// The internal core seat-gate adapter and client on a real, private, throwaway
// PostgreSQL with the real P1 gate; see the shared cases. Loopback only.
// Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md.
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ROOM } from "./contracts/room-seat-authority-cases.mjs";
import { coreSeatGateCases } from "./contracts/core-seat-gate-cases.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}

test("core seat-gate adapter on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); }
  });
  const admin = cluster.admin();
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  const a = cluster.pool(), b = cluster.pool();
  pools.push(a, b);
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(a, sql);
  const rows = async () => (await query(a, "SELECT record, value::text AS value FROM office_synthetic.room_records WHERE room_id = $1",
    [ROOM.roomId])).rows;
  let turn = 0;
  const driver = {
    async fresh() {
      for (const table of ["room_records", "room_anchors"]) await query(a, "DELETE FROM office_synthetic." + table);
      return {
        // Alternate pools, as two server instances would.
        openStore: scope => createPgRoomStoragePort({ pool: turn++ % 2 ? b : a, ...scope }),
        snapshot: rows,
        async restore(snapshot) {
          await query(a, "DELETE FROM office_synthetic.room_records WHERE room_id = $1", [ROOM.roomId]);
          for (const row of snapshot) {
            await query(a, `INSERT INTO office_synthetic.room_records (environment, office_id, room_id, record, value)
              VALUES ('test', $1, $2, $3, $4::json)`, [ROOM.officeId, ROOM.roomId, row.record, row.value]);
          }
        },
        records: async () => Object.fromEntries((await rows()).map(row => [row.record, JSON.parse(row.value)])),
      };
    },
  };
  for (const [name, body] of Object.entries(coreSeatGateCases(driver))) await t.test(name, body);
});
