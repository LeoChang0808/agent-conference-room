// Real local workerd and D1 acceptance for the idle deadline: two Worker
// isolates on one database, synthetic fixture data only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://account-test.invalid";
const cookie = "__Host-office-account-test";
const rootPath = fileURLToPath(new URL("../", import.meta.url));
const hash = value => createHash("sha256").update(value).digest("hex");
const opaque = name => createHash("sha256").update("synthetic-idle:" + name).digest("base64url");
const MINUTE = 60_000;

test("Account idle deadline across two isolates and one local D1", async t => {
  const script = (await build({
    stdin: {
      resolveDir: rootPath, sourcefile: "idle-isolate-marker.mjs",
      contents: `
        import account from "./src/account-worker.mjs";
        let isolate;
        export default { async fetch(request, env) {
          isolate ??= crypto.randomUUID();
          const response = await account.fetch(request, env);
          const headers = new Headers(response.headers);
          headers.set("X-Idle-Test-Isolate", isolate);
          return new Response(response.body, { status: response.status, headers });
        } };
      `,
    },
    bundle: true, write: false, format: "esm",
  })).outputFiles[0].text;
  const worker = name => ({
    name, rootPath, script, modules: true, compatibilityDate: "2026-12-17",
    bindings: { ACCOUNT_ENABLED: "1", ACCOUNT_LOCAL_FIXTURE: "synthetic", ACCOUNT_ENVIRONMENT: "test" },
    d1Databases: { ACCOUNT_DB: "account-idle-local" },
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [{ ...worker("a"), routes: ["account-test.invalid/*"] }, worker("b")],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("ACCOUNT_DB", "a");
  const migration = await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8");
  await db.batch(migration.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  await db.batch([
    db.prepare("INSERT INTO accounts VALUES ('test','viewer',NULL), ('test','pending',NULL), ('test','gone',1), ('test','member-gone',NULL)"),
    db.prepare("INSERT INTO account_offices VALUES ('test','office'), ('test','other')"),
    db.prepare("INSERT INTO account_memberships VALUES ('test','office','viewer','viewer',NULL), ('test','office','gone','viewer',NULL), ('test','office','member-gone','viewer',1)"),
    db.prepare("INSERT INTO account_room_projections VALUES ('test','office','room','Room','open',1,1), ('test','other','other-room','Other','open',1,1)"),
    db.prepare("INSERT INTO account_workspace_mappings VALUES ('test','office','room'), ('test','other','other-room')"),
  ]);
  const [a, b] = [await mf.getWorker("a"), await mf.getWorker("b")];

  async function session(name, { account = "viewer", idle = MINUTE, expires = 720 * MINUTE, revoked = null } = {}) {
    const at = Date.now();
    await db.prepare("INSERT INTO account_sessions VALUES ('test',?,?,?,?,?,?)")
      .bind(hash(opaque(name)), account, hash(opaque(name + "csrf")), at + expires, at + idle, revoked).run();
  }
  const row = name => db.prepare("SELECT * FROM account_sessions WHERE token_hash = ?").bind(hash(opaque(name))).first();
  const read = (name, entry = a, query = "", options = {}) => entry.fetch(origin + "/api/workspace" + query, {
    ...options, headers: { Cookie: cookie + "=" + opaque(name), ...options.headers },
  });
  const logout = (name, entry = a) => entry.fetch(origin + "/auth/logout", {
    method: "POST", headers: { Cookie: cookie + "=" + opaque(name), Origin: origin, "X-Account-CSRF": opaque(name + "csrf") },
  });

  await t.test("an approved read extends once and the other isolate does not write again", async () => {
    await session("fresh");
    const before = await row("fresh");
    const from = Date.now();
    const first = await read("fresh");
    assert.equal(first.status, 200);
    const after = await row("fresh");
    assert.ok(after.idle_expires_at >= from + 30 * MINUTE && after.idle_expires_at <= Date.now() + 30 * MINUTE);
    assert.deepEqual(after, { ...before, idle_expires_at: after.idle_expires_at });
    const second = await read("fresh", b);
    assert.equal(second.status, 200);
    assert.notEqual(first.headers.get("X-Idle-Test-Isolate"), second.headers.get("X-Idle-Test-Isolate"));
    assert.deepEqual(await row("fresh"), after);
  });

  await t.test("concurrent reads stop exactly at the absolute expiry", async () => {
    await session("ending", { expires: 10 * MINUTE });
    const before = await row("ending");
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => read("ending", index % 2 ? b : a)));
    assert.deepEqual(results.map(result => result.status), Array(12).fill(200));
    assert.deepEqual(await row("ending"), { ...before, idle_expires_at: before.expires_at });
  });

  await t.test("refused, expired, revoked, cross-room and non-read requests never extend", async () => {
    await session("pending", { account: "pending" });
    await session("member-gone", { account: "member-gone" });
    await session("account-gone", { account: "gone" });
    await session("revoked", { revoked: 1 });
    await session("expired", { idle: -1 });
    await session("over", { idle: -1, expires: -1 });
    await session("victim");
    const names = ["pending", "member-gone", "account-gone", "revoked", "expired", "over", "victim"];
    const snapshot = () => Promise.all(names.map(row));
    const before = await snapshot();
    for (const [name, status] of [["pending", 403], ["member-gone", 403], ["account-gone", 401], ["revoked", 401], ["expired", 401], ["over", 401]]) {
      for (const entry of [a, b]) assert.equal((await read(name, entry)).status, status, name);
    }
    for (const query of ["?officeId=other", "?roomId=other-room", "?officeId=office&roomId=other-room", "?roomId=missing",
      "?roomId=room&roomId=room", "?officeId=office&officeId=other"]) {
      assert.equal((await read("victim", b, query)).status, 403, query);
    }
    assert.equal((await read("victim", a, "", { method: "POST" })).status, 405);
    assert.equal((await a.fetch(origin + "/api/unknown", { headers: { Cookie: cookie + "=" + opaque("victim") } })).status, 404);
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("a revoke or logout racing reads is final", async () => {
    for (const name of ["logout-race", "account-race"]) {
      await session(name, { account: "viewer" });
      const revoke = name === "logout-race" ? () => logout(name, b)
        : () => db.prepare("UPDATE account_sessions SET revoked_at = 1 WHERE token_hash = ?").bind(hash(opaque(name))).run();
      const reads = Array.from({ length: 6 }, (_, index) => read(name, index % 2 ? b : a));
      const revoked = revoke();
      reads.push(...Array.from({ length: 6 }, (_, index) => read(name, index % 2 ? b : a)));
      await revoked;
      for (const result of await Promise.all(reads)) assert.ok([200, 401].includes(result.status));
      const settled = await row(name);
      assert.ok(settled.revoked_at !== null);
      assert.ok(settled.idle_expires_at <= settled.expires_at);
      for (const entry of [a, b]) assert.equal((await read(name, entry)).status, 401);
      assert.deepEqual(await row(name), settled);
    }
  });

  await t.test("a failing extension write refuses the read and changes nothing", async () => {
    await session("faulted");
    await session("throttled", { idle: 29 * MINUTE });
    await db.prepare("CREATE TRIGGER idle_fault BEFORE UPDATE ON account_sessions BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END").run();
    const before = await row("faulted");
    assert.equal((await read("faulted")).status, 503);
    assert.deepEqual(await row("faulted"), before);
    assert.equal((await read("throttled", b)).status, 200);
    await db.prepare("DROP TRIGGER idle_fault").run();
    assert.equal((await read("faulted")).status, 200);
  });
});
