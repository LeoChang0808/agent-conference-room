// The shared room task service on a real, private, synthetic PostgreSQL, with two
// independent pools. Needs ROOM_PG_BIN and a non-root user; see ROOM-STORAGE-PG.md.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createOfficeRoomAuthTaskPgFixture, createOfficeRoomTaskPgFixture, createSyntheticRoomContextSource }
  from "../src/office-room-task-pg-fixture.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

// Synthetic values only; the limits are not approved product limits.
const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3600000;
const SEATS = { operator: null, dot: "dot", grok: "grok", claude: "claude" };
const FORBIDDEN = { code: "E_FORBIDDEN", status: 403 };

const write = (type, expectedVersion, payload = {}, eventId = "e" + expectedVersion) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId, expectedVersion, type, payload });
const created = (title = "A") => write("task.created", 0,
  { title, assignee: "claude", acceptance: [{ id: "c", check: "c", evidence: "e" }], dependsOn: [] });
const report = { checklist: [{ criterionId: "c", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] };
const verification = { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "e3",
  checks: [{ criterionId: "c", result: "pass", method: "Compare" }] };
/** Up to the assignee's report (version 4), then the host's completion (5) and close (6). */
const STEPS = [["dot", created()], ["claude", write("task.acknowledged", 1)], ["claude", write("task.started", 2)],
  ["claude", write("task.reported", 3, report)], ["dot", write("task.verified", 4, verification)], ["dot", write("task.closed", 5)]];
const event = step => ({ taskId: "t", attempt: 1, eventId: STEPS[step][1].eventId });

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}

/** A pool that counts connects and reports each query to `after`, which may wait or throw. */
function observed(pool, after = () => {}) {
  const wrapper = {
    connects: 0,
    async connect() {
      wrapper.connects++;
      const client = await pool.connect();
      return {
        on: (...args) => client.on(...args),
        off: (...args) => client.off(...args),
        release: destroy => client.release(destroy),
        async query(sql, values) {
          const result = await client.query(sql, values);
          await after(sql, values, client);
          return result;
        },
      };
    },
  };
  return wrapper;
}

test("room task service on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const livePools = new Set();
  const track = pool => { livePools.add(pool); return pool; };
  const endPools = async () => {
    const results = await Promise.allSettled([...livePools].map(async pool => {
      livePools.delete(pool);
      await pool.end();
    }));
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Could not close PostgreSQL test pools");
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
  const openPools = () => [track(cluster.pool()), track(cluster.pool())];
  let pools = openPools();
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(pools[0], sql);
  const raw = (sql, values) => query(pools[0], sql, values);
  const clear = async () => {
    for (const table of ["room_records", "room_anchors"]) await raw("DELETE FROM office_synthetic." + table);
  };
  /** Every stored record as "room-syn-a:name" -> value. */
  async function snapshot() {
    const { rows } = await raw("SELECT room_id || ':' || record AS key, value::text AS value FROM office_synthetic.room_records");
    return Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
  }
  const names = (all, pattern) => Object.keys(all).filter(key => pattern.test(key)).sort();
  /** Domain rejections add audit records; everything else must stay as it was. */
  const content = async () => Object.fromEntries(Object.entries(await snapshot()).filter(([key]) => !key.includes(":audit")));

  const clock = { value: NOW };
  const options = (room, pool) => ({ pool, environment: "test", officeId: "office-syn-a", roomId: "room-syn-" + room,
    now: () => clock.value, limits: LIMITS, enabled: true });
  /** A room with one gate per pool, as two server instances would hold it. */
  async function open(room, contexts = createSyntheticRoomContextSource()) {
    const setup = createOfficeRoomTaskPgFixture(options(room, pools[0])), who = {}, principals = {};
    for (const [name, seat] of Object.entries(SEATS)) {
      principals[name] = await setup.putGrant({ grantRef: "grant-syn-" + name, kind: seat ? "agent" : "operator", seat, expiresAt: NOW + HOUR });
      who[name] = contexts.issue(principals[name]);
    }
    const gates = pools.map(pool => createOfficeRoomAuthTaskPgFixture({ ...options(room, pool), contexts }));
    return { gates, setup, who, principals, contexts };
  }
  async function fresh() {
    await clear();
    clock.value = NOW;
    return open("a");
  }
  const advance = async (room, count) => {
    const results = [];
    for (let i = 0; i < count; i++) results.push(await room.gates[i % 2].write(room.who[STEPS[i][0]], STEPS[i][1]));
    return results;
  };
  const inbox = async (room, name, gate = 0) => (await room.gates[gate].readInbox(room.who[name], { cursor: null, limit: 50 })).items;

  await t.test("write, read and acknowledge across two pools, with each event stored beside its task", async () => {
    const a = await fresh();
    const results = await advance(a, STEPS.length);
    assert.deepEqual(results.map(result => [result.event.seq, result.task.version, result.task.state]),
      [[1, 1, "assigned"], [2, 2, "acknowledged"], [3, 3, "in_progress"], [4, 4, "reported"], [5, 5, "verified"], [6, 6, "closed"]]);
    for (const gate of a.gates) {
      assert.equal((await gate.readTask(a.who.claude, { taskId: "t" })).state, "closed");
      assert.deepEqual(await gate.readEvent(a.who.dot, event(3)), results[3].event);
      assert.deepEqual(await gate.readEvent(a.who.claude, event(4)), results[4].event);
    }
    const all = await snapshot();
    assert.equal(all["room-syn-a:seq"], 6);
    assert.equal(names(all, /:event:/).length, 6);
    assert.equal(names(all, /:idem:/).length, 6);
    // Report (seq 4) goes to dot; completion (5) and close (6) go to the assignee.
    for (const [seq, recipient] of [[4, "dot"], [5, "claude"], [6, "claude"]]) {
      assert.equal(all[`room-syn-a:outbox:${seq}:${recipient}`].status, "pending");
    }
    const page = await a.gates[1].readInbox(a.who.claude, { cursor: null, limit: 2 });
    assert.deepEqual([page.items.map(item => item.seq), page.hasMore], [[1, 5], true]);
    const rest = await a.gates[0].readInbox(a.who.claude, { cursor: page.nextCursor, limit: 2 });
    assert.deepEqual(rest.items.map(item => item.seq), [6]);
    const ack = await a.gates[0].ackInbox(a.who.claude, { ackCursor: page.items[1].ackCursor });
    assert.deepEqual([ack.advanced, ack.pending], [true, 1]);
    assert.equal((await a.gates[1].ackInbox(a.who.claude, { ackCursor: page.items[1].ackCursor })).advanced, false);
    assert.deepEqual((await inbox(a, "claude", 1)).map(item => item.seq), [6]);
  });

  await t.test("equal names stay apart per room and another room's context or cursor is refused", async () => {
    await clear();
    const contexts = createSyntheticRoomContextSource();
    const a = await open("a", contexts), b = await open("b", contexts);
    for (const [room, title] of [[a, "A"], [b, "B"]]) {
      assert.equal((await room.gates[0].write(room.who.dot, created(title))).event.seq, 1);
      assert.equal((await room.gates[1].readTask(room.who.claude, { taskId: "t" })).title, title);
    }
    const before = await snapshot();
    const [{ ackCursor }] = await inbox(a, "claude");
    await assert.rejects(b.gates[0].ackInbox(b.who.claude, { ackCursor }), { code: "E_CURSOR_REJECTED" });
    for (const gate of b.gates) {
      await assert.rejects(gate.readTask(a.who.claude, { taskId: "t" }), FORBIDDEN);
      await assert.rejects(gate.write(a.who.claude, write("task.acknowledged", 1)), FORBIDDEN);
    }
    const roomB = all => Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith("room-syn-b:") && !key.includes(":audit")));
    assert.deepEqual(roomB(await snapshot()), roomB(before));
  });

  await t.test("a forged context or claimed identity reaches no connection and changes nothing", async () => {
    const a = await fresh();
    await advance(a, 1);
    const before = await snapshot();
    const pool = observed(pools[0]);
    const gate = createOfficeRoomAuthTaskPgFixture({ ...options("a", pool), contexts: a.contexts });
    const real = a.who.claude, principal = a.principals.claude;
    for (const context of [undefined, null, {}, principal, { ...real }, structuredClone(real), new Proxy(real, {}),
      createSyntheticRoomContextSource().issue(principal), a.contexts.issue({ ...principal, roomId: "room-syn-b" }),
      a.contexts.issue({ ...principal, environment: "production" })]) {
      for (const call of [gate.write(context, write("task.acknowledged", 1)), gate.readTask(context, { taskId: "t" }),
        gate.readEvent(context, event(0)), gate.readInbox(context, { cursor: null, limit: 5 }),
        gate.ackInbox(context, { ackCursor: "ack_x" })]) await assert.rejects(call, FORBIDDEN);
    }
    assert.equal(pool.connects, 0);
    assert.deepEqual(await snapshot(), before);
    // A well-formed context whose grant the room does not hold is refused inside the transaction.
    const unknown = a.contexts.issue({ ...principal, grantRef: "grant-syn-unrecorded" });
    const promoted = a.contexts.issue({ ...principal, kind: "operator", seat: null });
    for (const context of [unknown, promoted]) await assert.rejects(gate.write(context, write("task.acknowledged", 1)), FORBIDDEN);
    await assert.rejects(a.gates[0].write(a.who.claude, { ...write("task.acknowledged", 1), grantRef: "grant-syn-dot" }), { status: 400 });
    assert.equal((await snapshot())["room-syn-a:seq"], 1);
  });

  await t.test("revocation and expiry are decided in the writing transaction", async () => {
    const a = await fresh();
    await advance(a, 1);
    // Hold the revocation just before its commit; the write must wait, then see it.
    const backendPid = async client => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    let release, revokerPid, writerPid, writing;
    const gateOpen = new Promise(resolve => { release = resolve; });
    const slow = observed(pools[1], async (sql, _values, client) => {
      if (sql.startsWith("INSERT INTO office_synthetic.room_records")) {
        revokerPid = await backendPid(client);
        await gateOpen;
      }
    });
    const revoking = createOfficeRoomTaskPgFixture(options("a", slow)).revokeGrant({ grantRef: "grant-syn-claude" });
    const deadline = performance.now() + 4000;
    try {
      // Race setup against an early failure of the revocation transaction.
      const ready = async () => {
        while (!revokerPid && performance.now() < deadline) await delay(20);
        assert.ok(revokerPid, "Revocation did not reach the staged write");
      };
      await Promise.race([ready(), revoking.then(() => assert.fail("Revocation committed before release"))]);

      const writerPool = observed(pools[0], async (sql, _values, client) => {
        if (sql.startsWith("BEGIN")) writerPid = await backendPid(client);
      });
      const writer = createOfficeRoomAuthTaskPgFixture({ ...options("a", writerPool), contexts: a.contexts });
      let settled = false, blocked = false;
      writing = writer.write(a.who.claude, write("task.acknowledged", 1));
      void writing.catch(() => {}).finally(() => { settled = true; });
      while (!settled && !blocked && performance.now() < deadline) {
        if (writerPid) {
          assert.notEqual(writerPid, revokerPid);
          const { rows } = await raw(
            "SELECT ($1::int = ANY(pg_blocking_pids($2::int)))::text AS blocked", [revokerPid, writerPid]);
          blocked = rows[0].blocked === "true";
        }
        if (!blocked) await delay(20);
      }
      assert.equal(settled, false);
      assert.ok(blocked, "Writer did not report the revoker as its PostgreSQL blocker");
      release();
      await revoking;
      await assert.rejects(writing, FORBIDDEN);
    } finally {
      release();
      await Promise.allSettled([revoking, writing]);
    }
    for (const gate of a.gates) {
      await assert.rejects(gate.readTask(a.who.claude, { taskId: "t" }), FORBIDDEN);
      await assert.rejects(gate.readInbox(a.who.claude, { cursor: null, limit: 5 }), FORBIDDEN);
    }
    // A revoked caller cannot even replay what it committed earlier.
    await a.setup.revokeGrant({ grantRef: "grant-syn-dot" });
    await assert.rejects(a.gates[0].write(a.who.dot, created()), FORBIDDEN);
    clock.value = NOW + HOUR;
    await assert.rejects(a.gates[1].readTask(a.who.operator, { taskId: "t" }), FORBIDDEN);
    assert.equal((await snapshot())["room-syn-a:seq"], 1);
  });

  await t.test("a storage fault at any record of a report or completion leaves nothing behind", async () => {
    const a = await fresh();
    await advance(a, 3);
    await raw(`CREATE TABLE office_synthetic.fault_target (pattern text NOT NULL)`);
    await raw(`CREATE FUNCTION office_synthetic.fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF EXISTS (SELECT 1 FROM office_synthetic.fault_target WHERE NEW.record ~ pattern) THEN
        RAISE EXCEPTION 'synthetic fault'; END IF; RETURN NEW; END $$`);
    await raw(`CREATE TRIGGER fault BEFORE INSERT OR UPDATE ON office_synthetic.room_records
      FOR EACH ROW EXECUTE FUNCTION office_synthetic.fault()`);
    try {
      for (const step of [3, 4]) {
        const [name, input] = STEPS[step];
        const before = await snapshot();
        for (const pattern of ["^seq$", "^event:", "^task:", "^idem:", "^inbox:[a-z]+$", "^inbox:[a-z]+:", "^outbox:"]) {
          await raw("INSERT INTO office_synthetic.fault_target VALUES ($1)", [pattern]);
          await assert.rejects(a.gates[0].write(a.who[name], input), /synthetic fault/, pattern);
          await raw("DELETE FROM office_synthetic.fault_target");
          assert.deepEqual(await snapshot(), before, pattern);
        }
        assert.equal((await a.gates[1].write(a.who[name], input)).event.seq, step + 1);
      }
    } finally {
      await raw("DROP TRIGGER fault ON office_synthetic.room_records");
      await raw("DROP FUNCTION office_synthetic.fault()");
      await raw("DROP TABLE office_synthetic.fault_target");
    }
  });

  await t.test("a resent key replays without duplicates and another payload is a conflict", async () => {
    const a = await fresh();
    const race = await Promise.all(Array.from({ length: 8 }, (_, i) => a.gates[i % 2].write(a.who.dot, created())));
    for (const result of race) assert.deepEqual(result, race[0]);
    const before = await content();
    assert.equal(before["room-syn-a:seq"], 1);
    assert.equal(names(before, /:(event|outbox):/).length, 2);
    await assert.rejects(a.gates[1].write(a.who.dot, created("B")), { code: "E_IDEMPOTENCY_MISMATCH", status: 409 });
    await assert.rejects(a.gates[1].write(a.who.dot, write("task.cancelled", 0, { reason: "x" })), { code: "E_IDEMPOTENCY_MISMATCH" });
    await assert.rejects(a.gates[0].write(a.who.claude, write("task.acknowledged", 0, {}, "late")), { code: "E_VERSION_CONFLICT", currentVersion: 1 });
    assert.deepEqual(await content(), before);
    const mixed = await Promise.allSettled(Array.from({ length: 6 }, (_, i) =>
      a.gates[i % 2].write(a.who.claude, write("task.acknowledged", 1, { note: "n" + i }))));
    assert.equal(mixed.filter(result => result.status === "fulfilled").length, 1);
    assert.ok(mixed.every(result => result.status === "fulfilled" || result.reason.code === "E_IDEMPOTENCY_MISMATCH"));
    assert.equal((await snapshot())["room-syn-a:seq"], 2);
  });

  await t.test("after an unknown commit the same request returns the stored result once", async () => {
    const a = await fresh();
    await advance(a, 3);
    let lose = true;
    const pool = observed(pools[0], sql => { if (sql === "COMMIT" && lose) { lose = false; throw new Error("Synthetic lost reply"); } });
    const gate = createOfficeRoomAuthTaskPgFixture({ ...options("a", pool), contexts: a.contexts });
    await assert.rejects(gate.write(a.who.claude, STEPS[3][1]), { code: "E_COMMIT_UNKNOWN" });
    const before = await content();
    const replay = await gate.write(a.who.claude, STEPS[3][1]);
    assert.deepEqual([replay.event.seq, replay.task.state], [4, "reported"]);
    assert.deepEqual(await content(), before);
  });

  await t.test("after a database restart the inbox, progress and results resync", async () => {
    const a = await fresh();
    const results = await advance(a, 5);
    const items = await inbox(a, "claude");
    await a.gates[0].ackInbox(a.who.claude, { ackCursor: items[0].ackCursor });
    const task = await a.gates[0].readTask(a.who.claude, { taskId: "t" });
    const before = await snapshot();
    await endPools();
    cluster.restart();
    pools = openPools();
    assert.deepEqual(await snapshot(), before);
    // New server instances: fresh pools and contexts; grants come from the database.
    const contexts = createSyntheticRoomContextSource();
    const who = Object.fromEntries(Object.entries(a.principals).map(([name, principal]) => [name, contexts.issue(principal)]));
    const gates = pools.map(pool => createOfficeRoomAuthTaskPgFixture({ ...options("a", pool), contexts }));
    await assert.rejects(gates[0].readTask(a.who.claude, { taskId: "t" }), FORBIDDEN);
    assert.deepEqual(await gates[0].readTask(who.claude, { taskId: "t" }), task);
    assert.deepEqual(await gates[1].readEvent(who.dot, event(3)), results[3].event);
    assert.deepEqual((await gates[1].readInbox(who.claude, { cursor: null, limit: 50 })).items, items.slice(1));
    assert.equal((await gates[0].ackInbox(who.claude, { ackCursor: items[0].ackCursor })).advanced, false);
    assert.deepEqual(await gates[0].write(who.dot, STEPS[4][1]), results[4]);
    assert.equal((await gates[0].write(who.dot, STEPS[5][1])).event.seq, 6);
  });
});
