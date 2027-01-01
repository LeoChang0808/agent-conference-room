// N7-WORK Test-only actual PostgreSQL, disposable room/account rows and fictional seats.
// No routes, actual provider, owner UI, or N3 dispatch behavior is enabled.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ACCOUNT, DAY, LIMITS, ROOM, hashOf, seatRoom, seedAccounts } from "./support/test-seat-board-harness.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { createSeatCheckpoint } from "../src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../src/office-room-seat-credential.mjs";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { createRoomTaskService } from "../src/office-room-task-service.mjs";
import { isLiveMeetingRoomTransaction, openSyntheticTaskRecord } from "../src/office-room-storage-port.mjs";
import { createPgTaskRequestService, migrateTaskRequests } from "../src/office-account-task-request.mjs";
import { inRoomTransaction, migrateTaskRequestTriage } from "../src/office-room-task-request-triage.mjs";
import { createPgRoomMeetingThreads, migrateMeetingRequests } from "../src/office-room-meeting-thread-pg.mjs";
import { meetingTaskWriteRequest, serializedTaskRequestLength } from "../src/office-task-model.mjs";
import { readMeetingThread, readCurrentMeetingDecisionForDispatch } from "../src/office-room-meeting-thread.mjs";

const OTHER = Object.freeze({ environment: "test", officeId: "office-test-other", roomId: "room-test-other" });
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
  proposal: seat => ({ text: seat + " plan", evidence: "fictional evidence", uncertainty: "review requested" }),
  review: seat => ({ reviews: SEATS.filter(peer => peer !== seat).map(of => ({ of, text: "reviewed " + of })) }),
  revision: seat => ({ text: seat + " agrees", unresolved: [] }),
};
const acceptance = [{ id: "check", check: "Review it", evidence: "Documented evidence" }];
const stream = (id, owner, verifier, extra = {}) => ({ id, owner, verifier, title: "Work " + id, acceptance, ...extra });
const PLAN = [
  stream("coord", "dot", "claude"),
  stream("implementation", "dot", "grok", { delegate: "codex" }),
  stream("lead", "claude", "dot"),
];
const taskId = (requestId, ordinal) => "tr-" + requestId + "-" + ordinal;
const requestOf = (taskId, attempt, eventId, expectedVersion, type, payload = {}) => ({
  schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId, expectedVersion, type, payload,
});
const report = { checklist: [{ criterionId: "check", selfReported: "pass", inlineEvidence: "Fictional test note" }], limitations: [] };
const checks = result => [{ criterionId: "check", result, method: "Independent inspection" }];
const verify = reportEventId => ({ schema: "ai-office.verification.v1", synthetic: true, reportEventId, checks: checks("pass") });

test("N7 meeting-linked execution contract on private PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const dir = await mkdtemp(join(tmpdir(), "n7-work-"));
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); await rm(dir, { recursive: true, force: true }); }
  });
  const admin = cluster.admin();
  await query(admin, "CREATE DATABASE meeting_work");
  await admin.end();
  const pool = cluster.database("meeting_work", 32); pools.push(pool);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
  }
  const now = () => Date.now();
  await migrateTestSeatBoard({ pool });
  await seedAccounts(pool, now(), [{ name: "owner-work", office: ACCOUNT.officeId, role: "owner" }]);
  const { bearer, operator } = await seatRoom({ pool, directory: dir, now });
  const foreign = await seatRoom({ pool, directory: dir, now, room: OTHER });
  await bindTestSeatRoom({ pool, accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await migrateTaskRequests({ pool }); await migrateTaskRequestTriage({ pool }); await migrateMeetingRequests({ pool });
  const checkpoint = createSeatCheckpoint({ path: join(dir, ROOM.roomId + ".checkpoint"), ...ROOM });
  const gateOpts = { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000, checkpoint };
  const meeting = createPgRoomMeetingThreads({ pool, ...ROOM, now, gate: gateOpts, enabled: true });
  const owner = createPgTaskRequestService({ pool, ...ROOM, accountOfficeId: ACCOUNT.officeId, enabled: true });
  const openStore = scope => createPgRoomStoragePort({ pool, ...scope });
  const lifecycle = createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...gateOpts, enabled: true, profile: "test-seat", meetingTasks: true });
  const legacy = createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...gateOpts, enabled: true, profile: "test-seat" });
  const strict = createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...gateOpts, enabled: true, profile: "test-seat",
    meetingTasks: true, meetingOnlyCreation: true });
  const strictInternal = createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...gateOpts, enabled: true, profile: "test-seat",
    meetingTasks: true, meetingOnlyCreation: true, internalMeetingTaskCreate: true });
  let n = 0;
  const ask = async () => {
    const received = await owner.submit({ tokenHash: hashOf("owner-work"), csrfHash: hash("csrf-owner-work"),
      requestKey: String(++n).padEnd(20, "x"), title: "Fictional request " + n, description: "Discuss before executing." });
    assert.equal(received.status, "created");
    return received.request.requestId;
  };
  const discuss = async id => {
    await meeting.open(bearer.dot, { requestId: id, agenda: "Plan the work" });
    for (const phase of PHASES) for (const seat of SEATS) {
      await meeting.contribute(bearer[seat], { requestId: id, phase, content: CONTENT[phase](seat) });
    }
  };
  const decide = async (id, workstreams = PLAN) => {
    const result = await meeting.decide(bearer.dot, { requestId: id, summary: "Fictional plan",
      evidence: SEATS.map(seat => ({ seat, phase: "revision" })), workstreams });
    assert.equal(result.authorityStatus, "current");
  };
  const joined = async (work, clock = now, selectedPool = pool) => inRoomTransaction(selectedPool, ROOM, async ({ openStore: joinedStore }) => {
    const gate = createSeatCredentialTaskGate({ openStore: joinedStore, ...ROOM, now: clock, ...gateOpts, enabled: true, profile: "test-seat",
      meetingTasks: true, meetingOnlyCreation: true, internalMeetingTaskCreate: true, internalMeetingAuthority: true });
    const port = joinedStore({ ...ROOM, enabled: true, meetingTaskRecords: true,
      meetingRecordCheck: (value, scope, id) => readMeetingThread(value, scope, id) === value });
    return port.transaction(tx => work(gate, tx));
  });
  const create = (id, ordinal, seat = "dot") => joined((g, tx) => g.createMeetingTask(bearer[seat], { requestId: id, ordinal }, tx));
  const count = async prefix => Number((await query(pool, "SELECT count(*)::int AS n FROM office_synthetic.room_records WHERE office_id=$1 AND record LIKE $2", [ROOM.officeId, prefix+"%"])).rows[0].n);
  const rawTask = async id => {
    const row = (await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records WHERE office_id=$1 AND room_id=$2 AND record=$3", [ROOM.officeId, ROOM.roomId, "task:"+id])).rows[0];
    return row ? JSON.parse(row.v) : undefined;
  };
  const write = (seat, id, attempt, eventId, version, type, payload = {}) => lifecycle.write(bearer[seat], requestOf(id, attempt, eventId, version, type, payload));
  const state = id => lifecycle.readTask(bearer.dot, { taskId: id });

  await t.test("default off, ordinary task creation cannot introduce a Dot assignee or meeting linkage", async () => {
    assert.equal(legacy.createMeetingTask, undefined);
    assert.equal(lifecycle.createMeetingTask, undefined);
    const ordinary = { title: "Legacy", assignee: "claude", acceptance, dependsOn: [] };
    const id = taskId(await ask(), 1), request = requestOf(id, 1, "tr-created", 0, "task.created", ordinary);
    assert.equal(await code(lifecycle.write(bearer.dot, request)), "E_MEETING_TASK_ID_RESERVED");
    assert.equal(await code(lifecycle.write(bearer.dot, requestOf("ordinary-dot", 1, "create", 0, "task.created", { ...ordinary, assignee: "dot" }))), "E_INVALID_ASSIGNEE");
    assert.equal(await code(lifecycle.write(bearer.dot, requestOf("ordinary-forged", 1, "create", 0, "task.created", { ...ordinary, meeting: { verifier: "grok" } }))), "E_INVALID_REQUEST");
    const before = await count("task:");
    assert.equal((await legacy.write(bearer.dot, request)).task.taskId, id);
    const replay = await lifecycle.write(bearer.dot, request);
    assert.equal(replay.task.taskId, id);
    assert.equal(await count("task:"), before + 1);
    assert.equal((await state(id)).schema, "ai-office.task.v1", "historical v1 record unchanged");
  });
  await t.test("strict meeting-only rejects every fresh ordinary creation, preserving legacy replay and audit-only denial", async () => {
    assert.equal(strict.createMeetingTask, undefined, "no public creation operation");
    assert.throws(() => createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...gateOpts, enabled: true, profile: "test-seat",
      meetingOnlyCreation: true }), TypeError);
    assert.throws(() => createRoomTaskService({ openStore, ...ROOM, now, limits: LIMITS, enabled: true, namespace: "test-seat",
      meetingOnlyCreation: true }), TypeError);
    const ordinary = { title: "Ordinary legacy", assignee: "claude", acceptance, dependsOn: [] };
    const old = requestOf("arbitrary-legacy", 1, "create", 0, "task.created", ordinary);
    const made = await lifecycle.write(bearer.dot, old); // meetingTasks alone remains permissive
    assert.equal(made.task.taskId, old.taskId);
    const stateBefore = await rawTask(old.taskId);
    const counters = async () => Promise.all(["task:", "event:", "inbox:", "outbox:", "idem:"].map(count));
    const before = await counters();
    const auditBefore = await count("audit:");
    const rate = async () => {
      const r = (await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records WHERE office_id=$1 AND room_id=$2 AND record='seat-rate:dot'",
        [ROOM.officeId, ROOM.roomId])).rows[0]; return r ? JSON.parse(r.v) : null;
    };
    const at = now(), window = Math.floor(at/60000)*60000;
    const fixed = createSeatCredentialTaskGate({ openStore, ...ROOM, now: () => at, ...gateOpts, enabled: true, profile: "test-seat",
      meetingTasks: true, meetingOnlyCreation: true });
    assert.equal((await strict.readTask(bearer.dot, { taskId: old.taskId })).schema, "ai-office.task.v1");
    const firstRate = await rate();
    assert.deepEqual(await fixed.write(bearer.dot, old), made, "exact v1 replay retains initial result");
    const changed = { ...old, payload: { ...ordinary, title: "Divergent" } };
    assert.equal(await code(fixed.write(bearer.dot, changed)), "E_IDEMPOTENCY_MISMATCH");
    for (const denied of [
      requestOf("arbitrary-fresh", 1, "create", 0, "task.created", ordinary),
      requestOf("tr-not-a-canonical-request", 1, "create", 0, "task.created", ordinary),
      requestOf(taskId(await ask(), 1), 1, "tr-created", 0, "task.created", ordinary),
      // Even a new creation event on an existing v1 ID is not a replay.
      { ...old, eventId: "another-create" },
    ]) assert.equal(await code(fixed.write(bearer.dot, denied)), "E_MEETING_ONLY_CREATION");
    assert.deepEqual(await counters(), before, "no task, event, inbox, outbox or idem writes");
    assert.deepEqual(await rawTask(old.taskId), stateBefore, "historical task unchanged");
    assert.equal(await count("audit:"), auditBefore + 5, "five denied requests audit, exact replay does not");
    const lastRate = await rate();
    assert.equal(lastRate.window, window);
    assert.equal(lastRate.count, (firstRate?.window===window ? firstRate.count : 0) + 6,
      "the existing P1 window counts admitted replay/denied model attempts");
  });

  await t.test("internal create accepts only original active same-room meeting port handle, never a fake or ended handle", async () => {
    const id = await ask(); await discuss(id); await decide(id);
    const counts = async () => Promise.all(["task:", "event:", "inbox:", "outbox:", "seat-rate:"].map(count));
    const before = await counts();
    let touched = 0;
    const fake = Object.defineProperty({}, "get", { get() { touched++; throw new Error("getter must not execute"); } });
    assert.equal(await code(strictInternal.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1 }, fake)), "E_FORBIDDEN");
    assert.equal(touched, 0);
    let oldHandle;
    await joined(async (gate, tx) => {
      oldHandle = tx;
      assert.equal(isLiveMeetingRoomTransaction(tx, ROOM), true);
      assert.equal(isLiveMeetingRoomTransaction(tx, OTHER), false);
      const wrapper = { get: tx.get, put: tx.put };
      assert.equal(await code(gate.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1 }, wrapper)), "E_FORBIDDEN");
    });
    assert.equal(isLiveMeetingRoomTransaction(oldHandle, ROOM), false);
    assert.equal(await code(strictInternal.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1 }, oldHandle)), "E_FORBIDDEN");
    // Valid room port with neither or only one required codec opt-in is not the creation capability.
    for (const flags of [{}, { meetingTaskRecords: true }, { meetingRecordCheck: readMeetingThread }]) {
      await createPgRoomStoragePort({ pool, ...ROOM, enabled: true, ...flags }).transaction(async tx => {
        assert.equal(isLiveMeetingRoomTransaction(tx, ROOM), false);
        assert.equal(await code(strictInternal.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1 }, tx)), "E_FORBIDDEN");
      });
    }
    await inRoomTransaction(pool, OTHER, async ({ openStore: foreignStore }) =>
      foreignStore({ ...OTHER, enabled: true, meetingTaskRecords: true,
        meetingRecordCheck: (value, room, requestId) => readMeetingThread(value, room, requestId)===value }).transaction(async tx => {
        assert.equal(isLiveMeetingRoomTransaction(tx, OTHER), true);
        assert.equal(await code(strictInternal.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1 }, tx)), "E_FORBIDDEN");
      }));
    assert.deepEqual(await counts(), before);
    // An original live handle in the correct joined room still permits the authorized path.
    const created = await create(id, 1);
    assert.equal(created.task.taskId, taskId(id, 1));
  });
  await t.test("undecided/oversized/foreign proofs cannot create records; joined rollback erases all task effects", async () => {
    const undecided = await ask();
    await meeting.open(bearer.dot, { requestId: undecided, agenda: "Not decided yet" });
    const before = [await count("task:"), await count("event:"), await count("outbox:")];
    assert.equal(await code(create(undecided, 1)), "E_WRONG_PHASE");
    assert.equal(await code(create(undecided, 1, "claude")), "E_FORBIDDEN");
    assert.equal(await code(joined((g, tx) => g.createMeetingTask(foreign.bearer.dot, { requestId: undecided, ordinal: 1 }, tx))), "E_UNAUTHENTICATED");
    await assert.rejects(joined(g => g.createMeetingTask(bearer.dot, { requestId: undecided, ordinal: 1 })), TypeError);
    const wide = await ask(); await discuss(wide);
    assert.equal(await code(decide(wide, [...PLAN, stream("extra", "grok", "dot")])), "E_MEETING_PLAN_LIMIT");
    assert.equal((await meeting.read(bearer.dot, {requestId:wide})).phase, "awaiting_decision");
    for (const ordinal of [1, 2, 3]) assert.equal(await code(create(wide, ordinal)), "E_WRONG_PHASE");
    // The same request remains recoverable, without changing its contributions.
    await decide(wide);
    const id = await ask(); await discuss(id); await decide(id);
    await assert.rejects(joined(async (g, tx) => {
      await g.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1 }, tx);
      throw new Error("fixture rollback");
    }), /fixture rollback/);
    assert.deepEqual([await count("task:"), await count("event:"), await count("outbox:")], before);
  });

  await t.test("derived creation envelope over the exact runtime limit is rejected before immutable decision; exact cap succeeds", async () => {
    const id=await ask(); await discuss(id);
    const counts=()=>Promise.all(["task:","event:","outbox:"].map(count));
    const before=await counts();
    const huge=stream("large","claude","dot",{acceptance:Array.from({length:8},(_,i)=>({id:"c"+i,check:"甲".repeat(400),evidence:"乙".repeat(400)}))});
    const pending=await meeting.read(bearer.dot,{requestId:id});
    const request=workstream=>meetingTaskWriteRequest({requestId:id,ordinal:1,decisionVersion:pending.version+1,workstream});
    const length=workstream=>serializedTaskRequestLength(request(workstream));
    assert.ok(length(huge)>LIMITS.maxRequestLength);
    assert.equal(await code(decide(id,[huge])),"E_REQUEST_TOO_LARGE");
    assert.deepEqual(await counts(),before);
    assert.equal((await meeting.read(bearer.dot,{requestId:id})).phase,"awaiting_decision");
    assert.equal(await code(create(id,1)),"E_WRONG_PHASE");
    // Keep a JSON-escaped quote and CJK text, and shrink only one-code-unit
    // segments to hit the actual 6000-character envelope boundary exactly.
    const sized=structuredClone(huge); sized.acceptance[0].check='"'+sized.acceptance[0].check.slice(1);
    for(const criterion of sized.acceptance) for(const field of ["evidence","check"]){
      const remove=Math.min(criterion[field].length-1,Math.max(0,length(sized)-LIMITS.maxRequestLength-1));
      criterion[field]=criterion[field].slice(0,criterion[field].length-remove);
    }
    assert.equal(length(sized),LIMITS.maxRequestLength+1);
    assert.equal(await code(decide(id,[sized])),"E_REQUEST_TOO_LARGE");
    assert.equal((await meeting.read(bearer.dot,{requestId:id})).decision,null);
    sized.acceptance[0].evidence=sized.acceptance[0].evidence.slice(0,-1);
    // If the first evidence field reached its minimum during sizing, trim a
    // different nonempty one-code-unit field instead.
    if(sized.acceptance[0].evidence.length===0){
      sized.acceptance[0].evidence="乙";
      const criterion=sized.acceptance.find(c=>c.evidence.length>1);
      criterion.evidence=criterion.evidence.slice(0,-1);
    }
    assert.equal(length(sized),LIMITS.maxRequestLength);
    assert.ok(Buffer.byteLength(JSON.stringify(request(sized)))>LIMITS.maxRequestLength,"not a UTF-8 byte cap");
    await decide(id,[sized]);
    const created=await create(id,1);
    assert.equal(created.task.taskId,taskId(id,1));
    assert.equal(created.event.payload.meeting.decisionVersion,pending.version+1);
  });

  await t.test("an existing legacy tr ID cannot be upgraded or silently overwritten as meeting work", async () => {
    const request = await ask(); await discuss(request); await decide(request);
    const id = taskId(request, 1);
    await legacy.write(bearer.dot, requestOf(id, 1, "tr-created", 0, "task.created",
      { title: "Historical task", assignee: "claude", acceptance, dependsOn: [] }));
    const before = await rawTask(id);
    assert.equal(await code(create(request, 1)), "E_MEETING_TASK_CONFLICT");
    assert.deepEqual(await rawTask(id), before);
  });

  const id = await ask(); await discuss(id); await decide(id);
  const coord = taskId(id, 1), codex = taskId(id, 2), lead = taskId(id, 3);
  await t.test("stable creation derives immutable owner/verifier/delegate from joined durable decision", async () => {
    const before = await count("task:");
    await joined(async (gate, tx) => {
      const first = await readCurrentMeetingDecisionForDispatch({ scope: ROOM, requestId: id, bearer: bearer.dot,
        tx: { get: tx.get, inspect: gate.inspect, authority: gate.meetingAuthority } });
      for (const ordinal of [1, 2, 3]) {
        const created = await gate.createMeetingTask(bearer.dot, { requestId: id, ordinal }, tx);
        assert.equal(created.event.eventId, "tr-created"); assert.equal(created.event.actor.seat, "dot");
        assert.equal(Object.hasOwn(created.event.actor, "grantRef"), false);
        assert.equal(created.task.taskId, taskId(id, ordinal));
      }
      await readCurrentMeetingDecisionForDispatch({ scope: ROOM, requestId: id, bearer: bearer.dot,
        tx: { get: tx.get, inspect: gate.inspect, authority: gate.meetingAuthority }, expected: first });
    });
    assert.equal(await count("task:"), before + 3);
    for (const [i, stream] of PLAN.entries()) {
      const task = await state(taskId(id, i + 1));
      assert.equal(task.schema, "ai-office.task.v2");
      assert.equal(task.assignee, stream.owner);
      assert.equal(task.meeting.verifier, stream.verifier);
      assert.equal(task.meeting.delegate, stream.delegate);
      assert.equal(task.meeting.workstreamId, stream.id);
      assert.equal(task.meeting.requestId, id);
      assert.equal(task.meeting.ordinal, i+1);
      assert.equal(task.verificationEventId, null);
      const record = await rawTask(task.taskId);
      assert.equal(openSyntheticTaskRecord(record, { ...ROOM, meetingTaskRecords: true }, "task:"+task.taskId).assignee, stream.owner);
      assert.equal(openSyntheticTaskRecord(record, ROOM, "task:"+task.taskId), undefined);
    }
    const originalCoord = await rawTask(coord);
    const port = createPgRoomStoragePort({ pool, ...ROOM, enabled: true, meetingTaskRecords: true });
    await assert.rejects(port.transaction(tx => tx.put("task:"+coord, { ...originalCoord.value,
      meeting: { ...originalCoord.value.meeting, verifier: "grok" } })), /Invalid persisted meeting task replacement/);
    assert.deepEqual(await rawTask(coord), originalCoord);
    const seq = await count("event:");
    assert.equal((await create(id, 2)).task.taskId, codex);
    assert.equal(await count("event:"), seq);
    assert.equal(await code(joined((g, tx) => g.createMeetingTask(bearer.dot, { requestId: id, ordinal: 1, verifier: "dot" }, tx))), "E_INVALID_REQUEST");
    assert.equal(await code(lifecycle.write(bearer.dot, requestOf(coord, 1, "tr-created", 0, "task.created",
      { title: "Forged", assignee: "dot", acceptance, dependsOn: [] }))), "E_FORBIDDEN");
  });
  await t.test("designated verifier reads just linked workstream; Dot cannot self-verify or fake rework", async () => {
    assert.equal((await lifecycle.readTask(bearer.claude, { taskId: coord })).meeting.verifier, "claude");
    assert.equal(await code(lifecycle.readTask(bearer.grok, { taskId: coord })), "E_FORBIDDEN");
    assert.equal(await code(lifecycle.readTask(bearer.claude, { taskId: codex })), "E_FORBIDDEN");
    assert.equal((await lifecycle.readTask(bearer.grok, { taskId: codex })).meeting.delegate, "codex");
    assert.equal(await code(lifecycle.readTask(foreign.bearer.dot, { taskId: coord })), "E_UNAUTHENTICATED");
    assert.equal(await code(write("claude", coord, 1, "not-assignee", 1, "task.acknowledged")), "E_FORBIDDEN");
    await write("dot", coord, 1, "ack1", 1, "task.acknowledged");
    await write("dot", coord, 1, "start1", 2, "task.started");
    await write("dot", coord, 1, "report1", 3, "task.reported", report);
    const verifierRead = await lifecycle.readEvent(bearer.claude, { taskId: coord, attempt: 1, eventId: "report1" });
    assert.equal(verifierRead.actor.seat, "dot"); assert.equal(Object.hasOwn(verifierRead.actor, "grantRef"), false);
    assert.equal(await code(lifecycle.readEvent(bearer.grok, { taskId: coord, attempt: 1, eventId: "report1" })), "E_FORBIDDEN");
    assert.equal(await code(write("dot", coord, 1, "selfverify", 4, "task.verified", verify("report1"))), "E_FORBIDDEN");
    assert.equal(await code(write("grok", coord, 1, "wrongverify", 4, "task.verified", verify("report1"))), "E_FORBIDDEN");
    assert.equal(await code(write("dot", coord, 1, "prematureclose", 4, "task.closed")), "E_INVALID_TRANSITION");
    assert.equal(await code(write("dot", coord, 1, "selfrework", 4, "task.needs_work", { reason: "Fail", reportEventId: "report1", checks: checks("fail") })), "E_FORBIDDEN");
    assert.equal(await code(write("claude", coord, 1, "noevidence", 4, "task.needs_work", { reason: "Fail", reportEventId: "report1" })), "E_VERIFICATION_INCOMPLETE");
    assert.equal(await code(write("claude", coord, 1, "allpassrework", 4, "task.needs_work", { reason: "Fail", reportEventId: "report1", checks: checks("pass") })), "E_VERIFICATION_INCOMPLETE");

    // Synthetic host-only model bypass probe in this throwaway room, no bearer or actual grant issuance.
    const hostGrant = "grant-seat-operator-fixture";
    await createPgRoomStoragePort({ pool, ...ROOM, enabled: true, meetingTaskRecords: true }).transaction(tx =>
      tx.put("grant:" + hostGrant, { kind: "operator", seat: null, revoked: false, expiresAt: now() + DAY }));
    const host = { ...ROOM, kind: "operator", seat: null, grantRef: hostGrant };
    const service = createRoomTaskService({ openStore, ...ROOM, now, limits: LIMITS, enabled: true, namespace: "test-seat", meetingTasks: true });
    assert.equal(await code(service.write(host, requestOf(coord, 1, "hostoverride", 4, "task.verified", verify("report1")))), "E_FORBIDDEN");
    assert.equal(await code(service.write(host, requestOf(coord, 1, "hostrework", 4, "task.needs_work", { reason: "Fail", reportEventId: "report1", checks: checks("fail") }))), "E_FORBIDDEN");
    const rows = (await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records WHERE office_id=$1 AND record ~ '^inbox:claude:[0-9]+$'", [ROOM.officeId])).rows.map(row=>JSON.parse(row.v));
    assert.ok(rows.some(r=>r.eventRef.taskId===coord&&r.eventRef.eventId==="report1"&&r.requires==="verification"));
  });
  await t.test("rework preserves audit, clears verification, binds new report/attempt, and only Dot closes after independent proof", async () => {
    await write("claude", coord, 1, "rework1", 4, "task.needs_work", { reason: "Test missing", reportEventId: "report1", checks: checks("fail") });
    let task = await state(coord);
    assert.deepEqual([task.state, task.attempt, task.reportEventId, task.verificationEventId], ["needs_work", 2, null, null]);
    assert.equal(await code(write("claude", coord, 1, "staleverify", 5, "task.verified", verify("report1"))), "E_STALE_ATTEMPT");
    const rows = (await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records WHERE office_id=$1 AND record ~ '^inbox:dot:[0-9]+$'", [ROOM.officeId])).rows.map(row=>JSON.parse(row.v));
    assert.ok(rows.some(r=>r.eventRef.taskId===coord&&r.eventRef.eventId==="rework1"&&r.requires==="acknowledgement"));
    await write("dot", coord, 2, "ack2", 5, "task.acknowledged");
    await write("dot", coord, 2, "start2", 6, "task.started");
    await write("dot", coord, 2, "report2", 7, "task.reported", report);
    assert.equal(await code(write("claude", coord, 2, "oldreport", 8, "task.verified", verify("report1"))), "E_REPORT_MISMATCH");
    await write("claude", coord, 2, "ver2", 8, "task.verified", verify("report2"));
    task = await state(coord);
    assert.deepEqual([task.reportEventId, task.verificationEventId, task.attempt, task.state], ["report2", "ver2", 2, "verified"]);
    assert.equal(await code(write("claude", coord, 2, "verifierclose", 9, "task.closed")), "E_FORBIDDEN");
    const close = await write("dot", coord, 2, "close2", 9, "task.closed");
    assert.equal(close.event.actor.seat, "dot");
    assert.equal((await lifecycle.readEvent(bearer.dot, { taskId: coord, attempt: 2, eventId: "ver2" })).actor.seat, "claude");
    assert.equal((await state(coord)).state, "closed");
    assert.equal((await write("dot", coord, 2, "close2", 9, "task.closed")).event.seq, close.event.seq);
  });
  await t.test("Codex is metadata, not a principal; lead-owned workstream has separate independent Dot verification", async () => {
    await write("dot", codex, 1, "ack", 1, "task.acknowledged");
    await write("dot", codex, 1, "start", 2, "task.started");
    assert.equal(await code(write("dot", codex, 1, "fake", 3, "task.reported", { ...report, subAgentLabel: "grok" })), "E_FORBIDDEN");
    const made = await write("dot", codex, 1, "report", 3, "task.reported", { ...report, subAgentLabel: "codex" });
    assert.equal(made.event.actor.seat, "dot");
    assert.equal(await code(write("dot", codex, 1, "self", 4, "task.verified", verify("report"))), "E_FORBIDDEN");
    await write("grok", codex, 1, "verified", 4, "task.verified", verify("report"));
    await write("dot", codex, 1, "closed", 5, "task.closed");
    await write("claude", lead, 1, "ack", 1, "task.acknowledged");
    await write("claude", lead, 1, "start", 2, "task.started");
    await write("claude", lead, 1, "report", 3, "task.reported", report);
    assert.equal(await code(write("claude", lead, 1, "self", 4, "task.verified", verify("report"))), "E_FORBIDDEN");
    await write("dot", lead, 1, "verified", 4, "task.verified", verify("report"));
    await write("dot", lead, 1, "closed", 5, "task.closed");
    assert.equal((await state(codex)).meeting.delegate, "codex");
    assert.equal((await state(lead)).state, "closed");
  });
  await t.test("final current proof rolls a linked creation back when actor expires after persisted write", async () => {
    const request = await ask(); await discuss(request); await decide(request);
    const before = [await count("task:"), await count("event:"), await count("outbox:")];
    let shifted = false;
    // Instrument only the disposable PG client's query, never wrap/fake the room handle.
    const observedPool = { async connect() {
      const client = await pool.connect();
      return {
        on: (...args) => client.on?.(...args), off: (...args) => client.off?.(...args),
        release: (...args) => client.release(...args),
        async query(sql, values) {
          const result = await client.query(sql, values);
          if (sql.startsWith("INSERT INTO office_synthetic.room_records") && values?.[3] === "task:"+taskId(request, 1)) shifted = true;
          return result;
        },
      };
    } };
    await assert.rejects(joined((gate, tx) => gate.createMeetingTask(bearer.dot, { requestId: request, ordinal: 1 }, tx),
      () => now() + (shifted ? 2*DAY : 0), observedPool), { code: "E_UNAUTHENTICATED" });
    assert.equal(shifted, true, "task write reached the outer joined transaction");
    assert.deepEqual([await count("task:"), await count("event:"), await count("outbox:")], before);
  });
});
