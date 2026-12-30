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
const secret = "synthetic-configured-secret";
const callback = origin + "/auth/google/callback";
const rootPath = fileURLToPath(new URL("../", import.meta.url));

test("configured Account Test entry with local D1 and intercepted Google outbound traffic", async t => {
  const script = (await build({
    entryPoints: [rootPath + "src/account-test-worker.mjs"], bundle: true, write: false, format: "esm",
  })).outputFiles[0].text;
  const pair = await generateKeyPair("RS256", { extractable: true });
  const jwks = { keys: [{ ...await exportJWK(pair.publicKey), kid: "fixture-rsa" }] };
  const outbound = [];
  async function fakeGoogle(request) {
    outbound.push(request.url);
    if (request.url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json(jwks);
    assert.equal(request.url, "https://oauth2.googleapis.com/token");
    assert.equal(request.method, "POST");
    const fields = new URLSearchParams(await request.text());
    assert.equal(fields.get("client_id"), clientId);
    assert.equal(fields.get("client_secret"), secret);
    assert.equal(fields.get("redirect_uri"), callback);
    const [sub, nonce, challenge] = fields.get("code").split(".");
    assert.equal(createHash("sha256").update(fields.get("code_verifier")).digest("base64url"), challenge);
    const id_token = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "fixture-rsa" })
      .setIssuer("accounts.google.com").setAudience(clientId).setSubject(sub)
      .setIssuedAt().setExpirationTime("1m").sign(pair.privateKey);
    return Response.json({ id_token });
  }
  const bindings = {
    ACCOUNT_PROFILE: "configured-test", ACCOUNT_ENABLED: "1", ACCOUNT_ENVIRONMENT: "test", ACCOUNT_TEST_ORIGIN: origin,
    ACCOUNT_GOOGLE_CLIENT_ID: clientId, ACCOUNT_GOOGLE_CLIENT_SECRET: secret,
    ACCOUNT_LINK_ENABLED: "1", ACCOUNT_EMAIL_FIXTURE_KEY: "x".repeat(43),
    ACCOUNT_LOGIN_ADMISSION_LIMIT: "100",
    ACCOUNT_PENDING_STOCK_LIMIT: "100", ACCOUNT_PENDING_WINDOW_LIMIT: "100", ACCOUNT_PENDING_WINDOW_SECONDS: "3600",
  };
  const worker = (name, vars, db = true) => ({
    name, rootPath, script, modules: true, compatibilityDate: "2026-12-30",
    bindings: vars, outboundService: fakeGoogle,
    ...(db ? { d1Databases: { ACCOUNT_DB: "configured-account-local" } } : {}),
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: [
      { ...worker("configured", bindings), routes: ["configured-account.test/*"] },
      worker("disabled", { ...bindings, ACCOUNT_ENABLED: "0" }),
      worker("wrong-flag", { ...bindings, ACCOUNT_ENABLED: "true" }),
      worker("production", { ...bindings, ACCOUNT_ENVIRONMENT: "production" }),
      worker("mixed", { ...bindings, ACCOUNT_LOCAL_FIXTURE: "synthetic" }),
      worker("fixture-origin", { ...bindings, ACCOUNT_TEST_ORIGIN: "https://account-test.invalid" }),
      worker("invalid-origin", { ...bindings, ACCOUNT_TEST_ORIGIN: origin + "/path" }),
      worker("no-secret", { ...bindings, ACCOUNT_GOOGLE_CLIENT_SECRET: "" }),
      worker("no-client", { ...bindings, ACCOUNT_GOOGLE_CLIENT_ID: "" }),
      worker("no-db", bindings, false),
    ],
  }));
  t.after(() => mf.dispose());
  const configured = await mf.getWorker("configured");
  const db = await mf.getD1Database("ACCOUNT_DB", "configured");
  for (const migration of ["0001_account_workspace.sql", "0002_google_login.sql", "0007_login_admission.sql", "0008_pending_quota.sql"]) {
    const text = await readFile(new URL("../migrations/account/" + migration, import.meta.url), "utf8");
    await db.batch(text.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  }

  await t.test("closed by default, rejects production and fixture mixing, and ignores origin override headers", async () => {
    for (const name of ["disabled", "wrong-flag", "production", "mixed", "fixture-origin", "invalid-origin", "no-secret", "no-client", "no-db"]) {
      const entry = await mf.getWorker(name);
      assert.equal((await entry.fetch(origin + "/account")).status, 404, name);
      assert.equal((await entry.fetch(origin + "/auth/google/start")).status, 404, name);
    }
    const forged = await configured.fetch("https://configured-account.test:8443/auth/google/start", {
      headers: { Origin: origin, "X-Forwarded-Host": "configured-account.test", "X-Forwarded-Proto": "https" },
    });
    assert.equal(forged.status, 404);
    assert.deepEqual(outbound, []);
  });

  await t.test("hard-disabled Email and link routes and isolated viewer entry", async () => {
    for (const path of ["/auth/email/start", "/auth/email/verify", "/auth/link/start", "/auth/link/status",
      "/auth/link/google/start", "/auth/link/email/start", "/auth/link/complete", "/operator", "/mcp"]) {
      assert.equal((await configured.fetch(origin + path)).status, 404, path);
    }
    const ui = await configured.fetch(origin + "/account");
    assert.equal(ui.status, 200);
    assert.match(await ui.text(), /<body data-profile="configured-test">[\s\S]*<div id="email-options" hidden>/);
    assert.deepEqual(outbound, []);
  });

  await t.test("configured origin uses real signature verifier, and unknown subjects require explicit membership", async () => {
    const path = origin + "/auth/google/start";
    const first = await configured.fetch(path);
    const { csrf } = await first.json();
    const browserCookie = first.headers.getSetCookie()[0].split(";")[0];
    const headers = { Origin: origin, Cookie: browserCookie, "X-Account-CSRF": csrf, Accept: "application/json" };
    const wrong = await configured.fetch(path, { method: "POST", headers: { ...headers, Origin: "https://configured-account.test:8443" } });
    assert.equal(wrong.status, 403);
    const started = await configured.fetch(path, { method: "POST", headers });
    assert.equal(started.status, 200);
    const params = new URL((await started.json()).location).searchParams;
    assert.equal(params.get("redirect_uri"), callback);
    assert.equal(params.get("scope"), "openid");
    const callbackRequest = code => configured.fetch(callback + "?" + new URLSearchParams({
      state: params.get("state"), code,
    }), { headers: { Cookie: browserCookie, Accept: "text/html" }, redirect: "manual" });
    const oversized = await callbackRequest("x".repeat(4097));
    assert.equal(oversized.headers.get("Location"), "/account?signin=failed");
    assert.deepEqual(oversized.headers.getSetCookie(), []);
    assert.deepEqual(outbound, []);
    const result = await callbackRequest(["account-test-subject", params.get("nonce"), params.get("code_challenge")].join("."));
    assert.equal(result.status, 303);
    assert.equal(result.headers.get("Location"), "/account");
    assert.deepEqual(outbound, ["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v3/certs"]);
    const cookie = result.headers.getSetCookie()[0].split(";")[0];
    const view = () => configured.fetch(origin + "/api/workspace", { headers: { Cookie: cookie, "X-Role": "owner" } });
    assert.equal((await view()).status, 403);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_memberships").first()).n, 0);

    const identity = await db.prepare("SELECT * FROM account_identities").first();
    assert.equal(identity.issuer, "https://accounts.google.com");
    assert.equal(identity.subject, "account-test-subject");
    await db.batch([
      db.prepare("INSERT INTO account_offices VALUES ('test','approved')"),
      db.prepare("INSERT INTO account_memberships VALUES ('test','approved',?,'viewer',NULL)").bind(identity.account_id),
      db.prepare("INSERT INTO account_room_projections VALUES ('test','approved','room','Synthetic Test','open',1,1)"),
      db.prepare("INSERT INTO account_workspace_mappings VALUES ('test','approved','room')"),
    ]);
    assert.deepEqual(await (await view()).json(), {
      synthetic: true, officeId: "approved", roomId: "room", title: "Synthetic Test", status: "open", revision: 1,
    });
    const deadlines = () => db.prepare("SELECT expires_at, idle_expires_at FROM account_sessions").first();
    const before = await deadlines();
    assert.equal((await view()).status, 200);
    const after = await deadlines();
    assert.equal(after.expires_at, before.expires_at);
    t.diagnostic("Idle deadline changed by an authorized workspace read: " + (after.idle_expires_at > before.idle_expires_at));
    await db.prepare("UPDATE account_sessions SET idle_expires_at=1").run();
    assert.equal((await view()).status, 401);
    await db.prepare("UPDATE account_sessions SET idle_expires_at=?").bind(after.idle_expires_at).run();

    const csrfCookie = result.headers.getSetCookie().find(value => value.startsWith("__Host-office-csrf-test="));
    const logout = await configured.fetch(origin + "/auth/logout", { method: "POST", headers: {
      Cookie: cookie, Origin: origin, "X-Account-CSRF": csrfCookie.split(";")[0].split("=")[1],
    } });
    assert.equal(logout.status, 204);
    assert.equal((await view()).status, 401);
  });
  // Diagnostic, not assertions requiring the current lack of a rate limiter.
  // Keep the probe bounded and entirely inside the test D1 and fake provider.
  if (process.env.ACCOUNT_TEST_SECURITY_PROBE === "1") await t.test("bounded preflight admission measurements", async t => {
    const path = origin + "/auth/google/start";
    const count = async table => (await db.prepare("SELECT COUNT(*) AS n FROM " + table).first()).n;
    const loginBefore = await count("account_google_logins");
    const accountBefore = await count("accounts");
    const membershipBefore = await count("account_memberships");
    const beforeOutbound = outbound.length;
    const starts = await Promise.all(Array.from({ length: 12 }, () => configured.fetch(path)));
    t.diagnostic(JSON.stringify({
      phase: "cookie-free GET", requests: starts.length,
      accepted: starts.filter(result => result.status === 200).length,
      newRows: await count("account_google_logins") - loginBefore,
      outboundRequests: outbound.length - beforeOutbound,
    }));
    let posted = 0, completed = 0, pendingDenied = 0;
    for (const [index, initial] of starts.entries()) {
      if (initial.status !== 200) continue;
      const { csrf } = await initial.json();
      const browser = initial.headers.getSetCookie()[0]?.split(";")[0];
      if (!browser) continue;
      const started = await configured.fetch(path, {
        method: "POST", headers: { Cookie: browser, Origin: origin, "X-Account-CSRF": csrf, Accept: "application/json" },
      });
      if (started.status !== 200) continue;
      posted++;
      if (index >= 6) continue;
      const params = new URL((await started.json()).location).searchParams;
      const result = await configured.fetch(callback + "?" + new URLSearchParams({
        state: params.get("state"), code: ["probe-" + index, params.get("nonce"), params.get("code_challenge")].join("."),
      }), { headers: { Cookie: browser }, redirect: "manual" });
      const session = result.headers.getSetCookie().find(value => value.startsWith("__Host-office-account-test="));
      if (!session || !session.split(";")[0].split("=")[1]) continue;
      completed++;
      const workspace = await configured.fetch(origin + "/api/workspace", { headers: { Cookie: session.split(";")[0] } });
      if (workspace.status === 403) pendingDenied++;
    }
    t.diagnostic(JSON.stringify({
      phase: "valid synthetic Google subjects", posted, completed, pendingDenied,
      newAccounts: await count("accounts") - accountBefore,
      newMemberships: await count("account_memberships") - membershipBefore,
      outboundRequests: outbound.length - beforeOutbound,
    }));
    assert.equal(pendingDenied, completed);
    assert.equal(await count("account_memberships"), membershipBefore);
  });

});
