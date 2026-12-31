// The synthetic Google login end to end: real loopback HTTP, the login state and
// sign-in cores on a real private PostgreSQL, and a browser played by a cookie jar.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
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
import { createPortableGoogleLogin } from "../src/portable-google-login.mjs";
import { createSyntheticGoogleProvider } from "../src/portable-google-synthetic-provider.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call } from "./support/account-http.mjs";
import { query } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const LOGIN_ORIGIN = "https://account-loopback.invalid";
const SUBJECT = "synthetic-test-person";
const POLICY = Object.freeze({ stock: 5, window: 5, windowMs: 3_600_000 });
const NAV = Object.freeze({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" });
const FAILED = "/account?signin=failed";
const S = "account_synthetic.";

/** A browser: one cookie jar, and the headers Chrome sends for each kind of request. */
function browser(origin) {
  const jar = new Map();
  const cookie = () => [...jar].map(([name, value]) => name + "=" + value).join("; ");
  const keep = response => {
    for (const line of response.cookies) {
      const [pair, ...attributes] = line.split(";").map(part => part.trim());
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      assert.ok(attributes.includes("Secure") && attributes.includes("Path=/") && attributes.includes("SameSite=Lax"), line);
      if (attributes.includes("Max-Age=0")) jar.delete(name); else jar.set(name, value);
    }
    return response;
  };
  const send = async (path, options = {}) => keep(await call(origin, path,
    { ...options, headers: { ...(jar.size ? { cookie: cookie() } : {}), ...options.headers } }));
  return {
    jar, send,
    async start() {
      const boot = await send("/auth/google/start", { headers: FETCH });
      assert.equal(boot.status, 200);
      const started = await send("/auth/google/start", { method: "POST",
        headers: { ...FETCH, origin, "x-account-csrf": boot.body.csrf } });
      return started;
    },
    async consent(location) {
      const page = await send(location, { headers: NAV });
      assert.equal(page.status, 200);
      const state = page.text.match(/name="state" value="([A-Za-z0-9_-]{43})"/)[1];
      return send("/auth/google/synthetic-authorize", { method: "POST", body: "state=" + state,
        headers: { ...NAV, origin, "content-type": "application/x-www-form-urlencoded",
          "content-length": String(("state=" + state).length) } });
    },
    async login() {
      const started = await this.start();
      assert.equal(started.status, 200);
      const granted = await this.consent(started.body.location);
      assert.equal(granted.status, 303);
      const callback = granted.headers.location;
      return { callback, done: await send(callback, { headers: NAV }) };
    },
    workspace: () => send("/api/workspace", { headers: FETCH }),
    logout: () => send("/auth/logout", { method: "POST", headers: { ...FETCH, origin, "x-account-csrf": jar.get("__Host-office-csrf-test") } }),
  };
}

function steerable(pool) {
  const control = { lose: false };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        const result = await client.query(sql, values);
        if (sql === "COMMIT" && control.lose) throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}

test("synthetic Google login over loopback HTTP on a real PostgreSQL", async t => {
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
  for (const file of ["read", "signin", "oidc"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  const signing = steerable(track(cluster.pool()));
  let clock = NOW;
  const now = () => clock;
  let connects = 0;
  const counted = pool => ({ connect: () => { connects++; return pool.connect(); } });

  async function serve({ login = true } = {}) {
    const common = { environment: "test", now, enabled: true };
    const provider = createSyntheticGoogleProvider({ subject: SUBJECT, now });
    const core = createAccountGoogleLogin({ store: createPgAccountOidcStore({ pool: counted(track(cluster.pool())) }), provider,
      secret: "synthetic-test-only-loopback-bootstrap-secret", origin: LOGIN_ORIGIN, clientId: "synthetic-loopback",
      admissionLimit: 50, ...common });
    const server = createPortableAccountServer({ enabled: true, scope: SCOPE,
      reader: createAccountReadRepository({ source: createPgAccountReadSource({ pool: counted(track(cluster.pool())) }), ...common }),
      refresher: createAccountSessionRefresh({ store: createPgAccountRefreshStore({ pool: track(cluster.pool()) }), ...common }),
      logouter: createAccountLogout({ store: createPgAccountLogoutStore({ pool: track(cluster.pool()) }), ...common }),
      ...(login ? { googleLogin: createPortableGoogleLogin({ login: core,
        signInStore: createPgAccountSignInStore({ pool: counted(signing.pool) }), policy: POLICY, ...common }),
      syntheticProvider: provider, loginOrigin: LOGIN_ORIGIN } : {}) });
    servers.add(server);
    return server.start();
  }
  const fresh = async () => {
    signing.lose = false;
    clock = NOW;
    await query(owner, `TRUNCATE ${["accounts", "account_identities", "account_creations", "account_sign_ins",
      "account_sessions", "account_memberships", "account_oidc_logins", "account_oidc_admissions"].map(n => S + n)}`);
  };
  const count = async table => Number((await query(owner, `SELECT count(*)::text AS n FROM ${S + table}`)).rows[0].n);
  const sessions = async () => (await query(owner, `SELECT token_hash, csrf_hash, account_id, revoked_at::text AS revoked
    FROM ${S}account_sessions ORDER BY expires_at`)).rows;
  const origin = await serve();
  const failedPlainly = response => {
    assert.deepEqual([response.status, response.headers.location, response.cookies], [303, FAILED, []]);
  };

  await t.test("a browser signs in once, gets the session cookies after the commit, and nothing more", async () => {
    await fresh();
    const page = await call(origin, "/auth/google/test-login", { headers: { ...NAV, "sec-fetch-site": "none" } });
    assert.equal(page.status, 200);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    const person = browser(origin);
    const { done } = await person.login();
    assert.deepEqual([done.status, done.headers.location], [303, "/account"]);
    const token = person.jar.get("__Host-office-account-test"), csrf = person.jar.get("__Host-office-csrf-test");
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(token) && /^[A-Za-z0-9_-]{43}$/.test(csrf) && token !== csrf);
    assert.equal(person.jar.has("__Host-office-google-test"), false);
    assert.ok(done.cookies.find(line => line.startsWith("__Host-office-account-test=")).includes("HttpOnly"));
    assert.ok(!done.cookies.find(line => line.startsWith("__Host-office-csrf-test=")).includes("HttpOnly"));
    const [stored] = await sessions();
    assert.deepEqual([stored.token_hash, stored.csrf_hash, stored.revoked], [sha(token), sha(csrf), null]);
    const identity = (await query(owner, `SELECT provider, issuer, subject FROM ${S}account_identities`)).rows;
    assert.deepEqual(identity, [{ provider: "google", issuer: "https://accounts.google.com", subject: SUBJECT }]);
    // Nothing raw is stored anywhere.
    const dump = JSON.stringify((await query(owner, `SELECT row_to_json(s) FROM ${S}account_sessions s`)).rows) +
      JSON.stringify((await query(owner, `SELECT row_to_json(l) FROM ${S}account_oidc_logins l`)).rows);
    for (const secret of [token, csrf]) assert.ok(!dump.includes(secret));
    const login = (await query(owner, `SELECT nonce, verifier, consumed::text AS consumed FROM ${S}account_oidc_logins`)).rows;
    assert.deepEqual(login, [{ nonce: null, verifier: null, consumed: "true" }]);
    // A new account is pending: no membership, no room, no owner.
    assert.deepEqual([(await person.workspace()).status, await count("account_memberships")], [403, 0]);
    assert.equal((await person.logout()).status, 204);
    assert.equal((await sessions())[0].revoked, String(NOW));
    assert.equal((await person.workspace()).status, 401);
  });

  await t.test("the same callback again, or in another browser, signs nobody in", async () => {
    await fresh();
    const person = browser(origin);
    const { callback } = await person.login();
    failedPlainly(await person.send(callback, { headers: NAV }));
    const other = browser(origin);
    await other.send("/auth/google/start", { headers: FETCH });
    failedPlainly(await other.send(callback, { headers: NAV }));
    assert.deepEqual([await count("account_sessions"), await count("account_sign_ins")], [1, 1]);
  });

  await t.test("another browser's callback neither signs it in nor burns the right one", async () => {
    await fresh();
    const person = browser(origin), other = browser(origin);
    const started = await person.start();
    const granted = await person.consent(started.body.location);
    await other.send("/auth/google/start", { headers: FETCH });
    failedPlainly(await other.send(granted.headers.location, { headers: NAV }));
    failedPlainly(await call(origin, granted.headers.location, { headers: NAV }));
    const done = await person.send(granted.headers.location, { headers: NAV });
    assert.deepEqual([done.status, done.headers.location], [303, "/account"]);
    assert.equal(await count("account_sessions"), 1);
  });

  await t.test("a changed state or code, or a subject in the query, gets no session and no other identity", async () => {
    await fresh();
    const person = browser(origin);
    const started = await person.start();
    const granted = await person.consent(started.body.location);
    const callback = new URL(granted.headers.location, origin);
    const other = new URLSearchParams(callback.search);
    other.set("state", "s".repeat(43));
    failedPlainly(await person.send("/auth/google/callback?" + other, { headers: NAV }));
    const extra = callback.pathname + callback.search + "&sub=someone-else&email=a@example.invalid";
    const done = await person.send(extra, { headers: NAV });
    assert.equal(done.status, 303);
    const subjects = (await query(owner, `SELECT subject FROM ${S}account_identities`)).rows.map(r => r.subject);
    assert.deepEqual(subjects, [SUBJECT]);

    await fresh();
    const second = browser(origin);
    const again = await second.start();
    const code = await second.consent(again.body.location);
    const forged = new URLSearchParams(new URL(code.headers.location, origin).search);
    forged.set("code", "c".repeat(43));
    failedPlainly(await second.send("/auth/google/callback?" + forged, { headers: NAV }));
    // The failed exchange released the state, so the real code is no longer good either.
    failedPlainly(await second.send(code.headers.location, { headers: NAV }));
    assert.deepEqual([await count("account_sessions"), await count("accounts")], [0, 0]);
  });

  await t.test("the consent step is this origin's, for a browser that started, once", async () => {
    await fresh();
    const person = browser(origin);
    const started = await person.start();
    const state = new URLSearchParams(started.body.location.split("?")[1]).get("state");
    const form = { method: "POST", body: "state=" + state };
    const formHeaders = { "content-type": "application/x-www-form-urlencoded", "content-length": String(form.body.length) };
    const refused = [
      { ...NAV, ...formHeaders },
      { ...NAV, ...formHeaders, origin: "http://127.0.0.1:1" },
      { ...NAV, ...formHeaders, origin, "sec-fetch-site": "cross-site" },
      { ...NAV, ...formHeaders, origin, "sec-fetch-site": "same-site" },
    ];
    for (const headers of refused) {
      assert.equal((await person.send("/auth/google/synthetic-authorize", { ...form, headers })).status, 403, JSON.stringify(headers));
    }
    // No login cookie, no consent.
    assert.equal((await call(origin, "/auth/google/synthetic-authorize", { ...form, headers: { ...NAV, ...formHeaders, origin } })).status, 403);
    for (const body of ["state=" + state + "&state=" + state, "state=x", "state=" + state + "&sub=x"]) {
      assert.equal((await person.send("/auth/google/synthetic-authorize", { method: "POST", body,
        headers: { ...NAV, origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) } })).status, 400);
    }
    const granted = await person.send("/auth/google/synthetic-authorize", { ...form, headers: { ...NAV, ...formHeaders, origin } });
    assert.equal(granted.status, 303);
    failedPlainly(await person.send("/auth/google/synthetic-authorize", { ...form, headers: { ...NAV, ...formHeaders, origin } }));
    assert.equal(granted.headers.location.startsWith("/auth/google/callback?"), true);
  });

  await t.test("another browser cannot consent to a state it did not start, nor burn it", async () => {
    await fresh();
    const a = browser(origin), b = browser(origin);
    const started = await a.start();
    // B holds a signed browser value of its own and A's state, but never started.
    await b.send("/auth/google/start", { headers: FETCH });
    assert.ok(b.jar.has("__Host-office-google-test"));
    failedPlainly(await b.consent(started.body.location));
    // Nor after starting its own login.
    const own = await b.start();
    assert.equal(own.status, 200);
    failedPlainly(await b.consent(started.body.location));
    // A signed-in session that A did not start with does not make it A either.
    const done = await a.send((await a.consent(started.body.location)).headers.location, { headers: NAV });
    assert.deepEqual([done.status, done.headers.location], [303, "/account"]);
    assert.deepEqual([await count("account_sessions"), await count("account_sign_ins")], [1, 1]);
    // B's own flow is still its own.
    const mine = await b.send((await b.consent(own.body.location)).headers.location, { headers: NAV });
    assert.equal(mine.headers.location, "/account");
  });

  await t.test("the consent is bound to the prior session the start carried", async () => {
    await fresh();
    const first = browser(origin);
    await first.login();
    const token = first.jar.get("__Host-office-account-test");
    const started = await first.start();
    first.jar.delete("__Host-office-account-test");
    failedPlainly(await first.consent(started.body.location));
    first.jar.set("__Host-office-account-test", token);
    const done = await first.send((await first.consent(started.body.location)).headers.location, { headers: NAV });
    assert.equal(done.headers.location, "/account");
  });

  await t.test("the failure redirect lands on a synthetic retry page, and only that exact address", async () => {
    const page = await call(origin, "/account?signin=failed", { headers: NAV });
    assert.equal(page.status, 200);
    assert.match(page.text, /合成 Test 登入未完成/);
    assert.match(page.text, /href="\/auth\/google\/test-login"/);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    for (const path of ["/account?signin=failed&next=//evil.example", "/account?signin=other", "/account?next=/x"]) {
      assert.equal((await call(origin, path, { headers: NAV })).status, 404, path);
    }
    assert.equal((await call(origin, "/account?signin=failed", { method: "POST", headers: { ...NAV, origin } })).status, 405);
    assert.equal((await call(origin, "/account?signin=failed", { headers: { ...NAV, "sec-fetch-dest": "iframe" } })).status, 403);
  });

  await t.test("a session the start did not carry, or a different one, breaks the binding", async () => {
    await fresh();
    const first = browser(origin);
    await first.login();
    const token = first.jar.get("__Host-office-account-test");
    // Started signed out, finished with a session cookie.
    const person = browser(origin);
    const started = await person.start();
    const granted = await person.consent(started.body.location);
    person.jar.set("__Host-office-account-test", token);
    failedPlainly(await person.send(granted.headers.location, { headers: NAV }));
    // Started signed in: the new session replaces the old one.
    const again = await first.login();
    assert.deepEqual([again.done.status, again.done.headers.location], [303, "/account"]);
    const rows = await sessions();
    assert.equal(rows.length, 2);
    assert.equal(rows.find(r => r.token_hash === sha(token)).revoked, String(NOW));
    assert.equal(await count("accounts"), 1);
  });

  await t.test("requests a browser would not make for this flow reach no database", async () => {
    await fresh();
    const person = browser(origin);
    const started = await person.start();
    const granted = await person.consent(started.body.location);
    const before = connects;
    for (const headers of [{ ...NAV, "sec-fetch-site": "cross-site" }, { ...NAV, "sec-fetch-site": "same-site" },
      { ...NAV, "sec-fetch-dest": "iframe" }, { ...NAV, "sec-fetch-mode": "no-cors" }, FETCH]) {
      assert.equal((await person.send(granted.headers.location, { headers })).status, 403, JSON.stringify(headers));
    }
    for (const headers of [{ ...FETCH, origin, "x-account-csrf": "x".repeat(43) }, { ...FETCH, "x-account-csrf": person.jar.get("__Host-office-google-test") },
      { ...FETCH, origin, "x-account-csrf": person.jar.get("__Host-office-google-test"), "sec-fetch-site": "cross-site" }]) {
      assert.equal((await person.send("/auth/google/start", { method: "POST", headers })).status, 403, JSON.stringify(headers));
    }
    assert.equal((await person.send(granted.headers.location, { headers: { ...NAV, host: "localhost" } })).status, 403);
    assert.equal(connects, before);
    const done = await person.send(granted.headers.location, { headers: NAV });
    assert.equal(done.headers.location, "/account");
  });

  await t.test("an unknown sign-in commit is 503 and sets no cookie", async () => {
    await fresh();
    const person = browser(origin);
    const started = await person.start();
    const granted = await person.consent(started.body.location);
    signing.lose = true;
    const done = await person.send(granted.headers.location, { headers: NAV });
    signing.lose = false;
    assert.deepEqual([done.status, done.cookies], [503, []]);
    assert.equal(person.jar.has("__Host-office-account-test"), false);
  });

  await t.test("an expired login, or a consent after the window, gets nothing", async () => {
    await fresh();
    const person = browser(origin);
    const started = await person.start();
    const granted = await person.consent(started.body.location);
    clock = NOW + 300_000;
    failedPlainly(await person.send(granted.headers.location, { headers: NAV }));
    assert.equal(await count("account_sessions"), 0);
    clock = NOW;
    await fresh();
    const late = browser(origin);
    const begun = await late.start();
    clock = NOW + 300_000;
    failedPlainly(await late.consent(begun.body.location));
  });

  await t.test("without a login service the routes do not exist, and the old routes are unchanged", async () => {
    await fresh();
    const plain = await serve({ login: false });
    for (const path of ["/auth/google/start", "/auth/google/test-login", "/account?signin=failed", "/auth/google/synthetic-authorize?state=x",
      "/auth/google/callback?state=x&code=y"]) {
      assert.equal((await call(plain, path, { headers: NAV })).status, 404, path);
    }
    assert.equal((await call(plain, "/api/workspace", { headers: FETCH })).status, 401);
    assert.equal((await call(origin, "/api/workspace", { headers: FETCH })).status, 401);
  });
});
