// Real local workerd and D1 acceptance for the pending account quota: two Worker
// isolates on one database. Synthetic identities and fixture limits only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://configured-account.test";
const clientId = "synthetic-configured.apps.googleusercontent.com";
const path = origin + "/auth/google/start";
const callback = origin + "/auth/google/callback";
const rootPath = fileURLToPath(new URL("../", import.meta.url));
const SESSION = "__Host-office-account-test=";
const STOCK = 3, WINDOW = 4;

test("Account pending quota across two isolates and one local D1", async t => {
  const script = (await build({
    stdin: {
      resolveDir: rootPath, sourcefile: "quota-isolate-marker.mjs",
      contents: `
        import account from "./src/account-test-worker.mjs";
        let isolate;
        export default { async fetch(request, env) {
          isolate ??= crypto.randomUUID();
          const response = await account.fetch(request, env);
          const headers = new Headers(response.headers);
          headers.set("X-Quota-Test-Isolate", isolate);
          return new Response(response.body, { status: response.status, headers });
        } };
      `,
    },
    bundle: true, write: false, format: "esm",
  })).outputFiles[0].text;
  const pair = await generateKeyPair("RS256", { extractable: true });
  const jwks = { keys: [{ ...await exportJWK(pair.publicKey), kid: "fixture-rsa" }] };
  async function fakeGoogle(request) {
    if (request.url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json(jwks);
    assert.equal(request.url, "https://oauth2.googleapis.com/token");
    const fields = new URLSearchParams(await request.text());
    const [sub, nonce, challenge] = fields.get("code").split(".");
    assert.equal(createHash("sha256").update(fields.get("code_verifier")).digest("base64url"), challenge);
    const id_token = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "fixture-rsa" })
      .setIssuer("accounts.google.com").setAudience(clientId).setSubject(sub)
      .setIssuedAt().setExpirationTime("1m").sign(pair.privateKey);
    return Response.json({ id_token });
  }
  const base = {
    ACCOUNT_PROFILE: "configured-test", ACCOUNT_ENABLED: "1", ACCOUNT_ENVIRONMENT: "test", ACCOUNT_TEST_ORIGIN: origin,
    ACCOUNT_GOOGLE_CLIENT_ID: clientId, ACCOUNT_GOOGLE_CLIENT_SECRET: "synthetic-configured-secret",
    ACCOUNT_LOGIN_ADMISSION_LIMIT: "1000",
  };
  const limited = {
    ...base, ACCOUNT_PENDING_STOCK_LIMIT: String(STOCK), ACCOUNT_PENDING_WINDOW_LIMIT: String(WINDOW),
    ACCOUNT_PENDING_WINDOW_SECONDS: "3600",
  };
  const worker = (name, bindings) => ({
    name, rootPath, script, modules: true, compatibilityDate: "2026-12-30", outboundService: fakeGoogle,
    bindings, d1Databases: { ACCOUNT_DB: "account-quota-local" },
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [{ ...worker("a", limited), routes: ["configured-account.test/*"] },
      worker("b", limited), worker("unset", base)],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("ACCOUNT_DB", "a");
  for (const file of ["0001_account_workspace.sql", "0002_google_login.sql", "0007_login_admission.sql", "0008_pending_quota.sql"]) {
    const text = await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8");
    await db.batch(text.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  }
  const [a, b, unset] = [await mf.getWorker("a"), await mf.getWorker("b"), await mf.getWorker("unset")];
  const count = async table => (await db.prepare("SELECT COUNT(*) AS n FROM " + table).first()).n;
  const counts = async () => [await count("accounts"), await count("account_identities"),
    await count("account_sessions"), await count("account_creations")];
  const clear = () => db.batch(["account_google_logins", "account_login_admissions", "account_sessions",
    "account_identities", "account_memberships", "account_creations", "accounts", "account_offices"]
    .map(table => db.prepare("DELETE FROM " + table)));
  const accountOf = async sub => (await db.prepare("SELECT account_id FROM account_identities WHERE subject = ?").bind(sub).first()).account_id;
  const approve = async sub => db.batch([
    db.prepare("INSERT OR IGNORE INTO account_offices VALUES ('test','office')"),
    db.prepare("INSERT INTO account_memberships VALUES ('test','office',?,'viewer',NULL)").bind(await accountOf(sub)),
  ]);

  /** Start one login and return the callback to run; `prior` is a held session cookie. */
  async function prepare(sub, entry, prior) {
    const first = await entry.fetch(path);
    assert.equal(first.status, 200);
    const { csrf } = await first.json();
    const cookie = [first.headers.getSetCookie()[0].split(";")[0], prior].filter(Boolean).join("; ");
    const started = await entry.fetch(path, {
      method: "POST", headers: { Cookie: cookie, Origin: origin, "X-Account-CSRF": csrf, Accept: "application/json" },
    });
    assert.equal(started.status, 200);
    const params = new URL((await started.json()).location).searchParams;
    const url = callback + "?" + new URLSearchParams({
      state: params.get("state"), code: [sub, params.get("nonce"), params.get("code_challenge")].join("."),
    });
    return async () => {
      const result = await entry.fetch(url, { headers: { Cookie: cookie }, redirect: "manual" });
      const session = result.headers.getSetCookie().find(value => value.startsWith(SESSION))?.split(";")[0];
      return { session: session && session !== SESSION ? session : null, marker: result.headers.get("X-Quota-Test-Isolate") };
    };
  }
  const login = async (sub, entry = a, prior) => (await (await prepare(sub, entry, prior))()).session;
  /** Prepare every login first, then run the callbacks together across a and b. */
  async function race(subjects) {
    const runs = [];
    for (const [index, sub] of subjects.entries()) runs.push(await prepare(sub, index % 2 ? b : a));
    const results = await Promise.all(runs.map(run => run()));
    assert.equal(new Set(results.map(result => result.marker)).size, 2);
    return results.filter(result => result.session).length;
  }
  const names = prefix => Array.from({ length: 8 }, (_, index) => prefix + index);

  await t.test("concurrent new identities stop at the stock limit, and approval never frees the window", async () => {
    assert.equal(await race(names("first-")), STOCK);
    assert.deepEqual(await counts(), [STOCK, STOCK, STOCK, STOCK]);
    for (const row of (await db.prepare("SELECT subject FROM account_identities").all()).results) await approve(row.subject);
    assert.equal(await race(names("second-")), WINDOW - STOCK);
    assert.deepEqual(await counts(), [WINDOW, WINDOW, WINDOW, WINDOW]);
    await clear();
  });

  await t.test("the same new identity on two isolates makes one account", async () => {
    assert.equal(await race(["same", "same"]), 2);
    assert.deepEqual(await counts(), [1, 1, 2, 1]);
    await clear();
  });

  await t.test("untracked accounts count; missing limits admit only existing identities", async () => {
    assert.ok(await login("known"));
    for (const id of ["legacy-1", "legacy-2"]) await db.prepare("INSERT INTO accounts VALUES ('test', ?, NULL)").bind(id).run();
    const before = await counts();
    assert.equal(await login("new"), null);
    assert.equal(await login("new", unset), null);
    assert.deepEqual(await counts(), before);
    assert.ok(await login("known", unset));
    assert.equal(await count("accounts"), before[0]);
    await clear();
  });

  await t.test("a refusal keeps the held session, and a revoked identity is never recreated", async () => {
    const held = await login("holder");
    for (const sub of ["x", "y"]) assert.ok(await login(sub));
    const before = await counts();
    assert.equal(await login("over", b, held), null);
    assert.deepEqual(await counts(), before);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_sessions WHERE revoked_at IS NOT NULL").first()).n, 0);
    await db.prepare("UPDATE accounts SET revoked_at = 1 WHERE account_id = ?").bind(await accountOf("x")).run();
    assert.equal(await login("x", b), null);
    assert.deepEqual(await counts(), before);
  });

  await t.test("a failing ledger write leaves no account, identity or session", async () => {
    await clear();
    await db.prepare("CREATE TRIGGER quota_fault BEFORE INSERT ON account_creations BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END").run();
    assert.equal(await login("faulted"), null);
    assert.deepEqual(await counts(), [0, 0, 0, 0]);
    await db.prepare("DROP TRIGGER quota_fault").run();
    assert.ok(await login("faulted", b));
    assert.deepEqual(await counts(), [1, 1, 1, 1]);
  });
});
