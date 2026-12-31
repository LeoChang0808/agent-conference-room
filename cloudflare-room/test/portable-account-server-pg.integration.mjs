// Real loopback HTTP over the account services on a real private PostgreSQL.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { IDLE_MS } from "../src/account-workspace-read.mjs";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { NOW, ROWS } from "./contracts/account-read-cases.mjs";
import { FETCH, OK, SCOPE, call, get, logout, seedHttp, tokenHash, unintended } from "./support/account-http.mjs";
import { checkout, query } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

/** A pool that can hold or lose one COMMIT. */
function steerable(pool) {
  const control = { hold: null, held: false, lose: false };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (sql !== "COMMIT") return client.query(sql, values);
        if (control.hold) { control.held = true; await control.hold; }
        const result = await client.query(sql, values);
        if (control.lose) throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}
async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await delay(10);
  assert.ok(condition(), "Condition was not reached");
}

test("portable account HTTP on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set(), servers = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      await Promise.all([...servers].map(server => server.close()));
      await Promise.all([...pools].map(pool => pool.end()));
    } finally {
      await cluster.remove();
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  const owner = track(cluster.pool(4));
  const schema = await readFile(new URL("../schema/office-account-read-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);

  const reading = track(cluster.pool()), refreshing = steerable(track(cluster.pool())), ending = steerable(track(cluster.pool()));
  const table = "account_synthetic.account_sessions";
  const row = async name => (await query(owner, `SELECT idle_expires_at::text AS idle, revoked_at::text AS revoked
    FROM ${table} WHERE environment = 'test' AND token_hash = $1`, [tokenHash(name)])).rows[0];
  const driver = { insert: (name, values) => query(owner, `INSERT INTO account_synthetic.${name} (${Object.keys(values)})
    VALUES (${Object.keys(values).map((_, i) => "$" + (i + 1))})`, Object.values(values)) };

  async function serve(extra = {}) {
    const common = { environment: "test", now: () => NOW, enabled: true, ...extra.services };
    const server = createPortableAccountServer({ enabled: true, scope: SCOPE, ...extra.server,
      reader: createAccountReadRepository({ source: createPgAccountReadSource({ pool: reading }), ...common }),
      refresher: createAccountSessionRefresh({ store: createPgAccountRefreshStore({ pool: refreshing.pool }), ...common }),
      logouter: createAccountLogout({ store: createPgAccountLogoutStore({ pool: ending.pool }), ...common }) });
    servers.add(server);
    return server.start();
  }
  const fresh = async () => {
    refreshing.hold = ending.hold = null;
    refreshing.held = ending.held = refreshing.lose = ending.lose = false;
    await query(owner, `TRUNCATE ${Object.keys(ROWS).map(name => "account_synthetic." + name)}`);
    await seedHttp(driver);
  };
  const holding = control => {
    let release;
    control.hold = new Promise(resolve => { release = resolve; });
    return () => { control.hold = null; release(); };
  };
  const origin = await serve();

  await t.test("read and extend, then logout ends only that session", async () => {
    await fresh();
    const answer = await get(origin, "one");
    assert.deepEqual([answer.status, answer.body], [200, OK]);
    assert.equal((await row("one")).idle, String(NOW + IDLE_MS));
    assert.equal((await logout(origin, "one")).status, 204);
    assert.equal((await get(origin, "one")).status, 401);
    assert.equal((await logout(origin, "one")).status, 401);
    assert.deepEqual([(await get(origin, "two")).status, (await row("two")).revoked], [200, null]);
  });

  await t.test("a cross-site or unmarked request reaches no database and extends nothing", async () => {
    await fresh();
    let connects = 0;
    const counted = pool => ({ connect: () => { connects++; return pool.connect(); } });
    const common = { environment: "test", now: () => NOW, enabled: true };
    const server = createPortableAccountServer({ enabled: true, scope: SCOPE,
      reader: createAccountReadRepository({ source: createPgAccountReadSource({ pool: counted(reading) }), ...common }),
      refresher: createAccountSessionRefresh({ store: createPgAccountRefreshStore({ pool: counted(refreshing.pool) }), ...common }),
      logouter: createAccountLogout({ store: createPgAccountLogoutStore({ pool: counted(ending.pool) }), ...common }) });
    servers.add(server);
    const guarded = await server.start();
    for (const headers of unintended(guarded)) {
      assert.equal((await call(guarded, "/api/workspace", { as: "one", headers })).status, 403, JSON.stringify(headers));
    }
    assert.equal(connects, 0);
    assert.deepEqual(await row("one"), { idle: String(NOW + 1000), revoked: null });
    const answer = await call(guarded, "/api/workspace", { as: "one", headers: FETCH });
    assert.deepEqual([answer.status, answer.body], [200, OK]);
    assert.ok(connects > 0);
    assert.equal((await row("one")).idle, String(NOW + IDLE_MS));
  });

  await t.test("another account, a wrong Origin and a wrong proof change nothing of this one", async () => {
    await fresh();
    assert.equal((await get(origin, "other")).status, 403);
    assert.equal((await logout(origin, "one", { proof: "x".repeat(43) })).status, 403);
    assert.equal((await logout(origin, "one", { headers: { origin: "http://127.0.0.1:1" } })).status, 403);
    assert.deepEqual(await row("one"), { idle: String(NOW + 1000), revoked: null });
    assert.equal((await logout(origin, "other")).status, 204);
    assert.deepEqual([(await row("one")).revoked, (await row("two")).revoked], [null, null]);
  });

  await t.test("a read in progress finishes, then the logout revokes", async () => {
    await fresh();
    const release = holding(refreshing);
    const read = get(origin, "one");
    await until(() => refreshing.held);
    let done = false;
    const end = logout(origin, "one").finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false);
    release();
    assert.equal((await read).status, 200);
    assert.equal((await end).status, 204);
    assert.deepEqual(await row("one"), { idle: String(NOW + IDLE_MS), revoked: String(NOW) });
  });

  await t.test("a read that waits behind a logout is unauthenticated and writes nothing", async () => {
    await fresh();
    const release = holding(ending);
    const end = logout(origin, "one");
    await until(() => ending.held);
    let done = false;
    const read = get(origin, "one").finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false);
    release();
    assert.equal((await end).status, 204);
    assert.equal((await read).status, 401);
    assert.deepEqual(await row("one"), { idle: String(NOW + 1000), revoked: String(NOW) });
  });

  await t.test("many reads against one logout never bring the session back", async () => {
    await fresh();
    const [end, ...reads] = await Promise.all([logout(origin, "one"), ...Array.from({ length: 12 }, () => get(origin, "one"))]);
    assert.equal(end.status, 204);
    assert.ok(reads.every(answer => [200, 401].includes(answer.status)), String(reads.map(answer => answer.status)));
    assert.equal((await row("one")).revoked, String(NOW));
    assert.equal((await get(origin, "one")).status, 401);
  });

  await t.test("an unknown commit is 503 without clearing cookies; a repeat settles it", async () => {
    await fresh();
    ending.lose = true;
    const unknown = await logout(origin, "one");
    assert.deepEqual([unknown.status, unknown.body, unknown.cookies], [503, { error: "unavailable" }, []]);
    assert.equal((await row("one")).revoked, String(NOW));
    ending.lose = false;
    const again = await logout(origin, "one");
    assert.deepEqual([again.status, again.cookies], [401, []]);
  });

  await t.test("a lock that outlasts the request is 503, writes nothing and keeps cookies", async () => {
    await fresh();
    const slow = await serve({ server: { requestTimeoutMs: 1500 }, services: { timeoutMs: 400 } });
    const { client, done } = await checkout(owner);
    try {
      await client.query("BEGIN");
      await client.query(`SELECT 1 FROM ${table} FOR UPDATE`);
      for (const answer of [await get(slow, "one"), await logout(slow, "one")]) {
        assert.deepEqual([answer.status, answer.cookies], [503, []]);
      }
    } finally {
      done(true);
    }
    await delay(300);
    assert.deepEqual(await row("one"), { idle: String(NOW + 1000), revoked: null });
  });

  await t.test("closed servers stop listening and nothing is left open", async () => {
    await Promise.all([...servers].map(server => server.close()));
    servers.clear();
    await assert.rejects(get(origin, "one"));
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
