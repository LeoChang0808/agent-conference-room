import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://account-test.invalid";
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = `
import { createAccountWorker } from "./src/account-worker.mjs";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
let pair;
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const transport = async (url, options) => {
  if (options.redirect !== "error") throw Error("Unsafe");
  pair ??= generateKeyPair("RS256", { extractable: true });
  const { publicKey, privateKey } = await pair;
  if (url === "https://www.googleapis.com/oauth2/v3/certs") {
    return Response.json({ keys: [{ ...await exportJWK(publicKey), kid: "synthetic" }] });
  }
  if (url !== "https://oauth2.googleapis.com/token") throw Error("Unpinned URL");
  const fields = options.body;
  const [subject, nonce, challenge, kind] = fields.get("code").split(".");
  const callback = kind === "link" ? "/auth/link/google/callback" : "/auth/google/callback";
  if (fields.get("client_secret") !== "synthetic-only" || fields.get("client_id") !== "synthetic-client" ||
      fields.get("redirect_uri") !== "https://account-test.invalid" + callback) throw Error("Invalid exchange");
  const expected = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fields.get("code_verifier")))));
  if (challenge !== expected) throw Error("Wrong verifier");
  const id_token = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "synthetic" })
    .setIssuer("accounts.google.com").setAudience("synthetic-client").setSubject(subject)
    .setIssuedAt().setExpirationTime("1m").sign(privateKey);
  return Response.json({ id_token });
};
export default { fetch(request, env) {
  return createAccountWorker({ transport, async deliverEmail({ email, code, challenge }) {
    if (email === "failure@account.invalid") throw Error("Synthetic delivery fault");
    await env.ACCOUNT_DB.prepare("INSERT INTO fake_delivery (email, code, challenge) VALUES (?, ?, ?)").bind(email, code, challenge ?? null).run();
    return true;
  } }).fetch(request, env);
} };
`;

test("Google code flow through local workerd and D1 with isolated RSA transport", async t => {
  const script = (await build({
    stdin: { contents: fixture, resolveDir: root, sourcefile: "synthetic-google-worker.mjs" },
    bundle: true, format: "esm", write: false,
  })).outputFiles[0].text;
  const bindings = {
    ACCOUNT_ENABLED: "1", ACCOUNT_LINK_ENABLED: "1", ACCOUNT_LOCAL_FIXTURE: "synthetic", ACCOUNT_ENVIRONMENT: "test",
    ACCOUNT_GOOGLE_CLIENT_ID: "synthetic-client", ACCOUNT_GOOGLE_CLIENT_SECRET: "synthetic-only",
    ACCOUNT_EMAIL_FIXTURE_KEY: "x".repeat(43),
  };
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
    workers: ["account", "foreign"].map(name => ({
      name, script, modules: true, rootPath: root, compatibilityDate: "2026-12-17",
      routes: name === "account" ? ["account-test.invalid/*"] : [],
      bindings: name === "account" ? bindings : { ...bindings, ACCOUNT_ENVIRONMENT: "production" },
      d1Databases: { ACCOUNT_DB: "synthetic-account-google" },
    })),
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("ACCOUNT_DB", "account");
  const entry = await mf.getWorker("account");
  for (const file of ["0001_account_workspace.sql", "0002_google_login.sql", "0003_email_login.sql", "0004_account_link.sql", "0005_google_link_reauth.sql", "0006_email_link_reauth.sql", "0007_login_admission.sql", "0008_pending_quota.sql"]) {
    const migration = await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8");
    await db.batch(migration.split(";").map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
  }
  await db.batch([
    db.prepare("CREATE TABLE fake_delivery (id INTEGER PRIMARY KEY, email TEXT, code TEXT, challenge TEXT)"),
    db.prepare("INSERT INTO accounts VALUES ('test','viewer',NULL)"),
    db.prepare("INSERT INTO account_identities VALUES ('test','google','https://accounts.google.com','known','viewer')"),
    db.prepare("INSERT INTO account_identities VALUES ('test','email','email','pending','viewer')"),
    db.prepare("INSERT INTO account_offices VALUES ('test','office')"),
    db.prepare("INSERT INTO account_memberships VALUES ('test','office','viewer','viewer',NULL)"),
    db.prepare("INSERT INTO account_room_projections VALUES ('test','office','room','Synthetic','open',5,1)"),
    db.prepare("INSERT INTO account_workspace_mappings VALUES ('test','office','room')"),
  ]);

  const path = "/auth/google/start";
  const call = (route, headers = {}, method = "GET", worker = entry) =>
    worker.fetch(origin + route, { method, headers, redirect: "manual" });
  const firstCookie = response => response.headers.getSetCookie()[0]?.split(";")[0];
  const start = (browser, csrf) => call(path, { Cookie: browser, Origin: origin, "X-Account-CSRF": csrf }, "POST");
  async function open(prior = "") {
    const initial = await call(path, { Cookie: prior });
    assert.equal(initial.status, 200);
    const { csrf } = await initial.json();
    const browser = [firstCookie(initial), prior].filter(Boolean).join("; ");
    assert.match(initial.headers.getSetCookie()[0], /Secure; HttpOnly; SameSite=Lax/);
    const starts = await Promise.all([start(browser, csrf), start(browser, csrf)]);
    assert.deepEqual(starts.map(r => r.status).sort(), [303, 409]);
    const started = starts.find(r => r.status === 303);
    assert.equal(started.status, 303);
    assert.equal(started.headers.get("Cache-Control"), "no-store");
    const params = new URL(started.headers.get("Location")).searchParams;
    const callback = (subject, { state = params.get("state"), nonce = params.get("nonce") } = {}) =>
      "/auth/google/callback?" + new URLSearchParams({ state, code: [subject, nonce, params.get("code_challenge")].join(".") });
    return { browser, callback, csrf };
  }
  async function failed(response) {
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("Location"), "/auth/google/error");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.equal(await response.text(), "");
  }
  const count = async table => (await db.prepare("SELECT COUNT(*) AS n FROM " + table).first()).n;

  let activeCookie;
  await t.test("known viewer, pending identity, rotation and no email merge", async () => {
    const a = await open();
    const result = await call(a.callback("known"), { Cookie: a.browser });
    assert.equal(result.status, 303);
    assert.equal(result.headers.get("Location"), "/api/workspace");
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    assert.match(result.headers.getSetCookie()[0], /Secure; HttpOnly; SameSite=Lax/);
    const old = firstCookie(result);
    assert.equal((await start(a.browser, a.csrf)).status, 409);
    assert.equal((await call(path, { Cookie: a.browser })).status, 409);
    await failed(await call(a.callback("known"), { Cookie: a.browser }));
    assert.equal(await count("account_sessions"), 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_google_logins WHERE claimed = 1 AND session_hash IS NOT NULL AND verifier IS NULL").first()).n, 1);
    assert.equal((await (await call("/api/workspace", { Cookie: old })).json()).revision, 5);

    const repeat = await open(old);
    const rotated = await call(repeat.callback("known"), { Cookie: repeat.browser });
    assert.equal(rotated.status, 303);
    assert.equal((await call("/api/workspace", { Cookie: old })).status, 401);
    activeCookie = firstCookie(rotated);
    assert.equal((await call("/api/workspace", { Cookie: activeCookie })).status, 200);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_sessions WHERE revoked_at IS NULL").first()).n, 1);
    assert.equal((await start(repeat.browser, repeat.csrf)).status, 409);
    await db.prepare("UPDATE account_google_logins SET expires_at = 1 WHERE session_hash IS NOT NULL").run();
    const spentRows = async () => (await db.prepare("SELECT COUNT(*) AS n FROM account_google_logins WHERE session_hash IS NOT NULL").first()).n;
    const spent = await spentRows();
    // A bootstrap writes nothing, so it cleans nothing; a refusal cleans nothing either.
    assert.equal((await call(path, { Cookie: activeCookie })).status, 200);
    assert.equal((await start(repeat.browser, repeat.csrf)).status, 409);
    assert.equal(await spentRows(), spent);
    await failed(await call(repeat.callback("known"), { Cookie: repeat.browser }));

    const b = await open();
    assert.equal(await count("account_google_logins WHERE session_hash IS NOT NULL"), 0);
    const pending = await call(b.callback("pending"), { Cookie: b.browser });
    assert.equal(pending.status, 303);
    assert.equal((await call("/api/workspace", { Cookie: firstCookie(pending) })).status, 403);
    assert.equal(await count("accounts"), 2);
    assert.equal(await count("account_memberships"), 1);
  });

  await t.test("CSRF, wrong browser/state/environment/nonce, expiry and replay", async () => {
    const a = await open();
    const other = await open();
    const before = await count("account_sessions");
    assert.equal((await call(path, {
      Cookie: a.browser, Origin: origin, "X-Account-CSRF": a.csrf,
    }, "POST")).status, 409);
    assert.equal((await call(path, { Cookie: a.browser, "X-Account-CSRF": a.csrf }, "POST")).status, 403);
    await failed(await call(a.callback("known"), { Cookie: other.browser }));
    await failed(await call(a.callback("known", { state: "z".repeat(43) }), { Cookie: a.browser }));
    assert.equal((await call(a.callback("known"), { Cookie: a.browser }, "GET", await mf.getWorker("foreign"))).status, 404);
    await failed(await call(a.callback("known", { nonce: "bad" }), { Cookie: a.browser }));
    await failed(await call(a.callback("known"), { Cookie: a.browser }));
    assert.equal((await start(a.browser, a.csrf)).status, 303);
    await db.prepare("UPDATE account_google_logins SET expires_at = 1").run();
    await failed(await call(other.callback("known"), { Cookie: other.browser }));
    assert.equal(await count("account_sessions"), before);

    const race = await open();
    const responses = await Promise.all([1, 2].map(() => call(race.callback("known"), { Cookie: race.browser })));
    assert.deepEqual(responses.map(r => r.headers.get("Location")).sort(), ["/api/workspace", "/auth/google/error"]);
    assert.equal(await count("account_sessions"), before + 1);
  });

  const emailPath = "/auth/email/start";
  const emailPost = (route, device, payload, requestOrigin = origin) => entry.fetch(origin + route, {
    method: "POST", redirect: "manual", body: JSON.stringify(payload),
    headers: { Cookie: device.browser, "X-Account-CSRF": device.csrf, Origin: requestOrigin },
  });
  async function emailBrowser(prior = "") {
    const initial = await call(emailPath);
    assert.equal(initial.status, 200);
    return { browser: [firstCookie(initial), prior].filter(Boolean).join("; "), ...(await initial.json()) };
  }
  const newest = email => db.prepare("SELECT code FROM fake_delivery WHERE email = ? ORDER BY id DESC LIMIT 1").bind(email).first("code");
  const send = (device, email, requestOrigin) => emailPost(emailPath, device, { email }, requestOrigin);
  const verify = (device, email, code) => emailPost("/auth/email/verify", device, { email, code });
  const blind = { message: "If eligible, a code will be sent." };

  await t.test("Email success, resend, wrong browser, rate limit and cross-method generation", async () => {
    const email = "viewer@account.invalid";
    const device = await emailBrowser();
    const other = await emailBrowser();
    const before = await count("account_sessions");
    assert.equal((await send(device, email, "https://account-test.invalid:444")).status, 403);
    assert.deepEqual(await (await send(device, " viewer@ACCOUNT.INVALID ")).json(), blind);
    assert.deepEqual(await (await send(device, email)).json(), blind);
    const old = await newest(email);
    assert.deepEqual(await (await send(device, email)).json(), blind);
    const current = await newest(email);
    assert.match(current, /^[0-9]{8}$/);
    const record = await db.prepare("SELECT * FROM account_email_challenges WHERE email = ?").bind(email).first();
    assert.match(record.otp_hash, /^[0-9a-f]{64}$/);
    assert.ok(Object.values(record).every(value => value !== current));
    assert.notEqual(old, current);
    const delivered = await count("fake_delivery");
    assert.deepEqual(await (await send(device, email)).json(), blind);
    assert.equal(await count("fake_delivery"), delivered);
    assert.equal((await start(device.browser, device.csrf)).status, 409);
    assert.equal((await verify(other, email, current)).status, 401);
    assert.equal((await verify(device, email, old)).status, 401);
    const race = await Promise.all([verify(device, email, current), verify(device, email, current)]);
    assert.deepEqual(race.map(r => r.status).sort(), [303, 401]);
    const session = firstCookie(race.find(r => r.status === 303));
    assert.equal((await call("/api/workspace", { Cookie: session })).status, 403);
    assert.equal(await count("account_sessions"), before + 1);
    assert.deepEqual(await (await send(device, "another@account.invalid")).json(), blind);
    assert.equal(await count("fake_delivery"), delivered);

    const google = await open(session);
    assert.deepEqual(await (await send(google, "another@account.invalid")).json(), blind);
    assert.equal(await count("fake_delivery"), delivered);
    const swapped = await call(google.callback("known"), { Cookie: google.browser });
    assert.equal(swapped.status, 303);
    assert.equal((await call("/api/workspace", { Cookie: session })).status, 401);
    assert.equal((await call("/api/workspace", { Cookie: firstCookie(swapped) })).status, 200);
  });

  let emailSession;
  await t.test("delivery failure, expiry, D1 rollback, and independent devices", async () => {
    const device = await emailBrowser(activeCookie);
    const failure = "failure@account.invalid";
    assert.deepEqual(await (await send(device, failure)).json(), blind);
    assert.equal(await newest(failure), null);
    assert.equal((await verify(device, failure, "12345678")).status, 401);
    assert.equal((await call("/api/workspace", { Cookie: activeCookie })).status, 200);

    const expired = "expired@account.invalid";
    await send(device, expired);
    await db.prepare("UPDATE account_email_challenges SET expires_at = 1 WHERE email = ?").bind(expired).run();
    assert.equal((await verify(device, expired, await newest(expired))).status, 401);

    const rolled = await emailBrowser(activeCookie);
    const email = "rollback@account.invalid";
    await send(rolled, email);
    const before = await count("accounts");
    await db.prepare(`CREATE TRIGGER email_fault BEFORE INSERT ON account_sessions
       BEGIN SELECT RAISE(ABORT,'synthetic Email failure'); END`).run();
    const failed = await verify(rolled, email, await newest(email));
    assert.equal(failed.status, 401);
    assert.deepEqual(failed.headers.getSetCookie(), []);
    assert.equal(await count("accounts"), before);
    assert.equal((await call("/api/workspace", { Cookie: activeCookie })).status, 200);
    await db.prepare("DROP TRIGGER email_fault").run();

    const shared = "two-devices@account.invalid";
    const first = await emailBrowser();
    await send(first, shared);
    const one = await verify(first, shared, await newest(shared));
    const second = await emailBrowser();
    await send(second, shared);
    const two = await verify(second, shared, await newest(shared));
    assert.equal(one.status, 303);
    assert.equal(two.status, 303);
    emailSession = two;
    for (const response of [one, two]) assert.equal((await call("/api/workspace", { Cookie: firstCookie(response) })).status, 403);
    await db.prepare(`INSERT INTO account_memberships
      SELECT environment, 'office', account_id, 'viewer', NULL FROM account_identities
      WHERE environment = 'test' AND provider = 'email' AND subject = ?`).bind(shared).run();
    for (const response of [one, two]) {
      assert.equal((await (await call("/api/workspace", { Cookie: firstCookie(response) })).json()).revision, 5);
    }
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_identities WHERE provider='email' AND subject=?")
      .bind(shared).first()).n, 1);
  });

  const linkEmail = (step, linked, slot, payload) => entry.fetch(origin + "/auth/link/email/" + step, {
    method: "POST", redirect: "manual", body: JSON.stringify(payload),
    headers: { ...linked, "X-Account-Link-Slot": slot },
  });
  async function linkChallenge(response) {
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ["challenge", "message"]);
    assert.equal(body.message, blind.message);
    assert.match(body.challenge, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    return body.challenge;
  }
  const linkMail = email => db.prepare("SELECT challenge, code FROM fake_delivery WHERE email=? AND challenge IS NOT NULL ORDER BY id DESC LIMIT 1")
    .bind(email).first();
  const rollWindow = () => db.prepare("UPDATE account_email_limits SET window=-1").run();

  await t.test("dedicated Google link reauthentication with real jose and no normal session issuance", async () => {
    const digest = value => createHash("sha256").update(value).digest("hex");
    const existing = await open();
    const login = await call(existing.callback("known"), { Cookie: existing.browser });
    const cookie = firstCookie(login);
    const csrf = login.headers.getSetCookie().find(value => value.startsWith("__Host-office-csrf-test="))
      .split(";")[0].split("=")[1];
    const headers = { Cookie: cookie, Origin: origin, "X-Account-CSRF": csrf };
    const response = await call("/auth/link/start", headers, "POST");
    assert.equal(response.status, 201);
    const { link } = await response.json();
    const browserCookie = firstCookie(response);
    const linked = { ...headers, Cookie: cookie + "; " + browserCookie, "X-Account-Link": link, "X-Account-Link-Slot": "existing" };
    const startPath = "/auth/link/google/start";
    const callbackPath = "/auth/link/google/callback";
    for (const bad of [{ ...linked, Cookie: cookie }, { ...linked, "X-Account-CSRF": "wrong" },
      { ...linked, "X-Account-Link": "z".repeat(43) }, { ...linked, "X-Account-Link-Slot": "invalid" }]) {
      assert.equal((await call(startPath, bad, "POST")).status, 403);
    }
    const tx = async (subject, nonceOverride) => {
      const response = await call(startPath, linked, "POST");
      assert.equal(response.status, 303);
      const params = new URL(response.headers.get("Location")).searchParams;
      assert.equal(params.get("prompt"), "select_account");
      assert.equal(params.get("redirect_uri"), origin + callbackPath);
      const code = [subject, nonceOverride ?? params.get("nonce"), params.get("code_challenge"), "link"].join(".");
      return callbackPath + "?" + new URLSearchParams({ state: params.get("state"), code });
    };
    const fail = async (path, request = linked) => failed(await call(path, request));
    const sessions = await count("account_sessions");
    const loginOnly = await open();
    await fail(loginOnly.callback("known").replace("/auth/google/callback", callbackPath));
    const exp = await tx("known");
    await db.prepare("UPDATE account_google_link_auth SET expires_at=1").run();
    await fail(exp);
    await fail(await tx("known", "wrong-nonce"));
    await fail(await tx("another-subject"));

    const valid = await tx("known");
    await fail(valid, { Cookie: cookie });
    await fail(valid, { Cookie: browserCookie });
    const normalCode = new URL(origin + loginOnly.callback("known")).searchParams.get("code");
    const mixed = new URL(origin + await tx("known"));
    mixed.searchParams.set("code", normalCode);
    await fail(mixed.pathname + mixed.search);
    const race = await Promise.all([call(valid, linked), call(valid, linked)]);
    assert.deepEqual(race.map(r => r.headers.get("Location")).sort(), ["/auth/google/error", "/auth/link/google/ready"]);
    for (const result of race) {
      assert.deepEqual(result.headers.getSetCookie(), []);
      assert.equal(result.headers.get("Cache-Control"), "no-store");
    }
    assert.equal(await count("account_sessions"), sessions);
    assert.equal(await count("account_link_proofs"), 1);
    assert.equal((await call("/auth/link/proof", linked, "POST")).status, 404);

    await rollWindow();
    const incoming = "linked@account.invalid";
    const normal = await emailBrowser();
    assert.equal((await send(normal, incoming)).status, 202);
    const normalCodeOnly = await newest(incoming);
    const sendLink = email => linkEmail("start", linked, "incoming", { email });
    const verifyLink = (payload, headers = linked, slot = "incoming") => linkEmail("verify", headers, slot, payload);
    const ineligible = await linkChallenge(await sendLink("two-devices@account.invalid"));
    const failedDelivery = await linkChallenge(await sendLink("failure@account.invalid"));
    const malformed = await linkChallenge(await sendLink("invalid address"));
    assert.equal(await linkMail("two-devices@account.invalid"), null);
    assert.equal(await linkMail("failure@account.invalid"), null);
    assert.equal(await db.prepare("SELECT nonce FROM account_email_link_challenges WHERE nonce IN (?,?)")
      .bind(ineligible, malformed).first(), null);
    assert.equal((await verifyLink({ email: "failure@account.invalid", challenge: failedDelivery, code: "12345678" })).status, 401);
    const olderChallenge = await linkChallenge(await sendLink(incoming));
    const older = { challenge: olderChallenge, code: (await linkMail(incoming)).code };
    const currentChallenge = await linkChallenge(await sendLink(incoming));
    const captured = await linkMail(incoming);
    assert.equal(captured.challenge, currentChallenge);
    const current = { challenge: currentChallenge, code: captured.code };
    assert.notEqual(current.challenge, older.challenge);
    const throttled = await linkChallenge(await sendLink(incoming));
    assert.notEqual(throttled, currentChallenge);
    assert.deepEqual(await linkMail(incoming), current);
    assert.equal((await verifyLink({ ...current, email: incoming, challenge: throttled })).status, 401);
    assert.equal((await verifyLink({ email: incoming, code: normalCodeOnly })).status, 401);
    assert.equal((await verifyLink({ email: incoming, ...older })).status, 401);
    assert.equal((await verifyLink({ email: incoming, ...current }, linked, "existing")).status, 401);
    assert.equal((await verifyLink({ email: incoming, ...current }, { ...linked, Cookie: cookie })).status, 403);
    assert.equal((await verifyLink({ email: incoming, ...current }, { ...linked, Cookie: browserCookie })).status, 403);
    assert.equal((await verifyLink({ email: incoming, ...current }, { ...linked, "X-Account-Link": "z".repeat(43) })).status, 401);
    assert.equal((await verifyLink({ email: incoming, ...current, code: current.code === "00000000" ? "11111111" : "00000000" })).status, 401);

    await db.prepare(`CREATE TRIGGER link_email_fault BEFORE INSERT ON account_link_proofs
      WHEN NEW.provider='email' BEGIN SELECT RAISE(ABORT,'synthetic proof fault'); END`).run();
    assert.equal((await verifyLink({ email: incoming, ...current })).status, 401);
    assert.equal((await db.prepare("SELECT consumed_by FROM account_email_link_challenges WHERE nonce=?").bind(current.challenge).first()).consumed_by, null);
    await db.prepare("DROP TRIGGER link_email_fault").run();
    const attempts = await Promise.all([verifyLink({ email: incoming, ...current }), verifyLink({ email: incoming, ...current })]);
    assert.deepEqual(attempts.map(result => result.status).sort(), [200, 401]);
    assert.equal(await count("account_sessions"), sessions);
    const completed = await call("/auth/link/complete", linked, "POST");
    assert.equal(completed.status, 204);
    assert.equal(await db.prepare("SELECT account_id FROM account_identities WHERE provider='email' AND subject='linked@account.invalid'")
      .first("account_id"), "viewer");
    assert.equal((await call("/api/workspace", { Cookie: cookie })).status, 401);
    assert.equal((await call("/api/workspace", { Cookie: firstCookie(completed) })).status, 200);

    await rollWindow();
    const emailDevice = await emailBrowser();
    await send(emailDevice, incoming);
    const emailLogin = await verify(emailDevice, incoming, await newest(incoming));
    const googleDevice = await open();
    const googleLogin = await call(googleDevice.callback("known"), { Cookie: googleDevice.browser });
    const tokens = [emailLogin, googleLogin].map(firstCookie);
    assert.notEqual(tokens[0], tokens[1]);
    for (const token of tokens) {
      const wire = token.split("=")[1];
      const digest = createHash("sha256").update(wire).digest("hex");
      assert.equal(await db.prepare("SELECT account_id FROM account_sessions WHERE token_hash=?").bind(digest).first("account_id"), "viewer");
      const view = await call("/api/workspace", { Cookie: token });
      assert.equal(view.status, 200);
      assert.equal((await view.json()).revision, 5);
    }
  });

  await t.test("incoming Google proof rejects another account and can link to an Email account", async () => {
    const digest = value => createHash("sha256").update(value).digest("hex");
    const sessionCookie = firstCookie(emailSession);
    const csrf = emailSession.headers.getSetCookie().find(value => value.startsWith("__Host-office-csrf-test="))
      .split(";")[0].split("=")[1];
    const headers = { Cookie: sessionCookie, Origin: origin, "X-Account-CSRF": csrf };
    const created = await call("/auth/link/start", headers, "POST");
    assert.equal(created.status, 201);
    const browser = firstCookie(created);
    const { link } = await created.json();
    const linked = { ...headers, Cookie: sessionCookie + "; " + browser, "X-Account-Link": link, "X-Account-Link-Slot": "incoming" };
    const incoming = async subject => {
      const start = await call("/auth/link/google/start", linked, "POST");
      assert.equal(start.status, 303);
      const p = new URL(start.headers.get("Location")).searchParams;
      const query = new URLSearchParams({
        state: p.get("state"), code: [subject, p.get("nonce"), p.get("code_challenge"), "link"].join("."),
      });
      return call("/auth/link/google/callback?" + query, linked);
    };
    await failed(await incoming("known"));
    const verified = await incoming("new-google-subject");
    assert.equal(verified.headers.get("Location"), "/auth/link/google/ready");
    await rollWindow();
    const address = "two-devices@account.invalid";
    const staleChallenge = await linkChallenge(await linkEmail("start", linked, "existing", { email: address }));
    const stale = { challenge: staleChallenge, code: (await linkMail(address)).code };
    await db.prepare("UPDATE account_email_link_challenges SET expires_at=1 WHERE nonce=?").bind(stale.challenge).run();
    assert.equal((await linkEmail("verify", linked, "existing", { email: address, ...stale })).status, 401);
    const freshChallenge = await linkChallenge(await linkEmail("start", linked, "existing", { email: address }));
    const fresh = { challenge: freshChallenge, code: (await linkMail(address)).code };
    const proofResult = await linkEmail("verify", linked, "existing", { email: address, ...fresh });
    assert.equal(proofResult.status, 200);
    assert.deepEqual(proofResult.headers.getSetCookie(), []);
    const done = await call("/auth/link/complete", linked, "POST");
    assert.equal(done.status, 204);
    const id = subject => db.prepare("SELECT account_id FROM account_identities WHERE subject=?").bind(subject).first("account_id");
    assert.equal(await id("new-google-subject"), await id("two-devices@account.invalid"));
    assert.equal(await id("known"), "viewer");
  });

  await t.test("Account UI assets, Google JSON navigation, and clean HTML callback", async () => {
    for (const [path, contentType] of [["/account", "text/html"], ["/account/style.css", "text/css"], ["/account/app.js", "text/javascript"]]) {
      const asset = await call(path);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get("Content-Type"), new RegExp("^" + contentType));
      assert.equal(asset.headers.get("Cache-Control"), "no-store");
      assert.match(asset.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
    }
    const page = await (await call("/account")).text();
    assert.match(page, /合成 Test/);
    assert.match(page, /id="otp"/);
    assert.doesNotMatch(page, /synthetic-only|client_secret|operator_secret/);
    const initial = await call(path);
    const { csrf } = await initial.json();
    const headers = { Cookie: firstCookie(initial), Origin: origin, "X-Account-CSRF": csrf, Accept: "application/json" };
    const started = await call(path, headers, "POST");
    assert.equal(started.status, 200);
    const google = new URL((await started.json()).location);
    assert.equal(google.origin + google.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    const callback = suffix => "/auth/google/callback?" + new URLSearchParams({
      state: google.searchParams.get("state") + suffix,
      code: ["known", google.searchParams.get("nonce"), google.searchParams.get("code_challenge")].join("."),
    });
    headers.Accept = "text/html,application/xhtml+xml";
    const failedPage = await call(callback("bad"), headers);
    assert.equal(failedPage.headers.get("Location"), "/account?signin=failed");
    assert.deepEqual(failedPage.headers.getSetCookie(), []);
    const successPage = await call(callback(""), headers);
    assert.equal(successPage.headers.get("Location"), "/account");
    assert.equal(successPage.headers.get("Referrer-Policy"), "no-referrer");
  });

  await t.test("link status is minimal and cancellation affects only the cookie-bound link", async () => {
    const startLogin = await open();
    const login = await call(startLogin.callback("known"), { Cookie: startLogin.browser });
    const base = {
      Origin: origin, "X-Account-CSRF": login.headers.getSetCookie().find(value => value.startsWith("__Host-office-csrf-test="))
        .split(";")[0].split("=")[1],
    };
    const session = firstCookie(login);
    const startLink = async () => {
      const result = await call("/auth/link/start", { ...base, Cookie: session }, "POST");
      assert.equal(result.status, 201);
      const { link } = await result.json();
      const cookies = result.headers.getSetCookie();
      assert.ok(cookies.every(value => value.includes("HttpOnly")));
      return { link, Cookie: [session, ...cookies.map(value => value.split(";")[0])].join("; ") };
    };
    const a = await startLink(), b = await startLink();
    assert.deepEqual(await (await call("/auth/link/status", { Cookie: a.Cookie })).json(),
      { providers: ["email", "google"], expired: false, link: { existing: false, incoming: false } });
    assert.equal((await call("/auth/link/status")).status, 401);
    assert.equal((await call("/auth/link/cancel", { ...base, Cookie: a.Cookie, "X-Account-Link": b.link }, "POST")).status, 403);
    assert.equal((await call("/auth/link/cancel", { ...base, Cookie: a.Cookie }, "POST")).status, 204);
    assert.equal((await (await call("/auth/link/status", { Cookie: a.Cookie })).json()).link, null);
    assert.deepEqual((await (await call("/auth/link/status", { Cookie: b.Cookie })).json()).link,
      { existing: false, incoming: false });
  });

  // Optional visual acceptance using the already installed Playwright package.
  // NODE_PATH may point to the existing browser tools. No public OTP API exists.
  if (process.env.ACCOUNT_UI_BROWSER === "1") await t.test("desktop Google and mobile Email in Chromium", async t => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({ headless: process.env.ACCOUNT_UI_HEADED !== "1" });
    t.after(() => browser.close());
    const screenshots = process.env.ACCOUNT_UI_SCREENSHOTS;
    if (screenshots) await mkdir(screenshots, { recursive: true });

    const visited = [];
    async function pageFor(viewport, subject) {
      const context = await browser.newContext({ viewport });
      // Each synthetic navigation starts a fresh top-level request so the
      // Playwright interceptor handles every hop instead of resolving DNS.
      const navigate = (route, url) => route.fulfill({
        contentType: "text/html",
        body: "<script>location.replace(" + JSON.stringify(url).replaceAll("<", "\\u003c") + ")</script>",
      });
      await context.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin === "https://accounts.google.com" && url.pathname === "/o/oauth2/v2/auth") {
          const params = url.searchParams;
          const next = new URL(params.get("redirect_uri"));
          assert.equal(next.origin, origin);
          assert.ok(["/auth/google/callback", "/auth/link/google/callback"].includes(next.pathname));
          const parts = [subject, params.get("nonce"), params.get("code_challenge")];
          if (next.pathname === "/auth/link/google/callback") parts.push("link");
          next.search = new URLSearchParams({ state: params.get("state"), code: parts.join(".") }).toString();
          return navigate(route, next.href);
        }
        if (url.origin !== origin) return route.abort();
        const headers = await request.allHeaders();
        const response = await entry.fetch(url.href, {
          method: request.method(), headers, body: request.postDataBuffer() ?? undefined, redirect: "manual",
        });
        visited.push([request.method(), url.pathname, response.status]);
        // Preserve multiple Set-Cookie values over Playwright's object-shaped
        // route headers and model the HTTPS host without a system hosts/CA edit.
        for (const value of response.headers.getSetCookie()) {
          const [field, ...attributes] = value.split("; ");
          const equal = field.indexOf("=");
          const maxAge = attributes.find(attr => attr.startsWith("Max-Age="));
          await context.addCookies([{
            name: field.slice(0, equal), value: field.slice(equal + 1), url: origin,
            secure: attributes.includes("Secure"), httpOnly: attributes.includes("HttpOnly"), sameSite: "Lax",
            ...(maxAge ? { expires: Date.now() / 1000 + Number(maxAge.slice(8)) } : {}),
          }]);
        }
        if (request.isNavigationRequest() && response.status === 303) {
          return navigate(route, new URL(response.headers.get("Location"), url).href);
        }
        const outputHeaders = Object.fromEntries(response.headers);
        delete outputHeaders["set-cookie"];
        delete outputHeaders["content-length"];
        return route.fulfill({ status: response.status, headers: outputHeaders, body: await response.text() });
      });
      const page = await context.newPage();
      await page.goto(origin + "/account");
      return page;
    }
    await db.batch([
      db.prepare("INSERT INTO accounts VALUES ('test','ui-viewer',NULL)"),
      db.prepare("INSERT INTO account_identities VALUES ('test','google','https://accounts.google.com','ui-google','ui-viewer')"),
      db.prepare("INSERT INTO account_memberships VALUES ('test','office','ui-viewer','viewer',NULL)"),
    ]);
    await db.prepare("UPDATE account_email_limits SET window=-1").run();
    const desktop = await pageFor({ width: 1366, height: 850 }, "ui-google");
    await desktop.getByRole("button", { name: "使用 Google 登入" }).waitFor();
    if (screenshots) await desktop.screenshot({ path: join(screenshots, "account-desktop.png") });
    await desktop.getByRole("button", { name: "使用 Google 登入" }).click();
    await desktop.getByRole("heading", { name: "合成工作區" }).waitFor({ timeout: 5000 }).catch(error => {
      throw new Error(JSON.stringify(visited), { cause: error });
    });
    assert.equal(await desktop.locator("#revision").textContent(), "5");
    if (screenshots) await desktop.screenshot({ path: join(screenshots, "account-workspace.png") });
    await desktop.getByRole("button", { name: "連結另一種登入方式" }).click();
    await desktop.getByRole("button", { name: "取消連結" }).click();
    await desktop.getByRole("button", { name: "連結另一種登入方式" }).click();
    await desktop.getByRole("button", { name: "使用 Google 驗證" }).click();
    await desktop.locator("#link-email").waitFor();
    assert.equal(new URL(desktop.url()).pathname + new URL(desktop.url()).search, "/account");
    const linkAddress = "ui-linked@account.invalid";
    await desktop.locator("#link-email").fill(linkAddress);
    await desktop.locator("#link-email-form button").click();
    await desktop.locator("#link-otp").waitFor();
    if (screenshots) await desktop.screenshot({ path: join(screenshots, "account-link-desktop.png"), fullPage: true });
    await desktop.locator("#link-otp").fill((await linkMail(linkAddress)).code);
    await desktop.getByRole("button", { name: "驗證 Email" }).click();
    await desktop.getByRole("button", { name: "完成連結" }).click();
    await desktop.getByText("已連結的方式 · Email / Google", { exact: true }).waitFor();
    assert.equal(await desktop.locator("#revision").textContent(), "5");
    await desktop.getByRole("button", { name: "登出" }).click();
    await desktop.getByRole("heading", { name: "登入工作區" }).waitFor();

    await db.prepare("UPDATE account_email_limits SET window=-1").run();
    const mobile = await pageFor({ width: 390, height: 844 }, "ui-mobile-google");
    await mobile.getByRole("button", { name: "English" }).click();
    await mobile.getByRole("heading", { name: "Sign in" }).waitFor();
    const email = "browser-ui@account.invalid";
    await mobile.locator("#email").fill(email);
    await mobile.getByRole("button", { name: "Send verification code" }).click();
    await mobile.locator("#otp").waitFor();
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (screenshots) await mobile.screenshot({ path: join(screenshots, "account-mobile.png") });
    const code = await newest(email);
    await mobile.locator("#otp").fill(code === "00000000" ? "11111111" : "00000000");
    await mobile.getByRole("button", { name: "Verify and sign in" }).click();
    await mobile.getByText("The code could not be verified. Try again.").waitFor();
    await mobile.locator("#otp").fill(code);
    await mobile.getByRole("button", { name: "Verify and sign in" }).click();
    await mobile.getByRole("heading", { name: "Waiting for workspace approval" }).waitFor();
    assert.equal(await mobile.locator("#workspace").isVisible(), false);
    const flags = await mobile.evaluate(() => fetch("/auth/link/status").then(response => response.json()));
    assert.deepEqual(flags, { providers: ["email"], link: null, expired: false });
    await mobile.getByRole("button", { name: "Link another sign-in method" }).click();
    await mobile.locator("#link-email").waitFor();
    const handle = (await mobile.context().cookies()).find(value => value.name === "__Host-office-link-handle-test");
    assert.equal(handle.httpOnly, true);
    await db.prepare("UPDATE account_links SET expires_at=1 WHERE link_hash=?")
      .bind(createHash("sha256").update(handle.value).digest("hex")).run();
    await mobile.reload();
    await mobile.getByText("連結已過期，請重新開始。").waitFor();
    await mobile.getByRole("button", { name: "English" }).click();
    await mobile.getByRole("button", { name: "Link another sign-in method" }).click();
    await mobile.locator("#link-email").fill(email);
    await mobile.locator("#link-email-form button").click();
    await mobile.locator("#link-otp").waitFor();
    await mobile.locator("#link-otp").fill((await linkMail(email)).code);
    await mobile.getByRole("button", { name: "Verify Email" }).click();
    await mobile.getByRole("button", { name: "Verify with Google" }).click();
    await mobile.getByRole("button", { name: "完成連結" }).click();
    await mobile.getByText("已連結的方式 · Email / Google", { exact: true }).waitFor();
    assert.equal(await mobile.locator("#workspace").isVisible(), false);
    await mobile.getByRole("button", { name: "English" }).click();
    if (screenshots) await mobile.screenshot({ path: join(screenshots, "account-link-mobile.png") });
    await db.prepare(`INSERT INTO account_memberships
      SELECT environment,'office',account_id,'viewer',NULL FROM account_identities
      WHERE environment='test' AND provider='email' AND issuer='email' AND subject=?`).bind(email).run();
    await mobile.getByRole("button", { name: "Check again" }).click();
    await mobile.getByRole("heading", { name: "Synthetic workspace" }).waitFor();
    assert.equal(await mobile.locator("#revision").textContent(), "5");
    if (process.env.ACCOUNT_UI_HEADED === "1") {
      // Local visual preview: inspect the two windows, then close them to finish.
      await Promise.all([desktop, mobile].map(page => page.isClosed() ? undefined : page.waitForEvent("close", { timeout: 0 })));
    }
  });

  await t.test("D1 failure rolls back account and identity and issues no cookie", async () => {
    const a = await open(activeCookie);
    await db.prepare(`CREATE TRIGGER synthetic_fault BEFORE INSERT ON account_sessions
      BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`).run();
    const before = [await count("accounts"), await count("account_identities"), await count("account_sessions")];
    const result = await call(a.callback("unknown"), { Cookie: a.browser });
    await failed(result);
    const failurePage = await call(result.headers.get("Location"));
    assert.equal(failurePage.status, 403);
    assert.deepEqual(await failurePage.json(), { error: "login_failed" });
    assert.equal((await call("/api/workspace", { Cookie: activeCookie })).status, 200);
    assert.deepEqual([await count("accounts"), await count("account_identities"), await count("account_sessions")], before);
  });
});
