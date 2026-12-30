import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://account-test.invalid";
const cookie = "__Host-office-account-test";
const rootPath = fileURLToPath(new URL("../", import.meta.url));
const scriptPath = fileURLToPath(new URL("../src/account-worker.mjs", import.meta.url));
const hash = value => createHash("sha256").update(value).digest("hex");
const opaque = name => createHash("sha256").update("synthetic-test-only:" + name).digest("base64url");
const token = Object.fromEntries(["first", "second", "pending", "foreign", "absolute", "idle", "revoked"]
  .map(name => [name, opaque(name)]));
const csrf = Object.fromEntries(Object.keys(token).map(name => [name, opaque("csrf:" + name)]));
const visible = {
  synthetic: true, officeId: "syn-office", roomId: "syn-room", title: "Synthetic room", status: "open", revision: 4,
};

async function seed(db) {
  const migration = await readFile(new URL("../migrations/account/0001_account_workspace.sql", import.meta.url), "utf8");
  await db.batch(migration.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  const far = Date.now() + 600_000;
  const sessions = [
    ["test", "first", "syn-viewer", far, far, null],
    ["test", "second", "syn-viewer", far, far, null],
    ["test", "pending", "syn-pending", far, far, null],
    ["production", "foreign", "syn-foreign", far, far, null],
    ["test", "absolute", "syn-viewer", 1, 1, null],
    ["test", "idle", "syn-viewer", far, 1, null],
    ["test", "revoked", "syn-revoked", far, far, null],
  ];
  await db.batch([
    db.prepare("INSERT INTO accounts VALUES ('test','syn-viewer',NULL), ('test','syn-pending',NULL), ('test','syn-revoked',1), ('production','syn-foreign',NULL)"),
    db.prepare("INSERT INTO account_identities VALUES ('test','email','email','viewer@account.invalid','syn-viewer')"),
    db.prepare("INSERT INTO account_offices VALUES ('test','syn-office'), ('test','syn-other-office'), ('production','syn-office')"),
    db.prepare("INSERT INTO account_memberships VALUES ('test','syn-office','syn-viewer','viewer',NULL), ('test','syn-other-office','syn-pending','owner',NULL), ('production','syn-office','syn-foreign','viewer',NULL)"),
    db.prepare(`INSERT INTO account_room_projections VALUES
      ('test','syn-office','syn-room','Synthetic room','open',4,1),
      ('test','syn-office','syn-unmapped','Unmapped projection','open',8,1),
      ('test','syn-other-office','syn-other-room','Other workspace','closed',9,1),
      ('production','syn-office','syn-room','Foreign workspace','closed',7,1)`),
    db.prepare("INSERT INTO account_workspace_mappings VALUES ('test','syn-office','syn-room'), ('test','syn-other-office','syn-other-room'), ('production','syn-office','syn-room')"),
    ...sessions.map(([env, name, id, exp, idle, revoked]) => db.prepare("INSERT INTO account_sessions VALUES (?,?,?,?,?,?,?)")
      .bind(env, hash(token[name]), id, hash(csrf[name]), exp, idle, revoked)),
    db.prepare("CREATE TABLE synthetic_unrelated (note TEXT)"),
    db.prepare("INSERT INTO synthetic_unrelated VALUES ('untouched')"),
  ]);
}

test("standalone Account Worker with local D1", async t => {
  const bindings = { ACCOUNT_ENABLED: "1", ACCOUNT_LOCAL_FIXTURE: "synthetic", ACCOUNT_ENVIRONMENT: "test" };
  const script = (await build({ entryPoints: [scriptPath], bundle: true, write: false, format: "esm" })).outputFiles[0].text;
  const worker = (name, vars) => ({
    name, bindings: vars, rootPath, script, modules: true, compatibilityDate: "2026-12-17",
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [
      { ...worker("account", { ...bindings, OPERATOR_SECRET: "synthetic-secret-must-not-leak" }),
        routes: ["account-test.invalid/*"], d1Databases: { ACCOUNT_DB: "account-synthetic-local" } },
      worker("off", {}),
      worker("wrong-flag", { ...bindings, ACCOUNT_ENABLED: "true" }),
      worker("no-local", { ...bindings, ACCOUNT_LOCAL_FIXTURE: "wrong" }),
      worker("prod", { ...bindings, ACCOUNT_ENVIRONMENT: "production" }),
    ],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("ACCOUNT_DB", "account");
  const entry = await mf.getWorker("account");
  const fetch = (path, device, options = {}) => {
    const headers = new Headers(options.headers);
    if (device) headers.set("Cookie", cookie + "=" + token[device]);
    return entry.fetch(origin + path, { ...options, headers });
  };
  const expect = async (response, status, body) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), body);
  };
  const logout = (device, requestOrigin = origin, csrfToken = csrf[device]) =>
    fetch("/auth/logout", device, { method: "POST", headers: { Origin: requestOrigin, "X-Account-CSRF": csrfToken } });

  await seed(db);
  await t.test("default-off, wrong environment, and non-fixture origin do not reach D1", async () => {
    for (const name of ["off", "wrong-flag", "no-local", "prod"]) {
      const disabled = await mf.getWorker(name);
      await expect(await disabled.fetch(origin + "/api/workspace", {
        headers: { Cookie: cookie + "=" + token.first, "X-Account-Enabled": "1" },
      }), 404, { error: "not_found" });
    }
    await expect(await entry.fetch("https://another.invalid/api/workspace"), 404, { error: "not_found" });
    for (const path of ["/operator", "/auth/google/start", "/auth/email/start", "/auth/email/verify", "/api/seed", "/api/grant", "/.well-known/openid-configuration"]) {
      await expect(await fetch(path, "first", { method: "POST" }), 404, { error: "not_found" });
    }
  });

  await t.test("two independent cookies get the same allowlisted projection", async () => {
    for (const device of ["first", "second"]) {
      await expect(await fetch("/api/workspace", device), 200, visible);
    }
    await expect(await fetch("/api/workspace?officeId=syn-office&roomId=syn-room", "first"), 200, visible);
    await expect(await fetch("/api/workspace", "first", { method: "POST" }), 405, { error: "method_not_allowed" });
  });

  await t.test("sessions, room mapping, membership and environment gate every read", async () => {
    for (const device of [undefined, "foreign", "absolute", "idle", "revoked"]) {
      await expect(await fetch("/api/workspace", device, {
        headers: { "X-Account-Id": "syn-viewer", "X-Role": "owner", Authorization: "Bearer synthetic" },
      }), 401, { error: "unauthenticated" });
    }
    await expect(await fetch("/api/workspace", undefined, {
      headers: { Cookie: cookie + "=" + token.first + "; " + cookie + "=" + token.second },
    }), 401, { error: "unauthenticated" });
    for (const [device, path] of [
      ["first", "?roomId=syn-unmapped"], ["first", "?roomId=syn-missing"],
      ["first", "?officeId=syn-other-office"], ["first", "?roomId=syn-other-room"],
      ["pending", "?officeId=syn-office&roomId=syn-room"],
    ]) {
      await expect(await fetch("/api/workspace" + path, device, {
        headers: { "X-Account-Id": "syn-viewer", "X-Office-Id": "syn-office", "X-Role": "owner" },
      }), 403, { error: "forbidden" });
    }
    await db.prepare("UPDATE account_memberships SET revoked_at = 1 WHERE account_id = 'syn-pending'").run();
    await expect(await fetch("/api/workspace", "pending"), 403, { error: "forbidden" });
    await assert.rejects(db.prepare("INSERT INTO account_memberships VALUES ('test','syn-office','syn-foreign','viewer',NULL)").run());
    await assert.rejects(db.prepare("INSERT INTO account_workspace_mappings VALUES ('production','syn-other-office','syn-other-room')").run());
  });

  await t.test("logout requires exact origin and bound CSRF, and changes only the selected session", async () => {
    const before = (await db.prepare("SELECT * FROM account_sessions ORDER BY token_hash").all()).results;
    const snapshot = () => db.batch([
      "accounts", "account_identities", "account_offices", "account_memberships", "account_room_projections",
      "account_workspace_mappings", "synthetic_unrelated",
    ].map(table => db.prepare("SELECT * FROM " + table)));
    const beforeOther = (await snapshot()).map(result => result.results);
    await expect(await logout("first", "https://account-test.invalid:444"), 403, { error: "forbidden" });
    await expect(await logout("first", origin, csrf.second), 403, { error: "forbidden" });
    await expect(await fetch("/auth/logout", "first", { method: "POST" }), 403, { error: "forbidden" });
    assert.deepEqual((await db.prepare("SELECT * FROM account_sessions ORDER BY token_hash").all()).results, before);

    const attempts = await Promise.all([logout("first"), logout("first")]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [204, 401]);
    const response = attempts.find(r => r.status === 204);
    assert.deepEqual(response.headers.getSetCookie(), [
      cookie + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
      "__Host-office-csrf-test=; Path=/; Max-Age=0; Secure; SameSite=Lax",
    ]);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    await expect(await fetch("/api/workspace", "first"), 401, { error: "unauthenticated" });
    await expect(await fetch("/api/workspace", "second"), 200, visible);

    const after = (await db.prepare("SELECT * FROM account_sessions ORDER BY token_hash").all()).results;
    const revoked = after.find(row => row.token_hash === hash(token.first));
    assert.ok(Number.isSafeInteger(revoked.revoked_at));
    revoked.revoked_at = null;
    assert.deepEqual(after, before);
    assert.deepEqual((await snapshot()).map(result => result.results), beforeOther);
  });

  await t.test("real D1 error denies access without database details", async () => {
    await db.prepare("DROP TABLE account_workspace_mappings").run();
    await expect(await fetch("/api/workspace", "second"), 503, { error: "unavailable" });
    await db.prepare("DROP TABLE account_sessions").run();
    const failure = await logout("second");
    await expect(failure, 503, { error: "unavailable" });
    assert.equal(failure.headers.get("Set-Cookie"), null);
  });
});
