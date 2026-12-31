import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { exerciseMeetingHttp } from "./support/meeting-mcp-http-scenario.mjs";

async function query(pool, sql) {
  const client = await pool.connect();
  try { return await client.query(sql); }
  finally { client.release(); }
}

test("official HTTP MCP client over private PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      const results = await Promise.allSettled([...pools].map(async pool => pool.end()));
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "PostgreSQL pool cleanup failed");
    } finally { await cluster.remove(); }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  const [a, b] = [track(cluster.pool()), track(cluster.pool())];
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
    await query(a, sql);
  }
  await t.test("shared transport and meeting contract", subtest => exerciseMeetingHttp(subtest,
    scope => createPgRoomStoragePort({ ...scope, pool: scope.roomId === "room-syn-a" ? a : b }),
    async () => (await query(a, `SELECT room_id, record, value::text AS value
      FROM office_synthetic.room_records ORDER BY room_id, record`)).rows));
});
