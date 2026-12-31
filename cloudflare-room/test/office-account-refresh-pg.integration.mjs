// The refresh on a real private PostgreSQL: two pools, revocation races, outage.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { IDLE_MS } from "../src/account-workspace-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { CASES, VIEWER, VIEWER_SESSION, idleOf, refresher } from "./contracts/account-refresh-cases.mjs";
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

test("account refresh on a real PostgreSQL", async t => {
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

  let writers, stores;
  const connectWriters = () => {
    writers = [track(cluster.pool()), track(cluster.pool())];
    stores = writers.map(pool => createPgAccountRefreshStore({ pool: readOnlyRole(pool, "account_writer") }));
  };
  connectWriters();
  const driver = {
    store: via => stores[via],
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

  for (const [name, run] of CASES) {
    await t.test("account refresh: " + name, async () => {
      await query(owner, `TRUNCATE ${Object.keys(ROWS).map(table)}`);
      await run(driver);
    });
  }

  await t.test("the writer role cannot revoke, restore, promote or retarget", async () => {
    for (const sql of ["UPDATE account_synthetic.account_sessions SET revoked_at = NULL",
      "UPDATE account_synthetic.account_sessions SET expires_at = expires_at + 1",
      "UPDATE account_synthetic.account_memberships SET role = 'owner'",
      "UPDATE account_synthetic.account_workspace_mappings SET room_id = 'room-b'",
      "UPDATE account_synthetic.accounts SET revoked_at = NULL", "DELETE FROM account_synthetic.account_sessions"]) {
      await assert.rejects(query(readOnlyRole(writers[0], "account_writer"), sql), { code: "42501" }, sql);
    }
  });

  const MEMBER = { environment: "test", office_id: "office-a", account_id: "viewer" };
  const changes = [
    ["account revocation", "unauthenticated", `UPDATE ${table("accounts")} SET revoked_at = 1 WHERE environment = 'test' AND account_id = 'viewer'`],
    ["session revocation", "unauthenticated", `UPDATE ${table("account_sessions")} SET revoked_at = 1 WHERE ${where(VIEWER_SESSION)}`,
      Object.values(VIEWER_SESSION)],
    ["membership revocation", "forbidden", `UPDATE ${table("account_memberships")} SET revoked_at = 1 WHERE ${where(MEMBER)}`,
      Object.values(MEMBER)],
    ["mapping retarget", "forbidden", `UPDATE ${table("account_workspace_mappings")} SET room_id = 'room-unmapped'
      WHERE environment = 'test' AND office_id = 'office-a'`],
    ["mapping removal", "forbidden", `DELETE FROM ${table("account_workspace_mappings")} WHERE environment = 'test' AND office_id = 'office-a'`],
  ];

  for (const [name, status, sql, values] of changes) {
    await t.test(`${name} committed while a refresh waits: denied and not extended`, async () => {
      await fresh();
      // Low enough that an approved refresh would certainly move it.
      await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1 });
      const { client: changer, done } = await checkout(owner);
      try {
        await changer.query("BEGIN");
        await changer.query(sql, values);
        let settled = false;
        const pending = refresher(driver).readWorkspaceAndRefresh(VIEWER).finally(() => { settled = true; });
        await delay(150);
        assert.equal(settled, false, "did not wait for the change");
        await changer.query("COMMIT");
        assert.equal((await pending).status, status);
        assert.equal(await idleOf(driver), NOW + 1);
      } finally {
        done(true);
      }
    });

    await t.test(`${name} during a locked refresh: waits for the commit, then denies`, async () => {
      await fresh();
      await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1 });
      const { gate, pool } = pausing(readOnlyRole(writers[0], "account_writer"), "COMMIT");
      const pending = refresher({ store: () => createPgAccountRefreshStore({ pool }) }).readWorkspaceAndRefresh(VIEWER);
      await until(() => gate.reached);
      let changed = false;
      const change = query(owner, sql, values).then(() => { changed = true; });
      await delay(150);
      assert.equal(changed, false, "the change did not wait");
      gate.resume();
      assert.equal((await pending).status, "ok");
      await change;
      const row = await driver.session(VIEWER.tokenHash);
      assert.equal(Number(row.idle_expires_at), NOW + IDLE_MS);
      assert.equal((await refresher(driver, 1).readWorkspaceAndRefresh(VIEWER)).status, status);
      // Nothing came back to life.
      assert.deepEqual(await driver.session(VIEWER.tokenHash), row);
    });
  }

  await t.test("the clock is read after the lock: a deadline that passes while waiting denies", async () => {
    await fresh();
    await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1000 });
    const { client: holder, done } = await checkout(owner);
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM ${table("account_sessions")} WHERE ${where(VIEWER_SESSION)} FOR UPDATE`,
        Object.values(VIEWER_SESSION));
      let clock = NOW;
      const pending = refresher(driver, 0, { now: () => clock }).readWorkspaceAndRefresh(VIEWER);
      await delay(150);
      clock = NOW + 1000;
      await holder.query("COMMIT");
      assert.equal((await pending).status, "unauthenticated");
      assert.equal(await idleOf(driver), NOW + 1000);
    } finally {
      done(true);
    }
  });

  await t.test("lock timeout and caller deadline deny and write nothing, even later", async () => {
    await fresh();
    await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1 });
    const before = await driver.dump();
    for (const timeoutMs of [5000, 300]) {
      const { client: holder, done } = await checkout(owner);
      try {
        await holder.query("BEGIN");
        await holder.query(`LOCK TABLE ${table("account_workspace_mappings")} IN ACCESS EXCLUSIVE MODE`);
        const started = performance.now();
        await assert.rejects(refresher(driver, 0, { timeoutMs }).readWorkspaceAndRefresh(VIEWER), unavailable);
        assert.ok(performance.now() - started < 4000);
      } finally {
        done(true);
      }
      await delay(300);
      assert.deepEqual(await driver.dump(), before);
    }
  });

  await t.test("a failing write rolls back and denies", async () => {
    await fresh();
    await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1 });
    await query(owner, `CREATE FUNCTION account_synthetic.refuse() RETURNS trigger LANGUAGE plpgsql
      AS 'BEGIN RAISE EXCEPTION ''synthetic refusal''; END'`);
    await query(owner, `CREATE TRIGGER refuse AFTER UPDATE ON ${table("account_sessions")}
      FOR EACH ROW EXECUTE FUNCTION account_synthetic.refuse()`);
    const before = await driver.dump();
    await assert.rejects(refresher(driver).readWorkspaceAndRefresh(VIEWER), unavailable);
    assert.deepEqual(await driver.dump(), before);
    await query(owner, `DROP TRIGGER refuse ON ${table("account_sessions")}`);
  });

  await t.test("an outage denies; the same pools recover and nothing is lost", async () => {
    await fresh();
    await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1 });
    const refresh = refresher(driver);
    assert.equal((await refresh.readWorkspaceAndRefresh(VIEWER)).status, "ok");
    cluster.stop();
    down = true;
    for (let i = 0; i < 2; i++) await assert.rejects(refresh.readWorkspaceAndRefresh(VIEWER), unavailable);
    cluster.start();
    down = false;
    await delay(50);
    let result;
    for (let i = 0; i < 10 && !result; i++) result = await refresh.readWorkspaceAndRefresh(VIEWER).catch(() => undefined);
    assert.equal(result?.status, "ok");
    assert.equal(await idleOf(driver), NOW + IDLE_MS);
  });

  await t.test("nothing is left open", async () => {
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
