import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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
  for (const file of ["0001_account_workspace.sql", "0002_google_login.sql", "0003_email_login.sql", "0004_account_link.sql", "0005_google_link_reauth.sql", "0006_email_link_reauth.sql"]) {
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
    assert.equal((await call(path, { Cookie: activeCookie })).status, 200);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM account_google_logins WHERE session_hash IS NOT NULL").first()).n, 0);
    assert.equal((await start(repeat.browser, repeat.csrf)).status, 409);
    await failed(await call(repeat.callback("known"), { Cookie: repeat.browser }));

    const b = await open();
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
