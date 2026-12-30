import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { pendingPolicy, writeLoginSession } from "../src/account-session-write.mjs";

// Fixture values only; no product limit is approved.
const NOW = Date.parse("2030-01-01T00:00:00Z"), WINDOW = 3_600_000;
const POLICY = { stock: 3, window: 4, windowMs: WINDOW };
const hex = n => n.toString(16).padStart(64, "0");

/** A small stand-in for the D1 calls used here, over real SQLite. Not D1. */
async function database({ before = [] } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const migrate = async file => sqlite.exec(await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8"));
  for (const file of ["0001_account_workspace.sql", "0002_google_login.sql"]) await migrate(file);
  for (const sql of before) sqlite.exec(sql);
  await migrate("0008_pending_quota.sql");
  sqlite.exec("INSERT INTO account_offices VALUES ('test','office')");
  const prepare = (sql, args = []) => ({
    bind: (...next) => prepare(sql, next),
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
  let serial = 0;
  /** One verified callback: a claimed login row, then the batch under test. */
  async function login(sub, { at = NOW, policy = POLICY, prior = null } = {}) {
    const n = ++serial;
    const row = { browser_hash: hex(n), state_hash: hex(1000 + n), prior_hash: prior };
    sqlite.prepare("INSERT INTO account_google_logins (environment,browser_hash,state_hash,prior_hash,expires_at,claimed) VALUES ('test',?,?,?,?,1)")
      .run(row.browser_hash, row.state_hash, prior, at + 1000);
    const tokenHash = hex(2000 + n);
    const written = await writeLoginSession(db, {
      environment: "test", accountId: "account-" + n, identity: { issuer: "https://issuer.test", sub },
      login: row, tokenHash, csrfHash: hex(3000 + n), at, policy,
    });
    return written ? tokenHash : null;
  }
  const count = table => sqlite.prepare("SELECT COUNT(*) AS n FROM " + table).get().n;
  const counts = () => ["accounts", "account_identities", "account_sessions", "account_creations"].map(count);
  const accountOf = sub => sqlite.prepare("SELECT account_id FROM account_identities WHERE subject = ?").get(sub)?.account_id;
  const approve = sub => sqlite.prepare("INSERT INTO account_memberships VALUES ('test','office',?,'viewer',NULL)").run(accountOf(sub));
  const live = token => sqlite.prepare("SELECT revoked_at FROM account_sessions WHERE token_hash = ?").get(token).revoked_at === null;
  return { db, sqlite, login, count, counts, accountOf, approve, live };
}

test("limits must be explicit outside the local fixture", () => {
  const set = { ACCOUNT_PENDING_STOCK_LIMIT: "3", ACCOUNT_PENDING_WINDOW_LIMIT: "4", ACCOUNT_PENDING_WINDOW_SECONDS: "3600" };
  assert.deepEqual(pendingPolicy(set, false), POLICY);
  assert.deepEqual(pendingPolicy({}, true), { stock: 1000, window: 1000, windowMs: 86_400_000 });
  assert.equal(pendingPolicy({}, false), null);
  for (const key of Object.keys(set)) {
    assert.equal(pendingPolicy({ ...set, [key]: undefined }, false), null, key);
    for (const bad of ["", "0", "-1", "1.5", "05", " 5", "1e3", "10000000", 5, null]) {
      assert.equal(pendingPolicy({ ...set, [key]: bad }, false), null, key + bad);
      assert.equal(pendingPolicy({ ...set, [key]: bad }, true), null, key + bad);
    }
  }
});

test("the stock limit holds for concurrent new identities and a refusal writes nothing", async () => {
  const env = await database();
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => env.login("s" + index)));
  assert.equal(results.filter(Boolean).length, 3);
  assert.deepEqual(env.counts(), [3, 3, 3, 3]);
});

test("accounts older than the quota count; members, former members and revoked accounts do not", async () => {
  const legacy = ["pending-1", "pending-2", "member", "former", "gone"].map(id => `INSERT INTO accounts VALUES ('test','${id}',NULL)`);
  const env = await database({ before: [...legacy,
    "INSERT INTO account_offices VALUES ('test','old')",
    "INSERT INTO account_memberships VALUES ('test','old','member','viewer',NULL)",
    "INSERT INTO account_memberships VALUES ('test','old','former','viewer',1)",
    "UPDATE accounts SET revoked_at = 1 WHERE account_id = 'gone'",
  ] });
  assert.ok(await env.login("a"));
  assert.equal(await env.login("b"), null);
  assert.equal(env.count("account_creations"), 1);
});

test("approval and removal free stock but never the creation window", async () => {
  const env = await database();
  for (const sub of ["a", "b", "c"]) assert.ok(await env.login(sub));
  assert.equal(await env.login("d"), null);
  env.approve("a");
  assert.ok(await env.login("d"));
  env.approve("b");
  env.approve("c");
  // Even after the account itself is removed by hand, its ledger row still counts.
  env.sqlite.exec(`PRAGMA foreign_keys = OFF;
    DELETE FROM accounts WHERE account_id = '${env.accountOf("d")}'`);
  assert.equal(await env.login("e"), null);
  assert.equal(await env.login("e", { at: NOW + WINDOW - 1 }), null);
  assert.ok(await env.login("e", { at: NOW + WINDOW }));
});

test("an existing identity takes no quota and a revoked one is never recreated", async () => {
  const env = await database();
  const first = await env.login("a");
  for (const sub of ["b", "c"]) assert.ok(await env.login(sub));
  const before = env.counts();
  const rotated = await env.login("a", { prior: first });
  assert.ok(rotated);
  assert.ok(!env.live(first) && env.live(rotated));
  for (const policy of [null, { stock: 0, window: 0, windowMs: 0 }]) assert.ok(await env.login("a", { policy }));
  assert.deepEqual(env.counts(), [3, 3, before[2] + 3, 3]);

  env.sqlite.prepare("UPDATE accounts SET revoked_at = 1 WHERE account_id = ?").run(env.accountOf("b"));
  const revoked = env.counts();
  assert.equal(await env.login("b"), null);
  assert.deepEqual(env.counts(), revoked);
});

test("without a policy no account is created", async () => {
  const env = await database();
  assert.equal(await env.login("a", { policy: null }), null);
  assert.deepEqual(env.counts(), [0, 0, 0, 0]);
});

test("a refused new identity leaves the signed-in session untouched", async () => {
  const env = await database();
  const held = await env.login("a");
  for (const sub of ["b", "c"]) assert.ok(await env.login(sub));
  assert.equal(await env.login("d", { prior: held }), null);
  assert.ok(env.live(held));
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) AS n FROM account_google_logins WHERE session_hash IS NULL").get().n, 1);
});

test("a failure at any write rolls back the account, ledger, identity and session", async () => {
  for (const [table, event] of [["account_creations", "INSERT"], ["account_identities", "INSERT"], ["account_sessions", "INSERT"],
    ["account_sessions", "UPDATE"], ["account_google_logins", "UPDATE"]]) {
    const env = await database();
    const held = await env.login("a");
    const before = env.counts();
    env.sqlite.exec(`CREATE TRIGGER fault BEFORE ${event} ON ${table} BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END`);
    await assert.rejects(env.login("b", { prior: held }), /synthetic fault/);
    assert.deepEqual(env.counts(), before, table + event);
    assert.ok(env.live(held));
    env.sqlite.exec("DROP TRIGGER fault");
    assert.ok(await env.login("b"));
  }
});

test("the same new identity twice makes one account and one ledger row", async () => {
  const env = await database();
  const results = await Promise.all([env.login("a"), env.login("a")]);
  assert.ok(results.every(Boolean));
  assert.deepEqual(env.counts(), [1, 1, 2, 1]);
});
