// N7 PostgreSQL adapter verification: private throwaway PG, all identities fictional.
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
import { createPgTaskRequestService, migrateTaskRequests } from "../src/office-account-task-request.mjs";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { createSeatCredentialTaskGate } from "../src/office-room-seat-credential.mjs";
import { readCurrentMeetingDecisionForDispatch, readMeetingThread } from "../src/office-room-meeting-thread.mjs";
import { createTaskRequestTriage, inRoomTransaction, migrateTaskRequestTriage } from "../src/office-room-task-request-triage.mjs";
import { createPgRoomMeetingThreads, checkMeetingRequestFunction, migrateMeetingRequests } from "../src/office-room-meeting-thread-pg.mjs";

const B = Object.freeze({ environment: "test", officeId: "office-test-b", roomId: "room-test-b" });
const FN = "account_synthetic.meeting_request_is_pending(text,text,text,text)";
const hash = data => createHash("sha256").update(data).digest("hex");
const code = promise => promise.then(() => "ok", error => error.code);
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
function asRole(pool, role) {
  return { async connect() {
    const client = await pool.connect();
    await client.query(`SET ROLE ${role}`);
    return {
      query: (...args) => client.query(...args), on: (...args) => client.on?.(...args), off: (...args) => client.off?.(...args),
      release(broken) { client.query("RESET ROLE").then(() => client.release(broken), () => client.release(true)); },
    };
  } };
}
const SEATS = ["dot", "claude", "grok"];
const PHASES = ["proposal", "review", "revision"];
const CONTENT = {
  proposal: seat => ({ text: seat + " plan", evidence: "fictional", uncertainty: "review requested" }),
  review: seat => ({ reviews: SEATS.filter(peer => peer !== seat).map(of => ({ of, text: "reviewed " + of })) }),
  revision: seat => ({ text: seat + " agrees", unresolved: seat === "grok" ? ["Remaining question"] : [] }),
};
const plan = requestId => ({ requestId, summary: "Three fictional seats agree on two independent workstreams",
  evidence: SEATS.map(seat => ({ seat, phase: "revision" })),
  workstreams: [{ id: "draft", owner: "claude", verifier: "grok", title: "Draft", acceptance: [{ id: "review", check: "Read it", evidence: "A note" }] },
    { id: "code", owner: "dot", verifier: "claude", delegate: "codex", title: "Build", acceptance: [{ id: "run", check: "Runs", evidence: "Tests" }] }] });

test("N7 default-off and durable three-seat meeting through PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const dir = await mkdtemp(join(tmpdir(), "n7-meeting-"));
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); await rm(dir, { recursive: true, force: true }); }
  });
  const root = cluster.admin();
  await query(root, "CREATE DATABASE meeting_storage");
  await root.end();
  const pool = cluster.database("meeting_storage", 32); pools.push(pool);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
  }
  const now = () => Date.now();
  await t.test("reviewed function migration requires N3, then is exact and idempotent", async () => {
    await assert.rejects(migrateMeetingRequests({ pool }), { code: "E_PREREQUISITE" });
    await migrateTestSeatBoard({ pool });
    await migrateTaskRequests({ pool });
    await migrateTaskRequestTriage({ pool });
    assert.deepEqual(await checkMeetingRequestFunction({ pool }), { state: "absent" });
    assert.deepEqual(await migrateMeetingRequests({ pool }), { status: "created" });
    assert.deepEqual(await migrateMeetingRequests({ pool }), { status: "present" });
    assert.deepEqual(await checkMeetingRequestFunction({ pool }), { state: "current" });
    await query(pool, `GRANT EXECUTE ON FUNCTION ${FN} TO PUBLIC`);
    assert.deepEqual(await checkMeetingRequestFunction({ pool }), { state: "unexpected" });
    await assert.rejects(migrateMeetingRequests({ pool }), { code: "E_UNEXPECTED_SHAPE" });
    await query(pool, `REVOKE EXECUTE ON FUNCTION ${FN} FROM PUBLIC`);
    assert.deepEqual(await checkMeetingRequestFunction({ pool }), { state: "current" });
  });
  await seedAccounts(pool, now(), [{ name: "owner-a", office: ACCOUNT.officeId, role: "owner" },
    { name: "owner-b", office: "office-acct-b", role: "owner" }]);
  const a = await seatRoom({ pool, directory: dir, now });
  const b = await seatRoom({ pool, directory: dir, now, room: B });
  await bindTestSeatRoom({ pool, accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await bindTestSeatRoom({ pool, accountOfficeId: "office-acct-b", ...B });
  const gateOf = room => ({ limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000,
    checkpoint: createSeatCheckpoint({ path: join(dir, room.roomId + ".checkpoint"), ...room }) });
  const optionsFor = (room, supplied = {}) => ({ pool, ...room, now, gate: gateOf(room), enabled: true, ...supplied });
  // Internal helper uses the very same N3 joined room lock and scoped codec,
  // but this test writes no tasks, N3 decisions, grants nor provider effects.
  const dispatchTx = (room, work, clock = now) => inRoomTransaction(pool, room, async ({ openStore }) => {
    const gate = createSeatCredentialTaskGate({ openStore, ...room, now: clock, enabled: true, profile: "test-seat",
      ...gateOf(room), internalMeetingAuthority: true });
    const port = openStore({ ...room, enabled: true, meetingRecordCheck: (value, partition, requestId) =>
      readMeetingThread(value, partition, requestId) === value });
    return port.transaction(tx => work({ get: tx.get, inspect: gate.inspect, authority: gate.meetingAuthority }));
  });
  const proof = (room, bearer, requestId, expected) => dispatchTx(room, tx =>
    readCurrentMeetingDecisionForDispatch({ scope: room, bearer, requestId, expected, tx }));
  const threads = createPgRoomMeetingThreads(optionsFor(ROOM));
  const other = createPgRoomMeetingThreads(optionsFor(B));
  const taskRequest = (room, office) => createPgTaskRequestService({ pool, ...room, accountOfficeId: office, enabled: true });
  const requestsA = taskRequest(ROOM, ACCOUNT.officeId), requestsB = taskRequest(B, "office-acct-b");
  let counter = 0;
  const ask = async (req = requestsA, owner = "owner-a") => {
    const response = await req.submit({ tokenHash: hashOf(owner), csrfHash: hash("csrf-" + owner),
      requestKey: String(++counter).padEnd(20, "x"), title: "Fictional request " + counter, description: "Plan it first." });
    assert.equal(response.status, "created");
    return response.request.requestId;
  };
  const count = async prefix => Number((await query(pool, "SELECT count(*)::int AS n FROM office_synthetic.room_records WHERE record LIKE $1", [prefix + "%"])).rows[0].n);
  const requestId = await ask();
  const foreignId = await ask(requestsB, "owner-b");
  const open = (id = requestId, meeting = threads) => meeting.open(a.bearer.dot, { requestId: id, agenda: "Discuss first" });
  await t.test("off never connects, nonchair and wrong room cannot open, two concurrent same opens replay", async () => {
    const off = createPgRoomMeetingThreads(optionsFor(ROOM, { enabled: false, pool: { connect() { throw new Error("not allowed"); } } }));
    assert.equal(await code(open(requestId, off)), "E_FEATURE_DISABLED");
    assert.equal(await code(threads.open(a.bearer.claude, { requestId, agenda: "Plan" })), "E_FORBIDDEN");
    assert.equal(await code(other.open(b.bearer.dot, { requestId, agenda: "Plan" })), "E_UNKNOWN_REQUEST");
    assert.equal(await code(threads.open(a.bearer.dot, { requestId: foreignId, agenda: "Plan" })), "E_UNKNOWN_REQUEST");
    assert.equal(await code(threads.open(b.bearer.dot, { requestId, agenda: "Plan" })), "E_UNAUTHENTICATED");
    assert.equal(await count("meeting-thread"), 0);
    const secondPool = cluster.database("meeting_storage", 4); pools.push(secondPool);
    const replica = createPgRoomMeetingThreads(optionsFor(ROOM, { pool: secondPool }));
    const results = await Promise.all([open(), open(requestId, replica)]);
    assert.deepEqual(results.map(v => v.replayed).sort(), [false, true]);
    assert.equal(await count("meeting-thread"), 2);
    const legacyPort = createPgRoomStoragePort({ pool, ...ROOM, enabled: true });
    await assert.rejects(legacyPort.transaction(tx => tx.get("meeting-thread:" + requestId)), /Invalid record name/);
    await assert.rejects(legacyPort.transaction(tx => tx.put("meeting-thread-index", [])), /Invalid record name/);
  });

  await t.test("all three seats and phases are durably stored, exact replay and immutability; no execution tasks", async () => {
    const atStart = await count("task:");
    for (const phase of PHASES) {
      assert.equal(await code(threads.decide(a.bearer.dot, plan(requestId))), "E_WRONG_PHASE");
      await Promise.all(SEATS.slice(0, 2).map(seat => threads.contribute(a.bearer[seat], { requestId, phase, content: CONTENT[phase](seat) })));
      const partial = await threads.read(a.bearer.grok, { requestId });
      assert.equal(partial.phase, phase); assert.deepEqual(partial.submitted, SEATS.slice(0, 2));
      assert.equal(partial.contributions[phase], undefined);
      await threads.contribute(a.bearer.grok, { requestId, phase, content: CONTENT[phase]("grok") });
      assert.equal(await count("task:"), atStart);
    }
    assert.equal(await code(threads.decide(a.bearer.grok, plan(requestId))), "E_FORBIDDEN");
    const result = await threads.decide(a.bearer.dot, plan(requestId));
    assert.equal(result.decision.decidedBy, "dot");
    assert.equal(result.authorityStatus, "current");
    assert.equal(Object.hasOwn(result, "authority"), false);
    assert.equal(result.decision.workstreams[1].delegate, "codex");
    assert.equal(await count("task:"), atStart);
    assert.equal(await count("event:"), 0);
    assert.equal(Number((await query(pool, "SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions")).rows[0].n), 0);
    const fresh = createPgRoomMeetingThreads(optionsFor(ROOM));
    assert.equal((await fresh.read(a.bearer.claude, { requestId })).phase, "decided");
    assert.equal((await fresh.read(a.bearer.claude, { requestId })).authorityStatus, "current");
    assert.equal((await fresh.decide(a.bearer.dot, plan(requestId))).replayed, true);
    assert.equal(await code(fresh.decide(a.bearer.dot, { ...plan(requestId), summary: "changed" })), "E_DECISION_CONFLICT");
    assert.deepEqual((await fresh.read(a.bearer.grok, { requestId })).decision.unresolved.at(-1).items, ["Remaining question"]);
    // Each PG row is partition-stamped; nothing accessible through another room or a wrong bearer.
    assert.equal(await code(other.read(b.bearer.grok, { requestId })), "E_UNKNOWN_MEETING");
    assert.equal(await code(threads.read(b.bearer.grok, { requestId })), "E_UNAUTHENTICATED");
  });

  await t.test("Dot owns several independently verified v2 workstreams; internal joined proof is fresh and readonly", async () => {
    const id = await ask();
    await open(id);
    assert.equal(await code(proof(ROOM, a.bearer.dot, id)), "E_WRONG_PHASE");
    assert.equal(await code(proof(ROOM, a.bearer.claude, id)), "E_FORBIDDEN");
    assert.equal(await code(proof(B, b.bearer.dot, id)), "E_UNKNOWN_MEETING");
    assert.equal(await code(proof(ROOM, b.bearer.dot, id)), "E_UNAUTHENTICATED");
    const before = [await count("task:"), await count("event:")];
    for (const phase of PHASES) for (const seat of SEATS) {
      await threads.contribute(a.bearer[seat], { requestId: id, phase, content: CONTENT[phase](seat) });
    }
    const baseline = plan(id);
    const additional = [
      { id: "coordinate", owner: "dot", verifier: "grok", title: "Plan and coordinate", acceptance: [{ id: "plan", check: "Plan written", evidence: "A note" }] },
      { id: "second-code", owner: "dot", verifier: "claude", title: "Second independent implementation", delegate: "codex",
        acceptance: [{ id: "run", check: "Runs", evidence: "Tests" }] },
    ];
    const expanded = { ...baseline, workstreams: [...baseline.workstreams, ...additional] };
    assert.equal(await code(threads.decide(a.bearer.dot, { ...expanded, workstreams: [
      ...baseline.workstreams, { ...additional[0], verifier: "dot" },
    ] })), "E_PLAN");
    assert.equal(await code(threads.decide(a.bearer.dot, expanded)), "E_MEETING_PLAN_LIMIT");
    assert.equal((await threads.read(a.bearer.dot, {requestId:id})).phase, "awaiting_decision");
    const corrected = { ...baseline, workstreams: [baseline.workstreams.find(w=>w.owner!=="dot"), ...additional] };
    assert.deepEqual((await threads.decide(a.bearer.dot, corrected)).decision.workstreams, corrected.workstreams);
    const countDecisions = async () => Number((await query(pool, "SELECT count(*)::int AS n FROM account_synthetic.account_task_request_decisions")).rows[0].n);
    const decisionsBefore = await countDecisions();
    await dispatchTx(ROOM, async tx => {
      const first = await readCurrentMeetingDecisionForDispatch({ scope: ROOM, requestId: id, bearer: a.bearer.dot, tx });
      assert.deepEqual(Object.keys(first), ["requestId", "version", "decision"]);
      assert.deepEqual(first.decision.workstreams, corrected.workstreams);
      assert.equal(Object.hasOwn(first.decision.workstreams.find(w => w.id === "coordinate"), "delegate"), false);
      const final = await readCurrentMeetingDecisionForDispatch({ scope: ROOM, requestId: id, bearer: a.bearer.dot, tx, expected: first });
      assert.deepEqual(final, first);
    });
    const first = await proof(ROOM, a.bearer.dot, id);
    assert.equal(await code(proof(ROOM, a.bearer.dot, id, { ...first, version: first.version + 1 })), "E_DECISION_CONFLICT");
    assert.deepEqual([await count("task:"), await count("event:")], before, "helper writes no tasks/events");
    assert.equal(await countDecisions(), decisionsBefore, "helper writes no N3 decision");
  });

  await t.test("expiry after the first auth and before final commit rolls back both records", async () => {
    const id = await ask();
    const before = await count("meeting-thread");
    let calls = 0;
    const expiring = createPgRoomMeetingThreads(optionsFor(ROOM, { now: () => ++calls > 2 ? now() + DAY : now() }));
    assert.equal(await code(open(id, expiring)), "E_UNAUTHENTICATED");
    assert.ok(calls >= 3, "gate checked initial authority and final authority");
    assert.equal(await count("meeting-thread"), before);
    assert.equal(await code(threads.read(a.bearer.dot, { requestId: id })), "E_UNKNOWN_MEETING");
    assert.equal((await open(id)).replayed, false);
  });

  await t.test("core-only predicate returns boolean, direct Account and PUBLIC access forbidden", async () => {
    await query(pool, "CREATE ROLE meeting_core_probe NOLOGIN");
    await query(pool, "CREATE ROLE meeting_account_probe NOLOGIN");
    for (const role of ["meeting_core_probe", "meeting_account_probe"]) await query(pool, `GRANT USAGE ON SCHEMA account_synthetic TO ${role}`);
    await query(pool, `GRANT EXECUTE ON FUNCTION ${FN} TO meeting_core_probe`);
    // Existing core storage privileges for this disposable test, no Account table access.
    await query(pool, "GRANT USAGE ON SCHEMA office_synthetic TO meeting_core_probe");
    await query(pool, "GRANT SELECT, INSERT, UPDATE ON office_synthetic.room_anchors, office_synthetic.room_records TO meeting_core_probe");
    const call = "SELECT account_synthetic.meeting_request_is_pending($1,$2,$3,$4)::text AS v";
    const params = ["test", ROOM.officeId, ROOM.roomId, requestId];
    assert.equal((await query(asRole(pool, "meeting_core_probe"), call, params)).rows[0].v, "true");
    assert.equal((await query(asRole(pool, "meeting_core_probe"), call, [...params.slice(0, 3), foreignId])).rows[0].v, "false");
    await assert.rejects(query(asRole(pool, "meeting_account_probe"), call, params), { code: "42501" });
    await assert.rejects(query(asRole(pool, "meeting_core_probe"), "SELECT 1 FROM account_synthetic.account_task_requests"), { code: "42501" });
    const scoped = createPgRoomMeetingThreads(optionsFor(ROOM, { pool: asRole(pool, "meeting_core_probe") }));
    const id = await ask();
    assert.equal((await open(id, scoped)).phase, "proposal");
    assert.equal((await scoped.contribute(a.bearer.claude, { requestId: id, phase: "proposal", content: CONTENT.proposal("claude") })).phase, "proposal");
    assert.equal((await scoped.read(a.bearer.dot, { requestId: id })).version, 2);
    await assert.rejects(query(asRole(pool, "meeting_account_probe"), "SELECT 1 FROM office_synthetic.room_records"), { code: "42501" });
  });

  await t.test("legacy N3 may decline while N7 is not runtime-enabled; after decline no new meeting mutation", async () => {
    const id = await ask();
    await open(id);
    const triage = createTaskRequestTriage(optionsFor(ROOM));
    assert.equal((await triage.decide(a.bearer.dot, { requestId: id, decision: "decline", reason: "Legacy decline" })).status, "declined");
    assert.equal(await code(threads.contribute(a.bearer.dot, { requestId: id, phase: "proposal", content: CONTENT.proposal("dot") })), "E_REQUEST_NOT_PENDING");
    assert.equal((await threads.read(a.bearer.grok, { requestId: id })).version, 1);
    assert.equal((await open(id)).replayed, true);
    const rejected = await ask();
    await triage.decide(a.bearer.dot, { requestId: rejected, decision: "decline", reason: "Not pending" });
    assert.equal(await code(open(rejected)), "E_UNKNOWN_REQUEST");
  });

  await t.test("revocation, expired credential and copied/corrupt persisted record fail closed", async () => {
    const id = await ask();
    await open(id);
    await a.operator.revoke({ seat: "grok" });
    assert.equal(await code(threads.contribute(a.bearer.grok, { requestId: id, phase: "proposal", content: CONTENT.proposal("grok") })), "E_UNAUTHENTICATED");
    const expired = createPgRoomMeetingThreads(optionsFor(ROOM, { now: () => now() + DAY }));
    assert.equal(await code(expired.read(a.bearer.dot, { requestId: id })), "E_UNAUTHENTICATED");
    const where = " WHERE environment = 'test' AND office_id = $1 AND room_id = $2 AND record = $3";
    const args = [ROOM.officeId, ROOM.roomId, "meeting-thread:" + id];
    const original = JSON.parse((await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records" + where, args)).rows[0].v);
    const damage = { ...original, value: { ...original.value, requestId: foreignId } };
    await query(pool, "UPDATE office_synthetic.room_records SET value = $4::json" + where, [...args, JSON.stringify(damage)]);
    await assert.rejects(threads.read(a.bearer.dot, { requestId: id }), /Invalid persisted room record/);
    await assert.rejects(open(id), /Invalid persisted room record/);
    assert.deepEqual(JSON.parse((await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records" + where, args)).rows[0].v), damage);
  });
  // Room B exercises authority transitions without affecting A's previous fixture.
  const askB = () => ask(requestsB, "owner-b");
  const openB = (id, service = other) => service.open(b.bearer.dot, { requestId: id, agenda: "Discuss before assigning" });
  const finishB = async (id, service = other) => {
    for (const phase of PHASES) for (const seat of SEATS) {
      assert.equal((await service.contribute(b.bearer[seat], { requestId: id, phase, content: CONTENT[phase](seat) })).authorityStatus, "current");
    }
  };
  const recordB = async id => (await query(pool, "SELECT value::text AS v FROM office_synthetic.room_records WHERE environment='test' AND office_id=$1 AND room_id=$2 AND record=$3",
    [B.officeId, B.roomId, "meeting-thread:" + id])).rows[0].v;
  await t.test("all-seat pin is non-secret; reissue of prior contributor invalidates even a complete meeting", async () => {
    assert.equal(b.gate.meetingAuthority, undefined, "normal P1 inspect/tool gate has no internal projection");
    const id = await askB();
    const opened = await openB(id);
    assert.equal(opened.authorityStatus, "current");
    await finishB(id);
    const oldRecord = await recordB(id);
    const stored = JSON.parse(oldRecord).value;
    assert.deepEqual(Object.keys(stored.authority), ["generation", "epochs"]);
    assert.deepEqual(Object.keys(stored.authority.epochs), SEATS);
    assert.ok(Object.values(stored.authority.epochs).every(Number.isSafeInteger));
    assert.equal(/[\"'](?:bearer|digest|grantRef|tokenId)[\"']/.test(JSON.stringify(stored.authority)), false);
    for (const token of Object.values(b.bearer)) assert.equal(oldRecord.includes(token), false);
    assert.equal(Object.hasOwn(opened, "authority"), false);
    const oldGrok = b.bearer.grok;
    b.bearer.grok = (await b.operator.issue({ seat: "grok", ttlMs: DAY })).bearer;
    assert.equal(await code(other.read(oldGrok, { requestId: id })), "E_UNAUTHENTICATED");
    const observed = await other.read(b.bearer.dot, { requestId: id });
    assert.deepEqual([observed.phase, observed.authorityStatus, observed.decision], ["awaiting_decision", "stale", null]);
    assert.equal(await code(other.decide(b.bearer.dot, plan(id))), "E_MEETING_AUTHORITY_STALE");
    const replay = await other.contribute(b.bearer.grok, { requestId: id, phase: "proposal", content: CONTENT.proposal("grok") });
    assert.deepEqual([replay.replayed, replay.authorityStatus], [true, "stale"]);
    assert.equal((await openB(id)).authorityStatus, "stale");
    assert.equal(await recordB(id), oldRecord, "no stale mutation or overwrite");
    const freshId = await askB();
    assert.equal((await openB(freshId)).authorityStatus, "current", "explicit fresh owner request is recoverable");
  });

  await t.test("prior contributor revocation invalidates current decision and completed replay is historical", async () => {
    const valid = await askB(); await openB(valid); await finishB(valid);
    assert.equal((await other.decide(b.bearer.dot, plan(valid))).authorityStatus, "current");
    const before = await recordB(valid);
    const pending = await askB(); await openB(pending); await finishB(pending);
    const pendingBefore = await recordB(pending);
    await b.operator.revoke({ seat: "claude" });
    assert.equal(await code(other.decide(b.bearer.dot, plan(pending))), "E_MEETING_AUTHORITY_STALE");
    assert.equal(await code(proof(B, b.bearer.dot, valid)), "E_MEETING_AUTHORITY_STALE", "historical decision replay is not dispatch authority");
    const historical = await other.decide(b.bearer.dot, plan(valid));
    assert.deepEqual([historical.replayed, historical.authorityStatus], [true, "stale"]);
    assert.equal(await recordB(valid), before);
    assert.equal(await recordB(pending), pendingBefore);
    const missing = await askB();
    assert.equal(await code(openB(missing)), "E_MEETING_AUTHORITY_STALE", "cannot open new thread without all three currently valid");
    b.bearer.claude = (await b.operator.issue({ seat: "claude", ttlMs: DAY })).bearer;
    assert.equal((await openB(missing)).authorityStatus, "current", "new request with current seats");
  });

  await t.test("another seat's time-based expiry rolls back a new contribution at final commit", async () => {
    b.bearer.grok = (await b.operator.issue({ seat: "grok", ttlMs: 3600000 })).bearer;
    const id = await askB(); await openB(id);
    const before = await recordB(id);
    let calls = 0;
    const later = createPgRoomMeetingThreads(optionsFor(B, { now: () => ++calls > 5 ? now() + 7200000 : now() }));
    assert.equal(await code(later.contribute(b.bearer.dot, { requestId: id, phase: "proposal", content: CONTENT.proposal("dot") })),
      "E_MEETING_AUTHORITY_STALE");
    assert.ok(calls >= 6, "actor still valid; final all-seat snapshot detects another seat's expiry");
    assert.equal(await recordB(id), before);
    await finishB(id);
    const discussed = await recordB(id);
    const expired = createPgRoomMeetingThreads(optionsFor(B, { now: () => now() + 7200000 }));
    assert.equal((await expired.read(b.bearer.dot, { requestId: id })).authorityStatus, "stale");
    assert.equal(await code(expired.decide(b.bearer.dot, plan(id))), "E_MEETING_AUTHORITY_STALE");
    assert.equal(await recordB(id), discussed);
  });

  await t.test("same joined dispatch transaction must recheck other-seat expiry after initial proof", async () => {
    const id = await askB(); await openB(id); await finishB(id);
    await other.decide(b.bearer.dot, plan(id));
    const before = await recordB(id);
    let offset = 0;
    await assert.rejects(dispatchTx(B, async tx => {
      const initial = await readCurrentMeetingDecisionForDispatch({ scope: B, requestId: id, bearer: b.bearer.dot, tx });
      // Another active seat has a 1h TTL from the earlier fixture. Dot remains valid.
      offset = 7200000;
      await readCurrentMeetingDecisionForDispatch({ scope: B, requestId: id, bearer: b.bearer.dot, tx, expected: initial });
    }, () => now() + offset), { code: "E_MEETING_AUTHORITY_STALE" });
    assert.equal(await recordB(id), before);
  });

  await t.test("legacy v1 records are unbound historical only, including exact immutable decision replay", async () => {
    const oldPending = await askB(); await openB(oldPending); await finishB(oldPending);
    const oldDecision = await askB(); await openB(oldDecision); await finishB(oldDecision);
    await other.decide(b.bearer.dot, plan(oldDecision));
    for (const id of [oldPending, oldDecision]) {
      const record = JSON.parse(await recordB(id));
      record.value.schema = "ai-office.meeting-thread.v1";
      delete record.value.authority;
      await query(pool, "UPDATE office_synthetic.room_records SET value=$4::json WHERE environment='test' AND office_id=$1 AND room_id=$2 AND record=$3",
        [B.officeId, B.roomId, "meeting-thread:" + id, JSON.stringify(record)]);
      const old = await recordB(id);
      const view = await other.read(b.bearer.dot, { requestId: id });
      assert.equal(view.authorityStatus, "unbound");
      assert.equal(await code(proof(B, b.bearer.dot, id)), "E_MEETING_AUTHORITY_UNBOUND");
      assert.equal(Object.hasOwn(view, "authority"), false);
      assert.equal((await openB(id)).authorityStatus, "unbound");
      if (id === oldPending) assert.equal(await code(other.decide(b.bearer.dot, plan(id))), "E_MEETING_AUTHORITY_UNBOUND");
      else {
        const replay = await other.decide(b.bearer.dot, plan(id));
        assert.deepEqual([replay.replayed, replay.authorityStatus], [true, "unbound"]);
      }
      assert.equal(await recordB(id), old);
    }
  });

  await t.test("external pending checkpoint quarantines; approved synthetic reset/reissue cannot resurrect old authority", async () => {
    const id = await askB(); await openB(id); await finishB(id);
    const before = await recordB(id);
    const checkpoint = gateOf(B).checkpoint;
    const current = await checkpoint.read();
    await checkpoint.write({ generation: current.generation + 1, state: "pending", intent: { op: "revoke", seat: "grok", id: "a".repeat(32) } });
    assert.equal(await code(other.decide(b.bearer.dot, plan(id))), "E_QUARANTINED");
    assert.equal(await code(other.read(b.bearer.dot, { requestId: id })), "E_QUARANTINED");
    assert.equal(await recordB(id), before);
    // Break-glass reset only on this disposable fixture, never rewind a pending checkpoint.
    await b.operator.resetAll();
    for (const seat of SEATS) b.bearer[seat] = (await b.operator.issue({ seat, ttlMs: DAY })).bearer;
    assert.equal((await other.read(b.bearer.dot, { requestId: id })).authorityStatus, "stale");
    assert.equal(await code(other.decide(b.bearer.dot, plan(id))), "E_MEETING_AUTHORITY_STALE");
    assert.equal(await recordB(id), before);
  });

  await t.test("immediate PostgreSQL restart retains a committed decision and exact history", async () => {
    await Promise.allSettled(pools.splice(0).map(pool => pool.end()));
    cluster.restart();
    const restarted = cluster.database("meeting_storage", 4); pools.push(restarted);
    const meeting = createPgRoomMeetingThreads(optionsFor(ROOM, { pool: restarted }));
    const view = await meeting.read(a.bearer.dot, { requestId });
    assert.equal(view.phase, "decided");
    assert.equal(view.authorityStatus, "stale", "earlier contributor revocation survived restart");
    assert.equal(view.version, 11);
    assert.equal(view.decision.workstreams[0].owner, "claude");
    assert.equal((await meeting.decide(a.bearer.dot, plan(requestId))).replayed, true);
  });

});
