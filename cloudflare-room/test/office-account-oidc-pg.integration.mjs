// Login state on a real private PostgreSQL: single use, admission, secrets,
// restart, and the same decisions as the D1 statements.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openLoginState } from "../src/account-login-admission.mjs";
import { createPgAccountOidcStore } from "../src/office-account-oidc-pg.mjs";
import { createAccountGoogleLogin } from "../src/office-account-oidc.mjs";
import { createPgAccountSignInStore } from "../src/office-account-signin-pg.mjs";
import { createAccountSignIn } from "../src/office-account-signin.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { CALLBACK, LOGIN, sha, syntheticProvider } from "./support/account-oidc.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const unavailable = { code: "E_ACCOUNT_UNAVAILABLE" };
const LOGINS = "account_synthetic.account_oidc_logins";
const ADMISSIONS = "account_synthetic.account_oidc_admissions";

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

test("account Google login state on a real PostgreSQL", async t => {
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
  for (const file of ["read", "signin", "oidc"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  // The login state role sees its two tables and nothing of accounts or sessions.
  await query(owner, "CREATE ROLE account_login NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_login");
  await query(owner, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${LOGINS} TO account_login`);
  await query(owner, `GRANT SELECT, INSERT, DELETE ON ${ADMISSIONS} TO account_login`);

  let raw, stores;
  const connect = () => {
    raw = [track(cluster.pool()), track(cluster.pool())];
    stores = raw.map(pool => steerable(readOnlyRole(pool, "account_login")));
  };
  connect();
  const provider = syntheticProvider();
  const service = (via = 0, extra = {}) => createAccountGoogleLogin({
    store: createPgAccountOidcStore({ pool: stores[via].pool }), provider, ...LOGIN, ...extra });
  const rows = async () => (await query(owner, `SELECT browser_hash, state_hash, prior_hash, client_id, redirect_uri,
    nonce, verifier, expires_at::text AS expires, claimed::text AS claimed, consumed::text AS consumed
    FROM ${LOGINS} ORDER BY browser_hash`)).rows;
  const row = async browser => (await rows()).find(found => found.browser_hash === sha(browser)) ?? null;
  const admissions = async () => Number((await query(owner, `SELECT count(*)::text AS n FROM ${ADMISSIONS}`)).rows[0].n);
  const state = location => new URL(location).searchParams.get("state");
  async function fresh() {
    for (const store of stores) Object.assign(store, { hold: null, held: false, lose: null });
    provider.behaviour = null;
    provider.exchanges.length = 0;
    await query(owner, `TRUNCATE ${LOGINS}, ${ADMISSIONS}`);
  }
  const holding = control => {
    let release;
    control.hold = new Promise(resolve => { release = resolve; });
    return () => { control.hold = null; control.held = false; release(); };
  };
  /** bootstrap and start for one browser. */
  async function opened(options = {}, via = 0, extra = {}) {
    const login = service(via, extra);
    const { browser } = await login.bootstrap();
    const result = await login.start({ browser, ...options });
    assert.equal(result.status, "opened");
    return { browser, location: result.location, callback: provider.callback(result.location), ...options };
  }
  const later = offset => ({ now: () => NOW + offset });

  await t.test("an opening stores digests and the temporary secrets only", async () => {
    await fresh();
    const login = await opened({ priorTokenHash: sha("prior") });
    const stored = await row(login.browser);
    const url = new URL(login.location).searchParams;
    assert.deepEqual([stored.state_hash, stored.prior_hash, stored.client_id, stored.redirect_uri, stored.expires,
      stored.claimed, stored.consumed], [sha(state(login.location)), sha("prior"), LOGIN.clientId, CALLBACK,
      String(NOW + 300_000), "false", "false"]);
    assert.equal(stored.nonce, url.get("nonce"));
    const everything = JSON.stringify(await rows());
    for (const raw of [login.browser, state(login.location)]) assert.ok(!everything.includes(raw));
    assert.ok(!login.location.includes(stored.verifier));
    assert.equal(await admissions(), 1);
  });

  await t.test("the callback verifies once and erases the secrets", async () => {
    await fresh();
    const login = await opened();
    const nonce = (await row(login.browser)).nonce;
    const result = await service(1).complete(login);
    assert.deepEqual(result, { status: "verified", provider: "google", issuer: "https://accounts.google.com",
      subject: "subject-1", proofHash: sha(state(login.location)), expiresAt: NOW + 300_000, priorTokenHash: null });
    assert.equal(provider.exchanges[0].nonce, nonce);
    const stored = await row(login.browser);
    assert.deepEqual([stored.nonce, stored.verifier, stored.claimed, stored.consumed], [null, null, "true", "true"]);
    for (const via of [0, 1]) assert.deepEqual(await service(via).complete(login), { status: "failed" });
    assert.equal(provider.exchanges.length, 1);
    // The generation is spent until it expires.
    assert.deepEqual(await service().start(login), { status: "busy" });
  });

  await t.test("the secrets are gone before the provider is asked", async () => {
    await fresh();
    const login = await opened();
    let seen;
    provider.behaviour = async () => { seen = await row(login.browser); return { issuer: "x", sub: "y" }; };
    await service().complete(login);
    assert.deepEqual([seen.nonce, seen.verifier, seen.claimed], [null, null, "true"]);
  });

  await t.test("another browser, prior, state, client or callback claims nothing and burns nothing", async () => {
    await fresh();
    const login = await opened({ priorTokenHash: sha("prior") });
    const other = await opened();
    const before = await rows();
    const wrong = [{ ...login, browser: other.browser }, { ...login, priorTokenHash: null },
      { ...login, priorTokenHash: sha("else") }, { ...login, callback: other.callback },
      { ...other, priorTokenHash: sha("prior") }, { ...login, callback: login.callback.replace(/state=(.)/, (_, first) => "state=" + (first === "_" ? "-" : "_")) },
      { ...login, browser: (await service().bootstrap()).browser }];
    for (const attempt of wrong) assert.deepEqual(await service().complete(attempt), { status: "failed" });
    assert.deepEqual(await service(0, { clientId: "other-client" }).complete(login), { status: "failed" });
    assert.deepEqual(await service(0, { origin: "https://other.invalid" }).complete(login), { status: "failed" });
    assert.equal(provider.exchanges.length, 0);
    assert.deepEqual(await rows(), before);
    assert.equal((await service().complete(login)).status, "verified");
  });

  await t.test("a row for another redirect or client is not claimed", async () => {
    for (const column of ["redirect_uri", "client_id"]) {
      await fresh();
      const login = await opened();
      await query(owner, `UPDATE ${LOGINS} SET ${column} = 'https://elsewhere.invalid/callback'`);
      assert.deepEqual(await service().complete(login), { status: "failed" }, column);
      assert.equal(provider.exchanges.length, 0);
    }
  });

  await t.test("a failed or wrong exchange releases the state for a fresh one, and never the old", async () => {
    const identity = { issuer: "https://accounts.google.com", sub: "s" };
    for (const behaviour of [async () => { throw new Error("denied"); }, async () => null,
      async () => ({ ...identity, issuer: "accounts.google.com" }), async () => ({ ...identity, issuer: "https://evil.invalid" }),
      async () => ({ ...identity, sub: "" }), async () => ({ ...identity, sub: "a b" }), async () => ({ ...identity, sub: 1 }),
      () => new Promise(() => {})]) {
      await fresh();
      const login = await opened();
      provider.behaviour = behaviour;
      assert.deepEqual(await service(0, { exchangeTimeoutMs: 50 }).complete(login), { status: "failed" }, String(behaviour));
      const stored = await row(login.browser);
      assert.deepEqual([stored.state_hash, stored.nonce, stored.verifier, stored.claimed, stored.consumed, stored.expires],
        [null, null, null, "false", "false", String(NOW + 300_000)]);
      provider.behaviour = null;
      assert.deepEqual(await service().complete(login), { status: "failed" });
      const again = await service(0, later(1000)).start(login);
      assert.equal(again.status, "opened");
      // Reopening does not extend the generation.
      assert.equal((await row(login.browser)).expires, String(NOW + 300_000));
      assert.equal(await admissions(), 2);
      assert.equal((await service().complete({ ...login, callback: provider.callback(again.location) })).status, "verified");
    }
  });

  await t.test("an expired generation neither claims, verifies nor reopens", async () => {
    await fresh();
    const login = await opened();
    assert.deepEqual(await service(0, later(300_000)).complete(login), { status: "failed" });
    const stored = await row(login.browser);
    assert.deepEqual([stored.nonce, stored.verifier, stored.claimed], [null, null, "false"]);
    assert.equal(provider.exchanges.length, 0);
    assert.deepEqual(await service(0, later(300_000)).start(login), { status: "stale" });

    // Expiry while the provider is being asked.
    await fresh();
    const slow = await opened();
    let clock = NOW;
    provider.behaviour = async () => { clock = NOW + 300_000; return { issuer: "https://accounts.google.com", sub: "s" }; };
    assert.deepEqual(await service(0, { now: () => clock }).complete(slow), { status: "failed" });
    assert.equal((await row(slow.browser)).consumed, "false");
  });

  await t.test("an expired released row stays closed to a browser value that outlives it", async () => {
    await fresh();
    // Issued by an instance whose clock runs ahead, within the tolerated skew.
    const { browser } = await service(0, later(50_000)).bootstrap();
    const { location } = await service().start({ browser });
    provider.behaviour = async () => { throw new Error("denied"); };
    await service().complete({ browser, callback: provider.callback(location) });
    assert.equal((await row(browser)).state_hash, null);
    assert.deepEqual(await service(0, later(300_000)).start({ browser }), { status: "busy" });
    assert.equal(await admissions(), 1);
  });

  await t.test("concurrent callbacks from two pools exchange once", async () => {
    await fresh();
    const login = await opened();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => service(i % 2).complete(login)));
    assert.equal(results.filter(r => r.status === "verified").length, 1, results.map(r => r.status).join());
    assert.equal(provider.exchanges.length, 1);
  });

  await t.test("a second claim waits for the first and then finds it claimed", async () => {
    await fresh();
    const login = await opened();
    const release = holding(stores[0]);
    const first = service(0).complete(login);
    await until(() => stores[0].held);
    let done = false;
    const second = service(1).complete(login).finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false, "did not wait for the row");
    release();
    assert.deepEqual([(await first).status, (await second).status], ["verified", "failed"]);
    assert.equal(provider.exchanges.length, 1);
  });

  await t.test("one browser opens one state at a time", async () => {
    await fresh();
    const { browser } = await service().bootstrap();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => service(i % 2).start({ browser })));
    assert.equal(results.filter(r => r.status === "opened").length, 1, results.map(r => r.status).join());
    assert.equal(results.filter(r => r.status === "busy").length, 5);
    assert.equal(await admissions(), 1);
  });

  await t.test("the admission window holds across pools until it passes, and a refusal writes nothing", async () => {
    await fresh();
    const limit = { admissionLimit: 3 };
    const browsers = [];
    for (let i = 0; i < 8; i++) browsers.push((await service().bootstrap()).browser);
    const results = await Promise.all(browsers.map((browser, i) => service(i % 2, limit).start({ browser })));
    assert.equal(results.filter(r => r.status === "opened").length, 3, results.map(r => r.status).join());
    assert.deepEqual([(await rows()).length, await admissions()], [3, 3]);
    const at = async offset => {
      const login = service(0, { ...limit, ...later(offset) });
      return (await login.start(await login.bootstrap())).status;
    };
    assert.equal(await at(299_999), "limited");
    assert.equal(await at(300_000), "opened");
  });

  await t.test("the second opening waits for the first before counting", async () => {
    await fresh();
    const release = holding(stores[0]);
    const one = { admissionLimit: 1 };
    const [a, b] = await Promise.all([service().bootstrap(), service().bootstrap()]);
    const first = service(0, one).start(a);
    await until(() => stores[0].held);
    let done = false;
    const second = service(1, one).start(b).finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false, "did not wait for the gate");
    release();
    assert.deepEqual([(await first).status, (await second).status], ["opened", "limited"]);
  });

  /** Holds this environment's opening gate in another session; run() starts once a waiter queues. */
  async function heldGate(run, atRelease) {
    const gate = await checkout(owner);
    const waiters = async () => Number((await query(owner,
      "SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n);
    try {
      await gate.client.query("BEGIN");
      await gate.client.query("SELECT pg_advisory_xact_lock(hashtext('account_synthetic.oidc_open'), hashtext('test'))");
      const pending = run();
      for (let i = 0; i < 500 && await waiters() === 0; i++) await delay(10);
      assert.equal(await waiters(), 1, "the opening did not wait for the gate");
      atRelease();
      await gate.client.query("COMMIT");
      return await pending;
    } finally {
      gate.done();
    }
  }

  await t.test("a browser value that expires while the gate is held opens nothing", async () => {
    // start() reads the value, waits for the gate, and the clock reaches its exact
    // expiry before deciding: the value is judged again under the lock.
    await fresh();
    let clock = NOW;
    const timed = { now: () => clock };
    const late = await service(0, timed).bootstrap();
    assert.deepEqual(await heldGate(() => service(0, timed).start(late), () => { clock = NOW + 300_000; }),
      { status: "stale" });
    assert.deepEqual([(await rows()).length, await admissions()], [0, 0]);
    // A value issued at that instant, through the same held gate, opens and is stamped after the wait.
    const fresh2 = await service(0, timed).bootstrap();
    const opened2 = await heldGate(() => service(1, timed).start(fresh2), () => { clock = NOW + 599_999; });
    assert.equal(opened2.status, "opened");
    assert.deepEqual([(await rows()).length, await admissions(), Number((await row(fresh2.browser)).expires)],
      [1, 1, NOW + 899_999]);
  });

  await t.test("expired secrets are erased and old rows removed by the next opening or a purge", async () => {
    for (const trigger of ["start", "purge"]) {
      await fresh();
      const old = await opened();
      const run = async offset => {
        const login = service(0, later(offset));
        if (trigger === "purge") return login.purge();
        await login.start(await login.bootstrap());
      };
      await run(299_999);
      assert.notEqual((await row(old.browser)).nonce, null, trigger);
      await run(300_000);
      assert.deepEqual([(await row(old.browser)).nonce, (await row(old.browser)).verifier], [null, null], trigger);
      await run(359_999);
      assert.notEqual(await row(old.browser), null);
      await run(360_000);
      assert.equal(await row(old.browser), null, trigger);
      assert.equal(Number((await query(owner, `SELECT count(*)::text AS n FROM ${ADMISSIONS}
        WHERE expires_at <= $1`, [NOW + 300_000])).rows[0].n), 0, trigger);
    }
  });

  await t.test("an unknown commit fails closed", async () => {
    for (const lose of ["before", "after"]) {
      await fresh();
      const { browser } = await service().bootstrap();
      stores[0].lose = lose;
      await assert.rejects(service().start({ browser }), unavailable);
      stores[0].lose = null;
      // Either nothing was opened, or the state exists and nobody holds it.
      assert.equal((await service().start({ browser })).status, lose === "before" ? "opened" : "busy");

      await fresh();
      const login = await opened();
      stores[0].lose = lose;
      await assert.rejects(service().complete(login), unavailable);
      assert.equal(provider.exchanges.length, 0, "exchanged without a committed claim");
      stores[0].lose = null;
      assert.equal((await service().complete(login)).status, lose === "before" ? "verified" : "failed");
    }
  });

  await t.test("a lost consume is unavailable and the state is not reusable", async () => {
    await fresh();
    const login = await opened();
    provider.behaviour = async () => { stores[0].lose = "after"; return { issuer: "https://accounts.google.com", sub: "s" }; };
    await assert.rejects(service().complete(login), unavailable);
    stores[0].lose = null;
    provider.behaviour = null;
    assert.deepEqual(await service().complete(login), { status: "failed" });
  });

  await t.test("a held lock is unavailable and writes nothing", async () => {
    await fresh();
    const login = await opened();
    const before = await rows();
    const { client, done } = await checkout(owner);
    try {
      await client.query("BEGIN");
      await client.query(`SELECT 1 FROM ${LOGINS} FOR UPDATE`);
      await assert.rejects(service(0, { timeoutMs: 200 }).complete(login), unavailable);
      await assert.rejects(service().complete(login), unavailable);
    } finally {
      done(true);
    }
    await delay(300);
    assert.deepEqual(await rows(), before);
  });

  await t.test("state, claims and the window survive a restart", async () => {
    await fresh();
    const spent = await opened();
    await service().complete(spent);
    const waiting = await opened();
    await Promise.all([...pools].map(pool => pool.end()));
    pools.clear();
    cluster.restart();
    owner = track(cluster.pool(4));
    connect();
    assert.deepEqual(await service().complete(spent), { status: "failed" });
    const login = service(0, { admissionLimit: 2 });
    assert.equal((await login.start(await login.bootstrap())).status, "limited");
    assert.equal((await service(1).complete(waiting)).status, "verified");
  });

  /** The D1 opening and claim statements over real SQLite, and this store. Not D1. */
  await t.test("openings and claims decide like the D1 statements", async () => {
    await fresh();
    const sqlite = new DatabaseSync(":memory:");
    for (const file of ["0002_google_login.sql", "0007_login_admission.sql"]) {
      sqlite.exec(await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8"));
    }
    const prepare = (sql, args = []) => ({ bind: (...next) => prepare(sql, next),
      run: () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
      first: async () => sqlite.prepare(sql).get(...args) ?? null });
    const db = { prepare, batch: async list => list.map(statement => statement.run()) };
    const worker = await readFile(new URL("../src/account-worker.mjs", import.meta.url), "utf8");
    const claimSql = worker.match(/const login = await db\.prepare\(`(UPDATE account_google_logins SET claimed = 1[^`]*)`\)/)[1];
    const browsers = {};
    // a, b and c live until 300000; d and e were issued later and live longer.
    for (const [name, issued] of [["a", 0], ["b", 0], ["c", 0], ["d", 250_000], ["e", 250_000]]) {
      browsers[name] = (await service(0, later(issued)).bootstrap()).browser;
    }
    const states = {};
    const script = [["open", "a", 0], ["open", "a", 1], ["open", "b", 2], ["open", "c", 3], ["claim", "b", 4, "a"],
      ["claim", "a", 5, "a", "wrong"], ["claim", "a", 6, "a"], ["claim", "a", 7, "a"], ["open", "a", 8], ["open", "d", 299_999],
      ["open", "c", 300_001], ["open", "d", 300_002], ["open", "e", 300_003], ["claim", "d", 300_004, "d"],
      ["claim", "b", 300_005, "b"]];
    const seen = new Set();
    for (const [action, name, offset, stateOf, priorName] of script) {
      const browser = browsers[name], at = NOW + offset;
      const flow = service(0, { admissionLimit: 2, now: () => at });
      let actual, expected;
      if (action === "open") {
        const result = await flow.start({ browser });
        actual = result.status;
        // The Worker refuses a browser value past its lifetime before the batch.
        expected = offset >= 300_000 && ["a", "b", "c"].includes(name) ? "stale" : await openLoginState(db, { environment: "test",
          browser: sha(browser), at, limit: 2, state: result.location ? sha(state(result.location)) : sha("unused"),
          nonce: "n", verifier: "v", prior: null });
        if (result.location) states[name] = result.location;
      } else {
        const location = states[stateOf];
        const priorTokenHash = priorName ? sha(priorName) : null;
        const verified = location ? (await flow.complete({ browser, priorTokenHash,
          callback: provider.callback(location) })).status === "verified" : false;
        const claimedRow = location && sqlite.prepare(claimSql)
          .get("test", sha(browser), sha(state(location)), priorTokenHash, at);
        actual = verified ? "claimed" : "refused";
        expected = claimedRow ? "claimed" : "refused";
      }
      assert.equal(actual, expected, [action, name, offset].join(" "));
      seen.add(actual);
    }
    assert.deepEqual([...seen].sort(), ["busy", "claimed", "limited", "opened", "refused", "stale"]);
  });

  await t.test("the verified result is what the sign-in core accepts", async () => {
    await fresh();
    await query(owner, "TRUNCATE account_synthetic.accounts CASCADE");
    const login = await opened();
    let verified = null;
    const signIn = createAccountSignIn({ environment: "test", now: () => NOW, enabled: true,
      policy: { stock: 1, window: 1, windowMs: 1000 }, store: createPgAccountSignInStore({ pool: owner }),
      verifier: { verify: async callback => {
        verified ??= await service().complete({ ...login, callback });
        return verified.status === "verified" ? verified : null;
      } } });
    const request = { proof: login.callback, tokenHash: sha("token"), csrfHash: sha("csrf") };
    assert.deepEqual(await signIn.signIn(request), { status: "signed_in" });
    assert.deepEqual(await signIn.signIn(request), { status: "signed_in" });
    const counted = await query(owner, "SELECT count(*)::text AS n FROM account_synthetic.account_sessions");
    assert.equal(counted.rows[0].n, "1");
  });

  await t.test("the login role cannot reach accounts or sessions, and nothing is left open", async () => {
    for (const sql of ["SELECT 1 FROM account_synthetic.accounts", "SELECT 1 FROM account_synthetic.account_sessions",
      `UPDATE ${ADMISSIONS} SET expires_at = 0`, `TRUNCATE ${LOGINS}`]) {
      await assert.rejects(query(readOnlyRole(raw[0], "account_login"), sql), { code: "42501" }, sql);
    }
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
