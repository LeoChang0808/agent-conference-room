// The real-seat Test owner board on a real, private, throwaway PostgreSQL: the
// Account tables and the room storage in one database, fake local account rows,
// and task data written by the real P1 operator and real-seat gate. No sign-in,
// provider, network or real secret. Needs ROOM_PG_BIN and a non-root user.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { createSeatCheckpoint, createSeatOperator } from "../src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../src/office-room-seat-credential.mjs";
import { createOfficeRoomTaskPgFixture } from "../src/office-room-task-pg-fixture.mjs";
import { createPgTestSeatBoardReader } from "../src/office-account-test-seat-board.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), DAY = 24 * 60 * 60 * 1000;
const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000, maxPageSize: 50, maxAuditEntries: 500 };
const sha = value => createHash("sha256").update(value).digest("hex");
const cookie = name => "fake-local-cookie-" + name;

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);

test("real-seat Test owner board on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const directory = await mkdtemp(join(tmpdir(), "owner-board-"));
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); await rm(directory, { recursive: true, force: true }); }
  });
  const admin = cluster.admin();
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  const pool = cluster.pool();
  pools.push(pool);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
  }
  const clock = { value: NOW };
  const now = () => clock.value;

  // Fake local Account rows: two offices, owner, member, viewer, a revoked owner, and sessions by cookie digest.
  const insert = (table, row) => query(pool, `INSERT INTO account_synthetic.${table} (${Object.keys(row).join(", ")})
    VALUES (${Object.keys(row).map((_, i) => "$" + (i + 1)).join(", ")})`, Object.values(row));
  for (const office_id of ["office-acct-a", "office-acct-b"]) await insert("account_offices", { environment: "test", office_id });
  const people = [["owner-a", "office-acct-a", "owner", null], ["member-a", "office-acct-a", "member", null],
    ["viewer-a", "office-acct-a", "viewer", null], ["gone-a", "office-acct-a", "owner", NOW - 1], ["owner-b", "office-acct-b", "owner", null]];
  for (const [account_id, office_id, role, revoked_at] of people) {
    await insert("accounts", { environment: "test", account_id, revoked_at: null });
    await insert("account_memberships", { environment: "test", office_id, account_id, role, revoked_at });
    await insert("account_sessions", { environment: "test", token_hash: sha(cookie(account_id)), account_id, csrf_hash: sha("csrf" + account_id),
      expires_at: NOW + DAY, idle_expires_at: NOW + 3600000, revoked_at: null });
  }
  await insert("account_test_seat_rooms", { environment: "test", account_office_id: "office-acct-a", office_id: "office-test-a", room_id: "room-test-a" });
  await insert("account_test_seat_rooms", { environment: "test", account_office_id: "office-acct-b", office_id: "office-test-b", room_id: "room-test-b" });

  // Real P1 data: the operator issues three seats, and the seats work through the real-seat gate.
  const openStore = scope => createPgRoomStoragePort({ pool, ...scope });
  async function seatRoom(roomId, officeId) {
    const room = { environment: "test", officeId, roomId };
    const checkpoint = createSeatCheckpoint({ path: join(directory, roomId + ".checkpoint"), ...room });
    const operator = createSeatOperator({ openStore, ...room, now, checkpoint, lockPath: join(directory, roomId + ".lock"), enabled: true });
    const gate = createSeatCredentialTaskGate({ openStore, ...room, now, limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000,
      enabled: true, profile: "test-seat", checkpoint });
    await operator.init();
    const bearer = {};
    for (const seat of ["dot", "claude", "grok"]) bearer[seat] = (await operator.issue({ seat, ttlMs: DAY })).bearer;
    return { operator, gate, bearer };
  }
  const write = (taskId, type, expectedVersion, eventId, payload) =>
    ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
  const created = (taskId, assignee, title) => write(taskId, "task.created", 0, "c0", { title, assignee,
    acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [] });
  const a = await seatRoom("room-test-a", "office-test-a"), b = await seatRoom("room-test-b", "office-test-b");
  await a.gate.write(a.bearer.dot, created("ta1", "claude", "Room A task for Claude"));
  await a.gate.write(a.bearer.dot, created("ta2", "grok", "Room A task for Grok"));
  await a.gate.write(a.bearer.claude, write("ta1", "task.acknowledged", 1, "a1", {}));
  await b.gate.write(b.bearer.dot, created("tb1", "claude", "Room B task"));
  // A synthetic room in the same database is never reachable from here.
  const synthetic = createOfficeRoomTaskPgFixture({ pool, environment: "test", officeId: "office-syn-a", roomId: "room-syn-a", now,
    limits: LIMITS, enabled: true });
  const syn = await synthetic.putGrant({ grantRef: "grant-syn-dot", kind: "agent", seat: "dot", expiresAt: NOW + DAY });
  await synthetic.write(syn, created("ts1", "claude", "Synthetic task"));

  const readerFor = (options = {}) => createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId: "office-acct-a",
    officeId: "office-test-a", roomId: "room-test-a", now, enabled: true, ...options });
  const reader = readerFor();

  await t.test("the owner reads the current board of exactly the bound real-seat room", async () => {
    const result = await reader.read(sha(cookie("owner-a")));
    assert.equal(result.available, true);
    assert.deepEqual([result.board.environment, result.board.namespace], ["test", "test-seat"]);
    assert.deepEqual(result.board.tasks.map(task => [task.taskId, task.state, task.assignee]),
      [["ta1", "acknowledged", "claude"], ["ta2", "assigned", "grok"]]);
    assert.deepEqual(result.board.events.map(event => [event.seq, event.type, event.actor.seat]),
      [[3, "task.acknowledged", "claude"], [2, "task.created", "dot"], [1, "task.created", "dot"]]);
    // Current, not cached: a new seat write shows on the next read.
    await a.gate.write(a.bearer.claude, write("ta1", "task.started", 2, "a2", {}));
    assert.equal((await reader.read(sha(cookie("owner-a")))).board.tasks[0].state, "in_progress");
  });

  await t.test("nothing of the seats' authority leaks: no grant, digest, bearer, role, credential or synthetic claim", async () => {
    const text = JSON.stringify(await reader.read(sha(cookie("owner-a"))));
    const { rows } = await query(pool, "SELECT record FROM office_synthetic.room_records WHERE room_id = 'room-test-a'");
    const digests = rows.map(row => row.record).filter(record => record.startsWith("seat-credential:")).map(record => record.slice(16));
    assert.ok(digests.length === 3);
    for (const secret of [...digests, ...Object.values(a.bearer), "grant-seat", "owner", "seat-generation", "synthetic", "Room B", "Synthetic task"]) {
      assert.ok(!text.includes(secret), secret);
    }
  });

  await t.test("every other caller gets the same opaque unknown", async () => {
    const unknown = { available: false };
    for (const who of ["member-a", "viewer-a", "gone-a", "owner-b", "nobody"]) assert.deepEqual(await reader.read(sha(cookie(who))), unknown, who);
    // A seat's bearer is not an Account session, whichever way it is hashed.
    for (const bearer of Object.values(a.bearer)) assert.deepEqual(await reader.read(sha(bearer)), unknown);
    // Another office's owner on its own reader sees its own room only.
    const readerB = readerFor({ accountOfficeId: "office-acct-b", officeId: "office-test-b", roomId: "room-test-b" });
    assert.deepEqual((await readerB.read(sha(cookie("owner-b")))).board.tasks.map(task => task.taskId), ["tb1"]);
    assert.deepEqual(await readerB.read(sha(cookie("owner-a"))), unknown);
    // A reader whose room does not match the office's binding reads nothing, even for that office's owner.
    for (const options of [{ officeId: "office-test-b", roomId: "room-test-b" }, { roomId: "room-test-b" }]) {
      assert.deepEqual(await readerFor(options).read(sha(cookie("owner-a"))), unknown, JSON.stringify(options));
    }
    // Expired, revoked session and revoked account.
    clock.value = NOW + 3600000;
    assert.deepEqual(await reader.read(sha(cookie("owner-a"))), unknown);
    clock.value = NOW;
    const fresh = createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId: "office-acct-a", officeId: "office-test-a",
      roomId: "room-test-a", now, enabled: true });
    await query(pool, "UPDATE account_synthetic.account_sessions SET revoked_at = $1 WHERE account_id = 'owner-a'", [NOW - 1]);
    assert.deepEqual(await fresh.read(sha(cookie("owner-a"))), unknown);
    await query(pool, "UPDATE account_synthetic.account_sessions SET revoked_at = NULL WHERE account_id = 'owner-a'");
    await query(pool, "UPDATE account_synthetic.accounts SET revoked_at = $1 WHERE account_id = 'owner-a'", [NOW - 1]);
    assert.deepEqual(await fresh.read(sha(cookie("owner-a"))), unknown);
    await query(pool, "UPDATE account_synthetic.accounts SET revoked_at = NULL WHERE account_id = 'owner-a'");
    assert.equal((await fresh.read(sha(cookie("owner-a")))).available, true);
  });

  await t.test("a synthetic room can neither be bound nor configured, and the read writes nothing", async () => {
    await assert.rejects(insert("account_test_seat_rooms", { environment: "test", account_office_id: "office-acct-a",
      office_id: "office-syn-a", room_id: "room-syn-a" }));
    await query(pool, "DELETE FROM account_synthetic.account_test_seat_rooms WHERE account_office_id = 'office-acct-b'");
    await assert.rejects(insert("account_test_seat_rooms", { environment: "test", account_office_id: "office-acct-b",
      office_id: "office-test-b", room_id: "room-syn-a" }));
    assert.throws(() => readerFor({ officeId: "office-syn-a", roomId: "room-syn-a" }), TypeError);
    const before = (await query(pool, "SELECT count(*)::text AS n, md5(string_agg(record || value::text, ',' ORDER BY room_id, record)) AS h FROM office_synthetic.room_records")).rows[0];
    for (let i = 0; i < 3; i++) await reader.read(sha(cookie("owner-a")));
    const after = (await query(pool, "SELECT count(*)::text AS n, md5(string_agg(record || value::text, ',' ORDER BY room_id, record)) AS h FROM office_synthetic.room_records")).rows[0];
    assert.deepEqual(after, before);
  });
});
