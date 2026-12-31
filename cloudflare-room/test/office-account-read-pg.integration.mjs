// The account read scenarios on a real private PostgreSQL with separate pools.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createOfficeRoomAuthTaskPgFixture, createSyntheticRoomContextSource } from "../src/office-room-task-pg-fixture.mjs";
import { CASES, NOW, ROWS, hash, repository, seed } from "./contracts/account-read-cases.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const unavailable = { code: "E_ACCOUNT_UNAVAILABLE", status: 503 };
const viewer = { tokenHash: hash("viewer"), accountId: "viewer", officeId: "office-a", roomId: "room-a" };

test("account read on a real PostgreSQL", async t => {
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
  let owner = track(cluster.pool(2));

  await t.test("a database without the schema denies", async () => {
    const source = createPgAccountReadSource({ pool: owner });
    await assert.rejects(repository({ source: () => source }).readWorkspace(viewer), unavailable);
  });

  const schema = await readFile(new URL("../schema/office-account-read-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  await query(owner, "CREATE ROLE account_reader NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_reader");
  await query(owner, "GRANT SELECT ON ALL TABLES IN SCHEMA account_synthetic TO account_reader");

  let readers, sources;
  const connectReaders = () => {
    readers = [track(cluster.pool()), track(cluster.pool())];
    sources = readers.map(pool => createPgAccountReadSource({ pool: readOnlyRole(pool) }));
  };
  connectReaders();
  const startedAt = async () => (await query(owner, "SELECT pg_postmaster_start_time()::text AS at")).rows[0].at;
  const where = key => Object.keys(key).map((name, i) => `${name} = $${i + 1}`).join(" AND ");
  const table = name => "account_synthetic." + name;
  const driver = {
    source: via => sources[via],
    insert: (name, row) => query(owner, `INSERT INTO ${table(name)} (${Object.keys(row)}) VALUES (${
      Object.keys(row).map((_, i) => "$" + (i + 1))})`, Object.values(row)),
    update: (name, key, changes) => {
      const set = Object.keys(changes).map((column, i) => `${column} = $${Object.keys(key).length + i + 1}`);
      return query(owner, `UPDATE ${table(name)} SET ${set} WHERE ${where(key)}`,
        [...Object.values(key), ...Object.values(changes)]);
    },
    remove: (name, key) => query(owner, `DELETE FROM ${table(name)} WHERE ${where(key)}`, Object.values(key)),
    async dump() {
      const all = {};
      for (const name of Object.keys(ROWS)) {
        all[name] = (await query(owner, `SELECT to_jsonb(r)::text || xmin::text AS row FROM ${table(name)} AS r ORDER BY 1`)).rows;
      }
      return all;
    },
    // A planned restart: no pool or source survives it, so what is read back
    // afterwards comes from a new server process and new connections.
    async restart() {
      const before = await startedAt();
      await Promise.all([...pools].map(pool => pool.end()));
      pools.clear();
      cluster.restart();
      owner = track(cluster.pool(2));
      connectReaders();
      assert.notEqual(await startedAt(), before);
    },
    async reset() {
      await query(owner, `TRUNCATE ${Object.keys(ROWS).map(table)}`);
    },
  };

  for (const [name, run] of CASES) {
    await t.test("account read: " + name, async () => {
      await driver.reset();
      await run(driver);
    });
  }

  await t.test("the reader cannot write, and the read transaction is read only", async () => {
    for (const sql of ["UPDATE account_synthetic.account_sessions SET revoked_at = NULL",
      "DELETE FROM account_synthetic.accounts", "INSERT INTO account_synthetic.account_offices VALUES ('test','x')"]) {
      await assert.rejects(query(readOnlyRole(readers[0]), sql), { code: "42501" });
    }
    const statements = [];
    const recording = { async connect() {
      const client = await readOnlyRole(readers[1]).connect();
      return { ...client, query: (sql, values) => {
        statements.push(sql.trim().split(/\s+/)[0]);
        return client.query(sql, values);
      } };
    } };
    const source = createPgAccountReadSource({ pool: recording });
    await driver.reset();
    await seed(driver);
    await repository({ source: () => source }).readWorkspace(viewer);
    assert.deepEqual(statements, ["BEGIN", "SET", "SET", "SELECT", "ROLLBACK"]);
  });

  await t.test("a database outage denies, and reading works again afterwards", async () => {
    await driver.reset();
    await seed(driver);
    // Unlike a planned restart, the pools and sources from before stay in use.
    const repo = repository(driver);
    const other = repository(driver, 1);
    assert.equal((await repo.readWorkspace(viewer)).status, "ok");
    assert.equal((await other.readWorkspace(viewer)).status, "ok");
    cluster.stop();
    down = true;
    // At once, so a pool may still hand out a connection that is already dead.
    await assert.rejects(other.readWorkspace(viewer), unavailable);
    for (let i = 0; i < 2; i++) await assert.rejects(repo.readWorkspace(viewer), unavailable);
    await assert.rejects(repo.readSession(viewer), unavailable);
    cluster.start();
    down = false;
    await delay(50);
    // A pooled connection from before the outage may be refused once more.
    let result;
    for (let i = 0; i < 10 && !result; i++) result = await repo.readWorkspace(viewer).catch(() => undefined);
    assert.equal(result?.status, "ok");
  });

  await t.test("a locked table ends in a bounded denial", async () => {
    const { client: locker, done } = await checkout(owner);
    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE account_synthetic.account_sessions IN ACCESS EXCLUSIVE MODE");
      const started = performance.now();
      await assert.rejects(repository(driver).readWorkspace(viewer), unavailable);
      assert.ok(performance.now() - started < 6000);
      await locker.query("ROLLBACK");
    } finally {
      // Destroyed, so a failed assertion cannot leave the lock behind.
      done(true);
    }
    assert.equal((await repository(driver).readWorkspace(viewer)).status, "ok");
  });

  await t.test("an account session is no agent seat grant", async () => {
    const storage = (await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8"));
    for (const sql of storage.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
    const account = await repository(driver).readSession({ tokenHash: hash("viewer") });
    const gate = createOfficeRoomAuthTaskPgFixture({ pool: owner, environment: "test", officeId: "office-syn-a",
      roomId: "room-syn-a", contexts: createSyntheticRoomContextSource(), now: () => NOW, enabled: true,
      limits: { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50,
        maxAuditEntries: 500 } });
    for (const context of [account, { ...account, kind: "agent", seat: "dot", grantRef: "grant-syn-dot" }]) {
      await assert.rejects(gate.readTask(context, { taskId: "t" }), { status: 403 });
    }
  });

  await t.test("nothing is left open", async () => {
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
