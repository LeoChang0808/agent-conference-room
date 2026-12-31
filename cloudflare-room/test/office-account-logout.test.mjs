// Logout in memory, against the D1 statement, and against a scripted pool.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ACTIVE_SESSION } from "../src/account-workspace-read.mjs";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { CASES, VIEWER, logouter } from "./contracts/account-logout-cases.mjs";
import { NOW, ROWS, SESSIONS, hash, seed } from "./contracts/account-read-cases.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";

for (const [name, run] of CASES) test("account logout: " + name, () => run(memoryLogoutDriver()));

/** The unchanged D1 REVOKE text from the Worker, run over real SQLite. Not D1. */
test("answer and written row match the D1 logout", async () => {
  const worker = await readFile(new URL("../src/account-worker.mjs", import.meta.url), "utf8");
  const revoke = worker.match(/const REVOKE = `([^`]*)`/)[1].replace("${ACTIVE_SESSION}", ACTIVE_SESSION);
  const accountOf = Object.fromEntries(ROWS.account_sessions.filter(row => row.environment === "test")
    .map(row => [row.token_hash, row.account_id]));
  const migration = await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8");
  const seen = new Set();
  for (const name of SESSIONS) for (const proof of [name, "other"]) for (const at of [NOW, NOW + 1, NOW + 3600000]) {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(migration);
    await seed({ insert: async (table, row) => sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${
      Object.keys(row).map(() => "?")})`).run(...Object.values(row)) });
    const driver = memoryLogoutDriver();
    await seed(driver);
    const tokenHash = hash(name), csrfHash = hash("csrf:" + proof), auth = ["test", tokenHash, at, at];
    const revoked = sqlite.prepare(revoke).get(at, ...auth, csrfHash);
    const expected = revoked ? "logged_out" : sqlite.prepare(ACTIVE_SESSION).get(...auth) ? "forbidden" : "unauthenticated";
    const actual = await logouter(driver, 0, { now: () => at })
      .logout({ tokenHash, accountId: accountOf[tokenHash] ?? "viewer", csrfHash });
    assert.equal(actual.status, expected, [name, proof, at - NOW].join(" "));
    const row = sqlite.prepare("SELECT revoked_at FROM account_sessions WHERE environment = 'test' AND token_hash = ?")
      .get(tokenHash);
    assert.equal((await driver.session(tokenHash))?.revoked_at, row?.revoked_at);
    seen.add(expected);
  }
  assert.equal(seen.size, 3);
});

function scripted({ updated = 1, commit = "COMMIT", failOn = null, csrf = VIEWER.csrfHash, standby = "false" } = {}) {
  const log = { statements: [], released: [], clients: [] };
  const row = { account_id: "viewer", csrf_hash: csrf, expires_at: String(NOW + 3600000),
    idle_expires_at: String(NOW + 1000), revoked_at: null, standby };
  const pool = { async connect() {
    const client = Object.assign(new EventEmitter(), { release: destroy => log.released.push(destroy), async query(sql) {
      const verb = sql.trim().split(/\s+/)[0];
      log.statements.push(verb);
      if (verb === failOn) {
        const lost = () => new Error("Connection terminated unexpectedly " + VIEWER.tokenHash);
        client.emit("error", lost());
        throw lost();
      }
      if (verb === "UPDATE") return { rowCount: updated, rows: [] };
      if (verb === "COMMIT") return { command: commit, rows: [] };
      return { rows: verb === "SELECT" ? [row] : [] };
    } });
    log.clients.push(client);
    return client;
  } };
  return { log, logout: () => logouter({ store: () => createPgAccountLogoutStore({ pool }) }).logout(VIEWER) };
}

test("success needs a real commit, and failures carry nothing and keep a listener", async () => {
  const good = scripted();
  assert.deepEqual(await good.logout(), { status: "logged_out" });
  assert.deepEqual(good.log.statements.slice(-2), ["UPDATE", "COMMIT"]);
  assert.deepEqual([good.log.released, good.log.clients[0].listenerCount("error")], [[false], 0]);
  for (const change of [{ standby: "true" }, { updated: 0 }, { commit: "ROLLBACK" }, { failOn: "BEGIN" },
    { failOn: "UPDATE" }, { failOn: "COMMIT" }, { csrf: "A".repeat(64) }, { csrf: "a".repeat(63) }]) {
    const bad = scripted(change);
    await assert.rejects(bad.logout(), error => {
      assert.deepEqual([error.code, error.message, error.cause], ["E_ACCOUNT_UNAVAILABLE", "E_ACCOUNT_UNAVAILABLE", undefined]);
      return true;
    }, JSON.stringify(change));
    assert.deepEqual(bad.log.released, [true]);
    bad.log.clients[0].emit("error", new Error("Connection terminated"));
    if (change.csrf || change.standby) assert.ok(!bad.log.statements.includes("UPDATE"));
  }
});
