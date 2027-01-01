// The owner-only local bootstrap on a real, private, throwaway PostgreSQL: the
// explicit migration (claims table and the SECURITY DEFINER consume function),
// one owner, a one-time claim code consumed exactly once even under concurrency,
// strict expiry by the database clock, revocation and logout, the claim as a
// least-privilege role that may only EXECUTE the function, and the end-to-end
// claim over loopback into the real-seat owner board. Fake local data only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { bootstrapOwner, checkConsumeFunction, consumeFunctionState, consumeOwnerClaim, issueOwnerClaim, migrateOwnerBootstrap,
  revokeOwnerSessions }
  from "../src/office-account-owner-bootstrap.mjs";
import { runOwnerCommand } from "../src/office-account-owner-cli.mjs";
import { createPgTestSeatBoardReader } from "../src/office-account-test-seat-board.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { seatRoom } from "./support/test-seat-board-harness.mjs";
import { call } from "./support/account-http.mjs";

const HOUR = 3_600_000;
const OFFICE = "office-acct-a", ROOM = "room-acct-a";
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const FN = "account_synthetic.consume_owner_claim(text, text, text, text, text)";
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
const sha = value => createHash("sha256").update(value).digest("hex");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}
/** A pool whose every connection acts as `role` (SET ROLE): privilege checks are that role's. */
function asRole(pool, role) {
  return {
    async connect() {
      const client = await pool.connect();
      await client.query(`SET ROLE ${role}`);
      return {
        query: (...args) => client.query(...args), on: (...args) => client.on?.(...args), off: (...args) => client.off?.(...args),
        release(broken) {
          client.query("RESET ROLE").then(() => client.release(broken), () => client.release(true));
        },
      };
    },
  };
}
const denied = async (pool, sql, values) => {
  await assert.rejects(query(pool, sql, values), error => error.code === "42501", sql);
};

test("owner-only local bootstrap on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const directory = await mkdtemp(join(tmpdir(), "owner-bootstrap-"));
  let server;
  t.after(async () => {
    try {
      await server?.close();
      await Promise.allSettled(pools.map(pool => pool.end()));
    } finally { await cluster.remove(); await rm(directory, { recursive: true, force: true }); }
  });
  const database = async (name, schemas) => {
    const admin = cluster.admin();
    await query(admin, `CREATE DATABASE ${name}`);
    await admin.end();
    const pool = cluster.database(name);
    pools.push(pool);
    for (const file of schemas) {
      for (const sql of statements(await readFile(new URL("../schema/" + file, import.meta.url), "utf8"))) await query(pool, sql);
    }
    return pool;
  };
  // Sessions and claims are timed by the database clock; the app clock follows real time here.
  const clock = { value: Date.now() };
  const now = () => clock.value;
  const BOTH = ["office-room-storage-postgres.sql", "office-account-read-postgres.sql"];
  const env = { environment: "test", accountOfficeId: OFFICE };

  await t.test("the migration needs the Account tables and checks the exact table and function", async () => {
    const bare = await database("bare", ["office-room-storage-postgres.sql"]);
    assert.deepEqual(await checkConsumeFunction({ pool: bare }), { state: "absent" }, "No claims table");
    await assert.rejects(migrateOwnerBootstrap({ pool: bare }), { code: "E_PREREQUISITE" });
    const odd = await database("odd", BOTH);
    await query(odd, `CREATE TABLE account_synthetic.account_session_claims (environment text, claim_hash text PRIMARY KEY)`);
    await assert.rejects(migrateOwnerBootstrap({ pool: odd }), { code: "E_UNEXPECTED_SHAPE" });
    // A table made before the function gets the function.
    const older = await database("older", [...BOTH, "office-account-owner-bootstrap-postgres.sql"]);
    assert.deepEqual(await checkConsumeFunction({ pool: older }), { state: "absent" }, "Table, no function");
    assert.deepEqual(await migrateOwnerBootstrap({ pool: older }), { status: "upgraded" });
    assert.deepEqual(await checkConsumeFunction({ pool: older }), { state: "current" });
    assert.deepEqual(await migrateOwnerBootstrap({ pool: older }), { status: "present" });
    // A changed function, or EXECUTE for PUBLIC, is refused rather than repaired, and the
    // check-only helper reports it as unexpected without changing anything.
    const dummy = `CREATE FUNCTION account_synthetic.consume_owner_claim(p_environment text, p_office_id text, p_claim_hash text,
      p_token_hash text, p_csrf_hash text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
      AS $f$ BEGIN RETURN 1; END $f$`;
    for (const [name, change] of [["invoker", `ALTER FUNCTION ${FN} SECURITY INVOKER`],
      ["public_execute", `GRANT EXECUTE ON FUNCTION ${FN} TO PUBLIC`],
      ["search_path", `ALTER FUNCTION ${FN} SET search_path = public`],
      ["search_path_extra", `ALTER FUNCTION ${FN} SET search_path = pg_catalog, pg_temp, public`],
      ["owner", `ALTER FUNCTION ${FN} OWNER TO other_owner`],
      ["stable", `ALTER FUNCTION ${FN} STABLE`],
      ["body", [`DROP FUNCTION ${FN}`, dummy, `REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC`]],
      ["overload", `CREATE FUNCTION account_synthetic.consume_owner_claim(text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint'`]]) {
      const db = await database(name, BOTH);
      if (name === "owner") await query(db, "CREATE ROLE other_owner NOLOGIN").catch(() => {});
      assert.deepEqual(await migrateOwnerBootstrap({ pool: db }), { status: "created" });
      assert.deepEqual(await checkConsumeFunction({ pool: db }), { state: "current" }, name);
      for (const statement of [].concat(change)) await query(db, statement);
      const catalog = async () => (await query(db, `SELECT pg_catalog.string_agg(p.oid::text || p.prosrc || coalesce(pg_catalog.array_to_string(p.proacl, ','), ''), '|')
        AS v FROM pg_catalog.pg_proc p WHERE p.proname = 'consume_owner_claim'`)).rows[0].v;
      const before = await catalog();
      assert.deepEqual(await checkConsumeFunction({ pool: db }), { state: "unexpected" }, name);
      const client = await db.connect();
      try { assert.equal(await consumeFunctionState(client), "unexpected", name); } finally { client.release(); }
      assert.equal(await catalog(), before, "The check changed nothing");
      await assert.rejects(migrateOwnerBootstrap({ pool: db }), { code: "E_UNEXPECTED_SHAPE" }, name);
    }
  });

  const pool = await database("office_seat_test", BOTH);
  const out = [], err = [], everything = [];
  // Every channel the process could print on is captured during a command: its
  // own stdout and stderr, the process streams and the console.
  const cli = async (...args) => {
    const saved = { out: process.stdout.write, err: process.stderr.write,
      console: Object.fromEntries(["log", "info", "warn", "error", "debug", "trace"].map(name => [name, console[name]])) };
    process.stdout.write = (chunk, ...rest) => { everything.push(String(chunk)); return saved.out.call(process.stdout, chunk, ...rest); };
    process.stderr.write = (chunk, ...rest) => { everything.push(String(chunk)); return saved.err.call(process.stderr, chunk, ...rest); };
    for (const name of Object.keys(saved.console)) console[name] = (...parts) => { everything.push(parts.join(" ")); };
    try {
      return await runOwnerCommand(args, { pool, now, stdout: { write: text => { out.push(text); everything.push(text); } },
        stderr: { write: text => { err.push(text); everything.push(text); } } });
    } finally {
      process.stdout.write = saved.out;
      process.stderr.write = saved.err;
      Object.assign(console, saved.console);
    }
  };
  const outDir = await mkdtemp(join(directory, "claims-"));
  // The least-privilege account role: EXECUTE on the function and SELECT for the board read only.
  const account = asRole(pool, "seat_account");
  const shiftClaim = (code, ms) => query(pool, `UPDATE account_synthetic.account_session_claims
    SET created_at = created_at - $2, expires_at = expires_at - $2 WHERE claim_hash = $1`, [sha(code), ms]);

  await t.test("bootstrap makes exactly one office and one owner, once, with no identity or session", async () => {
    assert.equal(await cli("migrate"), 0);
    assert.equal(await cli("migrate"), 0);
    assert.deepEqual(out.splice(0), ["owner claim table created\n", "owner claim table present\n"]);
    await assert.rejects(issueOwnerClaim({ pool, ...env, hours: 2 }), { code: "E_NO_OWNER" });
    assert.equal(await cli("bootstrap", "--account-office", OFFICE, "--account-room", ROOM, "--title", "Leo's Test office"), 0);
    assert.equal(await cli("bootstrap", "--account-office", "office-acct-b", "--account-room", "room-acct-b", "--title", "Other"), 1);
    assert.deepEqual(err.splice(0), ["refused E_ALREADY_BOOTSTRAPPED\n"]);
    const counts = (await query(pool, `SELECT
      (SELECT count(*) FROM account_synthetic.account_offices)::text || '/' || (SELECT count(*) FROM account_synthetic.accounts)::text || '/' ||
      (SELECT count(*) FROM account_synthetic.account_memberships WHERE role = 'owner')::text || '/' ||
      (SELECT count(*) FROM account_synthetic.account_sessions)::text || '/' ||
      (SELECT count(*) FROM account_synthetic.account_memberships)::text AS v`)).rows[0].v;
    assert.equal(counts, "1/1/1/0/1");
    const fresh = await database("fresh", BOTH);
    const results = await Promise.allSettled(["a", "b", "c"].map(name =>
      bootstrapOwner({ pool: fresh, environment: "test", accountOfficeId: "office-acct-" + name, accountRoomId: "room-acct-" + name, title: name })));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.ok(results.filter(result => result.status === "rejected").every(result => result.reason.code === "E_ALREADY_BOOTSTRAPPED"));
    // The test stand-in for the role migration's grants (package F): nothing on the claim or session tables.
    await query(pool, "CREATE ROLE seat_account NOLOGIN");
    await query(pool, "CREATE ROLE seat_other NOLOGIN");
    for (const sql of ["GRANT USAGE ON SCHEMA account_synthetic, office_synthetic TO seat_account, seat_other",
      "GRANT SELECT ON account_synthetic.accounts, account_synthetic.account_memberships, account_synthetic.account_sessions, " +
        "office_synthetic.room_records TO seat_account",
      `GRANT EXECUTE ON FUNCTION ${FN} TO seat_account`]) await query(pool, sql);
  });

  await t.test("as the account role: only the function can claim; direct writes, claim reads and owner row locks are denied", async () => {
    const issued = await issueOwnerClaim({ pool, ...env, hours: 1 });
    const other = asRole(pool, "seat_other");
    await assert.rejects(consumeOwnerClaim({ pool: other, ...env, code: issued.code }), error => error.code === "42501",
      "A role without the EXECUTE grant cannot claim (PUBLIC has none)");
    for (const sql of [
      "SELECT * FROM account_synthetic.account_session_claims",
      "UPDATE account_synthetic.account_session_claims SET consumed_at = 1",
      "INSERT INTO account_synthetic.account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at) " +
        `VALUES ('test', '${"a".repeat(64)}', 'owner-local', '${"b".repeat(64)}', 1, 1)`,
      "SELECT 1 FROM account_synthetic.accounts FOR SHARE",
      "SELECT 1 FROM account_synthetic.account_memberships FOR SHARE",
      "DELETE FROM account_synthetic.account_sessions",
    ]) await denied(account, sql);
    const claimed = await consumeOwnerClaim({ pool: account, ...env, code: issued.code });
    assert.equal(claimed.status, "claimed");
    assert.deepEqual(await consumeOwnerClaim({ pool: account, ...env, code: issued.code }), { status: "unknown" });
    await revokeOwnerSessions({ pool, ...env, now });
    // A revoked owner account cannot claim a code issued before the revocation.
    const before = await issueOwnerClaim({ pool, ...env, hours: 1 });
    await query(pool, "UPDATE account_synthetic.accounts SET revoked_at = 1 WHERE account_id = 'owner-local'");
    assert.deepEqual(await consumeOwnerClaim({ pool: account, ...env, code: before.code }), { status: "unknown" });
    await query(pool, "UPDATE account_synthetic.accounts SET revoked_at = NULL WHERE account_id = 'owner-local'");
    assert.equal((await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions WHERE revoked_at IS NULL")).rows[0].n, "0");
  });

  await t.test("a claim code is written only to its file, works once, only for this office and within five minutes", async () => {
    const claimsBefore = (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_session_claims")).rows[0].n;
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE, "--out", "relative/file"), 1);
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE, "--out", join(tmpdir(), "shared.code")), 1, "/tmp is open to others");
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE), 2);
    err.splice(0);
    out.splice(0);
    const file = join(outDir, "owner.code");
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE, "--out", file), 0);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const code = (await readFile(file, "utf8")).trim();
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE, "--out", file), 1, "An existing file is never overwritten");
    assert.equal((await readFile(file, "utf8")).trim(), code);
    assert.ok(everything.length > 0 && everything.every(text => !text.includes(code)), "The code never reached stdout, stderr or the console");
    assert.ok(out.some(line => line.includes(file) && line.includes("0600")));
    assert.equal((await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_session_claims")).rows[0].n,
      String(Number(claimsBefore) + 1), "Refused attempts issued nothing");
    out.splice(0);
    err.splice(0);
    const stored = JSON.stringify((await query(pool, "SELECT * FROM account_synthetic.account_session_claims")).rows);
    assert.ok(!stored.includes(code) && stored.includes(sha(code)));
    assert.deepEqual(await consumeOwnerClaim({ pool: account, environment: "test", accountOfficeId: "office-acct-b", code }), { status: "unknown" });
    // Five concurrent uses of the same code, as the account role: exactly one session.
    const sessionsBefore = (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions")).rows[0].n;
    const tries = await Promise.all(Array.from({ length: 5 }, () => consumeOwnerClaim({ pool: account, ...env, code })));
    const winners = tries.filter(result => result.status === "claimed");
    assert.equal(winners.length, 1);
    assert.equal(winners[0].maxAgeSeconds, 7200);
    assert.deepEqual(await consumeOwnerClaim({ pool: account, ...env, code }), { status: "unknown" });
    assert.equal((await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions")).rows[0].n, String(Number(sessionsBefore) + 1));
    const { rows: [session] } = await query(pool, `SELECT s.csrf_hash, (s.expires_at - c.consumed_at)::text AS length,
      (s.idle_expires_at = s.expires_at)::text AS same FROM account_synthetic.account_sessions s, account_synthetic.account_session_claims c
      WHERE s.token_hash = $1 AND c.claim_hash = $2`, [sha(winners[0].token), sha(code)]);
    assert.deepEqual(session, { csrf_hash: sha(winners[0].csrf), length: String(2 * HOUR), same: "true" });
    t.session = winners[0];
    // Expired by the database clock: a code shifted 5 minutes into the past is refused.
    const late = await issueOwnerClaim({ pool, ...env, hours: 1 });
    await shiftClaim(late.code, 300_000);
    assert.deepEqual(await consumeOwnerClaim({ pool: account, ...env, code: late.code }), { status: "unknown" });
    const older = await issueOwnerClaim({ pool, ...env, hours: 1 });
    const newer = await issueOwnerClaim({ pool, ...env, hours: 1 });
    assert.deepEqual(await consumeOwnerClaim({ pool: account, ...env, code: older.code }), { status: "unknown" }, "A newer code retires an older one");
    t.pending = newer.code;
  });

  await t.test("end to end as the account role: the claimed cookie reads the real-seat board; logout and revoke end it", async () => {
    assert.deepEqual(await migrateTestSeatBoard({ pool }), { status: "created" });
    await query(pool, "GRANT SELECT ON account_synthetic.account_test_seat_rooms TO seat_account");
    const room = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
    const { gate, bearer } = await seatRoom({ pool, directory, now, room });
    await gate.write(bearer.dot, { schema: "ai-office.write.v1", synthetic: true, taskId: "ta1", attempt: 1, eventId: "c0", expectedVersion: 0,
      type: "task.created", payload: { title: "Real seat task", assignee: "claude", acceptance: [{ id: "ok", check: "C", evidence: "I" }], dependsOn: [] } });
    assert.deepEqual(await bindTestSeatRoom({ pool, accountOfficeId: OFFICE, ...room }), { status: "bound" });
    const common = { environment: "test", now, enabled: true };
    // The claim and the board read run as the account role. Refresh and logout keep the owner pool here:
    // their privileges belong to the role migration (package F).
    server = createPortableAccountServer({ enabled: true, uiPreview: true, scope: { officeId: OFFICE, roomId: ROOM },
      testSeatBoard: createPgTestSeatBoardReader({ pool: account, environment: "test", accountOfficeId: OFFICE, ...room, now, enabled: true }),
      ownerClaim: { scope: env, consume: code => consumeOwnerClaim({ pool: account, ...env, code }) },
      reader: createAccountReadRepository({ ...common, source: createPgAccountReadSource({ pool }) }),
      refresher: createAccountSessionRefresh({ ...common, store: createPgAccountRefreshStore({ pool }) }),
      logouter: createAccountLogout({ ...common, store: createPgAccountLogoutStore({ pool }) }) });
    const origin = await server.start();
    const claim = code => {
      const body = JSON.stringify({ code });
      return call(origin, "/auth/local-claim", { method: "POST", body, headers: { origin, ...FETCH, "x-account-claim": "1",
        "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    };
    const claimed = await claim(t.pending);
    assert.equal(claimed.status, 204);
    const token = /^__Host-office-account-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[0])[1];
    const csrf = /^__Host-office-csrf-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[1])[1];
    assert.match(claimed.cookies[0], /Max-Age=3600; Secure; HttpOnly/);
    assert.equal((await claim(t.pending)).status, 401, "The same code never works twice");
    const read = value => call(origin, "/test-seat/board", { headers: { ...FETCH, cookie: "__Host-office-account-test=" + value } });
    const board = await read(token);
    assert.deepEqual([board.status, board.body.board.tasks.map(task => task.taskId)], [200, ["ta1"]]);
    assert.equal((await read(t.session.token)).status, 200, "The earlier claim is a live session too");
    const logout = await call(origin, "/auth/logout", { method: "POST", headers: { origin, ...FETCH,
      cookie: `__Host-office-account-test=${token}; __Host-office-csrf-test=${csrf}`, "x-account-csrf": csrf } });
    assert.equal(logout.status, 204);
    assert.equal((await read(token)).status, 401);
    const spare = await issueOwnerClaim({ pool, ...env, hours: 8 });
    assert.equal(await cli("session", "revoke", "--account-office", OFFICE), 0);
    assert.deepEqual(out.splice(0), ["revoked 1 owner sessions and 1 unused claim codes\n"]);
    assert.equal((await read(t.session.token)).status, 401);
    assert.equal((await claim(spare.code)).status, 401);
    // Strict expiry: the session stops exactly at its database-timed end.
    const last = await issueOwnerClaim({ pool, ...env, hours: 1 });
    const lastToken = /=([A-Za-z0-9_-]{43});/.exec((await claim(last.code)).cookies[0])[1];
    const end = Number((await query(pool, "SELECT expires_at::text AS e FROM account_synthetic.account_sessions WHERE token_hash = $1",
      [sha(lastToken)])).rows[0].e);
    clock.value = end - 1;
    assert.equal((await read(lastToken)).status, 200);
    clock.value = end;
    assert.equal((await read(lastToken)).status, 401);
    clock.value = Date.now();
    assert.deepEqual(await revokeOwnerSessions({ pool, ...env, now }), { sessions: 1, claims: 0 });
  });

  await t.test("races as the account role: revoke never returns with a claimed session live; expiry and owner revocation while waiting", async () => {
    const holder = async sql => {
      const client = await pool.connect();
      await client.query("BEGIN");
      await client.query(sql);
      return { release: async () => { await client.query("COMMIT"); client.release(); } };
    };
    const waiting = async count => {
      for (let i = 0; i < 400; i++) {
        const { rows } = await query(pool, `SELECT count(*)::text AS n FROM pg_catalog.pg_stat_activity
          WHERE datname = pg_catalog.current_database() AND wait_event_type = 'Lock'`);
        if (Number(rows[0].n) >= count) return;
        await sleep(25);
      }
      throw new Error("The expected lock waits did not appear");
    };
    const live = async () => (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions WHERE revoked_at IS NULL")).rows[0].n;
    const allSessions = async () => (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions")).rows[0].n;
    assert.equal(await live(), "0");

    // 1. The claim row is held, so consume waits inside the function holding the owner lock; revoke waits for it.
    const first = await issueOwnerClaim({ pool, ...env, hours: 1 });
    const row = await holder(`SELECT 1 FROM account_synthetic.account_session_claims WHERE claim_hash = '${sha(first.code)}' FOR UPDATE`);
    const order = [];
    const consuming = consumeOwnerClaim({ pool: account, ...env, code: first.code }).then(result => { order.push("consume"); return result; });
    await waiting(1);
    const revoking = revokeOwnerSessions({ pool, ...env, now }).then(result => { order.push("revoke"); return result; });
    await waiting(2);
    await row.release();
    const [claimed, revoked] = await Promise.all([consuming, revoking]);
    assert.equal(claimed.status, "claimed");
    assert.deepEqual(order, ["consume", "revoke"]);
    assert.equal(revoked.sessions, 1, "The revoke saw and revoked the session claimed while it waited");
    assert.equal(await live(), "0", "No session survives the revoke");

    // 2. The code expires while consume waits for the lock: the function reads the database clock after the lock.
    const second = await issueOwnerClaim({ pool, ...env, hours: 1 });
    await shiftClaim(second.code, 300_000 - 1500);
    const { rows: [{ e: expiresAt }] } = await query(pool, "SELECT expires_at::text AS e FROM account_synthetic.account_session_claims WHERE claim_hash = $1",
      [sha(second.code)]);
    const lock = await holder("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-bootstrap'))");
    const before = await allSessions();
    const late = consumeOwnerClaim({ pool: account, ...env, code: second.code });
    await waiting(1);
    while (Date.now() <= Number(expiresAt) + 200) await sleep(50);
    await lock.release();
    assert.deepEqual(await late, { status: "unknown" });
    assert.equal(await allSessions(), before);

    // 3. The owner's membership is revoked while consume waits: no session.
    const third = await issueOwnerClaim({ pool, ...env, hours: 1 });
    const lock3 = await holder("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-bootstrap'))");
    const pending = consumeOwnerClaim({ pool: account, ...env, code: third.code });
    await waiting(1);
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = $1 WHERE office_id = $2", [Date.now(), OFFICE]);
    await lock3.release();
    assert.deepEqual(await pending, { status: "unknown" });
    assert.equal(await allSessions(), before);
    await assert.rejects(issueOwnerClaim({ pool, ...env, hours: 1 }), { code: "E_NO_OWNER" });
  });
});
