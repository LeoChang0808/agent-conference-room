// The synthetic provider, the hand-off to sign-in and the server's login
// configuration, without a database.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { createPortableAccountServer } from "../src/portable-account-server.mjs";
import { createPortableGoogleLogin, createProofHandoff } from "../src/portable-google-login.mjs";
import { SYNTHETIC_AUTHORIZE, createSyntheticGoogleProvider } from "../src/portable-google-synthetic-provider.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { FETCH, SCOPE, call } from "./support/account-http.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const s256 = value => createHash("sha256").update(value).digest("base64url");
const WHO = Object.freeze({ browserHash: sha("browser-a"), priorHash: null });
const OTHER = Object.freeze({ browserHash: sha("browser-b"), priorHash: null });
const request = () => {
  const verifier = random();
  return { state: random(), nonce: random(), verifier, challenge: s256(verifier) };
};

test("the synthetic provider vouches only for its own subject, once, with the right verifier and nonce", async () => {
  let clock = NOW;
  const provider = createSyntheticGoogleProvider({ subject: "synthetic-person", now: () => clock, maxPending: 4 });
  const one = request();
  const url = new URL(provider.authorizationUrl(one));
  assert.equal(url.origin + url.pathname, SYNTHETIC_AUTHORIZE);
  assert.equal(url.searchParams.get("state"), one.state);
  assert.equal(provider.grant("x".repeat(43), WHO), null);
  assert.equal(provider.grant(one.state, WHO), null, "an unbound request is granted to nobody");
  assert.equal(provider.bind(one.state, { browserHash: "x" }), false);
  assert.equal(provider.bind(one.state, WHO), true);
  assert.equal(provider.bind(one.state, OTHER), false, "bound once");
  for (const who of [OTHER, { ...WHO, priorHash: sha("prior") }, { browserHash: WHO.browserHash }, undefined]) {
    assert.equal(provider.grant(one.state, who), null);
  }
  const code = provider.grant(one.state, WHO);
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(provider.grant(one.state, WHO), null, "consent is once");
  assert.deepEqual(await provider.exchangeAndVerify({ code, verifier: one.verifier, nonce: one.nonce }),
    { issuer: "https://accounts.google.com", sub: "synthetic-person" });
  await assert.rejects(provider.exchangeAndVerify({ code, verifier: one.verifier, nonce: one.nonce }), "single use");
  for (const wrong of [{ verifier: random() }, { nonce: random() }]) {
    const next = request();
    provider.authorizationUrl(next);
    provider.bind(next.state, WHO);
    const fresh = provider.grant(next.state, WHO);
    await assert.rejects(provider.exchangeAndVerify({ code: fresh, verifier: next.verifier, nonce: next.nonce, ...wrong }));
    // A wrong attempt spends the code too.
    await assert.rejects(provider.exchangeAndVerify({ code: fresh, verifier: next.verifier, nonce: next.nonce }));
  }
  await assert.rejects(provider.exchangeAndVerify({ code: random(), verifier: one.verifier, nonce: one.nonce }));
  const late = request();
  provider.authorizationUrl(late);
  provider.bind(late.state, WHO);
  const lateCode = provider.grant(late.state, WHO);
  clock += 60_000;
  await assert.rejects(provider.exchangeAndVerify({ code: lateCode, verifier: late.verifier, nonce: late.nonce }));
  const stale = request();
  provider.authorizationUrl(stale);
  provider.bind(stale.state, WHO);
  clock += 300_000;
  assert.equal(provider.grant(stale.state, WHO), null);
  assert.equal(provider.bind(stale.state, OTHER), false);
  for (let i = 0; i < 4; i++) provider.authorizationUrl(request());
  assert.throws(() => provider.authorizationUrl(request()), /Busy/);
  for (const subject of ["", "someone", "synthetic-A", "synthetic-" + "a".repeat(65)]) {
    assert.throws(() => createSyntheticGoogleProvider({ subject, now: () => NOW }), TypeError);
  }
});

/** A sign-in store that runs decide like the real one, over one empty world. */
function signInStore() {
  const calls = [];
  return { calls, async signIn(request, decide) {
    calls.push(request);
    const { value } = await decide({ used: null, session: null, accountId: "a", account: { revokedAt: null },
      priorRevoked: false, pending: 0 }, async () => 0);
    return value;
  } };
}
const verified = (extra = {}) => ({ status: "verified", provider: "google", issuer: "https://accounts.google.com",
  subject: "synthetic-person", proofHash: sha("state"), expiresAt: NOW + 1000, priorTokenHash: null, ...extra });

test("sign-in gets only the identity this server verified, and the cookies come after it", async () => {
  const store = signInStore();
  let outcome = verified();
  const seen = [];
  const login = { bootstrap: async () => ({ browser: "b" }), start: async request => { seen.push(request); return { status: "opened" }; },
    complete: async request => { seen.push(request); return outcome; } };
  const flow = createPortableGoogleLogin({ login, signInStore: store, environment: "test", now: () => NOW, enabled: true });
  const token = random();
  await flow.start({ browser: "b", priorToken: token });
  await flow.start({ browser: "b", priorToken: "bad" });
  assert.deepEqual(seen.map(r => r.priorTokenHash), [sha(token), null]);
  const result = await flow.finish({ browser: "b", priorToken: null, callback: "c" });
  assert.equal(result.status, "signed_in");
  assert.deepEqual([store.calls[0].tokenHash, store.calls[0].identity.subject], [sha(result.token), "synthetic-person"]);
  assert.notEqual(result.token, result.csrf);
  // Anything else the state core says is one plain failure, with no cookie values and no sign-in.
  for (const other of [{ status: "failed" }, null, { ...verified(), status: "opened" }]) {
    outcome = other;
    assert.deepEqual(await flow.finish({ browser: "b", callback: "c" }), { status: "failed" });
  }
  assert.equal(store.calls.length, 1);
  // An identity that is not live is refused by sign-in, and still gives no cookie.
  outcome = verified({ expiresAt: NOW });
  assert.deepEqual(await flow.finish({ browser: "b", callback: "c" }), { status: "failed" });
  const off = createPortableGoogleLogin({ login, signInStore: store, environment: "test", now: () => NOW });
  for (const run of [off.bootstrap, off.start, off.finish]) await assert.rejects(run(), { code: "E_ACCOUNT_DISABLED" });
});

test("nothing the caller passes besides the browser, the prior token and the callback reaches sign-in", async () => {
  const store = signInStore();
  const login = { bootstrap() {}, start() {}, complete: async request => {
    assert.deepEqual(Object.keys(request).sort(), ["browser", "callback", "priorTokenHash"]);
    return verified();
  } };
  const flow = createPortableGoogleLogin({ login, signInStore: store, environment: "test", now: () => NOW, enabled: true });
  const lookalike = { provider: "google", issuer: "https://accounts.google.com", subject: "synthetic-other",
    proofHash: sha("x"), expiresAt: NOW + 1000 };
  const result = await flow.finish({ browser: "b", callback: "c", proof: lookalike, subject: "synthetic-other", ...lookalike });
  assert.equal(result.status, "signed_in");
  assert.deepEqual([store.calls.length, store.calls[0].identity.subject, store.calls[0].proofHash],
    [1, "synthetic-person", sha("state")]);
});

test("the login routes are mounted only with a complete, synthetic configuration", () => {
  const services = { reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} } };
  const googleLogin = { bootstrap() {}, start() {}, finish() {} };
  const syntheticProvider = { grant() {}, bind() {} };
  const base = { enabled: true, scope: SCOPE, ...services, googleLogin, syntheticProvider, loginOrigin: "https://a.invalid" };
  assert.doesNotThrow(() => createPortableAccountServer(base));
  assert.doesNotThrow(() => createPortableAccountServer({ ...base, enabled: false, scope: undefined }));
  for (const change of [{ googleLogin: {} }, { syntheticProvider: undefined }, { syntheticProvider: { grant() {} } }, { loginOrigin: "http://127.0.0.1:1" },
    { loginOrigin: "https://example.com" }, { loginOrigin: undefined }, { googleLogin: null }]) {
    assert.throws(() => createPortableAccountServer({ ...base, ...change }), TypeError, JSON.stringify(change));
  }
});

test("the sign-in verifier accepts only an object handed to it, once", async () => {
  const { hand, verifier } = createProofHandoff();
  const proof = Object.freeze({ subject: "synthetic-person" });
  const copy = { ...proof };
  hand(proof);
  for (const other of [copy, null, undefined, "proof", JSON.stringify(proof)]) assert.equal(await verifier.verify(other), null);
  assert.equal(await verifier.verify(proof), proof);
  assert.equal(await verifier.verify(proof), null);
});

test("a provider location other than the fixed synthetic one is followed nowhere", async () => {
  const services = { reader: { readSession() {} }, refresher: { readWorkspaceAndRefresh() {} }, logouter: { logout() {} } };
  for (const location of ["https://evil.example/authorize?state=x", "https://oidc-synthetic.invalid/other?x",
    "https://oidc-synthetic.invalid/authorize", "//evil.example/", undefined]) {
    const server = createPortableAccountServer({ enabled: true, scope: SCOPE, ...services, loginOrigin: "https://a.invalid",
      syntheticProvider: { grant() {}, bind() {} },
      googleLogin: { bootstrap: async () => ({ browser: "b".repeat(43) }), start: async () => ({ status: "opened", location }),
        finish() {} } });
    const origin = await server.start();
    try {
      const value = "b".repeat(43);
      const answer = await call(origin, "/auth/google/start", { method: "POST",
        headers: { ...FETCH, origin, cookie: "__Host-office-google-test=" + value, "x-account-csrf": value } });
      assert.deepEqual([answer.status, answer.body], [503, { error: "unavailable" }], String(location));
    } finally {
      await server.close();
    }
  }
});
