// The account read scenarios in memory, and the same answers as the D1 query.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readWorkspace as d1Read } from "../src/account-workspace-read.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountOfficeOwnerReader, createAccountReadRepository } from "../src/office-account-read.mjs";
import { CASES, NOW, OFFICES, ROOMS, ROWS, SESSIONS, hash, repository, seed } from "./contracts/account-read-cases.mjs";
import { memoryDriver } from "./support/account-read-memory.mjs";
import { query, readOnlyRole } from "./support/account-read-pool.mjs";

for (const [name, run] of CASES) test("account read: " + name, () => run(memoryDriver()));

/** The D1 calls of the unchanged read, over real SQLite with the real migration. Not D1. */
async function d1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8"));
  const insert = async (table, row) => sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${
    Object.keys(row).map(() => "?")})`).run(...Object.values(row));
  await seed({ insert });
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
  });
  return { sqlite, db: { prepare: statement } };
}

test("every explicit scope gives the same answer as the D1 workspace query", async () => {
  const reference = await d1();
  const driver = memoryDriver();
  await seed(driver);
  const accountOf = Object.fromEntries(ROWS.account_sessions.filter(row => row.environment === "test")
    .map(row => [row.token_hash, row.account_id]));
  const seen = { unauthenticated: 0, forbidden: 0, ok: 0 };
  const compare = async (at) => {
    for (const name of SESSIONS) for (const officeId of OFFICES) for (const roomId of ROOMS) {
      const tokenHash = hash(name);
      const row = await d1Read(reference.db, { environment: "test", tokenHash, at, officeId, roomId, extend: false });
      const expected = row === null ? { status: "unauthenticated" } : !row.room_id ? { status: "forbidden" }
        : { status: "ok", workspace: { synthetic: true, officeId: row.office_id, roomId: row.room_id, title: row.title,
          status: row.status, revision: row.revision } };
      const actual = await repository(driver, 0, { now: () => at })
        .readWorkspace({ tokenHash, accountId: accountOf[tokenHash] ?? "viewer", officeId, roomId });
      assert.deepEqual(actual, expected, [name, officeId, roomId, at].join(" "));
      seen[actual.status]++;
    }
  };
  for (const at of [NOW, NOW - 1, NOW + 1, NOW + 3600000]) await compare(at);
  // The same revocations on both sides.
  for (const [table, where] of [["account_memberships", { environment: "test", account_id: "viewer", office_id: "office-a" }],
    ["accounts", { environment: "test", account_id: "owner-b" }]]) {
    await driver.update(table, where, { revoked_at: NOW });
    reference.sqlite.prepare(`UPDATE ${table} SET revoked_at = ? WHERE ${Object.keys(where).map(key => key + " = ?").join(" AND ")}`)
      .run(NOW, ...Object.values(where));
    await compare(NOW);
  }
  assert.ok(seen.ok > 0 && seen.forbidden > 0 && seen.unauthenticated > 0);
});

/** A scripted pool: what a standby or a failing server would answer. */
function scripted(answer) {
  const log = { statements: [], released: [] };
  const pool = { async connect() {
    return { release: destroy => log.released.push(destroy), async query(sql) {
      log.statements.push(sql.trim());
      return { rows: sql.includes("SELECT") ? answer(sql) : [] };
    } };
  } };
  return { pool, log };
}
const EMPTY = { standby: "false", account_id: null, expires_at: null, idle_expires_at: null, session_revoked_at: null,
  live_account_id: null, account_revoked_at: null, role: null, membership_revoked_at: null, mapped_room_id: null,
  title: null, status: null, revision: null, synthetic: null };
const ask = source => createAccountReadRepository({ source, environment: "test", now: () => NOW, enabled: true,
  timeoutMs: 100 }).readSession({ tokenHash: hash("viewer") });

test("the PostgreSQL source reads in one read only transaction and trusts only a primary", async () => {
  const primary = scripted(() => [EMPTY]);
  assert.equal(await ask(createPgAccountReadSource({ pool: primary.pool })), null);
  assert.equal(primary.log.statements[0], "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
  assert.deepEqual(primary.log.statements.at(-1), "ROLLBACK");
  assert.equal(primary.log.statements.filter(sql => sql.startsWith("SELECT")).length, 1);
  assert.deepEqual(primary.log.released, [false]);
  for (const rows of [[{ ...EMPTY, standby: "true" }], [], [EMPTY, EMPTY]]) {
    const other = scripted(() => rows);
    await assert.rejects(ask(createPgAccountReadSource({ pool: other.pool })), { code: "E_ACCOUNT_UNAVAILABLE" });
    assert.deepEqual(other.log.released, [true]);
  }
});

test("a connection that arrives after the deadline runs no query and is not reused", async () => {
  const late = scripted(() => [EMPTY]);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pool = { async connect() { await gate; return late.pool.connect(); } };
  await assert.rejects(ask(createPgAccountReadSource({ pool })), { code: "E_ACCOUNT_UNAVAILABLE" });
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(late.log, { statements: [], released: [true] });
});

test("both deadlines deny on their own, and only usable ids reach the storage", async () => {
  const seen = [];
  const live = { accountId: "viewer", expiresAt: NOW + 2, idleExpiresAt: NOW + 1, revokedAt: null };
  const repo = session => createAccountReadRepository({ environment: "test", now: () => NOW, enabled: true,
    source: { async read(query) {
      seen.push([query.officeId, query.roomId]);
      return { session, account: { revokedAt: null }, membership: null, mappedRoomId: null, room: null };
    } } });
  const tokenHash = hash("viewer");
  assert.deepEqual(await repo(live).readSession({ tokenHash }), { accountId: "viewer" });
  // The schema keeps idle <= absolute; the rule does not depend on it.
  for (const change of [{ expiresAt: NOW }, { idleExpiresAt: NOW }]) {
    assert.equal(await repo({ ...live, ...change }).readSession({ tokenHash }), null);
  }
  seen.length = 0;
  const longest = "o".repeat(200);
  for (const [officeId, roomId] of [[longest, "o".repeat(201)], ["a\0", "\uDC00"], [{}, ""]]) {
    await repo(live).readWorkspace({ tokenHash, accountId: "viewer", officeId, roomId });
  }
  assert.deepEqual(seen, [[longest, null], [null, null], [null, null]]);
});

/**
 * A client as node-postgres behaves when its connection drops: the running query
 * rejects, and "error" is emitted then and again later, also after release.
 * An EventEmitter throws on an "error" nobody listens to.
 */
function dropping(failOn) {
  const clients = [];
  return { clients, pool: { async connect() {
    const client = new EventEmitter();
    client.released = [];
    client.release = destroy => client.released.push(destroy);
    client.query = async sql => {
      if (!sql.trim().startsWith(failOn)) return { rows: sql.includes("SELECT") ? [EMPTY] : [] };
      const lost = () => new Error("Connection terminated unexpectedly");
      client.emit("error", lost());
      throw lost();
    };
    clients.push(client);
    return client;
  } } };
}
const late = client => client.emit("error", new Error("Connection terminated unexpectedly"));

test("a dropped connection is destroyed and its late errors stay heard", async () => {
  for (const failOn of ["BEGIN", "SET", "SELECT", "ROLLBACK"]) {
    const { pool, clients } = dropping(failOn);
    await assert.rejects(ask(createPgAccountReadSource({ pool })), { code: "E_ACCOUNT_UNAVAILABLE" }, failOn);
    assert.deepEqual(clients[0].released, [true]);
    late(clients[0]);
  }
  // A healthy client goes back without a listener left behind.
  const { pool, clients } = dropping("never");
  await ask(createPgAccountReadSource({ pool }));
  assert.deepEqual([clients[0].released, clients[0].listenerCount("error")], [[false], 0]);
});

test("the test helpers release every failed checkout and keep hearing it", async () => {
  for (const [failOn, use] of [["SET ROLE", pool => readOnlyRole(pool).connect()], ["SELECT", pool => query(pool, "SELECT 1")]]) {
    const { pool, clients } = dropping(failOn);
    await assert.rejects(use(pool), /terminated/);
    assert.deepEqual(clients[0].released, [true]);
    late(clients[0]);
  }
  const { pool, clients } = dropping("SELECT");
  await assert.rejects(ask(createPgAccountReadSource({ pool: readOnlyRole(pool) })), { code: "E_ACCOUNT_UNAVAILABLE" });
  assert.deepEqual(clients[0].released, [true]);
  late(clients[0]);
});

/** A source whose snapshot arrives only when the test says so. */
function pending(session) {
  const waiting = [];
  return { waiting, source: { read: () => new Promise(resolve => waiting.push(() => resolve({ session,
    account: { revokedAt: null }, membership: { role: "viewer", revokedAt: null }, mappedRoomId: "room-a",
    room: { title: "Synthetic A", status: "open", revision: 4, synthetic: 1 } }))) } };
}
const SCOPE = { tokenHash: hash("viewer"), accountId: "viewer", officeId: "office-a", roomId: "room-a" };
const live = extra => ({ accountId: "viewer", expiresAt: NOW + 100, idleExpiresAt: NOW + 100, revokedAt: null, ...extra });

test("deadlines are judged after the snapshot arrives, on a clock that never goes back", async () => {
  let clock = NOW;
  const repo = (source, now = () => clock) => createAccountReadRepository({ source, environment: "test", now, enabled: true });
  const read = async (subject, held, during) => {
    const result = subject.readWorkspace(SCOPE);
    during();
    held.waiting.shift()();
    return (await result).status;
  };
  for (const [change, during, expected] of [
    [{}, () => { clock = NOW + 99; }, "ok"],
    [{ expiresAt: NOW + 50 }, () => { clock = NOW + 50; }, "unauthenticated"],
    [{ idleExpiresAt: NOW + 50 }, () => { clock = NOW + 50; }, "unauthenticated"],
    // Already over when asked, and the clock steps back while the read is pending.
    [{ idleExpiresAt: NOW }, () => { clock = NOW - 1000; }, "unauthenticated"],
  ]) {
    clock = NOW;
    const held = pending(live(change));
    assert.equal(await read(repo(held.source), held, during), expected, JSON.stringify(change));
  }
  // Once a later time was seen, an earlier reading does not revive a session.
  const held = pending(live());
  const subject = repo(held.source);
  clock = NOW + 100;
  assert.equal(await read(subject, held, () => {}), "unauthenticated");
  clock = NOW;
  assert.equal(await read(subject, held, () => {}), "unauthenticated");
  for (const broken of [() => NaN, () => { throw new Error("Synthetic clock"); }]) {
    let calls = 0;
    const later = pending(live());
    await assert.rejects(read(repo(later.source, () => calls++ ? broken() : NOW), later, () => {}),
      { code: "E_ACCOUNT_UNAVAILABLE" });
  }
});

test("a malformed account or mapped room id is never accepted", async () => {
  const bad = ["", "a".repeat(201), "a\0", "\uD800", 7, null];
  for (const id of bad) {
    for (const [session, mappedRoomId] of [[live({ accountId: id }), "room-a"], [live(), id]]) {
      if (mappedRoomId === null) continue;
      const repo = createAccountReadRepository({ environment: "test", now: () => NOW, enabled: true, source: {
        read: async () => ({ session, account: { revokedAt: null }, membership: null, mappedRoomId, room: null }) } });
      await assert.rejects(repo.readSession(SCOPE), { code: "E_ACCOUNT_UNAVAILABLE" }, JSON.stringify([id, mappedRoomId]));
    }
    const repo = createAccountReadRepository({ environment: "test", now: () => NOW, enabled: true, source: {
      read: async () => ({ session: live(), account: { revokedAt: null }, membership: null, mappedRoomId: null, room: null }) } });
    assert.deepEqual(await repo.readWorkspace({ ...SCOPE, accountId: id }), { status: "unauthenticated" });
  }
});

test("Office projection checks fresh owner membership in one fixed, read-only snapshot", async () => {
  let now = NOW;
  let calls = 0;
  const input = { tokenHash: hash("owner-b") };
  const snapshot = {
    session: { accountId: "owner-b", revokedAt: null, expiresAt: NOW + 1000, idleExpiresAt: NOW + 500 },
    account: { revokedAt: null }, membership: { role: "owner", revokedAt: null },
    mappedRoomId: "room-b", room: { title: "Synthetic B", status: "open", revision: 6, synthetic: 1 },
  };
  const opts = { environment: "test", officeId: "office-b", roomId: "room-b", now: () => now, source: {
    async read(key) {
      calls++;
      assert.deepEqual({ ...key, signal: undefined }, { environment: "test", ...input,
        officeId: "office-b", roomId: "room-b", signal: undefined });
      return structuredClone(snapshot);
    },
  } };
  await assert.rejects(createAccountOfficeOwnerReader(opts).read(input), { code: "E_ACCOUNT_DISABLED" });
  const reader = createAccountOfficeOwnerReader({ ...opts, enabled: true });
  assert.deepEqual(await reader.read({ ...input, role: "owner", roomId: "room-a" }), { available: false });
  assert.equal(calls, 0);
  assert.deepEqual(await reader.read(input), { available: true,
    room: { title: "Synthetic B", status: "open", revision: 6, synthetic: true } });
  assert.equal(calls, 1);
  for (const role of ["viewer", "member"]) {
    snapshot.membership.role = role;
    assert.deepEqual(await reader.read(input), { available: false });
  }
  snapshot.membership.role = "owner";
  now = NOW + 500;
  assert.deepEqual(await reader.read(input), { available: false });
  now = NOW;
  assert.deepEqual(await reader.read(input), { available: false });
});
