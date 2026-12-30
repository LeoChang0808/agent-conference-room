import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { LOGIN_MS, ensureLoginGeneration, isLiveBootstrap, issueBootstrap, loginLimit, openLoginState, readBootstrap } from "../src/account-login-admission.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), ORIGIN = "https://configured-account.test", KEY = "synthetic-key";
const hex = n => String(n).padStart(64, "0");

/** A small stand-in for the D1 calls used here, over real SQLite. Not D1. */
async function database() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0002_google_login.sql", "0007_login_admission.sql"]) {
    sqlite.exec(await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8"));
  }
  const prepare = (sql, args = []) => ({
    bind: (...next) => prepare(sql, next),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    run: () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
  });
  const db = {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const rows = table => sqlite.prepare("SELECT * FROM " + table).all();
  const changes = () => sqlite.prepare("SELECT total_changes() AS n").get().n;
  return { db, sqlite, rows, changes };
}
const open = (db, browser, extra = {}) => openLoginState(db, {
  environment: "test", browser: hex(browser), at: NOW, limit: 3,
  state: hex(1000 + browser), nonce: "n", verifier: "v", prior: null, ...extra,
});

test("a bootstrap value is signed, bound to its origin, short lived and has one spelling", async () => {
  const value = await issueBootstrap(KEY, ORIGIN, NOW);
  assert.match(value, /^[A-Za-z0-9_-]{43}$/);
  const expiry = await readBootstrap(KEY, ORIGIN, value);
  assert.equal(expiry, NOW + LOGIN_MS);
  assert.notEqual(value, await issueBootstrap(KEY, ORIGIN, NOW));
  assert.equal(await readBootstrap("other-key", ORIGIN, value), null);
  assert.equal(await readBootstrap(KEY, "https://other.test", value), null);
  for (let index = 0; index < 42; index++) {
    const changed = value.slice(0, index) + (value[index] === "A" ? "B" : "A") + value.slice(index + 1);
    assert.equal(await readBootstrap(KEY, ORIGIN, changed), null, String(index));
  }
  // The last character has two unused bits; the other spellings must not be accepted.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(value[42]);
  for (let other = last - last % 4; other < last - last % 4 + 4; other++) {
    if (other !== last) assert.equal(await readBootstrap(KEY, ORIGIN, value.slice(0, 42) + alphabet[other]), null);
  }
  for (const bad of [undefined, null, "", "a".repeat(43), value + "A", value.slice(1)]) {
    assert.equal(await readBootstrap(KEY, ORIGIN, bad), null);
  }
  assert.ok(isLiveBootstrap(expiry, NOW));
  assert.ok(!isLiveBootstrap(expiry, expiry));
  assert.ok(!isLiveBootstrap(expiry + 3 * LOGIN_MS, NOW));
  assert.ok(!isLiveBootstrap(null, NOW));
});

test("a limit must be explicit outside the local fixture", () => {
  assert.equal(loginLimit(undefined, false), null);
  assert.equal(loginLimit(undefined, true), 1000);
  assert.equal(loginLimit("5", false), 5);
  for (const bad of ["", "0", "-1", "1.5", "05", " 5", "1e3", "1000000", 5, null]) {
    assert.equal(loginLimit(bad, false), null, String(bad));
    assert.equal(loginLimit(bad, true), null, String(bad));
  }
});

test("one global limit covers all generations, and a refusal writes nothing", async () => {
  const { db, rows, changes } = await database();
  const outcomes = await Promise.all(Array.from({ length: 12 }, (_, index) => open(db, index)));
  assert.equal(outcomes.filter(outcome => outcome === "opened").length, 3);
  assert.equal(outcomes.filter(outcome => outcome === "limited").length, 9);
  assert.equal(rows("account_google_logins").length, 3);
  assert.equal(rows("account_login_admissions").length, 3);
  const before = changes();
  assert.equal(await open(db, 50), "limited");
  assert.equal(await open(db, 0), "busy");
  assert.equal(changes(), before);
});

test("retrying a failed exchange takes a new slot, so provider calls stay bounded", async () => {
  const { db, sqlite, rows } = await database();
  // What the callback does after a failed verification.
  const reset = () => sqlite.exec("UPDATE account_google_logins SET state_hash=NULL, nonce=NULL, verifier=NULL, claimed=0");
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(await open(db, 1), "opened");
    reset();
  }
  assert.equal(await open(db, 1), "limited");
  assert.equal(rows("account_google_logins")[0].state_hash, null);
});

test("a spent or expired generation never opens again while its value could still be used", async () => {
  const { db, sqlite, rows, changes } = await database();
  assert.equal(await open(db, 1), "opened");
  sqlite.exec("UPDATE account_google_logins SET session_hash='s'");
  for (const at of [NOW, NOW + LOGIN_MS - 1]) assert.equal(await open(db, 1, { at, limit: 100 }), "busy");
  // Another request after expiry cleans up only once the value itself is long expired.
  const later = NOW + LOGIN_MS + 1;
  assert.equal(await open(db, 2, { at: later }), "opened");
  assert.equal(rows("account_google_logins").length, 2);
  const before = changes();
  assert.equal(await open(db, 1, { at: later, limit: 100 }), "busy");
  assert.equal(changes(), before);
});

test("the window slides: slots and rows are released and removed after it passes", async () => {
  const { db, rows } = await database();
  for (const browser of [1, 2, 3]) assert.equal(await open(db, browser), "opened");
  assert.equal(await open(db, 4, { at: NOW + LOGIN_MS - 1 }), "limited");
  assert.equal(await open(db, 4, { at: NOW + LOGIN_MS }), "opened");
  assert.equal(await open(db, 5, { at: NOW + 2 * LOGIN_MS }), "opened");
  assert.deepEqual([rows("account_google_logins").length, rows("account_login_admissions").length], [2, 2]);
});

test("the Email path allocates one row per generation under the same limit", async () => {
  const { db, rows, changes } = await database();
  const ensure = browser => ensureLoginGeneration(db, { environment: "test", browser: hex(browser), at: NOW, limit: 2 });
  assert.equal(await ensure(1), true);
  assert.equal(await ensure(1), true);
  assert.equal(rows("account_login_admissions").length, 1);
  assert.equal(await open(db, 2, { limit: 2 }), "opened");
  const before = changes();
  assert.equal(await ensure(3), false);
  assert.equal(await ensure(1), true);
  assert.equal(changes(), before);
});

test("a storage failure rolls the slot and the row back together", async () => {
  const { db, rows } = await database();
  await assert.rejects(open(db, 1, { nonce: {} }));
  assert.deepEqual([rows("account_google_logins").length, rows("account_login_admissions").length], [0, 0]);
});
