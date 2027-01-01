// N7-C4: the meeting dispatch on a real, private PostgreSQL (ROOM_PG_BIN), with the actual N7-WORK P1 gate
// (createMeetingTask), the actual N7 decision proof and N3's reviewed decide function in one joined room
// transaction. Test only: disposable Account rows, a real-seat Test room made by the real seat operator with fake
// bearers held in memory, fictional text. No provider, route, port, network or real grant.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ACCOUNT, DAY, LIMITS, ROOM, hashOf, seatRoom, seedAccounts } from "./support/test-seat-board-harness.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { createSeatCheckpoint } from "../src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../src/office-room-seat-credential.mjs";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { openSyntheticTaskRecord } from "../src/office-room-storage-port.mjs";
import { createPgTaskRequestService, migrateTaskRequests } from "../src/office-account-task-request.mjs";
import { createPgTaskRequestDecisionReader, createTaskRequestTriage, migrateTaskRequestTriage } from "../src/office-room-task-request-triage.mjs";
import { createPgRoomMeetingThreads, migrateMeetingRequests } from "../src/office-room-meeting-thread-pg.mjs";
import { createMeetingDispatch, dispatchPlanFor, dispatchTasksOf } from "../src/office-room-meeting-dispatch.mjs";
import { createPgMeetingDispatch, pgMeetingDispatchRoom } from "../src/office-room-meeting-dispatch-pg.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const code = promise => promise.then(() => "ok", error => error.code);
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
const SEATS = ["dot", "claude", "grok"];
const PHASES = ["proposal", "review", "revision"];
const CONTENT = {
  proposal: seat => ({ text: seat + " proposes a fictional plan", evidence: "fictional evidence", uncertainty: "none known" }),
  review: seat => ({ reviews: SEATS.filter(peer => peer !== seat).map(of => ({ of, text: seat + " reviewed " + of })) }),
  revision: seat => ({ text: seat + " agrees with the split", unresolved: [] }),
};
const acceptance = [{ id: "check", check: "A fictional check", evidence: "A fictional note" }];
const stream = (id, owner, verifier, extra = {}) => ({ id, owner, verifier, title: "Fictional " + id, acceptance, ...extra });
// The first real demo: three workstreams, one per seat, each verified by another seat; inside N3's 3-task cap.
const DEMO = [stream("ws-build", "claude", "grok"), stream("ws-data", "grok", "dot"), stream("ws-fixture", "dot", "claude", { delegate: "codex" })];
const taskIdOf = (requestId, ordinal) => `tr-${requestId}-${ordinal}`;

test("N7-C4 meeting dispatch on the real gate, proof and N3 function in one PostgreSQL transaction", async t => {
  const cluster = await startCluster();
  const pools = [];
  const dir = await mkdtemp(join(tmpdir(), "n7-dispatch-"));
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); await rm(dir, { recursive: true, force: true }); }
  });
  const admin = cluster.admin();
  await query(admin, "CREATE DATABASE meeting_dispatch");
  await admin.end();
  const pool = cluster.database("meeting_dispatch", 32); pools.push(pool);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
  }
  const now = () => Date.now();
  await migrateTestSeatBoard({ pool });
  await seedAccounts(pool, now(), [{ name: "owner-c4", office: ACCOUNT.officeId, role: "owner" }]);
  const room = await seatRoom({ pool, directory: dir, now });
  const bearer = room.bearer;
  await bindTestSeatRoom({ pool, accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await migrateTaskRequests({ pool }); await migrateTaskRequestTriage({ pool }); await migrateMeetingRequests({ pool });
  const checkpoint = createSeatCheckpoint({ path: join(dir, ROOM.roomId + ".checkpoint"), ...ROOM });
  const gate = { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000, checkpoint };
  const meeting = createPgRoomMeetingThreads({ pool, ...ROOM, now, gate, enabled: true });
  const owner = createPgTaskRequestService({ pool, ...ROOM, accountOfficeId: ACCOUNT.officeId, enabled: true });
  const reader = createPgTaskRequestDecisionReader({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM, enabled: true });
  let fault = null;
  const dispatcher = createPgMeetingDispatch({ pool, ...ROOM, now, gate, enabled: true, faults: { afterTask: ordinal => fault?.(ordinal) } });
  const lifecycle = createSeatCredentialTaskGate({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...ROOM, now, ...gate,
    enabled: true, profile: "test-seat", meetingTasks: true });
  // The strict lifecycle gate (C5): meetingOnlyCreation, as the meeting-mode runtime would run it.
  const strict = createSeatCredentialTaskGate({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...ROOM, now, ...gate,
    enabled: true, profile: "test-seat", meetingTasks: true, meetingOnlyCreation: true });
  const legacy = createSeatCredentialTaskGate({ openStore: scope => createPgRoomStoragePort({ pool, ...scope }), ...ROOM, now, ...gate,
    enabled: true, profile: "test-seat" });
  const ordinary = (taskId, title = "Ordinary") => ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId: "create",
    expectedVersion: 0, type: "task.created", payload: { title, assignee: "claude", acceptance, dependsOn: [] } });
  let n = 0;
  const ask = async () => {
    const made = await owner.submit({ tokenHash: hashOf("owner-c4"), csrfHash: hash("csrf-owner-c4"),
      requestKey: ("c4-" + (++n)).padEnd(20, "x"), title: "Fictional request " + n, description: "Discuss, then divide the work." });
    assert.equal(made.status, "created");
    return made.request.requestId;
  };
  const discuss = async id => {
    await meeting.open(bearer.dot, { requestId: id, agenda: "Plan the fictional request" });
    for (const phase of PHASES) for (const seat of SEATS) await meeting.contribute(bearer[seat], { requestId: id, phase, content: CONTENT[phase](seat) });
  };
  const decide = async (id, workstreams = DEMO) => {
    await meeting.decide(bearer.dot, { requestId: id, summary: "Each seat takes one part; another seat verifies it",
      evidence: SEATS.map(seat => ({ seat, phase: "revision" })), workstreams });
  };
  const decided = async (workstreams = DEMO) => { const id = await ask(); await discuss(id); await decide(id, workstreams); return id; };
  const planned = (id, workstreams = DEMO) => dispatchTasksOf(dispatchPlanFor(id, { decidedBy: "dot", decidedAt: 1,
    evidence: SEATS.map(seat => ({ seat })), workstreams }));
  const count = async prefix => Number((await query(pool, `SELECT count(*)::int AS n FROM office_synthetic.room_records
    WHERE office_id = $1 AND room_id = $2 AND record LIKE $3`, [ROOM.officeId, ROOM.roomId, prefix + "%"])).rows[0].n);
  const decisions = async () => Number((await query(pool, "SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions")).rows[0].n);
  const snapshot = async () => [await count("task:"), await count("event:"), await count("outbox:"), await count("inbox:"), await decisions()];
  const rawTask = async id => {
    const row = (await query(pool, `SELECT value::text AS v FROM office_synthetic.room_records WHERE office_id = $1 AND room_id = $2
      AND record = $3`, [ROOM.officeId, ROOM.roomId, "task:" + id])).rows[0];
    return row ? JSON.parse(row.v) : undefined;
  };
  const pending = async id => (await owner.list({ tokenHash: hashOf("owner-c4") })).requests.find(r => r.requestId === id)?.status;

  await t.test("no tasks before the decision: no thread, an open discussion and an undecided meeting all refuse", async () => {
    const id = await ask();
    const before = await snapshot();
    assert.equal(await code(dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })), "E_MEETING_REQUIRED", "no thread");
    await meeting.open(bearer.dot, { requestId: id, agenda: "Still discussing" });
    await meeting.contribute(bearer.claude, { requestId: id, phase: "proposal", content: CONTENT.proposal("claude") });
    assert.equal(await code(dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })), "E_MEETING_REQUIRED", "undecided");
    assert.deepEqual(await snapshot(), before);
    assert.equal(await pending(id), "pending");
    assert.equal((await reader.read({ tokenHash: hashOf("owner-c4") })).decisions.has(id), false);
  });

  let main;
  await t.test("the decided three-seat plan becomes three v2 tasks with stable IDs, in one commit, linked for the owner", async () => {
    const id = await decided();
    const before = await snapshot();
    const result = await dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) });
    assert.equal(result.replayed, false);
    assert.deepEqual(result.tasks.map(t => [t.taskId, t.assignee, t.verifier]), [[taskIdOf(id, 1), "claude", "grok"],
      [taskIdOf(id, 2), "grok", "dot"], [taskIdOf(id, 3), "dot", "claude"]]);
    const after = await snapshot();
    assert.deepEqual([after[0] - before[0], after[4] - before[4]], [3, 1], "three tasks and one decision row");
    for (const [i, ws] of DEMO.entries()) {
      const stored = await rawTask(taskIdOf(id, i + 1));
      const task = openSyntheticTaskRecord(stored, { ...ROOM, meetingTaskRecords: true }, "task:" + taskIdOf(id, i + 1));
      assert.equal(task.schema, "ai-office.task.v2");
      assert.deepEqual([task.assignee, task.state, task.attempt, task.verificationEventId, Object.hasOwn(task, "supersedes")],
        [ws.owner, "assigned", 1, null, false]);
      assert.deepEqual(task.meeting, { requestId: id, workstreamId: ws.id, ordinal: i + 1, decisionVersion: task.meeting.decisionVersion,
        verifier: ws.verifier, ...(ws.delegate ? { delegate: ws.delegate } : {}) });
      assert.equal(openSyntheticTaskRecord(stored, ROOM, "task:" + taskIdOf(id, i + 1)), undefined, "without the opt-in a v2 record fails closed");
    }
    const link = (await reader.read({ tokenHash: hashOf("owner-c4") })).decisions.get(id);
    assert.deepEqual([link.status, link.taskIds], ["accepted", [1, 2, 3].map(o => taskIdOf(id, o))]);
    main = { id, result };
  });

  await t.test("exact replays return the same IDs and write nothing; a changed plan or a lead seat is refused", async () => {
    const before = await snapshot();
    for (let i = 0; i < 3; i++) {
      const again = await dispatcher.dispatch(bearer.dot, { requestId: main.id, tasks: planned(main.id) });
      assert.deepEqual({ ...again, replayed: false }, main.result);
      assert.equal(again.replayed, true);
    }
    const tasks = planned(main.id);
    assert.equal(await code(dispatcher.dispatch(bearer.dot, { requestId: main.id, tasks: tasks.slice(0, 2) })), "E_PLAN_MISMATCH");
    assert.equal(await code(dispatcher.dispatch(bearer.dot, { requestId: main.id,
      tasks: tasks.map((t, i) => i === 1 ? { ...t, verifier: "claude" } : t) })), "E_PLAN_MISMATCH");
    assert.equal(await code(dispatcher.dispatch(bearer.claude, { requestId: main.id, tasks })), "E_FORBIDDEN");
    assert.equal(await code(dispatcher.dispatch(bearer.grok, { requestId: main.id, tasks })), "E_FORBIDDEN");
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("cross-verifier roles: each designated verifier reads its workstream only; the other lead does not", async () => {
    const [build, data, fixture] = [1, 2, 3].map(o => taskIdOf(main.id, o));
    assert.equal((await lifecycle.readTask(bearer.grok, { taskId: build })).meeting.verifier, "grok");
    assert.equal(await code(lifecycle.readTask(bearer.grok, { taskId: fixture })), "E_FORBIDDEN");
    assert.equal((await lifecycle.readTask(bearer.claude, { taskId: fixture })).meeting.delegate, "codex");
    assert.equal(await code(lifecycle.readTask(bearer.claude, { taskId: data })), "E_FORBIDDEN");
    assert.equal((await lifecycle.readTask(bearer.dot, { taskId: data })).meeting.verifier, "dot");
  });

  await t.test("a failure after each task write rolls back the decision row and every task; the retry succeeds once", async () => {
    for (const at of [1, 2, 3]) {
      const id = await decided();
      const before = await snapshot();
      fault = ordinal => { if (ordinal === at) throw new Error("simulated failure after task " + at); };
      await assert.rejects(dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) }), new RegExp("after task " + at));
      fault = null;
      assert.deepEqual(await snapshot(), before, "after task " + at);
      assert.equal(await rawTask(taskIdOf(id, 1)), undefined);
      assert.equal(await pending(id), "pending");
      assert.equal((await dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })).replayed, false);
      assert.equal((await snapshot())[0], before[0] + 3);
    }
  });

  await t.test("the direct N3 path is guarded: meeting mode refuses a new accept; ordinary task.created cannot take a tr- ID", async () => {
    const id = await decided();
    const triage = createTaskRequestTriage({ pool, ...ROOM, now, gate, enabled: true, meetingMode: true });
    const before = await snapshot();
    assert.equal(await code(triage.decide(bearer.dot, { requestId: id, decision: "accept",
      tasks: [{ assignee: "claude", title: "Bypass", acceptance }] })), "E_MEETING_REQUIRED");
    assert.equal(await code(lifecycle.write(bearer.dot, { schema: "ai-office.write.v1", synthetic: true, taskId: taskIdOf(id, 1), attempt: 1,
      eventId: "tr-created", expectedVersion: 0, type: "task.created", payload: { title: "Bypass", assignee: "claude", acceptance, dependsOn: [] } })),
      "E_MEETING_TASK_ID_RESERVED");
    assert.deepEqual(await snapshot(), before);
    assert.equal((await dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })).replayed, false, "the meeting path still works");
  });

  await t.test("a seat revoked and reissued after the decision makes the meeting stale: no tasks, yet earlier dispatches replay", async () => {
    const id = await decided();
    const before = await snapshot();
    await room.operator.revoke({ seat: "grok" });
    bearer.grok = (await room.operator.issue({ seat: "grok", ttlMs: DAY })).bearer;
    assert.equal(await code(dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })), "E_MEETING_AUTHORITY_STALE");
    assert.deepEqual(await snapshot(), before);
    assert.equal(await pending(id), "pending");
    const again = await dispatcher.dispatch(bearer.dot, { requestId: main.id, tasks: planned(main.id) });
    assert.deepEqual([again.replayed, again.tasks], [true, main.result.tasks], "history answers; nothing new is written");
    assert.deepEqual(await snapshot(), before);
  });

  // C5: the strict gate (meetingOnlyCreation) and the original live room transaction handle.
  await t.test("C5 strict: no fresh ordinary task.created with any ID; a historical ordinary creation still replays exactly", async () => {
    const historical = ordinary("c5-historical", "Made before meeting mode");
    const made = await legacy.write(bearer.dot, historical);
    const before = await snapshot();
    for (const id of ["c5-any-id", "anything-else.1", taskIdOf(main.id, 9), "tr-not-a-request"]) {
      assert.equal(await code(strict.write(bearer.dot, ordinary(id))), "E_MEETING_ONLY_CREATION", id);
    }
    assert.equal(await code(strict.write(bearer.claude, ordinary("c5-by-claude"))), "E_FORBIDDEN", "a lead never creates");
    const replay = await strict.write(bearer.dot, historical);
    assert.deepEqual([replay.task.taskId, replay.event.seq], [made.task.taskId, made.event.seq], "exact replay unchanged");
    assert.equal(await code(strict.write(bearer.dot, ordinary("c5-historical", "Changed"))), "E_IDEMPOTENCY_MISMATCH");
    const after = await snapshot();
    assert.deepEqual([after[0], after[1], after[4]], [before[0], before[1], before[4]], "no task, event or decision added");
    assert.equal(await rawTask("c5-any-id"), undefined);
  });

  await t.test("C5 strict: the meeting dispatch creates through the gate with the strict flag on", async () => {
    const id = await decided();
    // C6: the same tasks with every object's keys in reverse order dispatch as well.
    const reversed = value => Array.isArray(value) ? value.map(reversed) : value !== null && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)])) : value;
    const result = await dispatcher.dispatch(bearer.dot, { requestId: id, tasks: reversed(planned(id)) });
    assert.equal(result.tasks.length, 3);
    assert.equal((await strict.readTask(bearer.dot, { taskId: taskIdOf(id, 3) })).meeting.delegate, "codex");
  });

  await t.test("C5 handle: a copied or wrapped room transaction is refused, and the whole dispatch rolls back", async () => {
    const base = pgMeetingDispatchRoom({ pool, ...ROOM, now, gate });
    const withHandle = handleFor => createMeetingDispatch({ ...ROOM, enabled: true,
      runInRoom: work => base(tx => work({ ...tx, createMeetingTask: (b, input, handle) => tx.createMeetingTask(b, input, handleFor(handle, input.ordinal)) })) });
    const copies = [["spread copy", handle => ({ ...handle })], ["wrapper", handle => ({ get: handle.get, put: handle.put })],
      ["proxy", handle => new Proxy(handle, {})], ["frozen copy", handle => Object.freeze({ ...handle })]];
    for (const [name, copy] of copies) {
      const id = await decided();
      const before = await snapshot();
      assert.equal(await code(withHandle(copy).dispatch(bearer.dot, { requestId: id, tasks: planned(id) })), "E_FORBIDDEN", name);
      assert.deepEqual(await snapshot(), before, name);
      assert.equal(await pending(id), "pending", name);
    }
    // The original handle for task 1, a copy for task 2: task 1's write is rolled back with the decision row.
    const id = await decided();
    const before = await snapshot();
    assert.equal(await code(withHandle((handle, ordinal) => ordinal === 1 ? handle : { ...handle })
      .dispatch(bearer.dot, { requestId: id, tasks: planned(id) })), "E_FORBIDDEN");
    assert.deepEqual(await snapshot(), before, "nothing of task 1 survives");
    assert.equal(await rawTask(taskIdOf(id, 1)), undefined);
    // A handle kept after its transaction ended is no longer live.
    let escaped;
    await base(async tx => { escaped = tx.roomTx; return null; }).catch(() => {});
    const late = createMeetingDispatch({ ...ROOM, enabled: true,
      runInRoom: work => base(tx => work({ ...tx, createMeetingTask: (b, input) => tx.createMeetingTask(b, input, escaped) })) });
    assert.equal(await code(late.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })), "E_FORBIDDEN", "an ended handle");
    assert.deepEqual(await snapshot(), before);
    // The untouched adapter still dispatches the same request exactly once.
    assert.equal((await dispatcher.dispatch(bearer.dot, { requestId: id, tasks: planned(id) })).replayed, false);
  });
});
