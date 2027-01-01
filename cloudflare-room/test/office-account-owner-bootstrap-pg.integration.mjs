// The owner-only local bootstrap on a real, private, throwaway PostgreSQL: the
// explicit migration, one owner, a one-time claim code consumed exactly once even
// under concurrency, strict expiry, revocation and logout, and the end-to-end
// claim over loopback into the real-seat owner board. Fake local data only.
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
import { stat } from "node:fs/promises";
import { bootstrapOwner, consumeOwnerClaim, issueOwnerClaim, migrateOwnerBootstrap, revokeOwnerSessions }
  from "../src/office-account-owner-bootstrap.mjs";
import { runOwnerCommand } from "../src/office-account-owner-cli.mjs";
import { createPgTestSeatBoardReader } from "../src/office-account-test-seat-board.mjs";
import { bindTestSeatRoom, migrateTestSeatBoard } from "../src/office-account-test-seat-setup.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { seatRoom } from "./support/test-seat-board-harness.mjs";
import { call } from "./support/account-http.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), HOUR = 3_600_000;
const OFFICE = "office-acct-a", ROOM = "room-acct-a";
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const statements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
const sha = value => createHash("sha256").update(value).digest("hex");

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); } finally { client.release(); }
}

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
  const clock = { value: NOW };
  const now = () => clock.value;
  const BOTH = ["office-room-storage-postgres.sql", "office-account-read-postgres.sql"];
  const env = { environment: "test", accountOfficeId: OFFICE };

  await t.test("the claims table migration needs the Account tables and checks its exact shape", async () => {
    const bare = await database("bare", ["office-room-storage-postgres.sql"]);
    await assert.rejects(migrateOwnerBootstrap({ pool: bare }), { code: "E_PREREQUISITE" });
    const odd = await database("odd", BOTH);
    await query(odd, `CREATE TABLE account_synthetic.account_session_claims (environment text, claim_hash text PRIMARY KEY)`);
    await assert.rejects(migrateOwnerBootstrap({ pool: odd }), { code: "E_UNEXPECTED_SHAPE" });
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

  await t.test("bootstrap makes exactly one office and one owner, once, with no identity or session", async () => {
    assert.equal(await cli("migrate"), 0);
    assert.equal(await cli("migrate"), 0);
    assert.deepEqual(out.splice(0), ["owner claim table created\n", "owner claim table present\n"]);
    // No owner yet: no claim.
    await assert.rejects(issueOwnerClaim({ pool, ...env, hours: 2, now }), { code: "E_NO_OWNER" });
    assert.equal(await cli("bootstrap", "--account-office", OFFICE, "--account-room", ROOM, "--title", "Leo's Test office"), 0);
    assert.equal(await cli("bootstrap", "--account-office", "office-acct-b", "--account-room", "room-acct-b", "--title", "Other"), 1);
    assert.deepEqual(err.splice(0), ["refused E_ALREADY_BOOTSTRAPPED\n"]);
    const counts = (await query(pool, `SELECT
      (SELECT count(*) FROM account_synthetic.account_offices)::text || '/' || (SELECT count(*) FROM account_synthetic.accounts)::text || '/' ||
      (SELECT count(*) FROM account_synthetic.account_memberships WHERE role = 'owner')::text || '/' ||
      (SELECT count(*) FROM account_synthetic.account_sessions)::text || '/' ||
      (SELECT count(*) FROM account_synthetic.account_memberships)::text AS v`)).rows[0].v;
    assert.equal(counts, "1/1/1/0/1");
    // Concurrent bootstraps on a fresh database: one wins.
    const fresh = await database("fresh", BOTH);
    const results = await Promise.allSettled(["a", "b", "c"].map(name =>
      bootstrapOwner({ pool: fresh, environment: "test", accountOfficeId: "office-acct-" + name, accountRoomId: "room-acct-" + name, title: name })));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.ok(results.filter(result => result.status === "rejected").every(result => result.reason.code === "E_ALREADY_BOOTSTRAPPED"));
  });

  await t.test("a claim code works once, only for this office, only within five minutes, and stores digests only", async () => {
    // An unsafe --out is refused before any code exists.
    const claimsBefore = (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_session_claims")).rows[0].n;
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE, "--out", "relative/file"), 1);
    assert.equal(await cli("claim", "issue", "2", "--account-office", OFFICE, "--out", join(directory, "a.code")), 0, "The test directory is owner-only");
    await rm(join(directory, "a.code"));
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
    // The refused attempts issued nothing beyond the one successful code (and the one later retired by it).
    assert.equal((await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_session_claims")).rows[0].n,
      String(Number(claimsBefore) + 2));
    out.splice(0);
    err.splice(0);
    const stored = JSON.stringify((await query(pool, "SELECT * FROM account_synthetic.account_session_claims")).rows);
    assert.ok(!stored.includes(code) && stored.includes(sha(code)));
    assert.deepEqual(await consumeOwnerClaim({ pool, environment: "test", accountOfficeId: "office-acct-b", code, now }), { status: "unknown" });
    // Five concurrent uses of the same code: exactly one session.
    const tries = await Promise.all(Array.from({ length: 5 }, () => consumeOwnerClaim({ pool, ...env, code, now })));
    const winners = tries.filter(result => result.status === "claimed");
    assert.equal(winners.length, 1);
    assert.equal(winners[0].maxAgeSeconds, 7200);
    assert.deepEqual(await consumeOwnerClaim({ pool, ...env, code, now }), { status: "unknown" });
    const { rows } = await query(pool, "SELECT token_hash, csrf_hash, expires_at::text, idle_expires_at::text FROM account_synthetic.account_sessions");
    assert.deepEqual(rows, [{ token_hash: sha(winners[0].token), csrf_hash: sha(winners[0].csrf),
      expires_at: String(NOW + 2 * HOUR), idle_expires_at: String(NOW + 2 * HOUR) }]);
    t.session = winners[0];
    // Expired: 5 minutes exactly is too late. A newer code retires an older one.
    const late = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    clock.value = NOW + 300_000;
    assert.deepEqual(await consumeOwnerClaim({ pool, ...env, code: late.code, now }), { status: "unknown" });
    clock.value = NOW;
    const older = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    const newer = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    assert.deepEqual(await consumeOwnerClaim({ pool, ...env, code: older.code, now }), { status: "unknown" });
    t.pending = newer.code;
  });

  await t.test("end to end: the claimed cookie reads the real-seat board; logout and revoke end it", async () => {
    assert.deepEqual(await migrateTestSeatBoard({ pool }), { status: "created" });
    const room = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
    const { gate, bearer } = await seatRoom({ pool, directory, now, room });
    await gate.write(bearer.dot, { schema: "ai-office.write.v1", synthetic: true, taskId: "ta1", attempt: 1, eventId: "c0", expectedVersion: 0,
      type: "task.created", payload: { title: "Real seat task", assignee: "claude", acceptance: [{ id: "ok", check: "C", evidence: "I" }], dependsOn: [] } });
    assert.deepEqual(await bindTestSeatRoom({ pool, accountOfficeId: OFFICE, ...room }), { status: "bound" });
    const common = { environment: "test", now, enabled: true };
    server = createPortableAccountServer({ enabled: true, uiPreview: true, scope: { officeId: OFFICE, roomId: ROOM },
      testSeatBoard: createPgTestSeatBoardReader({ pool, environment: "test", accountOfficeId: OFFICE, ...room, now, enabled: true }),
      ownerClaim: { scope: env, consume: code => consumeOwnerClaim({ pool, ...env, code, now }) },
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
    assert.equal((await read(t.session.token)).status, 200, "The earlier direct claim is a live session too");
    // Logout ends this session only.
    const logout = await call(origin, "/auth/logout", { method: "POST", headers: { origin, ...FETCH,
      cookie: `__Host-office-account-test=${token}; __Host-office-csrf-test=${csrf}`, "x-account-csrf": csrf } });
    assert.equal(logout.status, 204);
    assert.equal((await read(token)).status, 401);
    // Revoke ends every owner session and unused code.
    const spare = await issueOwnerClaim({ pool, ...env, hours: 8, now });
    assert.equal(await cli("session", "revoke", "--account-office", OFFICE), 0);
    assert.deepEqual(out.splice(0), ["revoked 1 owner sessions and 1 unused claim codes\n"]);
    assert.equal((await read(t.session.token)).status, 401);
    assert.equal((await claim(spare.code)).status, 401);
    // Strict expiry: a fresh 1-hour session stops at exactly one hour.
    const last = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    const lastToken = /=([A-Za-z0-9_-]{43});/.exec((await claim(last.code)).cookies[0])[1];
    clock.value = NOW + HOUR - 1;
    assert.equal((await read(lastToken)).status, 200);
    clock.value = NOW + HOUR;
    assert.equal((await read(lastToken)).status, 401);
    clock.value = NOW;
    assert.deepEqual(await revokeOwnerSessions({ pool, ...env, now }), { sessions: 1, claims: 0 });
  });
  await t.test("races: a revoke never returns while a claimed session stays live; expiry and owner revocation while waiting", async () => {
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
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("The expected lock waits did not appear");
    };
    const live = async () => (await query(pool, `SELECT count(*)::text AS n FROM account_synthetic.account_sessions
      WHERE revoked_at IS NULL`)).rows[0].n;
    const newSessions = async () => (await query(pool, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions")).rows[0].n;
    clock.value = NOW;
    assert.equal(await live(), "0");

    // 1. The claim row is held, so consume waits holding the owner lock; revoke then waits for consume.
    const first = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    const row = await holder(`SELECT 1 FROM account_synthetic.account_session_claims WHERE claim_hash = '${sha(first.code)}' FOR UPDATE`);
    const order = [];
    const consuming = consumeOwnerClaim({ pool, ...env, code: first.code, now }).then(result => { order.push("consume"); return result; });
    await waiting(1);
    const revoking = revokeOwnerSessions({ pool, ...env, now }).then(result => { order.push("revoke"); return result; });
    await waiting(2);
    await row.release();
    const [claimed, revoked] = await Promise.all([consuming, revoking]);
    assert.equal(claimed.status, "claimed");
    assert.deepEqual(order, ["consume", "revoke"]);
    assert.equal(revoked.sessions, 1, "The revoke saw and revoked the session claimed while it waited");
    assert.equal(await live(), "0", "No session survives the revoke");

    // 2. The code expires while consume waits for the lock: the clock is read after the lock.
    const second = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    const lock = await holder("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-bootstrap'))");
    const before = await newSessions();
    clock.value = NOW + 1000;
    const late = consumeOwnerClaim({ pool, ...env, code: second.code, now });
    await waiting(1);
    clock.value = NOW + 300_000;
    await lock.release();
    assert.deepEqual(await late, { status: "unknown" });
    assert.equal(await newSessions(), before);

    // 3. The owner's membership is revoked while consume waits: no session.
    clock.value = NOW;
    const third = await issueOwnerClaim({ pool, ...env, hours: 1, now });
    const lock3 = await holder("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-bootstrap'))");
    const pending = consumeOwnerClaim({ pool, ...env, code: third.code, now });
    await waiting(1);
    await query(pool, "UPDATE account_synthetic.account_memberships SET revoked_at = $1 WHERE office_id = $2", [NOW, OFFICE]);
    await lock3.release();
    assert.deepEqual(await pending, { status: "unknown" });
    assert.equal(await newSessions(), before);
    await assert.rejects(issueOwnerClaim({ pool, ...env, hours: 1, now }), { code: "E_NO_OWNER" });
  });
});
