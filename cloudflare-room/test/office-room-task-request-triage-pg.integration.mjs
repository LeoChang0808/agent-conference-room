// Dot's triage of owner task requests (N3) on a real, private PostgreSQL (ROOM_PG_BIN).
// Test only: fake local Account rows, a real-seat Test room made by the real seat operator
// with fake bearers held in memory, no provider, no sign-in, no network, nothing printed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPgTaskRequestService, migrateTaskRequests } from "../src/office-account-task-request.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { createSeatCheckpoint } from "../src/office-room-seat-authority.mjs";
import { checkTriageFunctions, createPgTaskRequestDecisionReader, createTaskRequestTriage, migrateTaskRequestTriage,
  taskIdOf, triageDecideFunctionState } from "../src/office-room-task-request-triage.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ACCOUNT, DAY, LIMITS, ROOM, cookieOf, hashOf, seatRoom, seedAccounts } from "./support/test-seat-board-harness.mjs";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPgTestSeatBoardReader } from "../src/office-account-test-seat-board.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { call } from "./support/account-http.mjs";

const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
const sha = value => createHash("sha256").update(value).digest("hex");
const DECIDE = "account_synthetic.triage_decide_task_request(text, text, text, text, text, text, text[], text)";
const LIST = "account_synthetic.triage_list_task_requests(text, text, text)";
const OWNER = "account_synthetic.read_task_request_decisions(text, text, text, text, text)";
const ROOM_B = Object.freeze({ environment: "test", officeId: "office-test-b", roomId: "room-test-b" });
const code = promise => promise.then(() => "ok", error => error.code);

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
function asRole(pool, role) {
  return {
    async connect() {
      const client = await pool.connect();
      await client.query(`SET ROLE ${role}`);
      return {
        query: (...args) => client.query(...args), on: (...args) => client.on?.(...args), off: (...args) => client.off?.(...args),
        release(broken) { client.query("RESET ROLE").then(() => client.release(broken), () => client.release(true)); },
      };
    },
  };
}
const task = (assignee, title) => ({ assignee, title, acceptance: [{ id: "c1", check: "The plan is written", evidence: "A short note" }] });

test("Dot's triage of owner task requests on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const directory = await mkdtemp(join(tmpdir(), "task-triage-"));
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); await rm(directory, { recursive: true, force: true }); }
  });
  const database = async (name, schemas, max) => {
    const admin = cluster.admin();
    await query(admin, `CREATE DATABASE ${name}`);
    await admin.end();
    const pool = cluster.database(name, max);
    pools.push(pool);
    for (const file of schemas) for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
    return pool;
  };
  const BOUND = ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"];

  await t.test("the migration needs N1's table, then checks the exact table and the three functions", async () => {
    const bare = await database("bare", BOUND);
    await assert.rejects(migrateTaskRequestTriage({ pool: bare }), { code: "E_PREREQUISITE" });
    await migrateTaskRequests({ pool: bare });
    assert.deepEqual(await checkTriageFunctions({ pool: bare }), { state: "absent" });
    assert.deepEqual(await migrateTaskRequestTriage({ pool: bare }), { status: "created" });
    assert.deepEqual(await checkTriageFunctions({ pool: bare }), { state: "current" });
    assert.deepEqual(await migrateTaskRequestTriage({ pool: bare }), { status: "present" });
    for (const [name, change] of [["public", `GRANT EXECUTE ON FUNCTION ${DECIDE} TO PUBLIC`],
      ["invoker", `ALTER FUNCTION ${DECIDE} SECURITY INVOKER`], ["path", `ALTER FUNCTION ${LIST} SET search_path = public`],
      ["column", "ALTER TABLE account_synthetic.account_task_request_decisions ADD COLUMN seat text"]]) {
      const db = await database("t_" + name, BOUND);
      await migrateTaskRequests({ pool: db });
      await migrateTaskRequestTriage({ pool: db });
      await query(db, change);
      await assert.rejects(migrateTaskRequestTriage({ pool: db }), { code: "E_UNEXPECTED_SHAPE" }, name);
      if (name !== "column") assert.notEqual((await checkTriageFunctions({ pool: db })).state, "current", name);
    }
    const client = await bare.connect();
    try { assert.equal(await triageDecideFunctionState(client), "current"); } finally { client.release(); }
  });

  // Two real-seat rooms, each bound to its own Account office, each with its own seats.
  const pool = await database("office_seat_test", BOUND, 32);
  const now = () => Date.now();
  await migrateTestSeatBoard({ pool });
  await seedAccounts(pool, now(), [{ name: "owner-a", office: ACCOUNT.officeId, role: "owner" },
    { name: "owner-b", office: "office-acct-b", role: "owner" }]);
  const roomA = await seatRoom({ pool, directory, now });
  const roomB = await seatRoom({ pool, directory, now, room: ROOM_B });
  await bindTestSeatRoom({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await bindTestSeatRoom({ pool, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B });
  await migrateTaskRequests({ pool });
  await migrateTaskRequestTriage({ pool });
  const checkpointOf = room => createSeatCheckpoint({ path: join(directory, room.roomId + ".checkpoint"), ...room });
  const gateOf = room => ({ limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000, checkpoint: checkpointOf(room) });
  const triageOf = (room, extra = {}) => createTaskRequestTriage({ pool, ...room, now, gate: gateOf(room), enabled: true, ...extra });
  const triageA = triageOf(ROOM), triageB = triageOf(ROOM_B);
  const owners = {
    a: createPgTaskRequestService({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, officeId: ROOM.officeId, roomId: ROOM.roomId, enabled: true }),
    b: createPgTaskRequestService({ pool, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B, enabled: true }),
  };
  let n = 0;
  const ask = async (who = "a", title = "Request " + (++n)) => {
    const name = who === "a" ? "owner-a" : "owner-b";
    const made = await owners[who].submit({ tokenHash: hashOf(name), csrfHash: sha("csrf-" + name), requestKey: ("key-" + n).padEnd(20, "x"),
      title, description: "Please do this.\nThanks" });
    assert.equal(made.status, "created");
    return made.request.requestId;
  };
  const count = async (sql, values) => Number((await query(pool, sql, values)).rows[0].n);
  const events = room => count(`SELECT count(*)::int AS n FROM office_synthetic.room_records WHERE office_id = $1 AND room_id = $2
    AND record ~ '^event:'`, [room.officeId, room.roomId]);
  const decisions = () => count("SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions");
  const taskRecord = async id => (await query(pool, `SELECT value::text AS v FROM office_synthetic.room_records
    WHERE office_id = $1 AND room_id = $2 AND record = $3`, [ROOM.officeId, ROOM.roomId, "task:" + id])).rows[0]?.v;

  await t.test("Dot lists its own room's pending requests; a lead seat or a foreign bearer cannot", async () => {
    const id = await ask();
    const listed = await triageA.list(roomA.bearer.dot);
    assert.deepEqual(listed.requests.map(entry => entry.requestId), [id]);
    assert.equal(listed.requests[0].description, "Please do this.\nThanks");
    assert.equal(JSON.stringify(listed).includes("owner-a"), false, "no owner identity");
    assert.equal(await code(triageA.list(roomA.bearer.claude)), "E_FORBIDDEN");
    assert.equal(await code(triageA.list(roomA.bearer.grok)), "E_FORBIDDEN");
    assert.equal(await code(triageA.list(roomB.bearer.dot)), "E_UNAUTHENTICATED", "room B's Dot in room A");
    assert.equal(await code(triageA.list("aot_" + "x".repeat(43))), "E_UNAUTHENTICATED");
    assert.deepEqual((await triageB.list(roomB.bearer.dot)).requests, [], "room B sees none of room A's requests");
  });

  let accepted;
  await t.test("accept creates the tasks as Dot in the same transaction; a replay answers the same; a changed body conflicts", async () => {
    const id = (await triageA.list(roomA.bearer.dot)).requests[0].requestId;
    const before = await events(ROOM);
    const body = { requestId: id, decision: "accept", tasks: [task("claude", "Draft the plan"), task("grok", "Check the numbers")] };
    const first = await triageA.decide(roomA.bearer.dot, body);
    assert.deepEqual([first.status, first.taskIds, first.replayed], ["accepted", [taskIdOf(id, 1), taskIdOf(id, 2)], false]);
    assert.equal(await events(ROOM), before + 2);
    for (const [i, assignee] of ["claude", "grok"].entries()) {
      const record = JSON.parse(await taskRecord(taskIdOf(id, i + 1)));
      assert.equal(record.value.assignee, assignee);
      assert.equal(record.value.state, "assigned");
    }
    const creators = (await query(pool, `SELECT value->'actor'->>'seat' AS seat FROM office_synthetic.room_records
      WHERE office_id = $1 AND room_id = $2 AND record ~ '^event:' ORDER BY length(record) DESC, record DESC LIMIT 2`, [ROOM.officeId, ROOM.roomId])).rows;
    assert.deepEqual(creators.map(row => row.seat), ["dot", "dot"], "Dot is the actor, never the owner");
    const again = await triageA.decide(roomA.bearer.dot, body);
    assert.deepEqual({ ...again, replayed: false }, first);
    assert.equal(again.replayed, true);
    assert.equal(await events(ROOM), before + 2, "a replay writes nothing");
    for (const changed of [{ ...body, tasks: [task("claude", "Draft the plan")] }, { requestId: id, decision: "decline", reason: "No" },
      { ...body, tasks: [task("claude", "Draft the plan"), task("claude", "Check the numbers")] }]) {
      assert.equal(await code(triageA.decide(roomA.bearer.dot, changed)), "E_DECISION_CONFLICT");
    }
    assert.deepEqual((await triageA.list(roomA.bearer.dot)).requests, [], "a decided request is no longer pending");
    accepted = { id, first };
  });

  await t.test("decline stores only the decision; bad bodies and unknown requests change nothing", async () => {
    const id = await ask();
    const before = await events(ROOM);
    const declined = await triageA.decide(roomA.bearer.dot, { requestId: id, decision: "decline", reason: "Out of scope for this week" });
    assert.deepEqual([declined.status, declined.taskIds], ["declined", []]);
    assert.equal(await events(ROOM), before);
    const stored = await decisions();
    for (const bad of [{ requestId: id }, { requestId: id, decision: "accept", tasks: [] },
      { requestId: id, decision: "accept", tasks: [task("claude", "a"), task("claude", "b"), task("claude", "c"), task("claude", "d")] },
      { requestId: id, decision: "accept", tasks: [task("dot", "self")] }, { requestId: id, decision: "accept", tasks: [{ ...task("claude", "x"), seat: 1 }] },
      { requestId: id, decision: "decline", reason: "" }, { requestId: "not-a-uuid", decision: "decline", reason: "x" },
      { requestId: id, decision: "decline", reason: "x", owner: "owner-a" }]) {
      assert.equal(await code(triageA.decide(roomA.bearer.dot, bad)), "E_INVALID_REQUEST", JSON.stringify(bad));
    }
    assert.equal(await code(triageA.decide(roomA.bearer.dot, { requestId: "00000000-0000-4000-8000-000000000000", decision: "decline",
      reason: "x" })), "E_REQUEST_NOT_FOUND");
    assert.equal(await decisions(), stored);
  });

  await t.test("cross-tenant and wrong seat: nothing is decided or written", async () => {
    const idA = await ask("a"), idB = await ask("b");
    const before = [await events(ROOM), await events(ROOM_B), await decisions()];
    const accept = id => ({ requestId: id, decision: "accept", tasks: [task("claude", "Do it")] });
    assert.equal(await code(triageB.decide(roomB.bearer.dot, accept(idA))), "E_REQUEST_NOT_FOUND", "room B's Dot, room A's request");
    assert.equal(await code(triageA.decide(roomA.bearer.dot, accept(idB))), "E_REQUEST_NOT_FOUND", "room A's Dot, room B's request");
    assert.equal(await code(triageA.decide(roomB.bearer.dot, accept(idA))), "E_UNAUTHENTICATED", "room B's bearer on room A");
    assert.equal(await code(triageA.decide(roomA.bearer.claude, accept(idA))), "E_FORBIDDEN");
    assert.equal(await code(triageA.decide(roomA.bearer.grok, accept(idA))), "E_FORBIDDEN");
    assert.deepEqual([await events(ROOM), await events(ROOM_B), await decisions()], before);
    assert.equal((await triageB.decide(roomB.bearer.dot, accept(idB))).status, "accepted", "each Dot decides its own room");
  });

  await t.test("24 concurrent claims with one body make one decision and one set of tasks; different bodies: one wins", async () => {
    const id = await ask();
    const before = await events(ROOM);
    const body = { requestId: id, decision: "accept", tasks: [task("claude", "One"), task("grok", "Two"), task("claude", "Three")] };
    const same = await Promise.all(Array.from({ length: 24 }, () => triageA.decide(roomA.bearer.dot, body)));
    assert.equal(same.filter(result => !result.replayed).length, 1);
    assert.equal(new Set(same.map(result => result.taskIds.join())).size, 1);
    assert.equal(await events(ROOM), before + 3);
    const other = await ask();
    const bodies = Array.from({ length: 8 }, (_, i) => ({ requestId: other, decision: "accept", tasks: [task("claude", "Variant " + i)] }));
    const outcomes = await Promise.all(bodies.map(b => triageA.decide(roomA.bearer.dot, b).then(r => r.status, e => e.code)));
    assert.deepEqual([outcomes.filter(o => o === "accepted").length, outcomes.filter(o => o === "E_DECISION_CONFLICT").length], [1, 7]);
    assert.equal(await events(ROOM), before + 4);
  });

  await t.test("a crash after the first task leaves nothing; the retry completes it exactly once", async () => {
    const id = await ask();
    const before = [await events(ROOM), await decisions()];
    const crashing = triageOf(ROOM, { faults: { afterTask: i => { if (i === 1) throw new Error("simulated crash"); } } });
    const body = { requestId: id, decision: "accept", tasks: [task("claude", "First"), task("grok", "Second")] };
    await assert.rejects(crashing.decide(roomA.bearer.dot, body), /simulated crash/);
    assert.deepEqual([await events(ROOM), await decisions()], before, "no decision and no task");
    assert.equal(await taskRecord(taskIdOf(id, 1)), undefined);
    assert.equal((await triageA.list(roomA.bearer.dot)).requests.some(entry => entry.requestId === id), true, "still pending");
    // A new instance (as after a restart) finishes it; a later replay answers the same without writing.
    const restarted = triageOf(ROOM);
    const done = await restarted.decide(roomA.bearer.dot, body);
    assert.equal(done.replayed, false);
    assert.equal(await events(ROOM), before[0] + 2);
    assert.equal((await triageOf(ROOM).decide(roomA.bearer.dot, body)).replayed, true);
  });

  await t.test("revoked and reissued Dot credentials are refused inside the transaction", async () => {
    const id = await ask();
    const old = roomA.bearer.dot;
    await roomA.operator.revoke({ seat: "dot" });
    assert.equal(await code(triageA.decide(old, { requestId: id, decision: "decline", reason: "x" })), "E_UNAUTHENTICATED");
    const fresh = (await roomA.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
    assert.equal(await code(triageA.list(old)), "E_UNAUTHENTICATED", "the earlier epoch stays refused");
    assert.equal((await triageA.decide(fresh, { requestId: id, decision: "decline", reason: "Not now" })).status, "declined");
    roomA.bearer.dot = fresh;
  });

  await t.test("the owner reads decisions on their own requests only; roles may only EXECUTE their functions", async () => {
    const reader = createPgTaskRequestDecisionReader({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, officeId: ROOM.officeId,
      roomId: ROOM.roomId, enabled: true });
    const mine = await reader.read({ tokenHash: hashOf("owner-a") });
    assert.equal(mine.available, true);
    assert.deepEqual(mine.decisions.get(accepted.id), { status: "accepted", taskIds: accepted.first.taskIds, decidedAt: accepted.first.decidedAt });
    assert.deepEqual(await reader.read({ tokenHash: hashOf("owner-b") }), { available: false }, "another office's owner");
    await query(pool, "CREATE ROLE core_probe NOLOGIN");
    await query(pool, "CREATE ROLE account_probe NOLOGIN");
    for (const role of ["core_probe", "account_probe"]) await query(pool, `GRANT USAGE ON SCHEMA account_synthetic TO ${role}`);
    await query(pool, `GRANT EXECUTE ON FUNCTION ${LIST}, ${DECIDE} TO core_probe`);
    await query(pool, `GRANT EXECUTE ON FUNCTION ${OWNER} TO account_probe`);
    for (const [role, sql] of [["core_probe", "SELECT 1 FROM account_synthetic.account_task_request_decisions"],
      ["core_probe", "SELECT 1 FROM account_synthetic.account_task_requests"],
      ["core_probe", `SELECT account_synthetic.read_task_request_decisions('test','a','office-test-a','room-test-a','${"a".repeat(64)}')`],
      ["account_probe", `SELECT account_synthetic.triage_list_task_requests('test','office-test-a','room-test-a')`],
      ["account_probe", "UPDATE account_synthetic.account_task_request_decisions SET reason = reason"]]) {
      await assert.rejects(query(asRole(pool, role), sql), error => error.code === "42501", `${role}: ${sql}`);
    }
    const viaAccount = createPgTaskRequestDecisionReader({ pool: asRole(pool, "account_probe"), environment: "test", accountOfficeId: ACCOUNT.officeId,
      officeId: ROOM.officeId, roomId: ROOM.roomId, enabled: true });
    assert.equal((await viaAccount.read({ tokenHash: hashOf("owner-a") })).available, true);
    const listed = (await query(asRole(pool, "core_probe"), `SELECT account_synthetic.triage_list_task_requests('test', $1, $2) AS r`,
      [ROOM.officeId, ROOM.roomId])).rows[0].r;
    assert.ok(Array.isArray(JSON.parse(listed)));
  });

  await t.test("the owner's GET shows each request's decision and task IDs; without the reader nothing changes", async () => {
    const common = { environment: "test", now, enabled: true };
    const scope = { environment: "test", accountOfficeId: ACCOUNT.officeId, officeId: ROOM.officeId, roomId: ROOM.roomId };
    const base = { enabled: true, scope: ACCOUNT, taskRequests: owners.a,
      testSeatBoard: createPgTestSeatBoardReader({ pool, ...scope, now, enabled: true }),
      reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
      refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
      logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }) };
    const reader = createPgTaskRequestDecisionReader({ pool, ...scope, enabled: true });
    const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
    const get = async options => {
      const server = createPortableAccountServer({ ...base, ...options });
      const origin = await server.start();
      try {
        return await call(origin, "/api/task-requests", { headers: { ...FETCH, cookie: "__Host-office-account-test=" + cookieOf("owner-a") } });
      } finally { await server.close(); }
    };
    const plain = await get({});
    assert.equal(plain.status, 200);
    assert.ok(plain.body.requests.every(request => request.status === "pending" && !("decision" in request)), "N1 as before");
    const shown = await get({ taskRequestDecisions: reader });
    const mine = shown.body.requests.find(request => request.requestId === accepted.id);
    assert.deepEqual([mine.status, mine.decision], ["accepted", { decidedAt: accepted.first.decidedAt, taskIds: accepted.first.taskIds }]);
    assert.ok(shown.body.requests.some(request => request.status === "declined" && request.decision.taskIds.length === 0));
    assert.ok(shown.body.requests.some(request => request.status === "pending" && request.decision === null));
    assert.throws(() => createPortableAccountServer({ ...base, taskRequestDecisions: createPgTaskRequestDecisionReader({ pool,
      environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B, enabled: true }) }), TypeError, "another scope");
  });
});
