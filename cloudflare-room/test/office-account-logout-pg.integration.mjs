// Logout on a real private PostgreSQL: two pools, lock order races, unknown commits.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { IDLE_MS } from "../src/account-workspace-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { CASES, VIEWER, logouter, proof, revokedAt } from "./contracts/account-logout-cases.mjs";
import { VIEWER as SCOPED, idleOf, refresher } from "./contracts/account-refresh-cases.mjs";
import { NOW, ROWS, seed } from "./contracts/account-read-cases.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const unavailable = { code: "E_ACCOUNT_UNAVAILABLE", status: 503 };
const table = name => "account_synthetic." + name;
const where = (key, from = 0) => Object.keys(key).map((name, i) => `${name} = $${from + i + 1}`).join(" AND ");

/** Holds the first statement that starts with `verb`, so a test can act meanwhile. */
function pausing(pool, verb) {
  const gate = { reached: false, resume: null };
  const paused = new Promise(resolve => { gate.resume = resolve; });
  return { gate, pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (!gate.reached && sql.startsWith(verb)) {
          gate.reached = true;
          await paused;
        }
        return client.query(sql, values);
      } };
  } } };
}
async function until(condition) {
  for (let i = 0; i < 500 && !await condition(); i++) await delay(10);
  assert.ok(await condition(), "Condition was not reached");
}

test("account logout on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  let down = false;
  t.after(async () => {
    try {
      if (down) cluster.start();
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
  const schema = await readFile(new URL("../schema/office-account-read-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  // The writer may change one column of sessions. PostgreSQL also asks for an
  // update privilege on some column of every row-locked table.
  await query(owner, "CREATE ROLE account_writer NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_writer");
  await query(owner, "GRANT SELECT ON ALL TABLES IN SCHEMA account_synthetic TO account_writer");
  await query(owner, "GRANT UPDATE (idle_expires_at) ON account_synthetic.account_sessions TO account_writer");
  for (const name of ["accounts", "account_memberships", "account_workspace_mappings", "account_room_projections"]) {
    await query(owner, `GRANT UPDATE (environment) ON ${table(name)} TO account_writer`);
  }

  // Logout needs one more column of sessions; the accounts grant exists for its row lock.
  await query(owner, "CREATE ROLE account_logout NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_logout");
  await query(owner, `GRANT SELECT ON ${table("account_sessions")}, ${table("accounts")} TO account_logout`);
  await query(owner, `GRANT UPDATE (revoked_at) ON ${table("account_sessions")} TO account_logout`);
  await query(owner, `GRANT UPDATE (environment) ON ${table("accounts")} TO account_logout`);

  let writers, stores, ending, logoutStores;
  const connectWriters = () => {
    writers = [track(cluster.pool()), track(cluster.pool())];
    stores = writers.map(pool => createPgAccountRefreshStore({ pool: readOnlyRole(pool, "account_writer") }));
    ending = [track(cluster.pool()), track(cluster.pool())];
    logoutStores = ending.map(pool => createPgAccountLogoutStore({ pool: readOnlyRole(pool, "account_logout") }));
  };
  connectWriters();
  const driver = {
    store: via => logoutStores[via],
    insert: (name, row) => query(owner, `INSERT INTO ${table(name)} (${Object.keys(row)}) VALUES (${
      Object.keys(row).map((_, i) => "$" + (i + 1))})`, Object.values(row)),
    update: (name, key, changes) => query(owner, `UPDATE ${table(name)} SET ${Object.keys(changes)
      .map((column, i) => `${column} = $${Object.keys(key).length + i + 1}`)} WHERE ${where(key)}`,
    [...Object.values(key), ...Object.values(changes)]),
    async session(tokenHash) {
      return (await query(owner, `SELECT * FROM ${table("account_sessions")} WHERE environment = 'test' AND token_hash = $1`,
        [tokenHash])).rows[0] ?? null;
    },
    async dump() {
      const all = {};
      for (const name of Object.keys(ROWS)) {
        all[name] = (await query(owner, `SELECT to_jsonb(r)::text || xmin::text AS row FROM ${table(name)} AS r ORDER BY 1`)).rows;
      }
      return all;
    },
    async restart() {
      await Promise.all([...pools].map(pool => pool.end()));
      pools.clear();
      cluster.restart();
      owner = track(cluster.pool(4));
      connectWriters();
    },
  };
  const fresh = async () => {
    await query(owner, `TRUNCATE ${Object.keys(ROWS).map(table)}`);
    await seed(driver);
  };

  // The refresh side of the same database, for races between the two writers.
  const refreshing = via => refresher({ store: () => stores[via] });
  const overPool = pool => logouter({ store: () => createPgAccountLogoutStore({ pool }) });
  const role = () => readOnlyRole(ending[0], "account_logout");

  for (const [name, run] of CASES) {
    await t.test("account logout: " + name, async () => {
      await query(owner, `TRUNCATE ${Object.keys(ROWS).map(table)}`);
      await run(driver);
    });
  }

  await t.test("the logout role cannot delete, retarget or touch other columns", async () => {
    for (const sql of [`DELETE FROM ${table("account_sessions")}`, `UPDATE ${table("account_sessions")} SET idle_expires_at = 1`,
      `UPDATE ${table("account_sessions")} SET csrf_hash = token_hash`, `UPDATE ${table("accounts")} SET revoked_at = NULL`,
      `SELECT 1 FROM ${table("account_memberships")}`]) {
      await assert.rejects(query(role(), sql), { code: "42501" }, sql);
    }
  });

  await t.test("the store itself never overwrites an earlier revocation", async () => {
    await fresh();
    const forced = () => ({ value: { status: "logged_out" }, revokeAt: NOW + 99 });
    await assert.rejects(logoutStores[0].revoke({ environment: "test", tokenHash: proof("revoked").tokenHash }, forced));
    assert.equal(await revokedAt(driver, "revoked"), 0);
  });

  await t.test("a refresh holding the lock finishes first, then the logout revokes", async () => {
    await fresh();
    await driver.update("account_sessions", { environment: "test", token_hash: VIEWER.tokenHash }, { idle_expires_at: NOW + 1000 });
    const { gate, pool } = pausing(readOnlyRole(writers[0], "account_writer"), "COMMIT");
    const refresh = refresher({ store: () => createPgAccountRefreshStore({ pool }) }).readWorkspaceAndRefresh(SCOPED);
    await until(() => gate.reached);
    let settled = false;
    const logout = logouter(driver, 1).logout(VIEWER).finally(() => { settled = true; });
    await delay(150);
    assert.equal(settled, false, "did not wait for the refresh");
    gate.resume();
    assert.equal((await refresh).status, "ok");
    assert.equal((await logout).status, "logged_out");
    assert.deepEqual([await idleOf(driver), await revokedAt(driver)], [NOW + IDLE_MS, NOW]);
  });

  await t.test("a refresh that waits behind a logout is denied and writes nothing", async () => {
    await fresh();
    await driver.update("account_sessions", { environment: "test", token_hash: VIEWER.tokenHash }, { idle_expires_at: NOW + 1000 });
    const { gate, pool } = pausing(role(), "COMMIT");
    const logout = overPool(pool).logout(VIEWER);
    await until(() => gate.reached);
    let settled = false;
    const refresh = refreshing(1).readWorkspaceAndRefresh(SCOPED).finally(() => { settled = true; });
    await delay(150);
    assert.equal(settled, false, "did not wait for the logout");
    // Another device is not held up by this session's lock.
    assert.equal((await refreshing(0).readWorkspaceAndRefresh(
      { ...SCOPED, tokenHash: proof("second-device", "viewer").tokenHash })).status, "ok");
    gate.resume();
    assert.equal((await logout).status, "logged_out");
    assert.equal((await refresh).status, "unauthenticated");
    assert.deepEqual([await idleOf(driver), await revokedAt(driver)], [NOW + 1000, NOW]);
  });

  await t.test("a change committed while the logout waits is what it judges", async () => {
    for (const change of [`UPDATE ${table("accounts")} SET revoked_at = 1 WHERE environment = 'test' AND account_id = 'viewer'`,
      `UPDATE ${table("account_sessions")} SET revoked_at = 7 WHERE environment = 'test' AND token_hash = '${VIEWER.tokenHash}'`,
      `UPDATE ${table("account_sessions")} SET csrf_hash = token_hash WHERE environment = 'test' AND token_hash = '${VIEWER.tokenHash}'`]) {
      await fresh();
      const { client: changer, done } = await checkout(owner);
      try {
        await changer.query("BEGIN");
        await changer.query(change);
        let settled = false;
        const logout = logouter(driver).logout(VIEWER).finally(() => { settled = true; });
        await delay(150);
        assert.equal(settled, false, change);
        await changer.query("COMMIT");
        assert.equal((await logout).status, change.includes("csrf_hash") ? "forbidden" : "unauthenticated", change);
        assert.equal(await revokedAt(driver), change.includes("revoked_at = 7") ? 7 : null);
      } finally {
        done(true);
      }
    }
  });

  await t.test("a deadline that passes while waiting for the lock denies", async () => {
    await fresh();
    const { client: holder, done } = await checkout(owner);
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM ${table("account_sessions")} FOR UPDATE`);
      let clock = NOW;
      const logout = logouter(driver, 0, { now: () => clock }).logout(VIEWER);
      await delay(150);
      clock = NOW + 3600000;
      await holder.query("COMMIT");
      assert.equal((await logout).status, "unauthenticated");
      assert.equal(await revokedAt(driver), null);
    } finally {
      done(true);
    }
  });

  await t.test("lock timeout, caller deadline and a failing write leave the session as it was", async () => {
    await fresh();
    const before = await driver.dump();
    for (const timeoutMs of [5000, 300]) {
      const { client: holder, done } = await checkout(owner);
      try {
        await holder.query("BEGIN");
        await holder.query(`LOCK TABLE ${table("accounts")} IN ACCESS EXCLUSIVE MODE`);
        await assert.rejects(logouter(driver, 0, { timeoutMs }).logout(VIEWER), unavailable);
      } finally {
        done(true);
      }
      await delay(300);
      assert.deepEqual(await driver.dump(), before);
    }
    await query(owner, `CREATE FUNCTION account_synthetic.refuse() RETURNS trigger LANGUAGE plpgsql
      AS 'BEGIN RAISE EXCEPTION ''synthetic refusal''; END'`);
    await query(owner, `CREATE TRIGGER refuse AFTER UPDATE ON ${table("account_sessions")}
      FOR EACH ROW EXECUTE FUNCTION account_synthetic.refuse()`);
    await assert.rejects(logouter(driver).logout(VIEWER), unavailable);
    assert.deepEqual(await driver.dump(), before);
    await query(owner, `DROP TRIGGER refuse ON ${table("account_sessions")}`);
  });

  /** The connection is lost around COMMIT: after it reached the server, or before. */
  const losingCommit = sent => ({ async connect() {
    const client = await role().connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (sql !== "COMMIT") return client.query(sql, values);
        if (sent) await client.query(sql, values);
        throw new Error("Connection terminated unexpectedly");
      } };
  } });

  await t.test("an unknown commit is reported as unavailable, and a repeat settles it", async () => {
    await fresh();
    await assert.rejects(overPool(losingCommit(false)).logout(VIEWER), unavailable);
    assert.equal(await revokedAt(driver), null);
    await assert.rejects(overPool(losingCommit(true)).logout(VIEWER), unavailable);
    assert.equal(await revokedAt(driver), NOW);
    const rows = await driver.dump();
    assert.equal((await logouter(driver).logout(VIEWER)).status, "unauthenticated");
    assert.deepEqual(await driver.dump(), rows);
  });

  await t.test("an outage denies; the same pools recover and finish the logout", async () => {
    await fresh();
    const logout = logouter(driver);
    assert.equal((await logout.logout(proof("second-device", "viewer"))).status, "logged_out");
    cluster.stop();
    down = true;
    for (let i = 0; i < 2; i++) await assert.rejects(logout.logout(VIEWER), unavailable);
    cluster.start();
    down = false;
    await delay(50);
    let result;
    for (let i = 0; i < 10 && !result; i++) result = await logout.logout(VIEWER).catch(() => undefined);
    assert.equal(result?.status, "logged_out");
    assert.equal(await revokedAt(driver, "second-device"), NOW);
  });

  await t.test("nothing is left open", async () => {
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
