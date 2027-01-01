// N7 B5: the owner meeting status function and source (office-account-meeting-status-pg.mjs) on a private throwaway
// PostgreSQL. Real N1 requests, a real real-seat room with the real P1 operator and gate, a real N7 meeting through the
// strict PG adapter, and the real role migration run with the reviewed ACCOUNT_FUNCTIONS entry, so the function is
// called as seat_account itself. That grant exists only in this disposable cluster; nothing here is activated.
// All identities are fictional.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ACCOUNT_FUNCTIONS, ACCOUNT_ROLE, migrateRole } from "../../ops/seat-test-runtime/db-roles.mjs";
import { OWNER_MEETING_STATUS_ROLE_ENTRY, OWNER_MEETING_STATUS_SIGNATURE, checkOwnerMeetingStatusFunction, createPgOwnerMeetingStatusSource,
  migrateOwnerMeetingStatus, ownerMeetingStatusFunctionState } from "../src/office-account-meeting-status-pg.mjs";
import { createPgTaskRequestService, migrateTaskRequests } from "../src/office-account-task-request.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { presentMeeting } from "../src/office-meeting-view.mjs";
import { createPgRoomMeetingThreads, migrateMeetingRequests } from "../src/office-room-meeting-thread-pg.mjs";
import { createSeatCheckpoint } from "../src/office-room-seat-authority.mjs";
import { migrateTaskRequestTriage } from "../src/office-room-task-request-triage.mjs";
import { Pool } from "./support/pg-test-client.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ACCOUNT, DAY, LIMITS, ROOM, hashOf, seatRoom, seedAccounts } from "./support/test-seat-board-harness.mjs";
import { createHash } from "node:crypto";

const DB = "office_seat_test";
const ROOM_B = Object.freeze({ environment: "test", officeId: "office-test-b", roomId: "room-test-b" });
const SEATS = ["dot", "claude", "grok"];
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
const CONTENT = {
  proposal: seat => ({ text: `${seat} private proposal text`, evidence: "fictional evidence", uncertainty: "fictional doubt" }),
  review: seat => ({ reviews: SEATS.filter(peer => peer !== seat).map(of => ({ of, text: "private review of " + of })) }),
  revision: seat => ({ text: seat + " private revision text", unresolved: seat === "grok" ? ["Grok prefers a shorter plan"] : [] }),
};
const ACCEPT = [{ id: "c1", check: "A fictional check", evidence: "A fictional note" }];
const plan = requestId => ({ requestId, summary: "Claude drafts, Dot builds with Codex, Grok checks",
  evidence: SEATS.map(seat => ({ seat, phase: "revision" })),
  workstreams: [{ id: "draft", owner: "claude", verifier: "grok", title: "Draft", acceptance: ACCEPT },
    { id: "build", owner: "dot", verifier: "claude", delegate: "codex", title: "Build", acceptance: ACCEPT }] });

test("the owner meeting status function on a real PostgreSQL, called as seat_account", async t => {
  const cluster = await startCluster();
  const pools = [];
  const directory = await mkdtemp(join(tmpdir(), "owner-meeting-status-"));
  t.after(async () => {
    try { await Promise.allSettled(pools.map(pool => pool.end())); } finally { await cluster.remove(); await rm(directory, { recursive: true, force: true }); }
  });
  const admin = cluster.admin();
  await query(admin, `CREATE DATABASE ${DB}`);
  await admin.end();
  const su = cluster.database(DB, 16);
  pools.push(su);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(su, sql);
  }
  const now = () => Date.now();

  await t.test("the migration needs N1's table, then the exact reviewed function, granted to nobody", async () => {
    assert.deepEqual(await checkOwnerMeetingStatusFunction({ pool: su }), { state: "absent" });
    await assert.rejects(migrateOwnerMeetingStatus({ pool: su }), { code: "E_PREREQUISITE" });
    await migrateTestSeatBoard({ pool: su });
    await migrateTaskRequests({ pool: su });
    await migrateTaskRequestTriage({ pool: su });
    await migrateMeetingRequests({ pool: su });
    assert.deepEqual(await migrateOwnerMeetingStatus({ pool: su }), { status: "created" });
    assert.deepEqual(await migrateOwnerMeetingStatus({ pool: su }), { status: "present" });
    assert.deepEqual(await checkOwnerMeetingStatusFunction({ pool: su }), { state: "current" });
    const { rows: [acl] } = await query(su, `SELECT p.proacl::text AS acl, p.oid::regprocedure::text AS signature FROM pg_catalog.pg_proc p
      WHERE p.oid = '${OWNER_MEETING_STATUS_SIGNATURE}'::regprocedure`);
    assert.equal(acl.signature, OWNER_MEETING_STATUS_SIGNATURE);
    const owner = /^\{([a-z_]+)=X\/\1\}$/.exec(acl.acl);
    assert.ok(owner, "EXECUTE for nobody but its owner: " + acl.acl);
    // Any change to the reviewed shape reads as unexpected, and the migration refuses to touch it.
    await query(su, "CREATE ROLE acl_probe NOLOGIN");
    for (const [change, undo] of [
      [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO PUBLIC`, `REVOKE EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM PUBLIC`],
      [`ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} SECURITY INVOKER`, `ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} SECURITY DEFINER`],
      [`ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} SET search_path = public`, `ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} SET search_path = pg_catalog, pg_temp`],
      [`ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} STABLE`, `ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} VOLATILE`],
      // B5.1: the exact ACL. Another role, a grant option or default privileges for functions are unexpected.
      [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO acl_probe`, `REVOKE EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM acl_probe`],
      [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO acl_probe WITH GRANT OPTION`,
        `REVOKE EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM acl_probe CASCADE`],
      ["ALTER DEFAULT PRIVILEGES IN SCHEMA account_synthetic GRANT EXECUTE ON FUNCTIONS TO acl_probe",
        "ALTER DEFAULT PRIVILEGES IN SCHEMA account_synthetic REVOKE EXECUTE ON FUNCTIONS FROM acl_probe"],
      ["ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO acl_probe", "ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM acl_probe"],
      [`ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} OWNER TO acl_probe`, `ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} OWNER TO CURRENT_USER`]]) {
      await query(su, change);
      assert.deepEqual(await checkOwnerMeetingStatusFunction({ pool: su }), { state: "unexpected" }, change);
      await assert.rejects(migrateOwnerMeetingStatus({ pool: su }), { code: "E_UNEXPECTED_SHAPE" }, change);
      await query(su, undo);
      assert.deepEqual(await checkOwnerMeetingStatusFunction({ pool: su }), { state: "current" }, undo);
    }
  });

  await seedAccounts(su, now(), [{ name: "owner-a", office: ACCOUNT.officeId, role: "owner" }, { name: "viewer-a", office: ACCOUNT.officeId, role: "viewer" },
    { name: "revoked-a", office: ACCOUNT.officeId, role: "owner" }, { name: "idle-a", office: ACCOUNT.officeId, role: "owner" },
    { name: "owner-a2", office: ACCOUNT.officeId, role: "owner" },
    { name: "owner-b", office: "office-acct-b", role: "owner" }]);
  const a = await seatRoom({ pool: su, directory, now });
  await seatRoom({ pool: su, directory, now, room: ROOM_B });
  await bindTestSeatRoom({ pool: su, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await bindTestSeatRoom({ pool: su, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B });
  const service = (room, office) => createPgTaskRequestService({ pool: su, ...room, accountOfficeId: office, enabled: true });
  let counter = 0;
  const ask = async (owner = "owner-a", room = ROOM, office = ACCOUNT.officeId) => {
    const made = await service(room, office).submit({ tokenHash: hashOf(owner), csrfHash: createHash("sha256").update("csrf-" + owner).digest("hex"),
      requestKey: String(++counter).padEnd(20, "k"), title: "Fictional request " + counter, description: "Discuss first." });
    assert.equal(made.status, "created");
    return made.request.requestId;
  };
  const discussed = await ask(), quiet = await ask(), legacy = await ask(), theirs = await ask("owner-b", ROOM_B, "office-acct-b");
  // Requests that belong to each refused caller, so only the check under test can refuse them.
  const revokedOwn = await ask("revoked-a"), idleOwn = await ask("idle-a");
  const viewerOwn = "66666666-6666-4666-8666-6666666666aa";
  await query(su, `INSERT INTO account_synthetic.account_task_requests (environment, request_id, account_office_id, office_id, room_id, account_id,
    request_key, title, description, status, created_at) VALUES ('test', $1, $2, $3, $4, 'viewer-a', 'viewerkeyviewerkey01', 'Viewer request', '', 'pending', $5)`,
  [viewerOwn, ACCOUNT.officeId, ROOM.officeId, ROOM.roomId, now()]);

  // Reproduce the pre-wiring permission boundary in this throwaway cluster only, then exercise today's explicit
  // operator role migration with its reviewed default list. Never grant a duplicate entry.
  assert.deepEqual(ACCOUNT_FUNCTIONS.filter(entry => entry.name === OWNER_MEETING_STATUS_ROLE_ENTRY.name ||
    entry.signature === OWNER_MEETING_STATUS_SIGNATURE), [OWNER_MEETING_STATUS_ROLE_ENTRY]);
  const before = await migrateRole({ pool: su, role: ACCOUNT_ROLE, password: "account-fixture-password-not-secret-0", database: DB,
    functions: ACCOUNT_FUNCTIONS.filter(entry => entry !== OWNER_MEETING_STATUS_ROLE_ENTRY) });
  assert.equal(before.functions.includes(OWNER_MEETING_STATUS_SIGNATURE), false);
  const account = new Pool({ host: cluster.host, port: 5432, user: ACCOUNT_ROLE, database: DB, max: 4 });
  pools.push(account);
  await assert.rejects(query(account, `SELECT ${OWNER_MEETING_STATUS_SIGNATURE.split("(")[0]}('test','a','office-test-a','room-test-a','${"a".repeat(64)}','${discussed}')`),
    error => error.code === "42501", "without the reviewed entry seat_account cannot call it");
  const after = await migrateRole({ pool: su, role: ACCOUNT_ROLE, password: "account-fixture-password-not-secret-0", database: DB });
  assert.deepEqual(after.functions.filter(f => !before.functions.includes(f)), [OWNER_MEETING_STATUS_SIGNATURE],
    "the effective-privilege check accepts exactly this one new EXECUTE");
  const client = await su.connect();
  try { assert.equal(await ownerMeetingStatusFunctionState(client), "current", "owner plus seat_account EXECUTE is the second allowed ACL"); } finally { client.release(); }
  // After the isolated step: a grant option for seat_account, or another role beside it, is still unexpected.
  for (const [change, undo] of [
    [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO ${ACCOUNT_ROLE} WITH GRANT OPTION`,
      `REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM ${ACCOUNT_ROLE}`],
    [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO acl_probe`, `REVOKE EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM acl_probe`]]) {
    await query(su, change);
    assert.deepEqual(await checkOwnerMeetingStatusFunction({ pool: su }), { state: "unexpected" }, change);
    await query(su, undo);
    assert.deepEqual(await checkOwnerMeetingStatusFunction({ pool: su }), { state: "current" }, undo);
  }

  const sourceA = createPgOwnerMeetingStatusSource({ pool: account, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM, enabled: true });
  const sourceB = createPgOwnerMeetingStatusSource({ pool: account, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B, enabled: true });
  const raw = async (owner, requestId, office = ACCOUNT.officeId, room = ROOM) => (await query(account,
    `SELECT ${OWNER_MEETING_STATUS_SIGNATURE.split("(")[0]}($1, $2, $3, $4, $5, $6) AS r`,
    ["test", office, room.officeId, room.roomId, hashOf(owner), requestId])).rows[0].r;
  const gate = { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000,
    checkpoint: createSeatCheckpoint({ path: join(directory, ROOM.roomId + ".checkpoint"), ...ROOM }) };
  const threads = createPgRoomMeetingThreads({ pool: su, ...ROOM, now, gate, enabled: true });

  await t.test("the owner sees one committed projection of their own request; no thread reads as none", async () => {
    assert.deepEqual(await sourceA.read({ tokenHash: hashOf("owner-a"), requestId: quiet }), { available: true, meeting: null });
    await threads.open(a.bearer.dot, { requestId: discussed, agenda: "Plan the fictional launch" });
    await threads.contribute(a.bearer.claude, { requestId: discussed, phase: "proposal", content: CONTENT.proposal("claude") });
    const opened = await sourceA.read({ tokenHash: hashOf("owner-a"), requestId: discussed });
    assert.deepEqual(opened, { available: true, meeting: { requestId: discussed, agenda: "Plan the fictional launch", phase: "proposal",
      version: 2, submitted: ["claude"], authorityStatus: "unconfirmed", decision: null } });
    const shown = presentMeeting(opened.meeting, { locale: "en" });
    assert.equal(shown.pending.notSubmitted, undefined, "unconfirmed: no seat is shown as awaited");
    for (const seat of ["grok", "dot"]) await threads.contribute(a.bearer[seat], { requestId: discussed, phase: "proposal", content: CONTENT.proposal(seat) });
    for (const phase of ["review", "revision"]) for (const seat of SEATS) {
      await threads.contribute(a.bearer[seat], { requestId: discussed, phase, content: CONTENT[phase](seat) });
    }
    await threads.decide(a.bearer.dot, plan(discussed));
    const decided = await sourceA.read({ tokenHash: hashOf("owner-a"), requestId: discussed });
    assert.equal(decided.meeting.phase, "decided");
    assert.equal(decided.meeting.authorityStatus, "unconfirmed");
    assert.deepEqual(decided.meeting.decision.workstreams.map(w => [w.id, w.owner, w.verifier, w.delegate]),
      [["draft", "claude", "grok", undefined], ["build", "dot", "claude", "codex"]]);
    assert.deepEqual(decided.meeting.decision.unresolved, [{ seat: "dot", items: [] }, { seat: "claude", items: [] },
      { seat: "grok", items: ["Grok prefers a shorter plan"] }]);
    // The function's one row: allowlisted fields only.
    const text = await raw("owner-a", discussed);
    assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["agenda", "decision", "found", "generationAdvanced", "phase", "schema", "submitted", "version"]);
    assert.doesNotMatch(text, /private|contributions|"log"|authority|epochs|"generation"|grant|digest|token|office-test|room-test/);
  });

  await t.test("a room generation past the pin proves stale; a v1 thread is unbound; neither is ever current", async () => {
    await a.operator.issue({ seat: "grok", ttlMs: DAY }); // a reissue advances the room's seat generation
    assert.equal((await sourceA.read({ tokenHash: hashOf("owner-a"), requestId: discussed })).meeting.authorityStatus, "stale");
    // A v1 thread, as an older record would be: no pin.
    const { rows: [stored] } = await query(su, "SELECT value::text AS t FROM office_synthetic.room_records WHERE record = $1 AND room_id = $2",
      ["meeting-thread:" + discussed, ROOM.roomId]);
    stored.v = JSON.parse(stored.t);
    const { authority, ...rest } = stored.v.value;
    const v1 = { ...stored.v, record: "meeting-thread:" + legacy, value: { ...rest, schema: "ai-office.meeting-thread.v1", requestId: legacy } };
    await query(su, "INSERT INTO office_synthetic.room_records VALUES ($1, $2, $3, $4, $5::json)",
      ["test", ROOM.officeId, ROOM.roomId, "meeting-thread:" + legacy, JSON.stringify(v1)]);
    const old = await sourceA.read({ tokenHash: hashOf("owner-a"), requestId: legacy });
    assert.deepEqual([old.meeting.authorityStatus, old.meeting.phase], ["unbound", "decided"]);
    assert.equal(JSON.parse(await raw("owner-a", legacy)).generationAdvanced, false);
  });

  await t.test("another owner, a viewer, an ended session, another office or room, or bad input: nothing", async () => {
    // Each refused caller's own request gets a thread, so a missing check would show it.
    const { rows: [copy] } = await query(su, "SELECT value::text AS t FROM office_synthetic.room_records WHERE record = $1 AND room_id = $2",
      ["meeting-thread:" + discussed, ROOM.roomId]);
    for (const id of [revokedOwn, idleOwn, viewerOwn]) {
      const envelope = JSON.parse(copy.t);
      await query(su, "INSERT INTO office_synthetic.room_records VALUES ($1, $2, $3, $4, $5::json)", ["test", ROOM.officeId, ROOM.roomId,
        "meeting-thread:" + id, JSON.stringify({ ...envelope, record: "meeting-thread:" + id, value: { ...envelope.value, requestId: id } })]);
    }
    assert.equal((await sourceA.read({ tokenHash: hashOf("revoked-a"), requestId: revokedOwn })).available, true, "before the session ends");
    await query(su, "UPDATE account_synthetic.account_sessions SET revoked_at = $1 WHERE token_hash = $2", [now(), hashOf("revoked-a")]);
    await query(su, "UPDATE account_synthetic.account_sessions SET idle_expires_at = $1 WHERE token_hash = $2", [now() - 1, hashOf("idle-a")]);
    for (const [owner, requestId, source] of [["owner-b", discussed, sourceA], ["owner-a2", discussed, sourceA], ["viewer-a", viewerOwn, sourceA],
      ["revoked-a", revokedOwn, sourceA], ["idle-a", idleOwn, sourceA], ["owner-a", theirs, sourceA], ["owner-a", discussed, sourceB],
      ["owner-b", discussed, sourceB], ["nobody", discussed, sourceA]]) {
      assert.deepEqual(await source.read({ tokenHash: hashOf(owner), requestId }), { available: false }, `${owner} ${requestId}`);
    }
    // owner-b's own request in their own room still reads (no thread there).
    assert.deepEqual(await sourceB.read({ tokenHash: hashOf("owner-b"), requestId: theirs }), { available: true, meeting: null });
    for (const input of [{ tokenHash: "A".repeat(64), requestId: discussed }, { tokenHash: hashOf("owner-a"), requestId: discussed.toUpperCase() },
      { tokenHash: hashOf("owner-a"), requestId: "not-a-uuid" }, {}]) {
      assert.deepEqual(await sourceA.read(input), { available: false }, JSON.stringify(input));
    }
    for (const args of [["production", ACCOUNT.officeId, ROOM.officeId, ROOM.roomId], ["test", ACCOUNT.officeId, "office-syn-a", ROOM.roomId],
      ["test", "office-acct-b", ROOM.officeId, ROOM.roomId]]) {
      const { rows: [row] } = await query(account, `SELECT ${OWNER_MEETING_STATUS_SIGNATURE.split("(")[0]}($1, $2, $3, $4, $5, $6) AS r`,
        [...args, hashOf("owner-a"), discussed]);
      assert.equal(row.r, null, JSON.stringify(args));
    }
  });

  await t.test("seat_account still reads no meeting or credential record directly", async () => {
    const { rows } = await query(account, "SELECT record FROM office_synthetic.room_records WHERE record LIKE 'meeting-thread%' OR record LIKE 'seat-credential%'");
    assert.deepEqual(rows, []);
    await assert.rejects(query(account, "UPDATE office_synthetic.room_records SET value = value"), error => ["42501"].includes(error.code) || /permission/.test(error.message));
  });

  await t.test("a damaged or foreign record is refused, never partly shown", async () => {
    const put = async (requestId, value) => query(su, `INSERT INTO office_synthetic.room_records VALUES ($1, $2, $3, $4, $5::json)
      ON CONFLICT (environment, office_id, room_id, record) DO UPDATE SET value = EXCLUDED.value`,
    ["test", ROOM.officeId, ROOM.roomId, "meeting-thread:" + requestId, JSON.stringify(value)]);
    const { rows: [stored] } = await query(su, "SELECT value::text AS t FROM office_synthetic.room_records WHERE record = $1 AND room_id = $2",
      ["meeting-thread:" + discussed, ROOM.roomId]);
    stored.v = JSON.parse(stored.t);
    const base = { ...stored.v, record: "meeting-thread:" + quiet, value: { ...stored.v.value, requestId: quiet } };
    for (const damaged of [{ ...base, roomId: ROOM_B.roomId }, { ...base, record: "meeting-thread:" + discussed },
      { ...base, value: { ...base.value, requestId: discussed } }, { ...base, value: { ...base.value, schema: "ai-office.meeting-thread.v3" } },
      { ...base, value: { ...base.value, decision: { ...base.value.decision, note: "extra" } } },
      { ...base, value: { ...base.value, authority: { generation: "1" } } },
      { ...base, value: (({ authority: _, ...v }) => ({ ...v, schema: "ai-office.meeting-thread.v1", authority: { generation: 1 } }))(base.value) },
      { ...base, value: { ...base.value, phase: "review", contributions: { ...base.value.contributions, review: { dot: {}, mallory: {} } }, decision: null } }]) {
      await put(quiet, damaged);
      assert.equal(await raw("owner-a", quiet), null, JSON.stringify(damaged).slice(0, 80));
      assert.deepEqual(await sourceA.read({ tokenHash: hashOf("owner-a"), requestId: quiet }), { available: false });
    }
    await query(su, "DELETE FROM office_synthetic.room_records WHERE record = $1 AND room_id = $2", ["meeting-thread:" + quiet, ROOM.roomId]);
  });

  await t.test("B5.1: called directly as seat_account, the function itself refuses any malformed nested decision", async () => {
    const put = async value => query(su, `INSERT INTO office_synthetic.room_records VALUES ($1, $2, $3, $4, $5::json)
      ON CONFLICT (environment, office_id, room_id, record) DO UPDATE SET value = EXCLUDED.value`,
    ["test", ROOM.officeId, ROOM.roomId, "meeting-thread:" + quiet, JSON.stringify(value).replace('"__BEYOND_SAFE__"', "9007199254740993")]);
    const { rows: [stored] } = await query(su, "SELECT value::text AS t FROM office_synthetic.room_records WHERE record = $1 AND room_id = $2",
      ["meeting-thread:" + discussed, ROOM.roomId]);
    const envelope = JSON.parse(stored.t);
    const good = envelope.value.decision;
    const withThread = change => ({ ...envelope, record: "meeting-thread:" + quiet, value: { ...envelope.value, requestId: quiet, ...change } });
    const withDecision = change => withThread({ decision: { ...good, ...change } });
    const ws = good.workstreams;
    const SECRET = "grant-seat-claude-SECRET";
    const c = envelope.value.contributions;
    const two = { ...c, proposal: { dot: c.proposal.dot, claude: c.proposal.claude } };
    // The faithful case first: the rebuilt decision equals the stored one, key for key.
    await put(withThread({}));
    const faithful = JSON.parse(await raw("owner-a", quiet));
    assert.deepEqual(faithful.decision, good);
    assert.equal(faithful.agenda, envelope.value.agenda);
    // B6.1's consistent edges still answer: an active round with two in, and the largest safe version.
    await put(withThread({ phase: "proposal", decision: null, contributions: two, version: 9007199254740991 }));
    const active = JSON.parse(await raw("owner-a", quiet));
    assert.deepEqual([active.phase, active.submitted, active.decision, active.version], ["proposal", ["dot", "claude"], null, 9007199254740991]);
    const cases = {
      "workstream grantRef": withDecision({ workstreams: [{ ...ws[0], grantRef: SECRET }, ws[1]] }),
      "acceptance grantRef": withDecision({ workstreams: [{ ...ws[0], acceptance: [{ ...ws[0].acceptance[0], grantRef: SECRET }] }, ws[1]] }),
      "evidence grantRef": withDecision({ evidence: [{ ...good.evidence[0], grantRef: SECRET }, ...good.evidence.slice(1)] }),
      "unresolved grantRef": withDecision({ unresolved: [{ ...good.unresolved[0], grantRef: SECRET }, ...good.unresolved.slice(1)] }),
      "decision grantRef": withDecision({ grantRef: SECRET }),
      "workstream id number": withDecision({ workstreams: [{ ...ws[0], id: 7 }, ws[1]] }),
      "title object": withDecision({ workstreams: [{ ...ws[0], title: { grantRef: SECRET } }, ws[1]] }),
      "acceptance not list": withDecision({ workstreams: [{ ...ws[0], acceptance: { id: "c1", check: SECRET, evidence: "x" } }, ws[1]] }),
      "unresolved item object": withDecision({ unresolved: [{ seat: "dot", items: [{ grantRef: SECRET }] }, ...good.unresolved.slice(1)] }),
      "evidence object": withDecision({ evidence: { seat: "dot", phase: "revision", grantRef: SECRET } }),
      "summary 4001": withDecision({ summary: "s".repeat(4001) }),
      "title 201": withDecision({ workstreams: [{ ...ws[0], title: "t".repeat(201) }, ws[1]] }),
      "check 100000": withDecision({ workstreams: [{ ...ws[0], acceptance: [{ id: "c1", check: "c".repeat(100000), evidence: "e" }] }, ws[1]] }),
      "nine acceptance": withDecision({ workstreams: [{ ...ws[0], acceptance: Array.from({ length: 9 }, (_, i) => ({ id: "c" + i, check: "c", evidence: "e" })) }, ws[1]] }),
      "seven workstreams": withDecision({ workstreams: [...ws, ...Array.from({ length: 5 }, (_, i) => ({ ...ws[0], id: "extra" + i }))] }),
      "ten evidence": withDecision({ evidence: Array.from({ length: 10 }, (_, i) => good.evidence[i % 3]) }),
      "item 501": withDecision({ unresolved: [{ seat: "dot", items: ["i".repeat(501)] }, ...good.unresolved.slice(1)] }),
      "nine items": withDecision({ unresolved: [{ seat: "dot", items: Array.from({ length: 9 }, () => "i") }, ...good.unresolved.slice(1)] }),
      "control character": withDecision({ workstreams: [{ ...ws[0], title: "Draft\u0007" }, ws[1]] }),
      "carriage return": withDecision({ summary: "line\rline" }),
      "duplicate workstream": withDecision({ workstreams: [ws[0], { ...ws[1], id: ws[0].id }] }),
      "duplicate acceptance": withDecision({ workstreams: [{ ...ws[0], acceptance: [ws[0].acceptance[0], ws[0].acceptance[0]] }, ws[1]] }),
      "self verifier": withDecision({ workstreams: [{ ...ws[0], verifier: ws[0].owner }, ws[1]] }),
      "delegate on a lead": withDecision({ workstreams: [{ ...ws[0], delegate: "codex" }, ws[1]] }),
      "other delegate": withDecision({ workstreams: [ws[0], { ...ws[1], delegate: "gpt" }] }),
      "only Dot": withDecision({ workstreams: [ws[1]] }),
      "unknown seat": withDecision({ workstreams: [{ ...ws[0], owner: "codex" }, ws[1]] }),
      "unresolved order": withDecision({ unresolved: [good.unresolved[1], good.unresolved[0], good.unresolved[2]] }),
      "two unresolved": withDecision({ unresolved: good.unresolved.slice(0, 2) }),
      "decidedBy claude": withDecision({ decidedBy: "claude" }),
      "decidedAt string": withDecision({ decidedAt: String(good.decidedAt) }),
      "decidedAt fraction": withDecision({ decidedAt: 1.5 }),
      "evidence missing a seat": withDecision({ evidence: good.evidence.map(e => ({ ...e, seat: "dot" })) }),
      "agenda 2001": withThread({ agenda: "a".repeat(2001) }),
      "agenda object": withThread({ agenda: { grantRef: SECRET } }),
      "version fraction": withThread({ version: 11.5 }),
      // B6.1: consistency of the allowlisted fields themselves.
      "proposal with a decision": withThread({ phase: "proposal", contributions: two }),
      "awaiting decision with a decision": withThread({ phase: "awaiting_decision" }),
      "decided without a decision": withThread({ decision: null }),
      "proposal with all three in": withThread({ phase: "proposal", decision: null }),
      "revision with all three in": withThread({ phase: "revision", decision: null }),
      "version 2^53": withThread({ version: 9007199254740992 }),
      "version beyond safe": withThread({ version: "__BEYOND_SAFE__" }),
      "version 10^16": withThread({ version: 1e16 }),
      "decidedAt 2^53": withDecision({ decidedAt: 9007199254740992 }),
    };
    for (const [name, value] of Object.entries(cases)) {
      await put(value);
      const text = await raw("owner-a", quiet);
      assert.equal(text, null, name);
    }
    await query(su, "DELETE FROM office_synthetic.room_records WHERE record = $1 AND room_id = $2", ["meeting-thread:" + quiet, ROOM.roomId]);
  });
});
