import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createOfficeAccountFixture } from "../src/office-account-fixture.mjs";
import { createOfficeAccountOidcFixture } from "../src/office-account-oidc-fixture.mjs";

const issuer = "https://oidc-syn.invalid";
const origin = "https://office-test.invalid";
const clientId = "syn-test-client";
const rejection = { code: "E_OIDC_REJECTED", message: "Synthetic OIDC login rejected" };

function fixture(options = {}) {
  const clock = { at: 1000 };
  const account = createOfficeAccountFixture({
    environment: "test", now: () => clock.at, idleMs: 100, maxSessionMs: 300, proofMs: 20, enabled: true,
  });
  const codes = new Map();
  const envelopes = new WeakMap();
  const calls = { exchange: 0, verify: 0 };
  const minted = [];
  const provider = {
    async exchange(binding) {
      calls.exchange++;
      const issued = codes.get(binding.code);
      codes.delete(binding.code);
      await options.beforeExchange?.();
      if (!issued || binding.environment !== "test" || binding.clientId !== clientId ||
          binding.redirectUri !== origin + "/auth/google/callback" ||
          createHash("sha256").update(binding.verifier).digest("base64url") !== issued.challenge) {
        throw new Error("Private stub exchange error");
      }
      const envelope = {};
      envelopes.set(envelope, issued);
      return envelope;
    },
    verify(envelope) {
      calls.verify++;
      const issued = envelopes.get(envelope);
      // Intentional signature-verdict stub; there are no JWTs or keys.
      if (!issued?.validSignature) throw new Error("Private stub signature error");
      return issued.claims;
    },
  };
  const { setup, model } = createOfficeAccountOidcFixture({
    environment: "test", clientId, origin, now: () => clock.at, transactionMs: 50, provider,
    account: { setup: account.setup, model: { signIn(proof) {
      const session = account.model.signIn(proof);
      minted.push(session);
      return session;
    }, signOut(sessionId) {
      options.beforeSignOut?.(sessionId);
      account.model.signOut(sessionId);
    } } },
    enabled: true, ...options.config,
  });
  function start(device, extra) {
    const result = model.start(device.browser, { origin, csrf: device.csrf, ...extra });
    return new URL(result.authorizationUrl);
  }
  function issue(url, { claims: changes, validSignature = true } = {}) {
    const code = "syn-code-" + (codes.size + calls.exchange + 1);
    codes.set(code, {
      validSignature, challenge: url.searchParams.get("code_challenge"),
      claims: {
        iss: issuer, aud: clientId, nonce: url.searchParams.get("nonce"),
        sub: "syn-alex", exp: 1200, ...changes,
      },
    });
    return { code, state: url.searchParams.get("state") };
  }
  return { setup, model, start, issue, account, clock, calls, minted, get signIns() { return minted.length; } };
}

test("default off, fixed authorization and return targets, same-origin browser-bound CSRF", () => {
  const off = fixture({ config: { enabled: undefined } });
  assert.throws(() => off.start(off.setup.createBrowser()), rejection);
  assert.throws(() => fixture({ config: { origin: "https://actual.example" } }), TypeError);
  const f = fixture();
  const a = f.setup.createBrowser();
  const b = f.setup.createBrowser();
  assert.throws(() => f.start(a, { origin: "https://foreign.invalid" }), rejection);
  assert.throws(() => f.start(a, { csrf: b.csrf }), rejection);
  assert.throws(() => f.start({ ...a, browser: {} }), rejection);

  const url = f.start(a, { redirectUri: "https://foreign.invalid/", returnTo: "//foreign.invalid" });
  assert.equal(url.origin + url.pathname, issuer + "/authorize");
  assert.deepEqual(Object.keys(Object.fromEntries(url.searchParams)).sort(),
    ["client_id", "code_challenge", "code_challenge_method", "nonce", "redirect_uri", "response_type", "scope", "state"]);
  for (const key of ["state", "nonce", "code_challenge"]) assert.match(url.searchParams.get(key), /^[\w-]{43}$/);
  for (const key of ["state", "nonce"]) assert.notEqual(f.start(a).searchParams.get(key), url.searchParams.get(key));
  assert.equal(url.searchParams.get("redirect_uri"), origin + "/auth/google/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "openid");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), clientId);
});

test("two verified browsers get separate sessions for the same synthetic account", async () => {
  const f = fixture();
  const devices = [f.setup.createBrowser(), f.setup.createBrowser()];
  for (const device of devices) {
    const input = f.issue(f.start(device));
    assert.deepEqual(await f.model.callback(device.browser, {
      ...input, returnTo: "//foreign.invalid", sub: "syn-forged",
    }), { redirectTo: "/workspace" });
  }
  const [a, b] = devices.map(device => f.setup.sessionFor(device.browser));
  assert.equal(a.accountId, b.accountId);
  assert.notEqual(a.sessionId, b.sessionId);
  const alreadyKnown = f.account.model.signIn(f.account.setup.trustIdentity({
    synthetic: true, environment: "test", provider: "google", issuer: "accounts.google.com", sub: "syn-alex",
  }));
  assert.equal(a.accountId, alreadyKnown.accountId);
});

test("wrong state, browser and environment do not use the legitimate transaction", async () => {
  const f = fixture();
  const device = f.setup.createBrowser();
  const foreign = fixture({ config: {
    environment: "production", origin: "https://office-prod.invalid", clientId: "syn-production-client",
  } });
  const input = f.issue(f.start(device));
  await assert.rejects(f.model.callback(device.browser, { ...input, state: "wrong" }), rejection);
  await assert.rejects(f.model.callback(f.setup.createBrowser().browser, input), rejection);
  await assert.rejects(foreign.model.callback(foreign.setup.createBrowser().browser, input), rejection);
  assert.equal(f.calls.exchange, 0);
  assert.equal(f.signIns, 0);
  assert.equal(f.setup.sessionFor(device.browser), undefined);
  assert.deepEqual(await f.model.callback(device.browser, input), { redirectTo: "/workspace" });
});

test("a parallel duplicate is denied while the first exchange is still in flight", async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ beforeExchange: () => wait });
  const device = f.setup.createBrowser();
  const input = f.issue(f.start(device));
  const accepted = f.model.callback(device.browser, input);
  try {
    await assert.rejects(f.model.callback(device.browser, input), rejection);
    assert.equal(f.calls.exchange, 1);
    assert.equal(f.signIns, 0);
  } finally {
    release();
  }
  assert.deepEqual(await accepted, { redirectTo: "/workspace" });
  await assert.rejects(f.model.callback(device.browser, input), rejection);
  assert.equal(f.signIns, 1);
});

test("swapped code fails PKCE, consumes the transaction, and cannot create a session", async () => {
  const f = fixture();
  const device = f.setup.createBrowser();
  const first = f.issue(f.start(device));
  const second = f.issue(f.start(device));
  await assert.rejects(f.model.callback(device.browser, { ...first, code: second.code }), rejection);
  await assert.rejects(f.model.callback(device.browser, first), rejection);
  assert.deepEqual(f.calls, { exchange: 1, verify: 0 });
  assert.equal(f.signIns, 0);
  assert.equal(f.setup.sessionFor(device.browser), undefined);
});

test("verification failures close the transaction without signing in", async () => {
  const f = fixture();
  const device = f.setup.createBrowser();
  const failures = [
    { validSignature: false }, { claims: { nonce: "wrong" } }, { claims: { iss: "https://foreign.invalid" } },
    { claims: { aud: "syn-production-client" } }, { claims: { azp: "syn-production-client" } },
    { claims: { exp: 1000 } }, { claims: { sub: "invalid" } },
  ];
  for (const failure of failures) {
    const input = f.issue(f.start(device), failure);
    await assert.rejects(f.model.callback(device.browser, input), rejection);
    await assert.rejects(f.model.callback(device.browser, input), rejection);
  }
  assert.deepEqual(f.calls, { exchange: failures.length, verify: failures.length });
  assert.equal(f.signIns, 0);
  assert.equal(f.setup.sessionFor(device.browser), undefined);
});

test("clock rollback, exact expiry and expiry during provider exchange all fail closed", async () => {
  const f = fixture();
  const device = f.setup.createBrowser();
  const input = f.issue(f.start(device));
  f.clock.at = 999;
  await assert.rejects(f.model.callback(device.browser, input), rejection);
  f.clock.at = 1050;
  await assert.rejects(f.model.callback(device.browser, input), rejection);
  assert.equal(f.calls.exchange, 0);
  assert.equal(f.signIns, 0);

  const slow = fixture({ beforeExchange: () => { slow.clock.at = 1050; } });
  const other = slow.setup.createBrowser();
  await assert.rejects(slow.model.callback(other.browser, slow.issue(slow.start(other))), rejection);
  assert.equal(slow.calls.exchange, 1);
  assert.equal(slow.signIns, 0);
  assert.equal(slow.setup.sessionFor(other.browser), undefined);
});

const invalidSession = { code: "E_UNAUTHENTICATED", status: 401 };

test("same-browser re-login and account switch revoke the old session, failed reauth preserves it", async () => {
  const f = fixture();
  const device = f.setup.createBrowser();
  const login = options => f.model.callback(device.browser, f.issue(f.start(device), options));
  await login();
  const first = f.setup.sessionFor(device.browser);
  await assert.rejects(login({ validSignature: false }), rejection);
  assert.deepEqual(f.setup.sessionFor(device.browser), first);

  await login();
  const second = f.setup.sessionFor(device.browser);
  assert.equal(second.accountId, first.accountId);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.throws(() => f.account.model.signOut(first.sessionId), invalidSession);

  await login({ claims: { sub: "syn-switch" } });
  const third = f.setup.sessionFor(device.browser);
  assert.notEqual(third.accountId, second.accountId);
  assert.throws(() => f.account.model.signOut(second.sessionId), invalidSession);

  f.clock.at += 100;
  assert.throws(() => f.account.model.signOut(third.sessionId), invalidSession);
  await login();
  assert.equal(f.setup.sessionFor(device.browser).accountId, first.accountId);
});

test("distinct concurrent callbacks on one browser mint at most one session", async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ beforeExchange: () => f.calls.exchange === 1 ? wait : undefined });
  const device = f.setup.createBrowser();
  const slow = f.model.callback(device.browser, f.issue(f.start(device)));
  try {
    await f.model.callback(device.browser, f.issue(f.start(device)));
  } finally {
    release();
  }
  await assert.rejects(slow, rejection);
  assert.equal(f.calls.verify, 2);
  assert.equal(f.signIns, 1);
  assert.deepEqual(f.setup.sessionFor(device.browser), f.minted[0]);
});

test("unexpected revocation error aborts completion and rolls back the tentative session", async () => {
  let failFor;
  const f = fixture({ beforeSignOut: id => {
    if (id === failFor) throw new Error("Synthetic revocation fault");
  } });
  const device = f.setup.createBrowser();
  const login = () => f.model.callback(device.browser, f.issue(f.start(device)));
  await login();
  const original = f.setup.sessionFor(device.browser);
  failFor = original.sessionId;
  await assert.rejects(login(), rejection);
  assert.deepEqual(f.setup.sessionFor(device.browser), original);
  assert.equal(f.minted.length, 2);
  assert.throws(() => f.account.model.signOut(f.minted[1].sessionId), invalidSession);
  f.account.model.signOut(original.sessionId);
});
