// N7 B6: the Account service's default-off owner meeting status wiring (account.mjs) on a private throwaway PostgreSQL
// (ROOM_PG_BIN, non-root), without Docker. The reviewed function (B5/B5.1) is migrated and, in one case, granted to
// seat_account by the real role migration with the prepared entry: both only in this disposable cluster. The service
// starts with its real seat_account pool and answers the owner's route; every boot refusal is checked first.
// All identities are fictional.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { OWNER_MEETING_STATUS_ROLE_ENTRY, OWNER_MEETING_STATUS_SIGNATURE, migrateOwnerMeetingStatus }
  from "../../cloudflare-room/src/office-account-meeting-status-pg.mjs";
import { createPgTaskRequestService, migrateTaskRequests } from "../../cloudflare-room/src/office-account-task-request.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../../cloudflare-room/src/office-account-test-seat-setup.mjs";
import { createPgRoomMeetingThreads, migrateMeetingRequests } from "../../cloudflare-room/src/office-room-meeting-thread-pg.mjs";
import { createSeatCheckpoint } from "../../cloudflare-room/src/office-room-seat-authority.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { readMeetingThread } from "../../cloudflare-room/src/office-room-meeting-thread.mjs";
import { inRoomTransaction, migrateTaskRequestTriage } from "../../cloudflare-room/src/office-room-task-request-triage.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { ACCOUNT, LIMITS, ROOM, cookieOf, hashOf, seatRoom, seedAccounts } from "../../cloudflare-room/test/support/test-seat-board-harness.mjs";
import { accountText, startAccount } from "./account.mjs";
import { ACCOUNT_FUNCTIONS, ACCOUNT_ROLE, checkSessionRole, migrateRole } from "./db-roles.mjs";
import { ownerDirectory, writeOwnerFile } from "./files.mjs";
import { layout } from "./layout.mjs";

const DB = "office_seat_test";
const SEATS = ["dot", "claude", "grok"];
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
function call(origin, path, cookie) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, agent: false, headers: { ...FETCH, ...(cookie ? { cookie: "__Host-office-account-test=" + cookie } : {}) } },
      res => {
        let text = "";
        res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: res.statusCode, text,
          body: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : null }));
      });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("Client deadline")));
    req.end();
  });
}
const CONTENT = {
  proposal: seat => ({ text: seat + " private proposal", evidence: "fictional evidence", uncertainty: "fictional doubt" }),
  review: seat => ({ reviews: SEATS.filter(peer => peer !== seat).map(of => ({ of, text: "private review of " + of })) }),
  revision: seat => ({ text: seat + " private revision", unresolved: [] }),
};
const acceptance = [{ id: "check", check: "Review it", evidence: "Documented evidence" }];
const PLAN = [{ id: "coord", owner: "dot", verifier: "claude", title: "Coordinate", acceptance },
  { id: "lead", owner: "claude", verifier: "dot", title: "Lead the work", acceptance }];

test("the Account service wires the owner meeting status only behind its flag and a fail-closed boot check", async t => {
  const cluster = await startCluster();
  const pools = [];
  const root = await mkdtemp(join(tmpdir(), "account-meeting-status-"));
  let account;
  t.after(async () => {
    try { await account?.close(); await Promise.allSettled(pools.map(pool => pool.end())); }
    finally { await cluster.remove(); await rm(root, { recursive: true, force: true }); }
  });
  const admin = cluster.admin();
  await query(admin, `CREATE DATABASE ${DB}`);
  await admin.end();
  const su = cluster.database(DB, 16);
  pools.push(su);
  for (const file of ["office-room-storage-postgres.sql", "office-account-read-postgres.sql", "office-account-test-seat-board-postgres.sql"]) {
    for (const sql of statements(await readFile(new URL("../../cloudflare-room/schema/" + file, import.meta.url), "utf8"))) await query(su, sql);
  }
  const now = () => Date.now();
  await migrateTestSeatBoard({ pool: su });
  await migrateTaskRequests({ pool: su });
  await migrateTaskRequestTriage({ pool: su });
  await migrateMeetingRequests({ pool: su });
  await seedAccounts(su, now(), [{ name: "owner-a", office: ACCOUNT.officeId, role: "owner" }, { name: "owner-a2", office: ACCOUNT.officeId, role: "owner" }]);
  const directory = join(root, "seats");
  await ownerDirectory(directory);
  const seats = await seatRoom({ pool: su, directory, now });
  await bindTestSeatRoom({ pool: su, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM });
  const ask = async (owner, key) => (await createPgTaskRequestService({ pool: su, ...ROOM, accountOfficeId: ACCOUNT.officeId, enabled: true }).submit({
    tokenHash: hashOf(owner), csrfHash: createHash("sha256").update("csrf-" + owner).digest("hex"), requestKey: key.padEnd(20, "k"),
    title: "Fictional request", description: "" })).request.requestId;
  const mine = await ask("owner-a", "one"), theirs = await ask("owner-a2", "two");
  const gate = { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000,
    checkpoint: createSeatCheckpoint({ path: join(directory, ROOM.roomId + ".checkpoint"), ...ROOM }) };
  const threads = createPgRoomMeetingThreads({ pool: su, ...ROOM, now, enabled: true, gate });
  await threads.open(seats.bearer.dot, { requestId: mine, agenda: "Plan the fictional launch" });
  for (const phase of ["proposal"]) for (const seat of ["claude", "grok"]) {
    await threads.contribute(seats.bearer[seat], { requestId: mine, phase, content: CONTENT[phase](seat) });
  }
  // A decided meeting whose first workstream became a meeting-linked v2 task, so the owner board must open v2 records.
  const decided = await ask("owner-a", "three");
  await threads.open(seats.bearer.dot, { requestId: decided, agenda: "Decide the fictional plan" });
  for (const phase of ["proposal", "review", "revision"]) for (const seat of SEATS) {
    await threads.contribute(seats.bearer[seat], { requestId: decided, phase, content: CONTENT[phase](seat) });
  }
  await threads.decide(seats.bearer.dot, { requestId: decided, summary: "Fictional plan",
    evidence: SEATS.map(seat => ({ seat, phase: "revision" })), workstreams: PLAN });
  await inRoomTransaction(su, ROOM, async ({ openStore }) => {
    const work = createSeatCredentialTaskGate({ openStore, ...ROOM, now, ...gate, enabled: true, profile: "test-seat", meetingTasks: true,
      meetingOnlyCreation: true, internalMeetingTaskCreate: true, internalMeetingAuthority: true });
    const port = openStore({ ...ROOM, enabled: true, meetingTaskRecords: true,
      meetingRecordCheck: (value, scope, id) => readMeetingThread(value, scope, id) === value });
    return port.transaction(tx => work.createMeetingTask(seats.bearer.dot, { requestId: decided, ordinal: 1 }, tx));
  });

  // The service's own files: the account config and seat_account's password file (trust login in this fixture).
  const paths = layout(join(root, "runtime"));
  await ownerDirectory(paths.state);
  await writeOwnerFile(paths.accountConfig, accountText({ accountOfficeId: ACCOUNT.officeId, accountRoomId: ACCOUNT.roomId }));
  await ownerDirectory(dirname(paths.dbAccountSecret));
  const password = "account-fixture-password-not-secret-0";
  await writeOwnerFile(paths.dbAccountSecret, password);
  const db = { host: cluster.host, port: 5432 };
  const room = { officeId: ROOM.officeId, roomId: ROOM.roomId };
  const BASE = { AI_OFFICE_ACCOUNT_ENABLED: "true", AI_OFFICE_ACCOUNT_TASK_REQUESTS: "true", AI_OFFICE_TASK_TRIAGE: "true" };
  const ON = { ...BASE, AI_OFFICE_ACCOUNT_MEETING_STATUS: "true" };
  const start = env => startAccount({ paths, room, Pool, db, env, listenPort: 0 });
  const refused = async env => (await start(env).then(async started => { await started.close(); return { code: "started" }; }, error => error)).code;
  const role = functions => migrateRole({ pool: su, role: ACCOUNT_ROLE, password, database: DB, functions });

  await t.test("off by default; on, it refuses to start unless the reviewed function exists, is exact and seat_account may EXECUTE it", async () => {
    await role(ACCOUNT_FUNCTIONS);
    const off = await start(BASE);
    try {
      assert.equal(off.meetingStatus, false);
      assert.equal((await call(off.origin, `/api/task-requests/${mine}/meeting`, cookieOf("owner-a"))).status, 404, "no route when off");
    } finally { await off.close(); }
    for (const value of ["TRUE", "1", "yes", ""]) {
      const other = await start({ ...BASE, AI_OFFICE_ACCOUNT_MEETING_STATUS: value });
      try { assert.equal(other.meetingStatus, false, JSON.stringify(value)); } finally { await other.close(); }
    }
    assert.equal(await refused(ON), "E_MEETING_STATUS_UNAVAILABLE", "function absent");
    await migrateOwnerMeetingStatus({ pool: su });
    assert.equal(await refused(ON), "E_MEETING_STATUS_UNAVAILABLE", "present but not granted: the service never grants it");
    const { rows: [acl] } = await query(su, `SELECT proacl::text AS acl FROM pg_catalog.pg_proc WHERE oid = '${OWNER_MEETING_STATUS_SIGNATURE}'::regprocedure`);
    assert.doesNotMatch(acl.acl, /seat_account/, "starting did not grant anything");
  });

  await t.test("after the isolated grant step: starts, serves the owner's own request, never current; a changed shape refuses again", async () => {
    await role([...ACCOUNT_FUNCTIONS, OWNER_MEETING_STATUS_ROLE_ENTRY]);
    account = await start(ON);
    assert.equal(account.meetingStatus, true);
    const shown = await call(account.origin, `/api/task-requests/${mine}/meeting`, cookieOf("owner-a"));
    assert.equal(shown.status, 200);
    assert.deepEqual(shown.body.meeting, { requestId: mine, agenda: "Plan the fictional launch", phase: "proposal", version: 3,
      submitted: ["claude", "grok"], authorityStatus: "unconfirmed", decision: null });
    assert.doesNotMatch(shown.text, /private|generation|epochs|authority"|grant|digest/);
    assert.deepEqual([(await call(account.origin, `/api/task-requests/${theirs}/meeting`, cookieOf("owner-a"))).status,
      (await call(account.origin, `/api/task-requests/${mine}/meeting`, cookieOf("owner-a2"))).status,
      (await call(account.origin, `/api/task-requests/${mine}/meeting`)).status], [404, 404, 401], "another owner's request, no session");
    const board = await call(account.origin, "/test-seat/board", cookieOf("owner-a"));
    assert.equal(board.body.available, true, "the owner board reads with meeting-linked records opted in");
    assert.ok(board.text.includes(`tr-${decided}-1`), "the meeting-linked v2 task is on the board");
    await seats.operator.issue({ seat: "grok", ttlMs: 86400000 });
    assert.equal((await call(account.origin, `/api/task-requests/${mine}/meeting`, cookieOf("owner-a"))).body.meeting.authorityStatus, "stale");
    await account.close();
    account = undefined;
    const { rows: [{ owner }] } = await query(su, "SELECT current_user AS owner");
    for (const [change, undo] of [
      // A grant option inherited through membership in the owner's role leaves the ACL exact; the access check still refuses.
      [`GRANT ${owner} TO ${ACCOUNT_ROLE} WITH INHERIT TRUE`, `REVOKE ${owner} FROM ${ACCOUNT_ROLE}`],
      [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO ${ACCOUNT_ROLE} WITH GRANT OPTION`,
        `REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM ${ACCOUNT_ROLE}`],
      [`GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO PUBLIC`, `REVOKE EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM PUBLIC`],
      [`ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} SET search_path = public`,
        `ALTER FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} SET search_path = pg_catalog, pg_temp`],
      [`REVOKE EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM ${ACCOUNT_ROLE}`,
        `GRANT EXECUTE ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} TO ${ACCOUNT_ROLE}`]]) {
      await query(su, change);
      assert.equal(await refused(ON), "E_MEETING_STATUS_UNAVAILABLE", change);
      await query(su, undo);
    }
    assert.equal(await refused(ON), "started", "restored, it starts again");
  });

  await t.test("B6.1: role drift after the migration refuses to start: memberships either way, in any mode, and attributes", async () => {
    await query(su, "CREATE ROLE qa_account_child NOLOGIN");
    await query(su, "CREATE ROLE qa_account_parent NOLOGIN");
    const member = `REVOKE ${ACCOUNT_ROLE} FROM qa_account_child`, parent = `REVOKE qa_account_parent FROM ${ACCOUNT_ROLE}`;
    const drift = [
      // Leo's independent finding: a child role given seat_account inherits EXECUTE; migrateRole refuses it, boot must too.
      [`GRANT ${ACCOUNT_ROLE} TO qa_account_child WITH INHERIT TRUE`, member],
      [`GRANT ${ACCOUNT_ROLE} TO qa_account_child WITH INHERIT FALSE, SET TRUE`, member],
      [`GRANT ${ACCOUNT_ROLE} TO qa_account_child WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`, member],
      // seat_account made a member of another role, in each mode (the account-member drift).
      [`GRANT qa_account_parent TO ${ACCOUNT_ROLE} WITH INHERIT TRUE`, parent],
      [`GRANT qa_account_parent TO ${ACCOUNT_ROLE} WITH INHERIT FALSE, SET TRUE`, parent],
      [`GRANT qa_account_parent TO ${ACCOUNT_ROLE} WITH INHERIT FALSE, SET FALSE`, parent],
      [`ALTER ROLE ${ACCOUNT_ROLE} INHERIT`, `ALTER ROLE ${ACCOUNT_ROLE} NOINHERIT`],
      [`ALTER ROLE ${ACCOUNT_ROLE} CREATEDB`, `ALTER ROLE ${ACCOUNT_ROLE} NOCREATEDB`],
      [`ALTER ROLE ${ACCOUNT_ROLE} CREATEROLE`, `ALTER ROLE ${ACCOUNT_ROLE} NOCREATEROLE`],
      [`ALTER ROLE ${ACCOUNT_ROLE} BYPASSRLS`, `ALTER ROLE ${ACCOUNT_ROLE} NOBYPASSRLS`],
      [`ALTER ROLE ${ACCOUNT_ROLE} REPLICATION`, `ALTER ROLE ${ACCOUNT_ROLE} NOREPLICATION`],
      [`ALTER ROLE ${ACCOUNT_ROLE} CONNECTION LIMIT 7`, `ALTER ROLE ${ACCOUNT_ROLE} CONNECTION LIMIT 6`]];
    for (const [change, undo] of drift) {
      await query(su, change);
      assert.equal(await refused(ON), "E_MEETING_STATUS_UNAVAILABLE", change);
      const off = await start(BASE);
      try { assert.equal(off.meetingStatus, false, "default off still starts as before: " + change); } finally { await off.close(); }
      await query(su, undo);
    }
    // A chain through the child (qa_account_parent -> qa_account_child -> seat_account): the direct link already refuses.
    await query(su, "GRANT qa_account_child TO qa_account_parent");
    await query(su, drift[0][0]);
    assert.equal(await refused(ON), "E_MEETING_STATUS_UNAVAILABLE", "indirect");
    await query(su, member);
    await query(su, "REVOKE qa_account_child FROM qa_account_parent");
    // The check is on the connection's own role: any other session user reads as not the session role.
    assert.deepEqual(await checkSessionRole({ pool: su, role: ACCOUNT_ROLE }), { safe: false, reason: "not_session_role" });
    // Reads only: nothing was changed by the refusals, and the exact role starts and serves again.
    const { rows } = await query(su, `SELECT count(*)::int AS n FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r
      ON r.oid IN (m.member, m.roleid) WHERE r.rolname = '${ACCOUNT_ROLE}'`);
    assert.equal(Number(rows[0].n), 0);
    const again = await start(ON);
    try {
      assert.equal(again.meetingStatus, true);
      assert.equal((await call(again.origin, `/api/task-requests/${mine}/meeting`, cookieOf("owner-a"))).status, 200);
    } finally { await again.close(); }
    assert.equal(await refused({ ...ON, AI_OFFICE_TASK_TRIAGE: "false" }), "E_MEETING_STATUS_UNAVAILABLE", "granted, but without Dot's decisions");
  });
});
