// The five synthetic office task tools over the loopback MCP binding on a
// private PostgreSQL. Needs ROOM_PG_BIN, a non-root user and the locked MCP SDK.
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { exerciseOfficeTaskHttp } from "./support/office-task-mcp-http-scenario.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); }
  finally { client.release(); }
}

test("office task tools over loopback MCP on a private PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      const results = await Promise.allSettled([...pools].map(pool => pool.end()));
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "PostgreSQL pool cleanup failed");
    } finally { await cluster.remove(); }
  });
  const admin = cluster.admin();
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  const [a, b] = [track(cluster.pool()), track(cluster.pool())];
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(a, sql);
  // Alternate the two pools, as two server connections would.
  let turn = 0;
  await t.test("tools, scopes, cursors, rotation and revocation", subtest => exerciseOfficeTaskHttp(subtest,
    scope => createPgRoomStoragePort({ ...scope, pool: turn++ % 2 ? b : a }),
    async () => Object.fromEntries((await query(a, `SELECT record, value::text AS value FROM office_synthetic.room_records
      WHERE room_id = 'room-syn-a'`)).rows.map(row => [row.record, JSON.parse(row.value)]))));
});
