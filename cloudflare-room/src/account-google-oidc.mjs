import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

// Pinned to https://accounts.google.com/.well-known/openid-configuration.
// No issuer or endpoint
// from request input, a JWT header, or an HTTP redirect is used as a URL.
const ISSUER = "https://accounts.google.com";
const ISSUERS = [ISSUER, "accounts.google.com"];
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function isGoogleAuthorizationCode(code) {
  return typeof code === "string" && code.length <= 4096 && code.trim().length > 0;
}

function rejected() {
  return Object.assign(new Error("Google sign-in failed"), { code: "E_GOOGLE_OIDC" });
}

function validRedirect(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !value.includes("#") && url.href === value;
  } catch {
    return false;
  }
}

async function readJson(response, maxBytes, controller) {
  if (response.status !== 200 || !response.body || Number(response.headers.get("Content-Length")) > maxBytes) {
    controller.abort();
    throw rejected();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let raw = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(raw + decoder.decode());
      bytes += value.byteLength;
      if (bytes > maxBytes) throw rejected();
      raw += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    controller.abort();
    // The body may belong to an injected transport. Do not await cancellation.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createGoogleOidcProvider({
  clientId, clientSecret, redirectUri, transport = globalThis.fetch, timeoutMs = 5000, now = Date.now, promptAccountSelection = false,
} = {}) {
  if (typeof clientId !== "string" || !clientId.trim() ||
      typeof clientSecret !== "string" || !clientSecret.trim() ||
      !validRedirect(redirectUri) || typeof transport !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      typeof now !== "function") {
    throw new TypeError("Explicit Google OIDC server settings required");
  }

  function clock() {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isFinite(new Date(at).valueOf())) throw rejected();
    return at;
  }

  async function requestJson(url, options, maxBytes) {
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(rejected());
        }, timeoutMs);
      });
      const response = (async () => {
        const result = await transport(url, { ...options, redirect: "error", signal: controller.signal });
        return readJson(result, maxBytes, controller);
      })();
      return await Promise.race([response, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  const keys = createRemoteJWKSet(new URL(JWKS), {
    timeoutDuration: timeoutMs,
    [customFetch]: async (url) => {
      if (url !== JWKS) throw rejected();
      const jwks = await requestJson(JWKS, { method: "GET", headers: { Accept: "application/json" } }, 65_536);
      return Response.json(jwks);
    },
  });

  return Object.freeze({
    authorizationUrl({ state, nonce, challenge } = {}) {
      if (![state, nonce, challenge].every(value => typeof value === "string" && OPAQUE.test(value))) throw rejected();
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid",
        state, nonce, code_challenge: challenge, code_challenge_method: "S256",
      }).toString();
      // Google's account chooser provides fresh interaction, not proof of a
      // new password or MFA challenge.
      if (promptAccountSelection === true) url.searchParams.set("prompt", "select_account");
      return url.href;
    },

    async exchangeAndVerify(input) {
      try {
        const { code, verifier, nonce } = input ?? {};
        if (!isGoogleAuthorizationCode(code) ||
            typeof verifier !== "string" || !VERIFIER.test(verifier) ||
            typeof nonce !== "string" || !OPAQUE.test(nonce)) throw rejected();
        const tokens = await requestJson(TOKEN, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
          body: new URLSearchParams({
            grant_type: "authorization_code", code, code_verifier: verifier,
            redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret,
          }),
        }, 32_768);
        if (typeof tokens?.id_token !== "string") throw rejected();

        const { payload } = await jwtVerify(tokens.id_token, keys, {
          algorithms: ["RS256"], issuer: ISSUERS, audience: clientId, currentDate: new Date(clock()),
          requiredClaims: ["iss", "sub", "aud", "exp", "iat", "nonce"],
        });
        const at = Math.floor(clock() / 1000);
        if (payload.aud !== clientId || (payload.azp !== undefined && payload.azp !== clientId) ||
            payload.nonce !== nonce || !Number.isSafeInteger(payload.exp) || payload.exp <= at ||
            !Number.isSafeInteger(payload.iat) || payload.iat < 0 || payload.iat > at || payload.iat >= payload.exp ||
            typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(payload.sub)) throw rejected();

        return { issuer: ISSUER, sub: payload.sub };
      } catch {
        throw rejected();
      }
    },
  });
}
