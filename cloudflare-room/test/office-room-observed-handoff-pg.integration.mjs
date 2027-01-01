// Observed manual handoffs on a real, private, synthetic PostgreSQL: the shared
// cases through the gate, concurrent replays from two pools, and an immediate
// stop / start. Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createOfficeRoomAuthTaskPgFixture, createOfficeRoomTaskPgFixture, createSyntheticRoomContextSource }
  from "../src/office-room-task-pg-fixture.mjs";
import { createObservedHandoffImport } from "../src/office-room-observed-handoff.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { LIMITS, SEATS, observedHandoffCases } from "./contracts/room-observed-handoff-cases.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}

test("observed handoffs on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  const endPools = async () => {
    const all = [...pools];
    pools.clear();
    await Promise.allSettled(all.map(pool => pool.end()));
  };
  t.after(async () => {
    try {
      await endPools();
    } finally {
      await cluster.remove();
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await endPools();
  let a = track(cluster.pool()), b = track(cluster.pool());
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(a, sql);

  const base = pool => ({ pool, environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", now: () => NOW, limits: LIMITS, enabled: true });
  let options = {}, principals = {};
  /** One gate per pool, as two server instances would hold them, with fresh contexts for the same grants. */
  function gates() {
    const contexts = createSyntheticRoomContextSource();
    const who = Object.fromEntries(Object.entries(principals).map(([name, principal]) => [name, contexts.issue(principal)]));
    const [first, second] = [a, b].map(pool => createOfficeRoomAuthTaskPgFixture({ ...base(pool), ...options, contexts }));
    return { room: first, other: second, who };
  }
  const rows = async sql => (await query(a, sql)).rows;
  const driver = {
    async open(opened) {
      for (const table of ["room_records", "room_anchors"]) await query(a, "DELETE FROM office_synthetic." + table);
      options = opened;
      const setup = createOfficeRoomTaskPgFixture(base(a));
      principals = {};
      for (const [name, seat] of Object.entries(SEATS)) {
        principals[name] = await setup.putGrant({ grantRef: "grant-syn-" + name, kind: seat ? "agent" : "operator", seat, expiresAt: NOW + HOUR });
      }
      return gates();
    },
    async reopen(opened) {
      options = opened;
      return gates();
    },
    async restart() {
      await endPools();
      cluster.restart();
      a = track(cluster.pool());
      b = track(cluster.pool());
      return gates();
    },
    key: name => "room-syn-a:" + name,
    async content() {
      const found = await rows("SELECT room_id || ':' || record AS key, value::text AS value FROM office_synthetic.room_records WHERE record !~ '^audit'");
      return Object.fromEntries(found.map(row => [row.key, JSON.parse(row.value)]));
    },
    async audits() {
      const found = await rows("SELECT value::text AS value FROM office_synthetic.room_records WHERE record ~ '^audit:[0-9]+$' ORDER BY length(record), record");
      return found.map(row => JSON.parse(row.value).code);
    },
  };

  for (const [name, run] of Object.entries(observedHandoffCases(driver))) await t.test(name, run);

  await t.test("concurrent identical replays from two pools store one event; a divergent one loses cleanly", async () => {
    const { room, other, who } = await driver.open({ observedHandoffs: true });
    await room.write(who.dot, { schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId: "e0", expectedVersion: 0,
      type: "task.created", payload: { title: "T", assignee: "claude", acceptance: [{ id: "c1", check: "c", evidence: "e" }], dependsOn: [] } });
    const receipt = { taskId: "t", attempt: 1, receiptId: "rcpt-c1", observer: "dot", reportedBy: "claude", role: "delivery",
      reportedStatus: "completed", reportedAt: "10:31", artifactSha256: "c".repeat(64), artifactDescription: "CSV", summary: "Delivered" };
    const imports = [room, other].map(gate => createObservedHandoffImport({ room: gate }));
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => imports[i % 2].record(who.dot, receipt)));
    for (const result of results) assert.deepEqual(result, results[0]);
    const stored = await driver.content();
    assert.equal(Object.keys(stored).filter(key => /:event:/.test(key)).length, 2);
    assert.equal(stored["room-syn-a:seq"], 2);

    const racing = await Promise.allSettled([imports[0].record(who.dot, { ...receipt, receiptId: "rcpt-c2", summary: "One" }),
      imports[1].record(who.dot, { ...receipt, receiptId: "rcpt-c2", summary: "Two" })]);
    assert.deepEqual(racing.map(item => item.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(racing.find(item => item.status === "rejected").reason.code, "E_IDEMPOTENCY_MISMATCH");
    assert.equal((await driver.content())["room-syn-a:seq"], 3);
  });
});
