// Owner task-request intake on a real, private PostgreSQL (ROOM_PG_BIN). Test only:
// fake local Account rows, fixed test cookies, a loopback server on an ephemeral
// port, no provider, no sign-in, no secret, nothing printed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { checkTaskRequestFunctions, createPgTaskRequestService, listFunctionState, migrateTaskRequests, submitFunctionState }
  from "../src/office-account-task-request.mjs";
import { createPgTestSeatBoardReader } from "../src/office-account-test-seat-board.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { ACCOUNT, ROOM, cookieOf, hashOf, seatRoom, seedAccounts } from "./support/test-seat-board-harness.mjs";
import { call } from "./support/account-http.mjs";

const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const SUBMIT = "account_synthetic.submit_task_request(text, text, text, text, text, text, text, text, text)";
const LIST = "account_synthetic.list_task_requests(text, text, text, text, text)";
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
const sha = value => createHash("sha256").update(value).digest("hex");
// The harness seeds each session's CSRF digest from "csrf-<name>"; the browser value is that string's... a fixed test value.
const csrfOf = name => "csrf-" + name;
const key = n => ("k" + String(n)).padEnd(24, "x");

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

test("owner task requests on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const directory = await mkdtemp(join(tmpdir(), "task-request-"));
  const servers = [];
  t.after(async () => {
    try {
      for (const server of servers) await server.close();
      await Promise.allSettled(pools.map(pool => pool.end()));
    } finally { await cluster.remove(); await rm(directory, { recursive: true, force: true }); }
  });
  const database = async (name, schemas, max) => {
    const admin = cluster.admin();
    await query(admin, `CREATE DATABASE ${name}`);
    await admin.end();
    const pool = cluster.database(name, max);
    pools.push(pool);
    for (const file of schemas) {
      for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
    }
    return pool;
  };
  const BASE = ["office-room-storage-postgres.sql", "office-account-read-postgres.sql"];
  const BOUND = [...BASE, "office-account-test-seat-board-postgres.sql"];

  await t.test("the migration needs the binding table, then checks the exact table and both functions", async () => {
    const bare = await database("bare", BASE);
    await assert.rejects(migrateTaskRequests({ pool: bare }), { code: "E_PREREQUISITE" });
    const fresh = await database("fresh", BOUND);
    assert.deepEqual(await checkTaskRequestFunctions({ pool: fresh }), { state: "absent" });
    assert.deepEqual(await migrateTaskRequests({ pool: fresh }), { status: "created" });
    assert.deepEqual(await checkTaskRequestFunctions({ pool: fresh }), { state: "current" });
    assert.deepEqual(await migrateTaskRequests({ pool: fresh }), { status: "present" });
    const odd = await database("odd", BOUND);
    await query(odd, "CREATE TABLE account_synthetic.account_task_requests (environment text, request_id uuid PRIMARY KEY)");
    await assert.rejects(migrateTaskRequests({ pool: odd }), { code: "E_UNEXPECTED_SHAPE" });
    const wider = await database("wider", BOUND);
    await migrateTaskRequests({ pool: wider });
    await query(wider, "ALTER TABLE account_synthetic.account_task_requests ADD COLUMN seat text");
    await assert.rejects(migrateTaskRequests({ pool: wider }), { code: "E_UNEXPECTED_SHAPE" });
    const dummy = `CREATE FUNCTION account_synthetic.submit_task_request(p_environment text, p_account_office_id text, p_office_id text,
      p_room_id text, p_token_hash text, p_csrf_hash text, p_request_key text, p_title text, p_description text) RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$ BEGIN RETURN '{}'; END $f$`;
    for (const [name, change, fn] of [["invoker", `ALTER FUNCTION ${SUBMIT} SECURITY INVOKER`, submitFunctionState],
      ["public_submit", `GRANT EXECUTE ON FUNCTION ${SUBMIT} TO PUBLIC`, submitFunctionState],
      ["public_list", `GRANT EXECUTE ON FUNCTION ${LIST} TO PUBLIC`, listFunctionState],
      ["search_path", `ALTER FUNCTION ${LIST} SET search_path = public`, listFunctionState],
      ["owner", `ALTER FUNCTION ${SUBMIT} OWNER TO other_owner`, submitFunctionState],
      ["body", [`DROP FUNCTION ${SUBMIT}`, dummy, `REVOKE ALL ON FUNCTION ${SUBMIT} FROM PUBLIC`], submitFunctionState],
      ["overload", "CREATE FUNCTION account_synthetic.list_task_requests(text) RETURNS text LANGUAGE sql AS 'SELECT 1::text'", listFunctionState]]) {
      const db = await database("f_" + name, BOUND);
      if (name === "owner") await query(db, "CREATE ROLE other_owner NOLOGIN").catch(() => {});
      await migrateTaskRequests({ pool: db });
      for (const statement of [].concat(change)) await query(db, statement);
      const client = await db.connect();
      try { assert.equal(await fn(client), "unexpected", name); } finally { client.release(); }
      assert.deepEqual(await checkTaskRequestFunctions({ pool: db }), { state: "unexpected" }, name);
      await assert.rejects(migrateTaskRequests({ pool: db }), { code: "E_UNEXPECTED_SHAPE" }, name);
    }
  });

  // One real-seat room bound to office-acct-a, a second room bound to office-acct-b.
  const pool = await database("office_seat_test", BOUND, 24);
  const now = () => Date.now();
  await migrateTestSeatBoard({ pool });
  await seedAccounts(pool, now(), [
    { name: "owner-a", office: ACCOUNT.officeId, role: "owner" },
    { name: "member-a", office: ACCOUNT.officeId, role: "member" },
    { name: "viewer-a", office: ACCOUNT.officeId, role: "viewer" },
    { name: "owner-b", office: "office-acct-b", role: "owner" },
  ]);
  await seatRoom({ pool, directory, now });
  const ROOM_B = { environment: "test", officeId: "office-test-b", roomId: "room-test-b" };
  await seatRoom({ pool, directory, now, room: ROOM_B });
  await bindTestSeatRoom({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM });
  await bindTestSeatRoom({ pool, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B });
  // The harness stores sha256("csrf-<name>") as the session's CSRF digest, so "csrf-<name>" is that browser's CSRF value:
  // not 43 characters, so the server refuses it as a header; tests that pass the server use sessions made here instead.
  const session = async (name, account = name, extra = {}) => {
    await query(pool, `INSERT INTO account_synthetic.account_sessions (environment, token_hash, account_id, csrf_hash, expires_at,
      idle_expires_at, revoked_at) VALUES ('test', $1, $2, $3, $4, $4, NULL)`, [sha(cookieOf(name)), account, sha(cookieOf("csrf:" + name)),
      now() + 86_400_000]);
    if (extra.expired) await query(pool, "UPDATE account_synthetic.account_sessions SET expires_at = 2, idle_expires_at = 1 WHERE token_hash = $1", [sha(cookieOf(name))]);
    return { cookie: cookieOf(name), csrf: cookieOf("csrf:" + name) };
  };
  assert.deepEqual(await migrateTaskRequests({ pool }), { status: "created" });
  const recordsBefore = Number((await query(pool, "SELECT count(*)::int AS n FROM office_synthetic.room_records")).rows[0].n);

  const common = { environment: "test", now, enabled: true };
  const board = createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, ...ROOM, now, enabled: true });
  const service = createPgTaskRequestService({ pool, environment: "test", accountOfficeId: ACCOUNT.officeId, officeId: ROOM.officeId,
    roomId: ROOM.roomId, enabled: true });
  const start = async extra => {
    const server = createPortableAccountServer({ enabled: true, scope: ACCOUNT, testSeatBoard: board, maxActive: 64,
      reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
      refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
      logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }), ...extra });
    servers.push(server);
    return server.start();
  };
  const off = await start({});
  const origin = await start({ taskRequests: service });
  const owner = await session("owner-session", "owner-a");
  const post = (who, body, headers = {}, at = origin) => call(at, "/api/task-requests", { method: "POST",
    headers: { origin: at, ...FETCH, "content-type": "application/json", cookie: "__Host-office-account-test=" + who.cookie,
      "x-account-csrf": who.csrf, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const list = (who, headers = {}) => call(origin, "/api/task-requests", { headers: { ...FETCH,
    cookie: "__Host-office-account-test=" + who.cookie, ...headers } });
  const count = async () => Number((await query(pool, "SELECT count(*)::int AS n FROM account_synthetic.account_task_requests")).rows[0].n);
  const valid = n => ({ requestKey: key(n), title: "Review the Q1 plan " + n, description: "Please check the numbers.\nThanks" });

  await t.test("off by default: without the service both routes are 404", async () => {
    assert.equal((await post(owner, valid(0), {}, off)).status, 404);
    assert.equal((await call(off, "/api/task-requests", { headers: FETCH })).status, 404);
    assert.throws(() => createPortableAccountServer({ enabled: true, scope: ACCOUNT, taskRequests: service,
      reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} } }), TypeError,
    "never without the real-seat board");
  });

  await t.test("the owner's request lands as pending; a retry with the same key answers the same request", async () => {
    const first = await post(owner, valid(1));
    assert.equal(first.status, 201, first.text);
    assert.equal(first.body.status, "pending");
    assert.equal(first.body.replayed, false);
    assert.match(first.body.requestId, /^[0-9a-f-]{36}$/);
    const again = await post(owner, valid(1));
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { ...first.body, replayed: true });
    const changed = await post(owner, { ...valid(1), title: "Something else" });
    assert.deepEqual([changed.status, changed.body], [409, { error: "conflict" }]);
    assert.equal(await count(), 1);
    const listed = await list(owner);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.requests, [{ requestId: first.body.requestId, requestKey: key(1), title: valid(1).title,
      description: valid(1).description, status: "pending", createdAt: first.body.createdAt }]);
    assert.equal(listed.body.truncated, false);
    // Nothing started: no room record, grant or task was written.
    assert.equal(Number((await query(pool, "SELECT count(*)::int AS n FROM office_synthetic.room_records")).rows[0].n), recordsBefore);
  });

  await t.test("who and where: member, viewer, another office, revoked, expired, wrong CSRF, signed out: one 401", async () => {
    const before = await count();
    const member = await session("member-session", "member-a");
    const viewer = await session("viewer-session", "viewer-a");
    const other = await session("other-session", "owner-b");
    const expired = await session("expired-session", "owner-a", { expired: true });
    const revoked = await session("revoked-session", "owner-a");
    await query(pool, "UPDATE account_synthetic.account_sessions SET revoked_at = 1 WHERE token_hash = $1", [sha(revoked.cookie)]);
    for (const [label, who, n] of [["member", member, 10], ["viewer", viewer, 11], ["other office owner", other, 12],
      ["expired", expired, 13], ["revoked session", revoked, 14], ["wrong CSRF value", { ...owner, csrf: cookieOf("csrf:other") }, 15],
      ["unknown cookie", { cookie: cookieOf("nobody"), csrf: owner.csrf }, 16]]) {
      const res = await post(who, valid(n));
      assert.deepEqual([res.status, res.body], [401, { error: "unauthenticated" }], label);
      if (label !== "wrong CSRF value") assert.deepEqual((await list(who)).body, { available: false }, label);
    }
    // A revoked owner membership, and a revoked account, refuse the same live session.
    const later = await session("later-session", "owner-a");
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = 1 WHERE account_id = 'owner-a'");
    assert.equal((await post(later, valid(17))).status, 401, "revoked membership");
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = NULL WHERE account_id = 'owner-a'");
    await query(pool, "UPDATE account_synthetic.accounts SET revoked_at = 1 WHERE account_id = 'owner-a'");
    assert.equal((await post(later, valid(18))).status, 401, "revoked account");
    await query(pool, "UPDATE account_synthetic.accounts SET revoked_at = NULL WHERE account_id = 'owner-a'");
    // Cross-room: a service for another office's room, or this office with a room it is not bound to, refuses the owner.
    for (const place of [{ accountOfficeId: ACCOUNT.officeId, ...ROOM_B }, { accountOfficeId: "office-acct-b", ...ROOM },
      { accountOfficeId: "office-acct-b", ...ROOM_B }]) {
      const foreign = createPgTaskRequestService({ pool, environment: "test", accountOfficeId: place.accountOfficeId,
        officeId: place.officeId, roomId: place.roomId, enabled: true });
      assert.deepEqual(await foreign.submit({ tokenHash: sha(owner.cookie), csrfHash: sha(owner.csrf), ...valid(19) }),
        { status: "unauthenticated" }, JSON.stringify(place));
      assert.deepEqual(await foreign.list({ tokenHash: sha(owner.cookie) }), { available: false });
    }
    // The other office's owner writes to its own room only, and the two never see each other's requests.
    const theirs = createPgTaskRequestService({ pool, environment: "test", accountOfficeId: "office-acct-b", ...ROOM_B, enabled: true });
    assert.equal((await theirs.submit({ tokenHash: sha(other.cookie), csrfHash: sha(other.csrf), ...valid(20) })).status, "created");
    assert.equal((await theirs.list({ tokenHash: sha(other.cookie) })).requests.length, 1);
    assert.equal((await list(owner)).body.requests.length, 1);
    assert.equal(await count(), before + 1);
    // After logout the session writes nothing.
    const leaving = await session("leaving-session", "owner-a");
    const logout = await call(origin, "/auth/logout", { method: "POST", headers: { origin, ...FETCH,
      cookie: "__Host-office-account-test=" + leaving.cookie, "x-account-csrf": leaving.csrf } });
    assert.equal(logout.status, 204);
    assert.equal((await post(leaving, valid(21))).status, 401, "logged out");
  });

  await t.test("a session that expires while waiting on its row lock cannot write", async () => {
    const expiring = await session("lock-expiring-session", "owner-a");
    const before = await count();
    const tokenHash = sha(expiring.cookie);
    await query(pool, "UPDATE account_synthetic.account_sessions SET expires_at = floor(extract(epoch from clock_timestamp()) * 1000)::bigint + 900, idle_expires_at = floor(extract(epoch from clock_timestamp()) * 1000)::bigint + 900 WHERE token_hash = $1", [tokenHash]);
    const holder = await pool.connect();
    let pending;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT token_hash FROM account_synthetic.account_sessions WHERE token_hash = $1 FOR UPDATE", [tokenHash]);
      pending = service.submit({ tokenHash, csrfHash: sha(expiring.csrf), ...valid(999) });
      // Ensure submit is waiting in PostgreSQL before its deadline passes.
      let waiting = false;
      for (let i = 0; i < 40; i++) {
        const { rows } = await query(pool, "SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT account_synthetic.submit_task_request%'");
        if (Number(rows[0].n) > 0) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.equal(waiting, true, "the request reached the locked session");
      await holder.query("SELECT pg_sleep(1.05)");
      await holder.query("COMMIT");
      assert.deepEqual(await pending, { status: "unauthenticated" });
      assert.equal(await count(), before);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
      await pending?.catch(() => {});
    }
  });

  await t.test("the browser checks come first: Origin, Fetch Metadata, CSRF header, body shape", async () => {
    const before = await count();
    for (const [label, headers, status] of [["no Origin", { origin: undefined }, 403], ["foreign Origin", { origin: "http://127.0.0.1:1" }, 403],
      ["cross-site", { "sec-fetch-site": "cross-site" }, 403], ["navigation", { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, 403],
      ["no CSRF header", { "x-account-csrf": undefined }, 403], ["short CSRF header", { "x-account-csrf": "abc" }, 403],
      ["no cookie", { cookie: undefined }, 401]]) {
      const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined));
      const res = await call(origin, "/api/task-requests", { method: "POST", headers: Object.fromEntries(Object.entries({
        origin, ...FETCH, "content-type": "application/json", cookie: "__Host-office-account-test=" + owner.cookie,
        "x-account-csrf": owner.csrf, ...clean }).filter(([name]) => !(name in headers) || headers[name] !== undefined)),
      body: JSON.stringify(valid(30)) });
      assert.equal(res.status, status, label);
    }
    const bad = [["extra key", { ...valid(31), seat: "dot" }], ["missing key", { title: "t", description: "" }],
      ["short key", { ...valid(32), requestKey: "short" }], ["bad key character", { ...valid(33), requestKey: "k".repeat(20) + "!" }],
      ["empty title", { ...valid(34), title: "" }], ["long title", { ...valid(35), title: "x".repeat(121) }],
      ["title spaces", { ...valid(36), title: " padded" }], ["title newline", { ...valid(37), title: "a\nb" }],
      ["title control", { ...valid(38), title: "a\u0007b" }], ["title C1", { ...valid(39), title: "a\u0085b" }],
      ["long description", { ...valid(40), description: "y".repeat(2001) }], ["description tab", { ...valid(41), description: "a\tb" }],
      ["number title", { ...valid(42), title: 5 }], ["array", [valid(43)]], ["not JSON", "{title"], ["lone surrogate", { ...valid(44), title: "a\ud800" }]];
    for (const [label, body] of bad) assert.deepEqual((await post(owner, body)).body, { error: "invalid_request" }, label);
    assert.equal((await post(owner, valid(45), { "content-type": "text/plain" })).status, 400);
    assert.equal((await post(owner, { ...valid(46), description: "z".repeat(2000) + "\u00e9".repeat(0) }, {})).status, 201, "2000 code points pass");
    // Valid content (2000 code points), but written with JSON escapes so the body is over 8192 bytes.
    const big = JSON.stringify({ ...valid(47), description: "\u{1F600}".repeat(2000) }).replaceAll("\u{1F600}", "\\ud83d\\ude00");
    assert.ok(Buffer.byteLength(big) > 8192);
    assert.equal((await post(owner, big)).status, 400, "over 8192 bytes");
    // 120 code points, some outside the BMP, pass.
    assert.equal((await post(owner, { ...valid(48), title: "\u{1F600}".repeat(120) })).status, 201);
    assert.equal(await count(), before + 2);
    assert.equal((await call(origin, "/api/task-requests", { method: "PUT", headers: { origin, ...FETCH } })).status, 405);
  });

  await t.test("concurrent: one key sent 24 times makes one request; 24 keys make 24", async () => {
    const before = await count();
    const same = await Promise.all(Array.from({ length: 24 }, () => post(owner, valid(60))));
    assert.deepEqual(same.map(res => res.status).sort(), [200, ...Array(23).fill(200)].map((v, i) => i === 23 ? 201 : v),
      JSON.stringify(same.map(res => [res.status, res.body])));
    assert.equal(new Set(same.map(res => res.body.requestId)).size, 1);
    const many = await Promise.all(Array.from({ length: 24 }, (_, n) => post(owner, valid(100 + n))));
    assert.deepEqual([...new Set(many.map(res => res.status))], [201]);
    assert.equal(new Set(many.map(res => res.body.requestId)).size, 24);
    assert.equal(await count(), before + 25);
    const listed = (await list(owner)).body;
    assert.equal(listed.requests.length, 20);
    assert.equal(listed.truncated, true);
    const times = listed.requests.map(entry => entry.createdAt);
    assert.deepEqual(times, [...times].sort().reverse(), "newest first");
  });

  await t.test("at most 50 pending requests per room", async () => {
    const pending = async () => (await query(pool, `SELECT count(*)::int AS n FROM account_synthetic.account_task_requests
      WHERE office_id = $1 AND room_id = $2`, [ROOM.officeId, ROOM.roomId])).rows[0].n - 0;
    let n = 200;
    while (await pending() < 50) assert.equal((await post(owner, valid(n++))).status, 201);
    assert.deepEqual((await post(owner, valid(n))).body, { error: "limit" });
    // A replay of an existing request still answers, even at the limit.
    assert.equal((await post(owner, valid(1))).status, 200);
    assert.equal(await pending(), 50);
  });

  await t.test("the Account role may only EXECUTE the two functions, never touch the table", async () => {
    await query(pool, "CREATE ROLE account_probe NOLOGIN");
    await query(pool, "GRANT USAGE ON SCHEMA account_synthetic TO account_probe");
    const probe = asRole(pool, "account_probe");
    for (const sql of ["SELECT * FROM account_synthetic.account_task_requests",
      "INSERT INTO account_synthetic.account_task_requests (environment) VALUES ('test')",
      "UPDATE account_synthetic.account_task_requests SET status = 'pending'",
      "DELETE FROM account_synthetic.account_task_requests",
      `SELECT ${SUBMIT.replace(/\(.*\)/, "")}('test','a','b','c','d','e','f','g','h')`,
      `SELECT ${LIST.replace(/\(.*\)/, "")}('test','a','b','c','d')`]) {
      await assert.rejects(query(probe, sql), error => error.code === "42501", sql);
    }
    await query(pool, `GRANT EXECUTE ON FUNCTION ${SUBMIT}, ${LIST} TO account_probe`);
    const viaRole = createPgTaskRequestService({ pool: probe, environment: "test", accountOfficeId: ACCOUNT.officeId, officeId: ROOM.officeId,
      roomId: ROOM.roomId, enabled: true });
    assert.equal((await viaRole.list({ tokenHash: sha(owner.cookie) })).available, true);
    assert.equal((await viaRole.submit({ tokenHash: sha(owner.cookie), csrfHash: sha(owner.csrf), ...valid(1) })).status, "replayed");
    await assert.rejects(query(probe, "SELECT request_id FROM account_synthetic.account_task_requests"), error => error.code === "42501");
    // The function never takes a caller's time, status, account or id: there is no such argument.
    const { rows } = await query(pool, `SELECT pg_catalog.pg_get_function_identity_arguments(p.oid) AS args FROM pg_catalog.pg_proc p
      WHERE p.proname IN ('submit_task_request', 'list_task_requests') ORDER BY p.proname`);
    for (const { args } of rows) assert.doesNotMatch(args, /status|account_id|request_id|created|now|time|seat/);
  });
  void hashOf;
});
