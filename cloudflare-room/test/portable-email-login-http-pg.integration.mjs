// The synthetic Email OTP login end to end over real loopback HTTP on a real
// private PostgreSQL, with the explicitly fake in-browser "synthetic Test mailbox"
// as the only delivery. A browser is played by a cookie jar.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgAccountEmailStore } from "../src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../src/office-account-email.mjs";
import { createPgAccountLogoutStore } from "../src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../src/office-account-logout.mjs";
import { createPgAccountOidcStore } from "../src/office-account-oidc-pg.mjs";
import { createAccountGoogleLogin } from "../src/office-account-oidc.mjs";
import { createPgAccountReadSource } from "../src/office-account-read-pg.mjs";
import { createAccountReadRepository } from "../src/office-account-read.mjs";
import { createPgAccountRefreshStore } from "../src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../src/office-account-refresh.mjs";
import { createPgAccountSignInStore } from "../src/office-account-signin-pg.mjs";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { createPortableEmailLogin } from "../src/portable-email-login.mjs";
import { createSyntheticEmailMailbox } from "../src/portable-email-synthetic-mailbox.mjs";
import { createPortableGoogleLogin } from "../src/portable-google-login.mjs";
import { createSyntheticGoogleProvider } from "../src/portable-google-synthetic-provider.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call } from "./support/account-http.mjs";
import { query } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const LOGIN_ORIGIN = "https://account-loopback.invalid";
// One signing secret and origin for both cores: one signed browser generation.
const SECRET = "synthetic-test-only-shared-bootstrap-secret";
const A = "person@example.invalid";
const POLICY = Object.freeze({ stock: 5, window: 5, windowMs: 3_600_000 });
const NAV = Object.freeze({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
const S = "account_synthetic.";
const wrong = code => String((Number(code) + 1) % 100_000_000).padStart(8, "0");

function browser(origin, seen) {
  const jar = new Map();
  const cookie = () => [...jar].map(([name, value]) => name + "=" + value).join("; ");
  const keep = response => {
    for (const line of response.cookies) {
      const [pair, ...attributes] = line.split(";").map(part => part.trim());
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      assert.ok(attributes.includes("Secure") && attributes.includes("Path=/") && attributes.includes("SameSite=Lax"), line);
      if (attributes.includes("Max-Age=0")) jar.delete(name); else jar.set(name, value);
    }
    seen.push(response);
    return response;
  };
  const send = async (path, options = {}) => {
    seen.push({ path });
    return keep(await call(origin, path, { ...options, headers: { ...(jar.size ? { cookie: cookie() } : {}), ...options.headers } }));
  };
  const json = (path, body, extra = {}) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    return send(path, { method: "POST", body: text, headers: { ...FETCH, origin,
      "x-account-csrf": jar.get("__Host-office-google-test") ?? "", ...(text === undefined ? {} :
        { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) }), ...extra } });
  };
  return {
    jar, send, json,
    boot: () => send("/auth/email/start", { headers: FETCH }),
    request: (email = A) => json("/auth/email/send", { email }),
    mailbox: () => json("/auth/email/synthetic-mailbox"),
    verify: (code, email = A) => json("/auth/email/verify", { email, code }),
    workspace: () => send("/api/workspace", { headers: FETCH }),
    logout: () => send("/auth/logout", { method: "POST", headers: { ...FETCH, origin, "x-account-csrf": jar.get("__Host-office-csrf-test") } }),
  };
}

test("synthetic Email OTP login over loopback HTTP on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set(), servers = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      await Promise.all([...servers].map(server => server.close()));
      await Promise.all([...pools].map(pool => pool.end()));
    } finally {
      await cluster.remove();
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  const owner = track(cluster.pool(4));
  for (const file of ["read", "signin", "oidc", "email"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  let clock = NOW;
  const now = () => clock;
  let connects = 0;
  const counted = pool => ({ connect: () => { connects++; return pool.connect(); } });
  const emailPool = track(cluster.pool()), signPool = track(cluster.pool()), oidcPool = track(cluster.pool());
  const readPool = track(cluster.pool()), refreshPool = track(cluster.pool()), logoutPool = track(cluster.pool());
  let mailbox;
  // The sign-in pool can lose its connection right after COMMIT: an unknown outcome.
  const lose = { on: false };
  const signing = { async connect() {
    const client = await signPool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        const result = await client.query(sql, values);
        if (sql === "COMMIT" && lose.on) throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } };

  // Built again for each case: the cores keep a clock that never goes back.
  async function serve({ email = true, google = true } = {}) {
    const common = { environment: "test", now, enabled: true };
    mailbox = createSyntheticEmailMailbox({ now, ttlMs: 60_000 });
    const extra = {};
    if (email) {
      const core = createAccountEmailLogin({ store: createPgAccountEmailStore({ pool: counted(emailPool) }),
        deliver: mailbox.deliver, key: "k".repeat(43), secret: SECRET, origin: LOGIN_ORIGIN, ...common });
      Object.assign(extra, { syntheticMailbox: mailbox, emailLogin: createPortableEmailLogin({ login: core,
        signInStore: createPgAccountSignInStore({ pool: counted(signing) }), policy: POLICY, addresses: [A], ...common }) });
    }
    if (google) {
      const provider = createSyntheticGoogleProvider({ subject: "synthetic-test-person", now });
      const core = createAccountGoogleLogin({ store: createPgAccountOidcStore({ pool: counted(oidcPool) }), provider,
        secret: SECRET, origin: LOGIN_ORIGIN, clientId: "synthetic-loopback", admissionLimit: 50, ...common });
      Object.assign(extra, { syntheticProvider: provider, loginOrigin: LOGIN_ORIGIN, googleLogin: createPortableGoogleLogin({
        login: core, signInStore: createPgAccountSignInStore({ pool: counted(signPool) }), policy: POLICY, ...common }) });
    }
    const server = createPortableAccountServer({ enabled: true, scope: SCOPE,
      reader: createAccountReadRepository({ source: createPgAccountReadSource({ pool: counted(readPool) }), ...common }),
      refresher: createAccountSessionRefresh({ store: createPgAccountRefreshStore({ pool: refreshPool }), ...common }),
      logouter: createAccountLogout({ store: createPgAccountLogoutStore({ pool: logoutPool }), ...common }), ...extra });
    servers.add(server);
    return server.start();
  }
  const fresh = async () => {
    clock = NOW;
    lose.on = false;
    await query(owner, `TRUNCATE ${["accounts", "account_identities", "account_creations", "account_sign_ins",
      "account_sessions", "account_memberships", "account_oidc_logins", "account_oidc_admissions", "account_email_generations",
      "account_email_challenges", "account_email_limits"].map(n => S + n)}`);
  };
  const count = async table => Number((await query(owner, `SELECT count(*)::text AS n FROM ${S + table}`)).rows[0].n);
  // Every URL a request named and every Location an answer gave.
  const urls = seen => seen.map(entry => entry.path ?? entry.headers?.location ?? "").join(" ");

  await t.test("send, synthetic mailbox, verify, cookie after commit, pending account, logout", async () => {
    await fresh();
    const origin = await serve();
    const seen = [];
    const page = await call(origin, "/auth/email/test-login", { headers: { ...NAV, "sec-fetch-site": "none" } });
    assert.equal(page.status, 200);
    assert.match(page.text, /合成 Test 信箱/);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    const person = browser(origin, seen);
    assert.equal((await person.boot()).status, 200);
    const sent = await person.request();
    assert.deepEqual([sent.status, sent.body, sent.cookies], [202, { status: "accepted" }, []]);
    const box = await person.mailbox();
    assert.equal(box.status, 200);
    assert.equal(box.body.available, true);
    assert.equal(box.body.synthetic, true);
    assert.equal(box.body.email, A);
    assert.match(box.body.code, /^[0-9]{8}$/);
    const code = box.body.code;
    // Shown once, then gone.
    assert.deepEqual((await person.mailbox()).body, { available: false, synthetic: true });
    const done = await person.verify(code);
    assert.deepEqual([done.status, done.body], [200, { location: "/account" }]);
    const token = person.jar.get("__Host-office-account-test"), csrf = person.jar.get("__Host-office-csrf-test");
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(token) && /^[A-Za-z0-9_-]{43}$/.test(csrf) && token !== csrf);
    assert.equal(person.jar.has("__Host-office-google-test"), false);
    assert.ok(done.cookies.find(line => line.startsWith("__Host-office-account-test=")).includes("HttpOnly"));
    const stored = (await query(owner, `SELECT token_hash, csrf_hash FROM ${S}account_sessions`)).rows;
    assert.deepEqual(stored, [{ token_hash: sha(token), csrf_hash: sha(csrf) }]);
    const identity = (await query(owner, `SELECT provider, subject FROM ${S}account_identities`)).rows;
    assert.equal(identity.length, 1);
    assert.equal(identity[0].provider, "email");
    // Pending: no membership, no room, no owner.
    assert.deepEqual([(await person.workspace()).status, await count("account_memberships")], [403, 0]);
    assert.equal((await person.logout()).status, 204);
    assert.equal((await person.workspace()).status, 401);
    // The code is in no URL, query or Location.
    assert.ok(!urls(seen).includes(code));
    const dump = JSON.stringify((await query(owner, `SELECT row_to_json(c) FROM ${S}account_email_challenges c`)).rows);
    assert.ok(!dump.includes(code));
  });

  await t.test("another browser cannot read the mailbox nor use the code", async () => {
    await fresh();
    const origin = await serve();
    const seen = [];
    const person = browser(origin, seen), other = browser(origin, seen);
    await person.boot();
    await other.boot();
    await person.request();
    assert.deepEqual((await other.mailbox()).body, { available: false, synthetic: true });
    // The right browser still has it: the wrong one did not consume it.
    const { code } = (await person.mailbox()).body;
    assert.match(code, /^[0-9]{8}$/);
    const stolen = await other.verify(code);
    assert.deepEqual([stolen.status, stolen.cookies], [401, []]);
    const done = await person.verify(code);
    assert.equal(done.status, 200);
    assert.equal(await count("account_sessions"), 1);
  });

  await t.test("a signed-in browser's prior session is part of the binding", async () => {
    await fresh();
    const origin = await serve();
    const seen = [];
    const person = browser(origin, seen);
    await person.boot();
    await person.request();
    // The same browser value with another prior session sees nothing.
    person.jar.set("__Host-office-account-test", "p".repeat(43));
    assert.equal((await person.mailbox()).body.available, false);
    person.jar.delete("__Host-office-account-test");
    assert.equal((await person.mailbox()).body.available, true);
  });

  await t.test("the mailbox must not expose a held code once its signed browser bootstrap expires", async () => {
    await fresh();
    const origin = await serve();
    const person = browser(origin, []);
    await person.boot();
    clock += 299_000;
    assert.equal((await person.request()).status, 202);
    assert.equal(mailbox.size(), 1);
    clock += 1_000; // bootstrap expired, mailbox's own 60s TTL still live.
    const box = await person.mailbox();
    assert.deepEqual([box.status, box.body.available, box.body.synthetic, Object.hasOwn(box.body, "code")],
      [200, false, true, false]);
    assert.equal(await count("account_sessions"), 0);
  });

  await t.test("the mailbox forgets a code after its TTL", async () => {
    await fresh();
    const origin = await serve();
    const person = browser(origin, []);
    await person.boot();
    await person.request();
    clock += 60_000;
    assert.deepEqual((await person.mailbox()).body, { available: false, synthetic: true });
  });

  await t.test("a wrong code, a replay and an unknown address sign nobody in", async () => {
    await fresh();
    const origin = await serve();
    const person = browser(origin, []);
    await person.boot();
    await person.request();
    const { code } = (await person.mailbox()).body;
    const bad = await person.verify(wrong(code));
    assert.deepEqual([bad.status, bad.body, bad.cookies], [401, { error: "signin_failed" }, []]);
    assert.equal((await person.verify(code)).status, 200);
    // Replay in a fresh browser value, and in the same jar after sign-in.
    const again = browser(origin, []);
    await again.boot();
    const replay = await again.verify(code);
    assert.deepEqual([replay.status, replay.cookies], [401, []]);
    // A non-allowlisted address gets the identical answer and nothing in the mailbox.
    const stranger = browser(origin, []);
    await stranger.boot();
    const before = connects;
    const sent = await stranger.request("someone@example.invalid");
    assert.deepEqual([sent.status, sent.body, sent.cookies], [202, { status: "accepted" }, []]);
    assert.equal(connects, before);
    assert.equal((await stranger.mailbox()).body.available, false);
    const real = await stranger.request("person@example.com");
    assert.deepEqual([real.status, real.body], [202, { status: "accepted" }]);
    assert.equal(mailbox.size(), 0);
    assert.equal(await count("account_sessions"), 1);
  });

  await t.test("cross-site, missing CSRF or a foreign Origin never reaches storage", async () => {
    await fresh();
    const origin = await serve();
    const person = browser(origin, []);
    await person.boot();
    const before = connects;
    const body = JSON.stringify({ email: A });
    const json = { "content-type": "application/json", "content-length": String(body.length) };
    for (const path of ["/auth/email/send", "/auth/email/verify", "/auth/email/synthetic-mailbox"]) {
      for (const headers of [{ "x-account-csrf": "" }, { origin: "https://evil.invalid" }, { "sec-fetch-site": "cross-site" },
        { "x-account-csrf": "x".repeat(43) }, { origin: undefined }, { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }]) {
        const clean = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined));
        const merged = { ...FETCH, origin, "x-account-csrf": person.jar.get("__Host-office-google-test"), ...json, ...clean };
        if (headers.origin === undefined && "origin" in headers) delete merged.origin;
        const response = await person.send(path, { method: "POST", body, headers: merged });
        assert.equal(response.status, 403, path + " " + JSON.stringify(headers));
      }
      assert.equal((await person.send(path, { method: "GET", headers: FETCH })).status, 405);
    }
    // No cookie at all.
    assert.equal((await call(origin, "/auth/email/send", { method: "POST", body, headers: { ...FETCH, origin, ...json,
      "x-account-csrf": "y".repeat(43) } })).status, 403);
    assert.equal(connects, before);
    assert.equal(mailbox.size(), 0);
  });

  await t.test("one browser value serves both methods; Google still signs in", async () => {
    await fresh();
    const origin = await serve();
    const seen = [];
    const person = browser(origin, seen);
    // The value issued by the Google start is the one the Email routes accept.
    const boot = await person.send("/auth/google/start", { headers: FETCH });
    assert.equal(boot.status, 200);
    await person.request();
    assert.equal((await person.mailbox()).body.available, true);
    const google = browser(origin, seen);
    await google.send("/auth/google/start", { headers: FETCH });
    const started = await google.send("/auth/google/start", { method: "POST",
      headers: { ...FETCH, origin, "x-account-csrf": google.jar.get("__Host-office-google-test") } });
    assert.equal(started.status, 200);
    const consent = await google.send(started.body.location, { headers: NAV });
    const state = consent.text.match(/name="state" value="([A-Za-z0-9_-]{43})"/)[1];
    const granted = await google.send("/auth/google/synthetic-authorize", { method: "POST", body: "state=" + state,
      headers: { ...NAV, origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(6 + state.length) } });
    const done = await google.send(granted.headers.location, { headers: NAV });
    assert.deepEqual([done.status, done.headers.location], [303, "/account"]);
  });

  await t.test("an unknown commit answers 503 and sets no cookie", async () => {
    await fresh();
    const origin = await serve();
    const person = browser(origin, []);
    await person.boot();
    await person.request();
    const { code } = (await person.mailbox()).body;
    lose.on = true;
    const done = await person.verify(code);
    lose.on = false;
    assert.deepEqual([done.status, done.body, done.cookies], [503, { error: "unavailable" }, []]);
    assert.equal(person.jar.has("__Host-office-account-test"), false);
    // The session row may exist (the commit happened), but the browser holds no token for it.
    assert.equal(await count("account_sessions"), 1);
    // And a store failure before any commit is a 503 too.
    const next = browser(origin, []);
    await next.boot();
    await next.request();
    const second = (await next.mailbox()).body.code;
    await query(owner, `ALTER TABLE ${S}account_sessions RENAME TO account_sessions_away`);
    try {
      const failed = await next.verify(second);
      assert.deepEqual([failed.status, failed.cookies], [503, []]);
    } finally {
      await query(owner, `ALTER TABLE ${S}account_sessions_away RENAME TO account_sessions`);
    }
    assert.equal(await count("account_sessions"), 1);
  });

  await t.test("without an Email login service, every Email route is 404 as before", async () => {
    await fresh();
    const origin = await serve({ email: false });
    for (const path of ["/auth/email/start", "/auth/email/send", "/auth/email/verify", "/auth/email/synthetic-mailbox",
      "/auth/email/test-login", "/auth/email/test-login.js"]) {
      assert.equal((await call(origin, path, { headers: FETCH })).status, 404, path);
      assert.equal((await call(origin, path, { method: "POST", headers: { ...FETCH, origin } })).status, 404, path);
    }
    const bare = await serve({ email: false, google: false });
    assert.equal((await call(bare, "/auth/email/start", { headers: FETCH })).status, 404);
  });
});
