// The opt-in seat task tools smoke on a private, throwaway PostgreSQL with no
// TCP port, outside Docker. Needs ROOM_PG_BIN, a non-root user and the locked
// MCP SDK; ROOM_PG_CLIENT=pg uses node-postgres instead of the minimal driver.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { OFFICE_TASK_SCOPE, smokeOfficeTaskMcp } from "./office-task-mcp.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); }
  finally { client.release(); }
}

test("seat task tools smoke: two leads, Dot review, denials and a crash restart of the same PostgreSQL", {
  skip: !process.env.ROOM_PG_BIN,
}, async () => {
  const cluster = await startCluster();
  const opened = [];
  let restarts = 0, ended = 0;
  try {
    const admin = cluster.admin();
    await query(admin, "CREATE DATABASE office_synthetic_test");
    await admin.end();
    const setup = cluster.pool(2);
    try {
      const schema = await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
      for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(setup, sql);
      // A record of another room must be left exactly as it was.
      await createPgRoomStoragePort({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", pool: setup,
        enabled: true }).transaction(tx => tx.put("seq", 7));
    } finally { await setup.end(); }

    await smokeOfficeTaskMcp({
      openPool: max => {
        const pool = cluster.pool(max), end = pool.end.bind(pool);
        pool.end = () => { ended++; return end(); };
        opened.push(pool);
        return pool;
      },
      restartPostgres: async () => { restarts++; cluster.restart(); },
      signal: AbortSignal.timeout(60000),
    });
    assert.equal(restarts, 1);
    // Two pools per server generation, and the smoke ended every one of them.
    assert.deepEqual([opened.length, ended], [4, 4]);

    const check = cluster.pool(1);
    try {
      const { rows } = await query(check, `SELECT room_id, count(*)::int AS n FROM office_synthetic.room_records
        GROUP BY room_id ORDER BY room_id`);
      assert.deepEqual(rows.map(row => row.room_id), ["room-syn-a", OFFICE_TASK_SCOPE.roomId]);
      assert.equal(Number(rows[0].n), 1);
      // Only digests are stored: no record value holds a bearer or a gate cursor.
      const { rows: [{ n }] } = await query(check, `SELECT count(*)::int AS n FROM office_synthetic.room_records
        WHERE value::text ~ 'syn-seat_|syn-cur_'`);
      assert.equal(Number(n), 0);
    } finally { await check.end(); }
  } finally {
    await cluster.remove();
  }
});

test("the smoke refuses to start without a pool opener, a restart and a signal", async () => {
  for (const options of [{}, { openPool: () => {}, signal: AbortSignal.timeout(1) },
    { restartPostgres: async () => {}, signal: AbortSignal.timeout(1) }, { openPool: () => {}, restartPostgres: async () => {} }]) {
    await assert.rejects(smokeOfficeTaskMcp(options), TypeError);
  }
});
