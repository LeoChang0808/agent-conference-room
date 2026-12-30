import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { IDLE_MS, IDLE_REFRESH_MS, readWorkspace } from "../src/account-workspace-read.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), MINUTE = 60_000, ABSOLUTE = NOW + 720 * MINUTE;
const HASH = "a".repeat(64), CSRF = "b".repeat(64);

/** A small stand-in for the D1 calls used here, over real SQLite. Not D1. */
async function database({ idle = NOW + MINUTE, expires = ABSOLUTE } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8"));
  sqlite.exec(`
    INSERT INTO accounts VALUES ('test','viewer',NULL), ('test','pending',NULL);
    INSERT INTO account_offices VALUES ('test','office'), ('test','other');
    INSERT INTO account_memberships VALUES ('test','office','viewer','viewer',NULL);
    INSERT INTO account_room_projections VALUES ('test','office','room','Room','open',1,1),
      ('test','office','unmapped','Unmapped','open',1,1), ('test','other','other-room','Other','open',1,1);
    INSERT INTO account_workspace_mappings VALUES ('test','office','room'), ('test','other','other-room');
  `);
  sqlite.prepare("INSERT INTO account_sessions VALUES ('test',?,'viewer',?,?,?,NULL)").run(HASH, CSRF, expires, idle);
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  const db = {
    prepare: statement,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(item => item.all());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const row = () => ({ ...sqlite.prepare("SELECT * FROM account_sessions WHERE token_hash = ?").get(HASH) });
  const writes = () => sqlite.prepare("SELECT total_changes() AS n").get().n;
  const read = (extra = {}) => readWorkspace(db, {
    environment: "test", tokenHash: HASH, at: NOW, officeId: null, roomId: null, extend: true, ...extra,
  });
  return { sqlite, row, writes, read };
}

test("an approved read moves only the idle deadline", async () => {
  const env = await database();
  const before = env.row();
  assert.equal((await env.read()).room_id, "room");
  assert.deepEqual(env.row(), { ...before, idle_expires_at: NOW + IDLE_MS });
});

test("small gains are not written, at the exact throttle boundary", async () => {
  const boundary = NOW + IDLE_MS - IDLE_REFRESH_MS;
  for (const [idle, expected] of [[boundary + 1, boundary + 1], [boundary, NOW + IDLE_MS], [NOW + IDLE_MS, NOW + IDLE_MS]]) {
    const env = await database({ idle });
    const before = env.writes();
    assert.ok((await env.read()).room_id);
    assert.equal(env.row().idle_expires_at, expected);
    assert.equal(env.writes() - before, idle === boundary ? 1 : 0);
  }
});

test("the deadline reaches but never passes the absolute expiry", async () => {
  const expires = NOW + 3 * MINUTE;
  const env = await database({ idle: NOW + MINUTE, expires });
  await env.read();
  assert.deepEqual([env.row().idle_expires_at, env.row().expires_at], [expires, expires]);
  const after = env.writes();
  await Promise.all([env.read(), env.read({ at: NOW + 2 * MINUTE }), env.read({ at: expires - 1 })]);
  assert.equal(env.writes(), after);
  assert.equal(await env.read({ at: expires }), null);
});

test("an older request cannot move the deadline back", async () => {
  const env = await database({ idle: NOW + 11 * MINUTE });
  await env.read({ at: NOW + 10 * MINUTE });
  await env.read();
  assert.equal(env.row().idle_expires_at, NOW + 10 * MINUTE + IDLE_MS);
});

test("exactly expired, expired and revoked sessions get nothing and stay as they were", async () => {
  for (const [options, sql] of [
    [{ idle: NOW }], [{ idle: NOW - 1 }], [{ idle: NOW, expires: NOW }],
    [{}, "UPDATE account_sessions SET revoked_at = 1"],
    [{}, "UPDATE accounts SET revoked_at = 1 WHERE account_id = 'viewer'"],
  ]) {
    const env = await database(options);
    if (sql) env.sqlite.exec(sql);
    const before = env.row(), writes = env.writes();
    assert.equal(await env.read(), null);
    assert.deepEqual(env.row(), before);
    assert.equal(env.writes(), writes);
  }
});

test("reads that are not approved for that room never extend", async () => {
  for (const [extra, sql] of [
    [{ officeId: "other" }], [{ roomId: "other-room" }], [{ roomId: "unmapped" }], [{ roomId: "missing" }],
    [{ officeId: "other", roomId: "room" }], [{ extend: false }],
    [{}, "UPDATE account_memberships SET revoked_at = 1"],
    [{}, "DELETE FROM account_memberships"],
    [{}, "DELETE FROM account_workspace_mappings WHERE office_id = 'office'"],
    [{}, "UPDATE account_workspace_mappings SET room_id = 'unmapped' WHERE office_id = 'office'; DELETE FROM account_room_projections WHERE room_id = 'room'; UPDATE account_memberships SET revoked_at = 1"],
  ]) {
    const env = await database();
    if (sql) env.sqlite.exec(sql);
    const before = env.row(), writes = env.writes();
    await env.read(extra);
    assert.deepEqual(env.row(), before, JSON.stringify([extra, sql]));
    assert.equal(env.writes(), writes);
  }
});

test("a failed extension fails the whole read and changes nothing", async () => {
  const env = await database();
  env.sqlite.exec("CREATE TRIGGER fault BEFORE UPDATE ON account_sessions BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END");
  const before = env.row();
  await assert.rejects(env.read(), /synthetic fault/);
  assert.deepEqual(env.row(), before);
});
