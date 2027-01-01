// Dot's triage of owner task requests (N3) on a real, private PostgreSQL (ROOM_PG_BIN).
// Test only: fake local Account rows, a real-seat Test room made by the real seat operator
// with fake bearers held in memory, no provider, no sign-in, no network, nothing printed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkTaskRequestFunctions, createPgTaskRequestService, migrateTaskRequests } from "../src/office-account-task-request.mjs";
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

  // Follow-on fix: the limit counts unresolved requests only; the owner's decisions are bounded; Dot is judged after waits.
  const submitB = (key, title) => owners.b.submit({ tokenHash: hashOf("owner-b"), csrfHash: sha("csrf-owner-b"),
    requestKey: key.padEnd(20, "x"), title, description: "Fix test" });
  const SUBMIT = "account_synthetic.submit_task_request(text, text, text, text, text, text, text, text, text)";

  await t.test("50 resolved requests no longer block the room; the limit still holds at 50 unresolved; retries answer the same", async () => {
    const declineB = id => triageB.decide(roomB.bearer.dot, { requestId: id, decision: "decline", reason: "Resolved" });
    const first = [];
    for (let i = 0; i < 50; i++) {
      const made = await submitB("fix-a-" + i, "Fix A " + i);
      assert.equal(made.status, "created", "request " + i);
      first.push(made.request.requestId);
    }
    assert.deepEqual(await submitB("fix-over-1", "Over"), { status: "limit" }, "50 unresolved: the 51st waits");
    const replay = await submitB("fix-a-7", "Fix A 7");
    assert.deepEqual([replay.status, replay.request.requestId], ["replayed", first[7]], "a retry at the limit answers the same");
    assert.deepEqual(await submitB("fix-a-7", "Changed"), { status: "conflict" });
    for (const id of first) assert.equal((await declineB(id)).status, "declined");
    const next = await submitB("fix-over-1", "Over");
    assert.equal(next.status, "created", "after 50 resolved, a new request is taken");
    const again = await submitB("fix-a-7", "Fix A 7");
    assert.deepEqual([again.status, again.request.requestId], ["replayed", first[7]], "a retry of a decided request is still the same one");
    for (let i = 1; i < 50; i++) assert.equal((await submitB("fix-b-" + i, "Fix B " + i)).status, "created", "unresolved " + (i + 1));
    assert.deepEqual(await submitB("fix-over-2", "Over 2"), { status: "limit" }, "the cap holds at 50 unresolved");
    // Decisions in another room do not free this one.
    const idA = await ask("a");
    await triageA.decide(roomA.bearer.dot, { requestId: idA, decision: "decline", reason: "Other room" });
    assert.deepEqual(await submitB("fix-over-2", "Over 2"), { status: "limit" });
    // Accepting frees a place as declining does.
    const pendingB = (await triageB.list(roomB.bearer.dot)).requests[0].requestId;
    assert.equal((await triageB.decide(roomB.bearer.dot, { requestId: pendingB, decision: "accept", tasks: [task("claude", "Take it")] })).status, "accepted");
    assert.equal((await submitB("fix-over-2", "Over 2")).status, "created");
    assert.deepEqual(await submitB("fix-over-3", "Over 3"), { status: "limit" });
  });

  await t.test("the owner's decisions cover only the 21 requests the list reads", async () => {
    const reader = createPgTaskRequestDecisionReader({ pool, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B, enabled: true });
    const listed = await owners.b.list({ tokenHash: hashOf("owner-b") });
    assert.equal(listed.requests.length, 20);
    assert.equal(listed.truncated, true);
    const latest = (await query(pool, `SELECT request_id::text AS id FROM account_synthetic.account_task_requests
      WHERE office_id = $1 AND room_id = $2 ORDER BY created_at DESC, request_id LIMIT 21`, [ROOM_B.officeId, ROOM_B.roomId])).rows.map(row => row.id);
    const decidedInRoom = await count(`SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions d
      JOIN account_synthetic.account_task_requests r USING (environment, request_id) WHERE r.office_id = $1`, [ROOM_B.officeId]);
    assert.ok(decidedInRoom > 21, "more decisions exist than one page");
    for (const id of latest.slice(0, 3)) await triageB.decide(roomB.bearer.dot, { requestId: id, decision: "decline", reason: "Page" });
    const { decisions: got } = await reader.read({ tokenHash: hashOf("owner-b") });
    assert.ok(got.size <= 21);
    assert.ok([...got.keys()].every(id => latest.includes(id)), "only decisions on the requests the list reads");
    const decidedLatest = await count(`SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions
      WHERE request_id::text = ANY (pg_catalog.string_to_array($1, ','))`, [latest.join(",")]);
    assert.equal(got.size, decidedLatest, "every decision on those requests is there");
    assert.deepEqual([...got.keys()].sort(), latest.slice(0, 3).sort(), "the three decided on this page, none of the older ones");
  });

  await t.test("Dot is judged again after a lock wait: a credential that expires meanwhile gets no answer and stores nothing", async () => {
    let offset = 0;
    const clock = () => Date.now() + offset;
    const waiting = triageOf(ROOM, { now: clock });
    const hold = async sql => {
      const client = await pool.connect();
      await client.query("BEGIN");
      await client.query(sql.text, sql.values);
      return client;
    };
    let pendingNow;
    const blocked = async () => {
      for (let i = 0; i < 200; i++) {
        if (await count(`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock'
          AND datname = current_database()`) > 0) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail("the call never waited on the lock: " + String(await Promise.race([pendingNow, "still running"])));
    };
    const rowLock = id => ({ text: "SELECT 1 FROM account_synthetic.account_task_requests WHERE request_id = $1 FOR UPDATE", values: [id] });
    const roomLock = { text: "SELECT 1 FROM office_synthetic.room_anchors WHERE environment = $1 AND office_id = $2 AND room_id = $3 FOR UPDATE",
      values: [ROOM.environment, ROOM.officeId, ROOM.roomId] };
    const expireWhileWaiting = async (lock, call) => {
      offset = 0;
      const holder = await hold(lock);
      let early;
      const pending = pendingNow = call().then(() => "ok", error => error.code ?? error.message).then(result => { early = result; return result; });
      try { await blocked(); assert.equal(early, undefined); offset = 2 * DAY; } finally { await holder.query("COMMIT"); holder.release(); }
      return pending;
    };
    // A first decline, a replay of it, and a new decline, list: each after waiting while the credential expired.
    const decidedId = await ask();
    const decline = { requestId: decidedId, decision: "decline", reason: "Resolved" };
    assert.equal((await waiting.decide(roomA.bearer.dot, decline)).status, "declined", "with a valid credential");
    assert.equal(await expireWhileWaiting(rowLock(decidedId), () => waiting.decide(roomA.bearer.dot, decline)), "E_UNAUTHENTICATED", "replay");
    const fresh = await ask();
    const stored = await decisions();
    assert.equal(await expireWhileWaiting(rowLock(fresh), () => waiting.decide(roomA.bearer.dot,
      { requestId: fresh, decision: "decline", reason: "Late" })), "E_UNAUTHENTICATED", "decline");
    assert.equal(await decisions(), stored, "the decision was rolled back");
    const before = await events(ROOM);
    assert.equal(await expireWhileWaiting(rowLock(fresh), () => waiting.decide(roomA.bearer.dot,
      { requestId: fresh, decision: "accept", tasks: [task("claude", "Late")] })), "E_UNAUTHENTICATED", "accept");
    assert.deepEqual([await decisions(), await events(ROOM)], [stored, before], "no decision and no task");
    assert.equal(await expireWhileWaiting(roomLock, () => waiting.decide(roomA.bearer.dot,
      { requestId: "00000000-0000-4000-8000-000000000000", decision: "decline", reason: "x" })), "E_UNAUTHENTICATED", "not found, after the room lock");
    assert.equal(await expireWhileWaiting(roomLock, () => waiting.list(roomA.bearer.dot)), "E_UNAUTHENTICATED", "list");
    offset = 0;
    assert.equal((await waiting.decide(roomA.bearer.dot, { requestId: fresh, decision: "decline", reason: "On time" })).status, "declined");
  });

  await t.test("the pushed N1 submit and the first owner read are upgraded exactly, keeping grants; anything else is refused", async () => {
    const OLD_COUNT = `  SELECT pg_catalog.count(*) INTO v_pending FROM account_synthetic.account_task_requests r
    WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending';`;
    const OLD_OWNER_TAIL = `  RETURN (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('requestId', d.request_id, 'status', d.decision,
      'taskIds', d.task_ids, 'decidedAt', d.decided_at) ORDER BY d.decided_at DESC, d.request_id), '[]'::json)::text
    FROM account_synthetic.account_task_request_decisions d
    JOIN account_synthetic.account_task_requests r ON r.environment = d.environment AND r.request_id = d.request_id
    WHERE d.environment = p_environment AND r.account_office_id = p_account_office_id AND r.account_id = v_account
      AND r.office_id = p_office_id AND r.room_id = p_room_id);`;
    const rewrite = async (db, fn, change) => {
      const def = (await query(db, "SELECT pg_catalog.pg_get_functiondef($1::regprocedure) AS d", [fn])).rows[0].d;
      const changed = change(def);
      assert.notEqual(changed, def);
      await query(db, changed);
    };
    const toOldSubmit = def => def.replace(/  -- Unresolved only:[\s\S]*?  END IF;\n/, OLD_COUNT + "\n");
    const toOldOwner = def => def.replace(/  -- Only the decisions on the 21 requests[\s\S]*?d\.request_id = r\.request_id\);/, OLD_OWNER_TAIL);
    const old = await database("upgrade", BOUND);
    await migrateTaskRequests({ pool: old });
    await migrateTaskRequestTriage({ pool: old });
    await rewrite(old, SUBMIT, toOldSubmit);
    await rewrite(old, OWNER, toOldOwner);
    await query(old, "CREATE ROLE upgrade_probe NOLOGIN");
    await query(old, `GRANT EXECUTE ON FUNCTION ${SUBMIT}, ${OWNER} TO upgrade_probe`);
    assert.deepEqual(await checkTaskRequestFunctions({ pool: old }), { state: "absent" }, "Account refuses to start until migrated");
    assert.deepEqual(await checkTriageFunctions({ pool: old }), { state: "absent" });
    assert.deepEqual(await migrateTaskRequests({ pool: old }), { status: "created" });
    assert.deepEqual(await migrateTaskRequestTriage({ pool: old }), { status: "created" });
    assert.deepEqual([await checkTaskRequestFunctions({ pool: old }), await checkTriageFunctions({ pool: old })], [{ state: "current" }, { state: "current" }]);
    assert.deepEqual([await migrateTaskRequests({ pool: old }), await migrateTaskRequestTriage({ pool: old })], [{ status: "present" }, { status: "present" }]);
    const grants = (await query(old, `SELECT pg_catalog.has_function_privilege('upgrade_probe', $1::regprocedure, 'EXECUTE')::text AS a,
      pg_catalog.has_function_privilege('upgrade_probe', $2::regprocedure, 'EXECUTE')::text AS b,
      pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE')::text AS p`, [SUBMIT, OWNER])).rows[0];
    assert.deepEqual(grants, { a: "true", b: "true", p: "false" }, "grants kept, nothing added");
    // One character off the previous body is not the previous body.
    for (const [fn, change, migrate] of [[SUBMIT, def => toOldSubmit(def).replace("r.status = 'pending';", "r.status = 'pending' ;"), migrateTaskRequests],
      [OWNER, def => toOldOwner(def).replace("ORDER BY d.decided_at DESC", "ORDER BY d.decided_at  DESC"), migrateTaskRequestTriage]]) {
      await rewrite(old, fn, change);
      await assert.rejects(migrate({ pool: old }), { code: "E_UNEXPECTED_SHAPE" }, fn);
    }
  });

  await t.test("N7-C2 meeting mode: a new accept is refused and rolled back; decline and an earlier accept's replay still answer", async () => {
    const guarded = triageOf(ROOM, { meetingMode: true });
    assert.throws(() => triageOf(ROOM, { meetingMode: "yes" }), TypeError);
    const id = await ask();
    const before = [await events(ROOM), await decisions()];
    const accept = { requestId: id, decision: "accept", tasks: [task("claude", "Too early")] };
    assert.equal(await code(guarded.decide(roomA.bearer.dot, accept)), "E_MEETING_REQUIRED");
    assert.deepEqual([await events(ROOM), await decisions()], before, "no decision and no task");
    assert.equal((await guarded.list(roomA.bearer.dot)).requests.some(entry => entry.requestId === id), true, "still pending");
    assert.equal((await guarded.decide(roomA.bearer.dot, { requestId: id, decision: "decline", reason: "Not for this week" })).status, "declined");
    // The request accepted earlier with the flag off stays historical: its exact replay answers, nothing is written.
    const replay = await guarded.decide(roomA.bearer.dot, { requestId: accepted.id, decision: "accept",
      tasks: [task("claude", "Draft the plan"), task("grok", "Check the numbers")] });
    assert.deepEqual([replay.replayed, replay.taskIds], [true, accepted.first.taskIds]);
    assert.equal(await events(ROOM), before[0]);
  });
});
