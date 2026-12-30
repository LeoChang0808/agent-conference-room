import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import { createGoogleOidcProvider } from "../src/account-google-oidc.mjs";

const issuer = "https://accounts.google.com";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const jwksEndpoint = "https://www.googleapis.com/oauth2/v3/certs";
const clientId = "synthetic-client.apps.googleusercontent.com";
const redirectUri = "https://account-test.invalid/auth/google/callback";
const clientSecret = "synthetic-secret";
const at = 1_800_000_000;
const input = { code: "synthetic+code=test", verifier: "v".repeat(43), nonce: "n".repeat(43) };
const error = { message: "Google sign-in failed", code: "E_GOOGLE_OIDC" };
const trusted = await generateKeyPair("RS256", { extractable: true });
const untrusted = await generateKeyPair("RS256");
const jwks = { keys: [{ ...await exportJWK(trusted.publicKey), kid: "synthetic-kid", alg: "RS256", use: "sig" }] };
const claims = { iss: issuer, aud: clientId, exp: at + 60, iat: at, nonce: input.nonce, sub: "synthetic-sub" };

function signed(payload = claims, headers = {}, key = trusted.privateKey) {
  return new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "synthetic-kid", ...headers }).sign(key);
}

function fixture({ token, tokenReply, jwksReply, ...overrides } = {}) {
  const calls = [];
  const provider = createGoogleOidcProvider({
    clientId, clientSecret, redirectUri, now: () => at * 1000,
    async transport(url, options) {
      calls.push({ url, options });
      switch (url) {
        case tokenEndpoint:
          return tokenReply ? tokenReply(options) : Response.json({
            id_token: token, access_token: "synthetic-access-token", refresh_token: "synthetic-refresh-token",
          });
        case jwksEndpoint:
          return jwksReply ? jwksReply(options) : Response.json(jwks);
        default:
          throw new Error("Unexpected transport destination");
      }
    },
    ...overrides,
  });
  return { calls, provider };
}

test("authorization uses fixed Google endpoint and openid only, with PKCE S256", () => {
  const { provider, calls } = fixture();
  const state = "s".repeat(43);
  const challenge = "c".repeat(43);
  const url = new URL(provider.authorizationUrl({
    state, nonce: input.nonce, challenge, scope: "gmail.readonly",
    redirectUri: "https://wrong.invalid", url: "https://wrong.invalid",
  }));
  assert.equal(url.origin + url.pathname, issuer + "/o/oauth2/v2/auth");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid",
    state, nonce: input.nonce, code_challenge: challenge, code_challenge_method: "S256",
  });
  assert.throws(() => provider.authorizationUrl({ state: "short" }), error);
  assert.throws(() => fixture({ redirectUri: "https://account.invalid/path#fragment" }), TypeError);
  assert.deepEqual(calls, []);
});

test("real RSA verification for both issuers and exact server-side exchange binding", async () => {
  for (const iss of [issuer, "accounts.google.com"]) {
    const token = await signed({ ...claims, iss, azp: clientId, email: "private@account.invalid" }, {
      jku: "https://attacker.invalid/jwks", x5u: "https://attacker.invalid/cert",
    });
    const { provider, calls } = fixture({ token });
    const result = await provider.exchangeAndVerify({
      ...input, redirectUri: "https://other.invalid", tokenEndpoint: "https://other.invalid",
      headers: { Authorization: "synthetic-untrusted-header" },
    });
    assert.deepEqual(result, { issuer, sub: claims.sub });
    assert.deepEqual(calls.map(call => [call.url, call.options.method, call.options.redirect]), [
      [tokenEndpoint, "POST", "error"], [jwksEndpoint, "GET", "error"],
    ]);
    assert.equal(calls[0].options.headers["Content-Type"], "application/x-www-form-urlencoded");
    assert.deepEqual(Object.fromEntries(calls[0].options.body), {
      grant_type: "authorization_code", code: input.code, code_verifier: input.verifier,
      redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret,
    });
    assert.equal(calls[1].options.body, undefined);
  }
});

test("rejects wrong signature and kid, HMAC, and unsecured JWTs", async () => {
  const hmac = new Uint8Array(32).fill(4);
  for (const token of [
    await signed(claims, {}, untrusted.privateKey),
    await signed(claims, { kid: "synthetic-unknown" }),
    await signed(claims, { alg: "HS256" }, hmac),
    new UnsecuredJWT(claims).encode(),
  ]) {
    await assert.rejects(fixture({ token }).provider.exchangeAndVerify(input), error);
  }
});

test("rejects invalid or missing required claims even with the trusted signature", async () => {
  const bad = [
    { iss: "https://foreign.invalid" }, { aud: "foreign-client" }, { aud: [clientId] },
    { azp: "foreign-client" }, { nonce: "wrong" }, { nonce: undefined },
    { exp: at }, { exp: undefined }, { exp: at + 0.1 },
    { iat: at + 1 }, { iat: undefined }, { sub: "" }, { sub: "x".repeat(256) },
  ];
  for (const change of bad) {
    const token = await signed({ ...claims, ...change });
    await assert.rejects(fixture({ token }).provider.exchangeAndVerify(input), error);
  }
});

test("invalid input, redirect or failed exchange cannot fetch keys or leak errors", async () => {
  const { provider, calls } = fixture();
  for (const invalid of [null, { ...input, verifier: "short" }, { ...input, nonce: "short" }]) {
    await assert.rejects(provider.exchangeAndVerify(invalid), error);
  }
  assert.deepEqual(calls, []);
  for (const tokenReply of [
    () => new Response("private failure", { status: 400 }),
    () => new Response(null, { status: 302, headers: { Location: "https://foreign.invalid" } }),
    () => Response.json({ error: "private failure", access_token: "private token" }),
    () => { throw new Error("private transport failure"); },
    () => new Response("x".repeat(32_769)),
  ]) {
    const f = fixture({ tokenReply });
    await assert.rejects(f.provider.exchangeAndVerify(input), error);
    assert.deepEqual(f.calls.map(call => call.url), [tokenEndpoint]);
  }
});

test("bounded JWKS parsing rejects oversized, redirected and malformed sets", async () => {
  const token = await signed();
  for (const jwksReply of [
    () => new Response("x".repeat(65_537)),
    () => new Response(null, { status: 302, headers: { Location: "https://foreign.invalid" } }),
    () => new Response("{invalid"),
  ]) {
    const f = fixture({ token, jwksReply });
    await assert.rejects(f.provider.exchangeAndVerify(input), error);
    assert.deepEqual(f.calls.map(call => call.url), [tokenEndpoint, jwksEndpoint]);
  }
});

test("timeouts abort exchange, JWKS fetch, and a stalled response body", async () => {
  const token = await signed();
  const hang = () => new Promise(() => {});
  const waitForBody = () => new Response(new ReadableStream({ pull: hang }));
  for (const options of [{ tokenReply: hang }, { jwksReply: hang }, { tokenReply: waitForBody }]) {
    const f = fixture({ token, timeoutMs: 15, ...options });
    await assert.rejects(f.provider.exchangeAndVerify(input), error);
    assert.equal(f.calls.at(-1).options.signal.aborted, true);
  }
});
