// The refresh scenarios in memory, and the same outcome as the D1 batch.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readWorkspace as d1Read } from "../src/account-workspace-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { CASES, VIEWER, idleOf, refresher } from "./contracts/account-refresh-cases.mjs";
import { NOW, OFFICES, ROOMS, ROWS, SESSIONS, hash, seed } from "./contracts/account-read-cases.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

for (const [name, run] of CASES) test("account refresh: " + name, () => run(memoryRefreshDriver()));

async function d1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  sqlite.exec(await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8"));
  await seed({ insert: async (table, row) => sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${
    Object.keys(row).map(() => "?")})`).run(...Object.values(row)) });
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: () => ({ results: sqlite.prepare(sql).all(...args) }),
  });
  return { sqlite, db: { prepare: statement, batch: async list => list.map(item => item.all()) } };
}

test("answer and idle deadline match the D1 batch for every scope and deadline", async () => {
  const accountOf = Object.fromEntries(ROWS.account_sessions.filter(row => row.environment === "test")
    .map(row => [row.token_hash, row.account_id]));
  const MINUTE = 60000;
  let moved = 0;
  for (const idle of [NOW + 1, NOW + 24 * MINUTE, NOW + 25 * MINUTE, NOW + 25 * MINUTE + 1, NOW + 40 * MINUTE]) {
    for (const at of [NOW, NOW + 30 * MINUTE, NOW + 700 * MINUTE]) {
      for (const name of SESSIONS) {
        for (const officeId of OFFICES) for (const roomId of ROOMS) {
          const reference = await d1(), driver = memoryRefreshDriver();
          await seed(driver);
          const tokenHash = hash(name);
          const known = await driver.session(tokenHash);
          if (known && known.idle_expires_at > NOW) {
            const value = Math.min(idle, known.expires_at);
            await driver.update("account_sessions", { environment: "test", token_hash: tokenHash }, { idle_expires_at: value });
            reference.sqlite.prepare("UPDATE account_sessions SET idle_expires_at = ? WHERE environment = 'test' AND token_hash = ?")
              .run(value, tokenHash);
          }
          const row = await d1Read(reference.db, { environment: "test", tokenHash, at, officeId, roomId, extend: true });
          const actual = await refresher(driver, 0, { now: () => at }).readWorkspaceAndRefresh(
            { tokenHash, accountId: accountOf[tokenHash] ?? "viewer", officeId, roomId });
          const label = [name, officeId, roomId, idle - NOW, at - NOW].join(" ");
          assert.equal(actual.status, row === null ? "unauthenticated" : row.room_id ? "ok" : "forbidden", label);
          if (!known) continue;
          const expected = reference.sqlite.prepare(
            "SELECT idle_expires_at AS v FROM account_sessions WHERE environment = 'test' AND token_hash = ?").get(tokenHash).v;
          assert.equal(await idleOf(driver, name), expected, label);
          if (actual.status === "ok" && expected !== Math.min(idle, known.expires_at)) moved++;
        }
      }
    }
  }
  assert.ok(moved > 0);
});

/** A scripted pool for what a real server cannot be made to do on demand. */
function scripted({ standby = "false", updated = 1, commit = "COMMIT", failOn = null, onSession } = {}) {
  const log = { statements: [], released: [], clients: [] };
  const row = { account_id: "viewer", expires_at: String(NOW + 3600000), idle_expires_at: String(NOW + 1),
    revoked_at: null, role: "viewer", room_id: "room-a", title: "Synthetic A", status: "open", revision: "4",
    synthetic: "1", standby };
  const pool = { async connect() {
    // As node-postgres does, a dropped connection also emits "error", again later.
    const client = Object.assign(new EventEmitter(), { release: destroy => log.released.push(destroy), async query(sql) {
      const verb = sql.trim().split(/\s+/)[0];
      log.statements.push(verb);
      if (verb === failOn) {
        const lost = () => new Error("Connection terminated unexpectedly");
        client.emit("error", lost());
        throw lost();
      }
      if (sql.includes("account_sessions") && verb === "SELECT") await onSession?.();
      if (verb === "UPDATE") return { rowCount: updated, rows: [] };
      if (verb === "COMMIT") return { command: commit, rows: [] };
      return { rows: verb === "SELECT" ? [{ ...row, revoked_at: null }] : [] };
    } });
    log.clients.push(client);
    return client;
  } };
  return { pool, log, refresh: extra => refresher({ store: () => createPgAccountRefreshStore({ pool }) }, 0, extra)
    .readWorkspaceAndRefresh(VIEWER) };
}

test("an answer is returned only after a real commit on the primary", async () => {
  const good = scripted();
  assert.equal((await good.refresh()).status, "ok");
  assert.deepEqual(good.log.released, [false]);
  assert.equal(good.log.clients[0].listenerCount("error"), 0);
  assert.deepEqual(good.log.statements.slice(-2), ["UPDATE", "COMMIT"]);
  for (const change of [{ standby: "true" }, { updated: 0 }, { commit: "ROLLBACK" }, { failOn: "COMMIT" },
    { failOn: "UPDATE" }, { failOn: "BEGIN" }]) {
    const bad = scripted(change);
    await assert.rejects(bad.refresh(), { code: "E_ACCOUNT_UNAVAILABLE" }, JSON.stringify(change));
    assert.deepEqual(bad.log.released, [true]);
    // An EventEmitter throws on an "error" nobody listens to.
    bad.log.clients[0].emit("error", new Error("Connection terminated"));
    if (change.standby) assert.ok(!bad.log.statements.includes("UPDATE"));
  }
});

test("after the deadline nothing more is written or committed", async () => {
  let resume;
  const slow = scripted({ onSession: () => new Promise(resolve => { resume = resolve; }) });
  await assert.rejects(slow.refresh({ timeoutMs: 50 }), { code: "E_ACCOUNT_UNAVAILABLE" });
  resume();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(!slow.log.statements.includes("UPDATE") && !slow.log.statements.includes("COMMIT"));
  assert.deepEqual(slow.log.released, [true]);

});

test("the deadline never moves back, even for a row the schema would refuse", async () => {
  let written;
  const store = { async transact(_query, decide) {
    const decided = decide({ session: { accountId: "viewer", expiresAt: NOW + 100, idleExpiresAt: NOW + 500, revokedAt: null },
      account: { revokedAt: null }, membership: { role: "viewer", revokedAt: null }, mappedRoomId: "room-a",
      room: { title: "Synthetic A", status: "open", revision: 4, synthetic: 1 } });
    written = decided.idleExpiresAt;
    return decided.value;
  } };
  const refresh = createAccountSessionRefresh({ store, environment: "test", now: () => NOW, enabled: true });
  assert.equal((await refresh.readWorkspaceAndRefresh(VIEWER)).status, "ok");
  assert.equal(written, null);
});
