// The account read scenarios on a real private PostgreSQL with separate pools.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SCOPES } from "../src/core.mjs";
import { createPgAccountOfficeSnapshot } from "../src/office-account-meeting-read-pg.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../src/office-room-meeting-service.mjs";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { createAccountOfficeOwnerReader } from "../src/office-account-read.mjs";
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

  const ownerRoom = (overrides = {}) => createAccountOfficeOwnerReader({
    enabled: true, source: sources[0], environment: "test", officeId: "office-b", roomId: "room-b",
    now: () => NOW, ...overrides,
  });
  const ownerSession = { tokenHash: hash("owner-b") };
  const denied = { available: false };
  await t.test("Office room metadata follows one primary snapshot and active owner membership", async () => {
    await driver.reset();
    await seed(driver);
    const projection = ownerRoom();
    const membership = { environment: "test", office_id: "office-b", account_id: "owner-b" };
    const session = { environment: "test", token_hash: ownerSession.tokenHash };
    const account = { environment: "test", account_id: "owner-b" };
    const before = await driver.dump();
    assert.deepEqual(await projection.read(ownerSession), { available: true,
      room: { synthetic: true, title: "Synthetic B secret", status: "open", revision: 6 } });
    assert.deepEqual(await driver.dump(), before);
    for (const reader of [ownerRoom({ roomId: "room-a" }), ownerRoom({ officeId: "office-a", roomId: "room-a" })]) {
      assert.deepEqual(await reader.read(ownerSession), denied);
    }
    assert.deepEqual(await projection.read({ tokenHash: hash("viewer") }), denied);
    assert.deepEqual(await projection.read({ tokenHash: hash("foreign") }), denied);
    for (const role of ["member", "viewer", "owner"]) {
      await driver.update("account_memberships", membership, { role, revoked_at: role === "owner" ? NOW : null });
      assert.deepEqual(await projection.read(ownerSession), denied);
    }
    await driver.update("account_memberships", membership, { revoked_at: null });
    for (const [table, key] of [["accounts", account], ["account_sessions", session]]) {
      await driver.update(table, key, { revoked_at: NOW });
      assert.deepEqual(await projection.read(ownerSession), denied);
      await driver.update(table, key, { revoked_at: null });
    }
    assert.deepEqual(await ownerRoom({ now: () => NOW + 3600000 }).read(ownerSession), denied);
    await driver.remove("account_workspace_mappings", { environment: "test", office_id: "office-b" });
    assert.deepEqual(await projection.read(ownerSession), denied);
  });

  await t.test("Account owner and redacted meeting are read by one authoritative statement", async () => {
    await driver.reset();
    await seed(driver);
    const scope = { environment: "test", officeId: "office-syn-owner", roomId: "room-syn-owner" };
    const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
    await query(owner, "GRANT USAGE ON SCHEMA office_synthetic TO account_reader");
    await query(owner, "GRANT SELECT ON office_synthetic.room_records TO account_reader");
    const accountScope = { environment: "test", office_id: scope.officeId };
    const membership = { ...accountScope, account_id: "owner-b" };
    await driver.insert("account_offices", accountScope);
    await driver.insert("account_memberships", { ...membership, role: "owner" });
    await driver.insert("account_room_projections", { ...accountScope, room_id: scope.roomId,
      title: "private Account title", status: "open", revision: 1, synthetic: 1 });
    await driver.insert("account_workspace_mappings", { ...accountScope, room_id: scope.roomId });

    const contexts = createSyntheticMeetingContextSource();
    const op = contexts.issue({ ...scope, kind: "operator" });
    const service = createSyntheticMeetingService({ ...scope, contexts, enabled: true, now: () => NOW,
      openStore: scope => createPgRoomStoragePort({ ...scope, pool: owner }) });
    const { id: meetingId } = await service.initialize(op, {
      title: "private title", context: "private context", tasks: {}, confirm: true, synthetic: true,
    });
    await service.operate(op, "open", { roomId: meetingId, confirm: true });
    const grantId = "00000000-0000-0000-0000-000000000005";
    const dot = contexts.issue({ ...scope, kind: "agent", seat: "dot", grantId, userId: "1234", approvedAt: NOW, scopes: SCOPES });
    await service.agent(dot, "request_access", { roomId: meetingId });
    await service.operate(op, "approve", { roomId: meetingId, grantId, confirm: true });
    await service.agent(dot, "submit", { roomId: meetingId, phase: "proposal", text: "private answer" });

    const base = readOnlyRole(readers[0]);
    const statements = [];
    const pool = { async connect() {
      const client = await base.connect();
      return { ...client, query(sql, params) {
        statements.push(sql.trim());
        return client.query(sql, params);
      } };
    } };
    const options = { ...scope, meetingId, pool, enabled: true, now: () => NOW };
    const read = createPgAccountOfficeSnapshot(options).read;
    const token = ownerSession.tokenHash;
    const raw = () => query(owner, "SELECT value::text AS value, xmin::text FROM office_synthetic.room_records");
    const prior = await driver.dump();
    const priorRoom = await raw();
    assert.deepEqual(await read(token), { available: true, meeting: {
      open: true, phase: "proposal", counts: { proposal: 1, review: 0, revision: 0 },
      seats: { dot: "approved", claude: "not_requested", grok: "not_requested" },
    }, task: null, quota: [] });
    assert.deepEqual(statements.map(sql => sql.split(/\s+/)[0]), ["BEGIN", "SET", "SET", "SELECT", "ROLLBACK"]);
    assert.match(statements[3], /account_synthetic\.account_sessions[\s\S]*office_synthetic\.room_records/);
    assert.deepEqual(await driver.dump(), prior);
    assert.deepEqual(await raw(), priorRoom);
    assert.deepEqual(await read(hash("viewer")), denied);
    assert.deepEqual(await createPgAccountOfficeSnapshot({ ...options, roomId: "room-syn-other" }).read(token), denied);
    assert.deepEqual(await createPgAccountOfficeSnapshot({ ...options, now: () => NOW + 3600000 }).read(token), denied);
    await driver.update("account_memberships", membership, { role: "member" });
    assert.deepEqual(await read(token), denied);
    await driver.update("account_memberships", membership, { role: "owner" });
    const session = { environment: "test", token_hash: token };
    await driver.update("account_sessions", session, { revoked_at: NOW });
    assert.deepEqual(await read(token), denied);
    await driver.update("account_sessions", session, { revoked_at: null });
    await query(owner, "UPDATE office_synthetic.room_records SET value = '{}'::json WHERE record = 'meeting-state'");
    assert.deepEqual(await read(token), denied);
  });

  await t.test("a database outage denies, and reading works again afterwards", async () => {
    await driver.reset();
    await seed(driver);
    // Unlike a planned restart, the pools and sources from before stay in use.
    const repo = repository(driver);
    const other = repository(driver, 1);
    assert.equal((await repo.readWorkspace(viewer)).status, "ok");
    assert.equal((await other.readWorkspace(viewer)).status, "ok");
    const projection = ownerRoom();
    assert.equal((await projection.read(ownerSession)).available, true);
    cluster.stop();
    down = true;
    await assert.rejects(projection.read(ownerSession), unavailable);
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
