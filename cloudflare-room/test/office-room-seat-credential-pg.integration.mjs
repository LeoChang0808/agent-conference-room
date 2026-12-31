// The shared seat-credential scenarios on a real, private, synthetic PostgreSQL
// with two independent pools. Needs ROOM_PG_BIN and a non-root user; see
// ROOM-STORAGE-PG.md.
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { createRoomTaskService } from "../src/office-room-task-service.mjs";
import { createSeatCredentialTaskGate, createSyntheticSeatCredentialIssuer, SEAT_SCOPES } from "../src/office-room-seat-credential.mjs";
import { CASES } from "./contracts/room-seat-credential-cases.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}

test("seat credentials on a real PostgreSQL", async t => {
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
    await t.test("seat credential: " + name, async () => {
      for (const table of ["room_records", "room_anchors"]) await raw("DELETE FROM office_synthetic." + table);
      await run(driver);
    });
  }

  await t.test("a revocation held before its commit blocks the operation on the other pool, which is then refused", async () => {
    for (const table of ["room_records", "room_anchors"]) await raw("DELETE FROM office_synthetic." + table);
    const NOW = Date.parse("2030-01-01T00:00:00Z");
    const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", now: () => NOW, enabled: true };
    const limits = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
    const setup = createRoomTaskService({ ...scope, openStore: driver.openStore(0), limits });
    await setup.putGrant({ grantRef: "grant-syn-claude", kind: "agent", seat: "claude", expiresAt: NOW + 3600000 });
    const { bearer } = await createSyntheticSeatCredentialIssuer({ ...scope, openStore: driver.openStore(0) })
      .issue({ seat: "claude", grantRef: "grant-syn-claude", scopes: SEAT_SCOPES, ttlMs: 3600000 });
    const pid = async client => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    /** A pool that runs `after` once per query on the same client. */
    const observed = (pool, after) => ({
      async connect() {
        const client = await pool.connect();
        return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
          async query(sql, values) { const result = await client.query(sql, values); await after(sql, client); return result; } };
      },
    });
    let release, revokerPid, writerPid, writing;
    const held = new Promise(resolve => { release = resolve; });
    const slow = observed(pools[1], async (sql, client) => {
      if (sql.startsWith("INSERT INTO office_synthetic.room_records")) { revokerPid = await pid(client); await held; }
    });
    const revoking = createSyntheticSeatCredentialIssuer({ ...scope, openStore: o => createPgRoomStoragePort({ pool: slow, ...o }) })
      .revoke({ seat: "claude" });
    const deadline = performance.now() + 4000;
    try {
      while (!revokerPid && performance.now() < deadline) await delay(20);
      assert.ok(revokerPid, "Revocation did not reach its write");
      const writerPool = observed(pools[0], async (sql, client) => { if (sql.startsWith("BEGIN") && !writerPid) writerPid = await pid(client); });
      const gate = createSeatCredentialTaskGate({ ...scope, openStore: o => createPgRoomStoragePort({ pool: writerPool, ...o }),
        limits, requestsPerMinute: 60, cursorTtlMs: 900000 });
      let settled = false, blocked = false;
      writing = gate.readInbox(bearer, { cursor: null, limit: 5 });
      void writing.catch(() => {}).finally(() => { settled = true; });
      while (!settled && !blocked && performance.now() < deadline) {
        if (writerPid) {
          const { rows } = await raw("SELECT ($1::int = ANY(pg_blocking_pids($2::int)))::text AS blocked", [revokerPid, writerPid]);
          blocked = rows[0].blocked === "true";
        }
        if (!blocked) await delay(20);
      }
      assert.equal(settled, false);
      assert.ok(blocked, "The operation did not wait for the revoking transaction");
      release();
      await revoking;
      await assert.rejects(writing, { code: "E_UNAUTHENTICATED", status: 401 });
    } finally {
      release();
      await Promise.allSettled([revoking, writing]);
    }
    const records = await driver.records("a");
    assert.equal(records["seat-rate:claude"], undefined);
  });
});
