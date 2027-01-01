// Real-seat Test authority on a real, private, throwaway PostgreSQL: the shared
// cases, two operator processes at once, and operators that bypass the lock.
// Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md. Offline fakes only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ROOM, seatAuthorityCases, setup } from "./contracts/room-seat-authority-cases.mjs";

const run = promisify(execFile);
const DAY = 24 * 60 * 60 * 1000;
const fixture = new URL("./fixtures/seat-operator-process.mjs", import.meta.url).pathname;

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}

test("real-seat Test authority on a real PostgreSQL", async t => {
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
  // Alternate pools, as two server instances would.
  let turn = 0;
  const driver = {
    async fresh() {
      for (const table of ["room_records", "room_anchors"]) await query(a, "DELETE FROM office_synthetic." + table);
      return {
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

  for (const [name, body] of Object.entries(seatAuthorityCases(driver))) await t.test(name, body);

  await t.test("two operator processes issuing and revoking at once are serialized; every bearer matches the room", async () => {
    const room = await setup(driver);
    try {
      await room.operator.init();
      const commands = [["issue", "dot", "24"], ["issue", "claude", "24"], ["revoke", "claude"], ["issue", "grok", "1"],
        ["revoke", "dot"], ["issue", "dot", "2"], ["issue", "claude", "3"], ["revoke", "grok"]];
      const results = await Promise.all(commands.map(command => run(process.execPath,
        [fixture, cluster.host, room.checkpointPath, room.lockPath, String(room.clock.value), ...command])));
      const bearers = results.flatMap(({ stdout }) => stdout.match(/aot_[A-Za-z0-9_-]{43}/g) ?? []);
      assert.equal(bearers.length, 5, "One bearer per issue, printed once");
      assert.ok(results.every(({ stderr }) => stderr === ""));
      const mark = await room.checkpoint.read();
      const records = await room.records();
      assert.deepEqual([mark.state, mark.generation, records["seat-generation"].generation], ["committed", 9, 9]);
      // The room decides: a bearer is accepted exactly when its digest is a seat's active, unrevoked credential.
      for (const bearer of bearers) {
        const digest = createHash("sha256").update(bearer).digest("hex");
        const value = records["seat-credential:" + digest];
        const live = !value.revoked && records["seat-credential-active:" + value.seat].digest === digest;
        if (live) assert.equal((await room.gate.inspect(bearer)).seat, value.seat);
        else await assert.rejects(room.gate.inspect(bearer), { code: "E_UNAUTHENTICATED" });
      }
    } finally { await room.cleanup(); }
  });

  await t.test("operators that bypass the lock are still caught: one change or quarantine, never a wrong settlement", async () => {
    for (let round = 0; round < 6; round++) {
      const room = await setup(driver);
      try {
        await room.operator.init();
        const stray = room.operatorOf(undefined, { lockPath: join(room.directory, "other.lock") });
        const outcomes = await Promise.allSettled([room.operator.issue({ seat: "dot", ttlMs: DAY }),
          stray.issue({ seat: "claude", ttlMs: DAY })]);
        assert.ok(outcomes.filter(item => item.status === "fulfilled").length <= 1 ||
          (await room.checkpoint.read()).generation === 3, "Both may succeed only one after the other");
        let settled;
        try {
          settled = await room.operator.reconcile();
        } catch (error) {
          assert.equal(error.code, "E_QUARANTINED");
          settled = await room.operator.resetAll();
        }
        assert.equal((await room.checkpoint.read()).state, "committed");
        const records = await room.records();
        assert.equal(records["seat-generation"].generation, (await room.checkpoint.read()).generation);
        for (const item of outcomes.filter(entry => entry.status === "fulfilled")) {
          const digest = createHash("sha256").update(item.value.bearer).digest("hex");
          const value = records["seat-credential:" + digest];
          const live = !value.revoked && records["seat-credential-active:" + value.seat]?.digest === digest;
          if (live) assert.equal((await room.gate.inspect(item.value.bearer)).seat, item.value.seat);
          else await assert.rejects(room.gate.inspect(item.value.bearer), { code: "E_UNAUTHENTICATED" });
        }
        assert.ok(settled);
      } finally { await room.cleanup(); }
    }
  });
});
