// The adapter and the unchanged Account Worker answer the same requests alike.
// The Worker runs over real SQLite, not D1. Importing it needs its packages.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAccountWorker } from "../src/account-worker.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { SCOPE, call, csrf, seedHttp, token } from "./support/account-http.mjs";
import { memoryLogoutDriver } from "./support/account-logout-memory.mjs";
import { memoryRefreshDriver } from "./support/account-refresh-memory.mjs";

test("status, body and cookies match the D1 Worker", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8"));
  await seedHttp({ insert: async (table, row) => sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${
    Object.keys(row).map(() => "?")})`).run(...Object.values(row)) });
  const statement = (sql, values = []) => ({ bind: (...next) => statement(sql, next),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: () => ({ results: sqlite.prepare(sql).all(...values) }) });
  const env = { ACCOUNT_ENABLED: "1", ACCOUNT_LOCAL_FIXTURE: "synthetic", ACCOUNT_ENVIRONMENT: "test",
    ACCOUNT_DB: { prepare: statement, batch: async list => list.map(item => item.all()) } };
  const worker = createAccountWorker();

  const base = memoryRefreshDriver();
  const refreshStore = base.store();
  const driver = memoryLogoutDriver(base);
  await seedHttp(driver);
  const common = { environment: "test", now: () => Date.now(), enabled: true };
  const server = createPortableAccountServer({ enabled: true, scope: SCOPE,
    reader: createAccountReadRepository({ source: driver.source(), ...common }),
    refresher: createAccountSessionRefresh({ store: refreshStore, ...common }),
    logouter: createAccountLogout({ store: driver.store(), ...common }) });
  const origin = await server.start();

  // Every request here names the right Origin unless said otherwise: unlike the
  // Worker, the adapter refuses a request with neither Origin nor Fetch Metadata.
  // [method, path, session, CSRF proof, send the right Origin]
  const out = (session, proof = csrf(session), own = true) => ["POST", "/auth/logout", session, proof, own];
  const read = (session, path = "/api/workspace") => ["GET", path, session, undefined, true];
  const script = [
    read("one"), read("two", "/api/workspace?officeId=office-a&roomId=room-a"), read("other", "/api/workspace?officeId=office-a&roomId=room-a"), read("nobody"), read(null),
    read("one", "/api/workspace?officeId=office-a&officeId=office-a"), ["POST", "/api/workspace", "one", undefined, true],
    ["GET", "/auth/logout", "one", undefined, true], ["GET", "/missing", "one", undefined, true], out(null, csrf("one")), out("nobody"),
    out("one", csrf("two")), out("one", "short"), out("one", csrf("one"), false), out("one"), out("one"), read("one"),
    read("two"),
  ];
  try {
    for (const [method, path, session, proof, own] of script) {
      const headers = session ? { cookie: "__Host-office-account-test=" + token(session) } : {};
      if (proof !== undefined) headers["x-account-csrf"] = proof;
      const at = base => ({ ...headers, origin: own ? base : "http://evil.invalid" });
      const d1 = await worker.fetch(new Request("https://account-test.invalid" + path,
        { method, headers: at("https://account-test.invalid") }), env);
      const text = await d1.text();
      const actual = await call(origin, path, { method, headers: at(origin) });
      assert.deepEqual([actual.status, actual.body, actual.cookies],
        [d1.status, text ? JSON.parse(text) : null, d1.headers.getSetCookie()], `${method} ${path} ${session}`);
    }
  } finally {
    await server.close();
  }
});
