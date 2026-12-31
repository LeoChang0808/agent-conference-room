// Sign-in on a real private PostgreSQL: admission, replay, races, rollback,
// unknown commits and restart, and the same script against the D1 batch.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pendingPolicy, writeLoginSession } from "../src/account-session-write.mjs";
import { IDLE_MS } from "../src/account-workspace-read.mjs";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createPgAccountSignInStore } from "../src/office-account-signin-pg.mjs";
import { SESSION_MS, createAccountSignIn } from "../src/office-account-signin.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { POLICY, digests, sha, syntheticVerifier } from "./support/account-signin.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const unavailable = { code: "E_ACCOUNT_UNAVAILABLE" };
const T = name => "account_synthetic." + name;
const WRITTEN = ["accounts", "account_identities", "account_sessions", "account_creations", "account_sign_ins"];

async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await delay(10);
  assert.ok(condition(), "Condition was not reached");
}
/** A pool whose COMMIT can be held or lost. */
function steerable(pool) {
  const control = { hold: null, held: false, lose: null };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (sql !== "COMMIT") return client.query(sql, values);
        if (control.hold) { control.held = true; await control.hold; }
        if (control.lose === "before") throw new Error("Connection terminated unexpectedly");
        const result = await client.query(sql, values);
        if (control.lose === "after") throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}

test("account sign-in on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      await Promise.all([...pools].map(pool => pool.end()));
    } finally {
      await cluster.remove();
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  let owner = track(cluster.pool(4));
  for (const file of ["office-account-read-postgres.sql", "office-account-signin-postgres.sql"]) {
    const schema = await readFile(new URL("../schema/" + file, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  // The smallest privileges sign-in needs. No DELETE, and nothing on memberships or rooms.
  await query(owner, "CREATE ROLE account_signin NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_signin");
  await query(owner, `GRANT SELECT ON ${[...WRITTEN, "account_memberships"].map(T)} TO account_signin`);
  await query(owner, `GRANT INSERT ON ${WRITTEN.map(T)} TO account_signin`);
  await query(owner, `GRANT UPDATE (revoked_at) ON ${T("account_sessions")} TO account_signin`);
  await query(owner, `GRANT UPDATE (environment) ON ${T("accounts")} TO account_signin`);

  let raw, stores;
  const connect = () => {
    raw = [track(cluster.pool()), track(cluster.pool())];
    stores = raw.map(pool => steerable(readOnlyRole(pool, "account_signin")));
  };
  connect();
  const verifier = syntheticVerifier();
  const service = (via = 0, extra = {}) => createAccountSignIn({ store: createPgAccountSignInStore({ pool: stores[via].pool }),
    verifier, environment: "test", now: () => NOW, enabled: true, policy: POLICY, ...extra });
  const attempt = (subject, name, { via = 0, proofOptions, ...extra } = {}) =>
    service(via, extra).signIn({ proof: verifier.issue(subject, proofOptions), ...digests(name) });
  const count = async name => Number((await query(owner, `SELECT count(*)::text AS n FROM ${T(name)}`)).rows[0].n);
  const counts = async () => Promise.all(WRITTEN.map(count));
  const session = async name => (await query(owner, `SELECT account_id, csrf_hash, expires_at::text AS expires,
    idle_expires_at::text AS idle, revoked_at::text AS revoked FROM ${T("account_sessions")} WHERE token_hash = $1`,
    [digests(name).tokenHash])).rows[0] ?? null;
  const accountOf = async subject => (await query(owner, `SELECT account_id FROM ${T("account_identities")}
    WHERE subject = $1`, [subject])).rows[0]?.account_id;
  const approve = async subject => query(owner, `INSERT INTO ${T("account_memberships")}
    VALUES ('test', 'office', $1, 'viewer', NULL)`, [await accountOf(subject)]);
  const revokeAccount = async subject => query(owner, `UPDATE ${T("accounts")} SET revoked_at = 1
    WHERE account_id = $1`, [await accountOf(subject)]);
  async function fresh() {
    for (const store of stores) Object.assign(store, { hold: null, held: false, lose: null });
    await query(owner, `TRUNCATE ${[...WRITTEN, "account_memberships", "account_offices"].map(T)} CASCADE`);
    await query(owner, `INSERT INTO ${T("account_offices")} VALUES ('test', 'office')`);
  }
  const holding = control => {
    let release;
    control.hold = new Promise(resolve => { release = resolve; });
    return () => { control.hold = null; release(); };
  };

  await t.test("proof expiring while the real creation count is in flight writes nothing", async () => {
    await fresh();
    let at = NOW;
    const reached = Promise.withResolvers(), resume = Promise.withResolvers();
    const base = stores[0].pool;
    const pool = { async connect() {
      const client = await base.connect();
      return { ...client, async query(sql, values) {
        const result = await client.query(sql, values);
        if (sql.includes("count(*)") && sql.includes("account_synthetic.account_creations")) {
          reached.resolve();
          await resume.promise;
        }
        return result;
      } };
    } };
    const expired = attempt("expires-in-quota", "expires-in-quota", {
      store: createPgAccountSignInStore({ pool }), now: () => at, proofOptions: { expiresAt: NOW + 1 },
    });
    try {
      await Promise.race([reached.promise, expired.then(() => assert.fail("Sign-in ended before the count"))]);
      at = NOW + 1;
      assert.deepEqual(await counts(), [0, 0, 0, 0, 0]);
    } finally { resume.resolve(); }
    assert.deepEqual(await expired, { status: "unauthenticated" });
    assert.deepEqual(await counts(), [0, 0, 0, 0, 0]);
    assert.deepEqual(await attempt("fresh-after-quota", "fresh-after-quota", {
      now: () => at, proofOptions: { expiresAt: NOW + 2 },
    }), { status: "signed_in" });
    assert.deepEqual(await counts(), [1, 1, 1, 1, 1]);
    assert.equal(await count("account_memberships"), 0);
  });

  await t.test("a new identity gets a pending account and a session, and nothing else", async () => {
    await fresh();
    assert.deepEqual(await attempt("new", "s1"), { status: "signed_in" });
    assert.deepEqual(await counts(), [1, 1, 1, 1, 1]);
    assert.equal(await count("account_memberships"), 0);
    const row = await session("s1");
    assert.deepEqual([row.csrf_hash, row.expires, row.idle, row.revoked],
      [digests("s1").csrfHash, String(NOW + SESSION_MS), String(NOW + IDLE_MS), null]);
    assert.match(row.account_id, /^[0-9a-f-]{36}$/);
    const reader = createAccountReadRepository({ source: createPgAccountReadSource({ pool: raw[1] }),
      environment: "test", now: () => NOW, enabled: true });
    assert.deepEqual(await reader.readSession({ tokenHash: digests("s1").tokenHash }), { accountId: row.account_id });
    assert.deepEqual(await reader.readWorkspace({ tokenHash: digests("s1").tokenHash, accountId: row.account_id,
      officeId: "office", roomId: "room" }), { status: "forbidden" });
    assert.deepEqual(await attempt("a@example.invalid", "s2", { proofOptions: { provider: "email" } }), { status: "signed_in" });
    assert.notEqual((await session("s2")).account_id, row.account_id);
  });

  await t.test("a proof is used once; only the identical request repeats", async () => {
    await fresh();
    const proof = verifier.issue("once");
    assert.equal((await service().signIn({ proof, ...digests("a") })).status, "signed_in");
    const written = await counts(), row = await session("a");
    assert.equal((await service(1, { now: () => NOW + 5 }).signIn({ proof, ...digests("a") })).status, "signed_in");
    for (const change of [digests("b"), { ...digests("a"), csrfHash: sha("other") }, { ...digests("a"), tokenHash: sha("other") }]) {
      assert.equal((await service().signIn({ proof, ...change })).status, "replayed");
    }
    assert.deepEqual([await counts(), await session("a")], [written, row]);
    // Once that session is over, the proof cannot bring it or another back.
    for (const end of [`UPDATE ${T("account_sessions")} SET revoked_at = 1`, `UPDATE ${T("accounts")} SET revoked_at = 1`]) {
      await query(owner, end);
      assert.equal((await service().signIn({ proof, ...digests("a") })).status, "replayed", end);
      await query(owner, `UPDATE ${T("account_sessions")} SET revoked_at = NULL`);
    }
    assert.deepEqual(await counts(), written);
    // An expired proof, or one claiming to live too long, is no proof.
    for (const expiresAt of [NOW, NOW - 1, NOW + 300_001]) {
      assert.equal((await attempt("late", "late", { proofOptions: { expiresAt } })).status, "unauthenticated", String(expiresAt - NOW));
    }
    assert.equal((await service(0, { now: () => NOW + 60_000 }).signIn({ proof, ...digests("a") })).status, "unauthenticated");
    assert.deepEqual(await counts(), written);
  });

  await t.test("a used proof cannot be pointed at another session or identity", async () => {
    await fresh();
    const proof = verifier.issue("a");
    await service().signIn({ proof, ...digests("a") });
    // A second session of the same account that happens to hold the same CSRF digest.
    const other = { tokenHash: digests("b").tokenHash, csrfHash: digests("a").csrfHash };
    assert.equal((await service().signIn({ proof: verifier.issue("a"), ...other })).status, "signed_in");
    assert.equal((await service().signIn({ proof, ...other })).status, "replayed");
    const foreign = verifier.issue("z", { proofHash: (await verifier.verify(proof)).proofHash });
    assert.equal((await service().signIn({ proof: foreign, ...digests("a") })).status, "replayed");
    assert.equal(await count("accounts"), 1);
    // Also when that other identity has a live account of its own.
    await attempt("z", "z");
    assert.equal((await service().signIn({ proof: foreign, ...digests("a") })).status, "replayed");
  });

  await t.test("a revoked pending account frees stock but not the window", async () => {
    await fresh();
    for (const name of ["a", "b", "c"]) await attempt(name, name);
    await revokeAccount("a");
    assert.equal((await attempt("d", "d")).status, "signed_in");
    await revokeAccount("b");
    assert.equal((await attempt("e", "e")).status, "limited");
  });

  await t.test("the stock limit holds across two pools and a refusal writes nothing", async () => {
    await fresh();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => attempt("s" + i, "s" + i, { via: i % 2 })));
    assert.equal(results.filter(r => r.status === "signed_in").length, 3, results.map(r => r.status).join());
    assert.equal(results.filter(r => r.status === "limited").length, 5);
    assert.deepEqual(await counts(), [3, 3, 3, 3, 3]);
  });

  await t.test("approval frees stock, the window never shortens and existing identities take neither", async () => {
    await fresh();
    for (const name of ["a", "b", "c"]) assert.equal((await attempt(name, name)).status, "signed_in");
    assert.equal((await attempt("d", "d")).status, "limited");
    await approve("a");
    assert.equal((await attempt("d", "d")).status, "signed_in");
    await approve("b");
    await approve("c");
    assert.equal((await attempt("e", "e")).status, "limited");
    const at = NOW + POLICY.windowMs;
    assert.equal((await attempt("e", "e", { now: () => at - 1, proofOptions: { expiresAt: at + 1000 } })).status, "limited");
    assert.equal((await attempt("e", "e", { now: () => at, proofOptions: { expiresAt: at + 1000 } })).status, "signed_in");
    for (const policy of [null, { stock: 1, window: 1, windowMs: 1 }]) {
      assert.equal((await attempt("a", "again" + (policy ? 1 : 0), { policy })).status, "signed_in");
    }
    assert.equal((await attempt("f", "f", { policy: null })).status, "limited");
    assert.equal(await count("accounts"), 5);
  });

  await t.test("the window of a D1 policy holds to its last millisecond", async () => {
    const limits = seconds => ({ ACCOUNT_PENDING_WINDOW_LIMIT: "1",
      ...(seconds && { ACCOUNT_PENDING_WINDOW_SECONDS: seconds }) });
    for (const [seconds, windowMs] of [[undefined, 86_400_000], ["9999999", 9_999_999_000]]) {
      await fresh();
      const policy = pendingPolicy(limits(seconds), true);
      assert.equal(policy.windowMs, windowMs);
      const at = (name, offset) => attempt(name, name + offset, { policy, now: () => NOW + offset,
        proofOptions: { expiresAt: NOW + offset + 1000 } });
      assert.equal((await at("first", 0)).status, "signed_in");
      // Also just past where a shortened window would have opened.
      for (const offset of [1, Math.min(9_999_999, windowMs - 1), windowMs - 1]) {
        assert.equal((await at("next", offset)).status, "limited", `${windowMs} ${offset}`);
      }
      assert.equal(await count("accounts"), 1);
      assert.equal((await at("next", windowMs)).status, "signed_in", String(windowMs));
      assert.equal(await count("accounts"), 2);
    }
  });

  await t.test("a revoked account is refused and never recreated", async () => {
    await fresh();
    await attempt("gone", "one");
    await revokeAccount("gone");
    const written = await counts();
    assert.equal((await attempt("gone", "two", { via: 1 })).status, "forbidden");
    assert.deepEqual(await counts(), written);
  });

  await t.test("the same new identity at once makes one account", async () => {
    await fresh();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => attempt("same", "n" + i, { via: i % 2 })));
    assert.ok(results.every(r => r.status === "signed_in"), results.map(r => r.status).join());
    assert.deepEqual(await counts(), [1, 1, 6, 1, 6]);
  });

  await t.test("one proof sent at once from two pools signs in once", async () => {
    await fresh();
    let proof = verifier.issue("same");
    const identical = await Promise.all([0, 1, 0, 1].map(via => service(via).signIn({ proof, ...digests("a") })));
    assert.deepEqual(identical.map(r => r.status), Array(4).fill("signed_in"));
    assert.deepEqual(await counts(), [1, 1, 1, 1, 1]);
    proof = verifier.issue("other");
    const different = await Promise.all([0, 1].map(via => service(via).signIn({ proof, ...digests("d" + via) })));
    assert.deepEqual(different.map(r => r.status).sort(), ["replayed", "signed_in"]);
    assert.deepEqual(await counts(), [2, 2, 2, 2, 2]);
  });

  await t.test("a second sign-in waits for the first to commit", async () => {
    await fresh();
    const release = holding(stores[0]);
    const first = attempt("a", "a", { policy: { ...POLICY, stock: 1 } });
    await until(() => stores[0].held);
    let done = false;
    const second = attempt("b", "b", { via: 1, policy: { ...POLICY, stock: 1 } }).finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false, "did not wait for the gate");
    release();
    assert.deepEqual([(await first).status, (await second).status], ["signed_in", "limited"]);
  });

  await t.test("the replaced session ends with the new one, and only then", async () => {
    await fresh();
    await attempt("a", "old");
    await attempt("a", "other-device");
    const prior = { priorTokenHash: digests("old").tokenHash };
    for (const name of ["b", "c"]) await attempt(name, name);
    assert.equal((await attempt("d", "d", { proofOptions: prior })).status, "limited");
    assert.equal((await session("old")).revoked, null);
    assert.equal((await attempt("a", "new", { proofOptions: prior })).status, "signed_in");
    assert.deepEqual([(await session("old")).revoked, (await session("other-device")).revoked, (await session("new")).revoked],
      [String(NOW), null, null]);
    // A prior session already ended cannot be turned into a second one.
    const written = await counts();
    assert.equal((await attempt("a", "again", { proofOptions: prior })).status, "forbidden");
    assert.deepEqual(await counts(), written);
  });

  await t.test("a logout that holds the prior session is what sign-in then judges", async () => {
    await fresh();
    await attempt("a", "old");
    // Logout runs as the owner here; its own role is covered by its own suite.
    const logoutPool = steerable(raw[1]);
    const releaseLogout = holding(logoutPool);
    const end = createAccountLogout({ store: createPgAccountLogoutStore({ pool: logoutPool.pool }), environment: "test",
      now: () => NOW, enabled: true }).logout({ tokenHash: digests("old").tokenHash,
      accountId: await accountOf("a"), csrfHash: digests("old").csrfHash });
    await until(() => logoutPool.held);
    let done = false;
    const next = attempt("a", "new", { proofOptions: { priorTokenHash: digests("old").tokenHash } })
      .finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false);
    releaseLogout();
    assert.equal((await end).status, "logged_out");
    assert.equal((await next).status, "forbidden");
    assert.equal(await session("new"), null);
  });

  await t.test("an account revoked while sign-in waits is refused; a proof that expires while waiting too", async () => {
    for (const [change, status] of [[true, "forbidden"], [false, "unauthenticated"]]) {
      await fresh();
      await attempt("a", "old");
      const { client, done } = await checkout(owner);
      try {
        await client.query("BEGIN");
        if (change) await client.query(`UPDATE ${T("accounts")} SET revoked_at = 1`);
        else await client.query(`LOCK TABLE ${T("accounts")} IN ACCESS EXCLUSIVE MODE`);
        let clock = NOW;
        const next = attempt("a", "new", { now: () => clock });
        await delay(150);
        if (!change) clock = NOW + 60_000;
        await client.query("COMMIT");
        assert.equal((await next).status, status);
        assert.equal(await session("new"), null);
      } finally {
        done(true);
      }
    }
  });

  await t.test("a failure at any write rolls everything back and keeps the prior session", async () => {
    await fresh();
    await attempt("a", "old");
    await query(owner, `CREATE FUNCTION account_synthetic.refuse() RETURNS trigger LANGUAGE plpgsql
      AS 'BEGIN RAISE EXCEPTION ''synthetic fault''; END'`);
    const written = await counts();
    const options = { proofOptions: { priorTokenHash: digests("old").tokenHash } };
    for (const [name, event] of [...WRITTEN.map(name => [name, "INSERT"]), ["account_sessions", "UPDATE"]]) {
      await query(owner, `CREATE TRIGGER fault AFTER ${event} ON ${T(name)} FOR EACH ROW
        EXECUTE FUNCTION account_synthetic.refuse()`);
      await assert.rejects(attempt("b", "new", options), unavailable, name + event);
      await query(owner, `DROP TRIGGER fault ON ${T(name)}`);
      assert.deepEqual(await counts(), written, name + event);
      assert.equal((await session("old")).revoked, null);
    }
    assert.equal((await attempt("b", "new", options)).status, "signed_in");
  });

  await t.test("an unknown commit is unavailable and the identical request settles it", async () => {
    for (const lose of ["before", "after"]) {
      await fresh();
      const proof = verifier.issue("unknown");
      stores[0].lose = lose;
      await assert.rejects(service().signIn({ proof, ...digests("u") }), unavailable);
      assert.equal(await count("account_sessions"), lose === "after" ? 1 : 0, lose);
      stores[0].lose = null;
      assert.equal((await service(1).signIn({ proof, ...digests("u") })).status, "signed_in");
      assert.deepEqual(await counts(), [1, 1, 1, 1, 1], lose);
    }
  });

  await t.test("a gate that stays held is unavailable and writes nothing", async () => {
    await fresh();
    const { client, done } = await checkout(owner);
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('account_synthetic.sign_in'), hashtext('test'))");
      for (const timeoutMs of [5000, 200]) await assert.rejects(attempt("a", "a", { timeoutMs }), unavailable);
    } finally {
      done(true);
    }
    await delay(300);
    assert.deepEqual(await counts(), [0, 0, 0, 0, 0]);
  });

  await t.test("the sign-in role cannot approve, delete or rewrite", async () => {
    for (const sql of [`INSERT INTO ${T("account_memberships")} VALUES ('test', 'office', 'x', 'owner', NULL)`,
      `DELETE FROM ${T("account_sign_ins")}`, `DELETE FROM ${T("account_creations")}`,
      `UPDATE ${T("accounts")} SET revoked_at = NULL`, `UPDATE ${T("account_identities")} SET account_id = 'x'`,
      `UPDATE ${T("account_sessions")} SET csrf_hash = token_hash`]) {
      await assert.rejects(query(readOnlyRole(raw[0], "account_signin"), sql), { code: "42501" }, sql);
    }
  });

  await t.test("admission, identities and used proofs survive a restart", async () => {
    await fresh();
    const proof = verifier.issue("a");
    await service().signIn({ proof, ...digests("a") });
    for (const name of ["b", "c"]) await attempt(name, name);
    const written = await counts();
    await Promise.all([...pools].map(pool => pool.end()));
    pools.clear();
    cluster.restart();
    owner = track(cluster.pool(4));
    connect();
    assert.equal((await service().signIn({ proof, ...digests("b2") })).status, "replayed");
    assert.equal((await service(1).signIn({ proof, ...digests("a") })).status, "signed_in");
    assert.equal((await attempt("d", "d")).status, "limited");
    assert.deepEqual(await counts(), written);
    assert.equal((await attempt("a", "later")).status, "signed_in");
  });

  /** One script on the unchanged D1 batch over real SQLite, and on this store. Not D1. */
  await t.test("decisions and row counts match the D1 login batch", async () => {
    await fresh();
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON");
    for (const file of ["0001_account_workspace.sql", "0002_google_login.sql", "0008_pending_quota.sql"]) {
      sqlite.exec(await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8"));
    }
    sqlite.exec("INSERT INTO account_offices VALUES ('test','office')");
    const prepare = (sql, args = []) => ({ bind: (...next) => prepare(sql, next),
      run: () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }) });
    const db = { prepare, batch: async list => {
      sqlite.exec("BEGIN");
      const results = list.map(statement => statement.run());
      sqlite.exec("COMMIT");
      return results;
    } };
    let serial = 0;
    async function d1(subject, name, prior) {
      const login = { browser_hash: sha("b" + ++serial), state_hash: sha("s" + serial), prior_hash: prior };
      sqlite.prepare(`INSERT INTO account_google_logins (environment, browser_hash, state_hash, prior_hash, expires_at, claimed)
        VALUES ('test', ?, ?, ?, ?, 1)`).run(login.browser_hash, login.state_hash, prior, NOW + 1000);
      return writeLoginSession(db, { environment: "test", accountId: "account-" + serial, login, at: NOW, policy: POLICY,
        identity: { issuer: "https://accounts.google.com", sub: subject }, ...digests(name) });
    }
    const scalar = sql => sqlite.prepare(sql).get().n;
    const state = () => [...["accounts", "account_identities", "account_sessions", "account_creations"]
      .map(name => scalar("SELECT COUNT(*) AS n FROM " + name)),
      scalar("SELECT COUNT(*) AS n FROM account_sessions WHERE revoked_at IS NOT NULL")];
    const script = [["a", "1"], ["a", "2", "1"], ["b", "3"], ["c", "4"], ["d", "5"], ["d", "6", "2"], ["a", "7", "1"],
      { approve: "a" }, ["d", "8"], { approve: "b" }, ["e", "9"], { revoke: "c" }, ["c", "10"], ["b", "11", "3"], ["e", "12"]];
    const seen = new Set();
    for (const step of script) {
      if (step.approve) {
        await approve(step.approve);
        sqlite.prepare(`INSERT INTO account_memberships SELECT 'test', 'office', account_id, 'viewer', NULL
          FROM account_identities WHERE subject = ?`).run(step.approve);
      } else if (step.revoke) {
        await revokeAccount(step.revoke);
        sqlite.prepare(`UPDATE accounts SET revoked_at = 1 WHERE account_id =
          (SELECT account_id FROM account_identities WHERE subject = ?)`).run(step.revoke);
      } else {
        const [subject, name, before] = step;
        const prior = before ? digests(before).tokenHash : null;
        const actual = (await attempt(subject, name, { proofOptions: { priorTokenHash: prior } })).status;
        assert.equal(actual === "signed_in", await d1(subject, name, prior), JSON.stringify(step) + actual);
        seen.add(actual);
      }
      const rows = await counts();
      const revoked = Number((await query(owner, `SELECT count(*)::text AS n FROM ${T("account_sessions")}
        WHERE revoked_at IS NOT NULL`)).rows[0].n);
      assert.deepEqual([...rows.slice(0, 4), revoked], state(), JSON.stringify(step));
    }
    assert.deepEqual([...seen].sort(), ["forbidden", "limited", "signed_in"]);
  });

  await t.test("nothing is left open", async () => {
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
