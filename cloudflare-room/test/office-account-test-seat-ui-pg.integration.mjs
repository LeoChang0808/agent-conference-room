// The real-seat Test owner board inside the Account and Office pages, on a real,
// private, throwaway PostgreSQL through the localhost-only harness: the explicit
// migration and binding, fake local Account rows, and task data written by the
// real P1 operator and real-seat gate. No sign-in, provider, network or secret.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindTestSeatRoom, checkTestSeatBinding, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ACCOUNT, ROOM, cookieOf, prepareBoard, seatRoom, startBoardServer } from "./support/test-seat-board-harness.mjs";
import { call } from "./support/account-http.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const NAV = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
const get = (origin, path, name, headers = FETCH) =>
  call(origin, path, { headers: { ...headers, ...(name ? { cookie: "__Host-office-account-test=" + cookieOf(name) } : {}) } });

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
async function database(cluster, pools, name, schemas) {
  const admin = cluster.admin();
  await query(admin, `CREATE DATABASE ${name}`);
  await admin.end();
  const pool = cluster.database(name);
  pools.push(pool);
  for (const file of schemas) {
    for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
  }
  return pool;
}
const accountRows = pool => query(pool, `SELECT
  (SELECT count(*) FROM account_synthetic.accounts)::text || '/' || (SELECT count(*) FROM account_synthetic.account_memberships)::text || '/' ||
  (SELECT md5(string_agg(office_id || account_id || role || coalesce(revoked_at::text, '-'), ',' ORDER BY office_id, account_id))
    FROM account_synthetic.account_memberships) || '/' ||
  (SELECT md5(string_agg(token_hash || coalesce(revoked_at::text, '-'), ',' ORDER BY token_hash)) FROM account_synthetic.account_sessions) AS v`)
  .then(result => result.rows[0].v);

test("real-seat Test board in the Account and Office pages on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const directory = await mkdtemp(join(tmpdir(), "owner-board-ui-"));
  const servers = [];
  t.after(async () => {
    try {
      await Promise.allSettled(servers.map(server => server.close()));
      await Promise.allSettled(pools.map(pool => pool.end()));
    } finally { await cluster.remove(); await rm(directory, { recursive: true, force: true }); }
  });
  const clock = { value: NOW };
  const now = () => clock.value;
  const BOTH = ["office-room-storage-postgres.sql", "office-account-read-postgres.sql"];

  await t.test("the migration needs the Account tables and the room storage in its own database, and checks its shape", async () => {
    const rooms = await database(cluster, pools, "rooms_only", ["office-room-storage-postgres.sql"]);
    await assert.rejects(migrateTestSeatBoard({ pool: rooms }), { code: "E_PREREQUISITE" });
    const accounts = await database(cluster, pools, "accounts_only", ["office-account-read-postgres.sql"]);
    await assert.rejects(migrateTestSeatBoard({ pool: accounts }), { code: "E_PREREQUISITE" });
    const odd = await database(cluster, pools, "odd_shape", BOTH);
    await query(odd, `CREATE TABLE account_synthetic.account_test_seat_rooms (environment text, account_office_id text,
      office_id text, room_id text)`);
    await assert.rejects(migrateTestSeatBoard({ pool: odd }), { code: "E_UNEXPECTED_SHAPE" });
    for (const pool of [rooms, accounts]) {
      const { rows } = await query(pool, "SELECT (pg_catalog.to_regclass('account_synthetic.account_test_seat_rooms') IS NULL)::text AS absent");
      assert.equal(rows[0].absent, "true", "A refused migration leaves nothing behind");
    }
  });

  const pool = await database(cluster, pools, "office_seat_test", BOTH);
  const people = [{ name: "owner-a", office: ACCOUNT.officeId, role: "owner" }, { name: "member-a", office: ACCOUNT.officeId, role: "member" },
    { name: "viewer-a", office: ACCOUNT.officeId, role: "viewer" }, { name: "gone-a", office: ACCOUNT.officeId, role: "owner", revoked: NOW - 1 },
    { name: "owner-b", office: "office-acct-b", role: "owner" }];

  await t.test("binding refuses an unknown office, an uninitialized or synthetic room, and never rebinds", async () => {
    assert.deepEqual(await migrateTestSeatBoard({ pool }), { status: "created" });
    assert.deepEqual(await migrateTestSeatBoard({ pool }), { status: "present" });
    const { seedAccounts } = await import("./support/test-seat-board-harness.mjs");
    await seedAccounts(pool, NOW, people);
    const before = await accountRows(pool);
    const bind = extra => bindTestSeatRoom({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM, ...extra });
    await assert.rejects(bind({ accountOfficeId: "office-acct-none" }), { code: "E_NO_ACCOUNT_OFFICE" });
    await assert.rejects(bind(), { code: "E_NO_REAL_SEAT_ROOM" }, "The P1 operator has not initialized the room yet");
    for (const extra of [{ officeId: "office-syn-a", roomId: "room-syn-a" }, { environment: "production" }, { roomId: "room-syn-a" }]) {
      await assert.rejects(bind(extra), TypeError);
    }
    t.room = await seatRoom({ pool, directory, now });
    await seatRoom({ pool, directory, now, room: { environment: "test", officeId: "office-test-b", roomId: "room-test-b" } });
    assert.deepEqual(await bind(), { status: "bound" });
    assert.deepEqual(await bind(), { status: "present" });
    await assert.rejects(bind({ officeId: "office-test-b", roomId: "room-test-b" }), { code: "E_BOUND_ELSEWHERE" });
    const check = extra => checkTestSeatBinding({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM, ...extra });
    assert.deepEqual(await check(), { bound: true });
    assert.deepEqual(await check({ roomId: "room-test-b" }), { bound: false });
    assert.deepEqual(await check({ accountOfficeId: "office-acct-b" }), { bound: false });
    // No account, membership or session was created, changed or granted.
    assert.equal(await accountRows(pool), before);
    // A server for an unbound office does not start.
    await assert.rejects(startBoardServer({ pool, now, account: { officeId: "office-acct-b", roomId: "room-acct-b" } }), /not bound/);
  });

  await t.test("the owner reads the current real-seat board through the page's own route; everyone else reads unknown", async () => {
    const { gate, bearer } = t.room;
    const write = (taskId, type, expectedVersion, eventId, payload) =>
      ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
    await gate.write(bearer.dot, write("ta1", "task.created", 0, "c0", { title: "Room A task for Claude", assignee: "claude",
      acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [] }));
    const server = await startBoardServer({ pool, now });
    servers.push(server);
    const { origin } = server;
    const shell = await get(origin, "/", undefined, NAV);
    assert.equal(shell.status, 200);
    assert.match(shell.text, /<body data-board-source="test-seat">/);
    assert.doesNotMatch(shell.text, /Room A task|ta1/, "The page itself carries no data");
    const first = await get(origin, "/test-seat/board", "owner-a");
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.board.tasks.map(task => [task.taskId, task.state]), [["ta1", "assigned"]]);
    await gate.write(bearer.claude, write("ta1", "task.acknowledged", 1, "a1", {}));
    const second = await get(origin, "/test-seat/board", "owner-a");
    assert.deepEqual(second.body.board.tasks.map(task => task.state), ["acknowledged"], "Current, not cached");
    const text = JSON.stringify(second.body);
    for (const secret of [...Object.values(bearer), "grant-seat", "owner", "synthetic", "seat-credential", "digest"]) {
      assert.ok(!text.includes(secret), secret);
    }
    for (const name of ["member-a", "viewer-a", "gone-a", "owner-b", "nobody", undefined]) {
      const denied = await get(origin, "/test-seat/board", name);
      assert.deepEqual([denied.status, denied.body], [401, { available: false }], String(name));
    }
    for (const token of Object.values(bearer)) {
      const denied = await call(origin, "/test-seat/board", { headers: { ...FETCH, cookie: "__Host-office-account-test=" + token } });
      assert.equal(denied.status, 401);
    }
    // No synthetic snapshot or sign-in lives beside it.
    assert.equal((await get(origin, "/snapshot", "owner-a")).status, 401);
    for (const path of ["/auth/google/test-login", "/auth/email/test-login"]) assert.equal((await get(origin, path, undefined, NAV)).status, 404);
    const account = await get(origin, "/account", undefined, { ...NAV, "sec-fetch-site": "same-origin" });
    assert.match(account.text, /data-test-seat="true"/);
    // The existing workspace route still works for the owner and stays within its own synthetic workspace.
    const workspace = await call(origin, "/api/workspace", { headers: { origin, cookie: "__Host-office-account-test=" + cookieOf("owner-a") } });
    assert.deepEqual([workspace.status, workspace.body.officeId, workspace.body.synthetic], [200, ACCOUNT.officeId, true]);
  });

  await t.test("the harness runs the explicit steps in order on a fresh database", async () => {
    const fresh = await database(cluster, pools, "harness_fresh", BOTH);
    const freshDirectory = await mkdtemp(join(directory, "fresh-"));
    const prepared = await prepareBoard({ pool: fresh, now, directory: freshDirectory, people: people.slice(0, 2) });
    servers.push(prepared.server);
    assert.deepEqual([prepared.migration, prepared.binding], [{ status: "created" }, { status: "bound" }]);
    assert.deepEqual((await get(prepared.server.origin, "/test-seat/board", "owner-a")).body.board.tasks, []);
    assert.equal((await get(prepared.server.origin, "/test-seat/board", "member-a")).status, 401);
    assert.match(new URL(prepared.server.origin).hostname, /^127\.0\.0\.1$/);
  });
});
