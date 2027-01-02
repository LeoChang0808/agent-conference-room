// The real-seat Test owner board reader and projection, with a fake pool: no
// database, account, seat or network. Real PostgreSQL cases are in the
// -pg.integration file.
import assert from "node:assert/strict";
import test from "node:test";
import { summarizeOwnerSeatActivity } from "../src/office-account-task-board.mjs";
import { createPgTestSeatBoardReader, projectTestSeatBoard } from "../src/office-account-test-seat-board.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const ROOM = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
const HASH = "a".repeat(64);
const task = taskId => ({ record: "task:" + taskId, envelope: { schema: "ai-office.room-record.v2", ...ROOM, record: "task:" + taskId,
  value: { schema: "ai-office.task.v1", synthetic: true, taskId, attempt: 1, title: "Fictional", assignee: "claude",
    acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [], reportEventId: null, version: 1,
    lastEventAt: "2030-01-01T00:00:00.000Z", state: "assigned" } } });
const event = seq => ({ record: "event:" + seq, envelope: { schema: "ai-office.event.v1", synthetic: true, seq, taskId: "t1", attempt: 1,
  eventId: "e" + seq, version: seq, type: "task.created", actor: { kind: "agent", seat: "dot", grantRef: "grant-seat-dot-g2" },
  committedAt: "2030-01-01T00:00:00.000Z", payload: { title: "Fictional", assignee: "claude",
    acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [] } } });
const GOOD = { standby: "false", account_id: "acct-owner", expires_at: String(NOW + 60000), idle_expires_at: String(NOW + 60000),
  session_revoked_at: null, live_account_id: "acct-owner", account_revoked_at: null, bound_room_id: "room-test-a",
  task_records: JSON.stringify([task("t1")]), event_records: JSON.stringify([event(1)]) };

function fakePool(row = GOOD) {
  const pool = { queries: [], released: [], connect: async () => ({
    query: async (sql, values) => { pool.queries.push([sql, values]); return sql.includes("SELECT pg_catalog") ? { rows: [row] } : { rows: [] }; },
    release: destroy => pool.released.push(destroy), on() {}, off() {},
  }) };
  return pool;
}
const reader = (pool, options = {}) => createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId: "office-acct-a",
  officeId: "office-test-a", roomId: "room-test-a", now: () => NOW, enabled: true, ...options });

test("only a real-seat Test room, fixed by the server, and off unless enabled", async () => {
  for (const change of [{ officeId: "office-syn-a" }, { roomId: "room-syn-a" }, { environment: "production" }, { accountOfficeId: "" },
    { pool: {} }, { officeId: "office-test--a" }]) {
    assert.throws(() => reader(fakePool(), change), TypeError, JSON.stringify(change));
  }
  const untouched = { connect: () => assert.fail("The pool was used") };
  for (const enabled of [undefined, false, "true"]) {
    assert.deepEqual(await reader(untouched, { enabled }).read(HASH), { available: false });
  }
  for (const hash of [undefined, "A".repeat(64), "a".repeat(63)]) assert.deepEqual(await reader(untouched).read(hash), { available: false });
});

test("the statement takes the server's scope and the digest only, in a read-only transaction", async () => {
  const pool = fakePool();
  const result = await reader(pool).read(HASH);
  assert.equal(result.available, true);
  assert.deepEqual(Object.keys(result.board), ["environment", "namespace", "tasks", "events", "truncated"]);
  assert.deepEqual([result.board.environment, result.board.namespace], ["test", "test-seat"]);
  assert.deepEqual(result.board.events[0].actor, { kind: "agent", seat: "dot" });
  assert.doesNotMatch(JSON.stringify(result), /grant|synthetic|room-record|ai-office\./);
  assert.match(pool.queries[0][0], /READ ONLY/);
  const [sql, values] = pool.queries.find(([text]) => text.includes("SELECT pg_catalog"));
  assert.deepEqual(values, ["test", HASH, "office-acct-a", "office-test-a", "room-test-a", NOW]);
  assert.match(sql, /m\.role = 'owner'/);
  assert.doesNotMatch(sql, /seat-credential|grant:|inbox|audit|idem/);
  assert.deepEqual(pool.released, [false]);
});

test("a standby, another room, a dead session or a damaged record is unknown", async () => {
  const cases = [{ standby: "true" }, { bound_room_id: null }, { bound_room_id: "room-test-b" }, { account_id: null },
    { expires_at: String(NOW) }, { idle_expires_at: String(NOW - 1) }, { session_revoked_at: String(NOW - 1) },
    { account_revoked_at: String(NOW - 1) }, { task_records: null },
    { task_records: JSON.stringify([{ ...task("t1"), envelope: { ...task("t1").envelope, roomId: "room-test-b" } }]) },
    { event_records: JSON.stringify([{ ...event(1), envelope: { ...event(1).envelope, type: "seat.issued" } }]) }];
  for (const change of cases) assert.deepEqual(await reader(fakePool({ ...GOOD, ...change })).read(HASH), { available: false },
    JSON.stringify(change));
  const failing = { connect: async () => { throw new Error("down"); } };
  assert.deepEqual(await reader(failing).read(HASH), { available: false });
});

test("the projection is the allowlisted board, named as the real-seat namespace", () => {
  const board = projectTestSeatBoard({ taskRows: JSON.stringify([task("t1")]), eventRows: JSON.stringify([event(1)]), scope: ROOM });
  assert.equal("synthetic" in board, false);
  assert.throws(() => projectTestSeatBoard({ taskRows: JSON.stringify([task("t1")]), eventRows: "[]",
    scope: { ...ROOM, roomId: "room-test-b" } }), /unavailable/);
});

test("owner seat activity uses the latest committed room event without inferring authorization or transport", () => {
  const makeEvent = (type, ms, seq, kind = "agent") => ({ type, committedAt: new Date(NOW + ms).toISOString(), seq,
    actor: { kind, seat: "claude", unrelated: "hidden" }, payload: { text: "hidden" } });
  const tasks = ["assigned", "acknowledged", "reported", "closed"].map(state => ({ state, assignee: "claude" }));
  const events = [makeEvent("task.reported", 0, 5), makeEvent("task.closed", 0, 6),
    makeEvent("task.acknowledged", -1000, 8), makeEvent("task.started", 1, 9),
    makeEvent("task.verified", 0, 10, "operator"), makeEvent("handoff.observed", 0, 11),
    makeEvent("health.probe", 0, 12), makeEvent("mcp.failed", 0, 13)];
  const read = summarizeOwnerSeatActivity({ tasks, events }, NOW);
  assert.deepEqual(Object.keys(read.seats).sort(), ["claude", "dot", "grok"]);
  assert.deepEqual(read.seats.claude, {
    grantState: "unverified", lastNativeSuccessAt: null,
    taskStates: tasks.map(({ state }) => ({ state, count: 1 })),
    lastTaskEvent: { type: "task.closed", committedAt: new Date(NOW).toISOString() },
  });
  assert.equal(read.seats.grok.lastTaskEvent, null);
  assert.doesNotMatch(JSON.stringify(read), /hidden|health|handoff|mcp\.failed/);
});
