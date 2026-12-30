// Local S2.5A fixture. Provider exchange and verification are trusted test
// adapters. There is no HTTP client, JWT validation, or live issuer here.
import { createHash, randomBytes } from "node:crypto";

const AUTHORIZATION_URL = "https://oidc-syn.invalid/authorize";
const STUB_ISSUER = "https://oidc-syn.invalid";
const GOOGLE_IDENTITY_ISSUER = "https://accounts.google.com";
const CALLBACK_PATH = "/auth/google/callback";

function opaqueValue() {
  return randomBytes(32).toString("base64url");
}

function syntheticOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.hostname.endsWith(".invalid") && url.origin === origin;
  } catch {
    return false;
  }
}

function rejectLogin() {
  throw Object.assign(new Error("Synthetic OIDC login rejected"), { code: "E_OIDC_REJECTED" });
}

export function createOfficeAccountOidcFixture({
  environment, clientId, origin, now, transactionMs, provider, account, enabled = false,
} = {}) {
  if (!["test", "production"].includes(environment) ||
      typeof clientId !== "string" || !/^syn-[a-z0-9-]+$/.test(clientId) ||
      !clientId.startsWith("syn-" + environment + "-") || !syntheticOrigin(origin) ||
      typeof now !== "function" || !Number.isSafeInteger(transactionMs) || transactionMs < 1 ||
      typeof provider?.exchange !== "function" || typeof provider?.verify !== "function" ||
      typeof account?.setup?.trustIdentity !== "function" || typeof account?.model?.signIn !== "function" ||
      typeof account?.model?.signOut !== "function") {
    throw new TypeError("Expected explicit synthetic OIDC fixture settings");
  }

  const redirectUri = origin + CALLBACK_PATH;
  const browsers = new WeakMap();
  const transactions = new Map();
  let lastTime = 0;

  function time() {
    const at = now();
    if (!Number.isSafeInteger(at) || at < lastTime || at > Number.MAX_SAFE_INTEGER - transactionMs) rejectLogin();
    lastTime = at;
    return at;
  }

  function start(browser, request) {
    try {
      const context = browsers.get(browser);
      if (enabled !== true || !context || request?.origin !== origin || request.csrf !== context.csrf) rejectLogin();

      const at = time();
      const state = opaqueValue();
      const nonce = opaqueValue();
      const verifier = opaqueValue();
      transactions.set(state, {
        browser, previousSession: context.session, nonce, verifier, environment, clientId,
        redirectUri, expiresAt: at + transactionMs,
      });

      const url = new URL(AUTHORIZATION_URL);
      url.search = new URLSearchParams({
        response_type: "code", scope: "openid", client_id: clientId, redirect_uri: redirectUri,
        state, nonce, code_challenge_method: "S256",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      }).toString();
      return { authorizationUrl: url.href };
    } catch {
      rejectLogin();
    }
  }

  async function callback(browser, request) {
    try {
      const context = browsers.get(browser);
      if (enabled !== true || !context) rejectLogin();

      const at = time();
      const state = request?.state;
      const transaction = transactions.get(state);
      if (!transaction || transaction.browser !== browser) rejectLogin();
      // Claim the transaction before the provider call can yield. Even failures
      // after this point require a fresh start.
      transactions.delete(state);
      const code = request.code;
      if (at >= transaction.expiresAt || typeof code !== "string" || !/^syn-code-[a-z0-9-]+$/.test(code)) rejectLogin();

      const binding = {
        environment: transaction.environment, clientId: transaction.clientId, redirectUri: transaction.redirectUri,
      };
      const envelope = await provider.exchange({ ...binding, code, verifier: transaction.verifier });
      const claims = await provider.verify(envelope, binding);
      const verifiedAt = time();
      if (verifiedAt >= transaction.expiresAt || claims?.iss !== STUB_ISSUER ||
          claims.aud !== transaction.clientId || claims.nonce !== transaction.nonce ||
          (claims.azp !== undefined && claims.azp !== transaction.clientId) ||
          !Number.isSafeInteger(claims.exp) || verifiedAt >= claims.exp ||
          typeof claims.sub !== "string" || !/^syn-[a-z0-9-]+$/.test(claims.sub)) rejectLogin();

      // The account fixture is synchronous. Only a transaction started against
      // this browser's current session may commit after the provider await.
      const previous = transaction.previousSession;
      if (context.session !== previous) rejectLogin();

      const proof = account.setup.trustIdentity({
        synthetic: true, environment, provider: "google", issuer: GOOGLE_IDENTITY_ISSUER, sub: claims.sub,
      });
      const next = account.model.signIn(proof);
      if (previous) {
        try {
          account.model.signOut(previous.sessionId);
        } catch (error) {
          // An expired or already revoked session is already unusable.
          if (error?.code !== "E_UNAUTHENTICATED" || error.status !== 401) {
            account.model.signOut(next.sessionId);
            throw error;
          }
        }
      }
      context.session = next;
      return { redirectTo: "/workspace" };
    } catch {
      rejectLogin();
    }
  }

  const setup = Object.freeze({
    // Stand-ins for a server-bound browser cookie, CSRF value, and issued
    // session cookie. Test harness only.
    createBrowser() {
      const browser = Object.freeze(Object.create(null));
      const csrf = opaqueValue();
      browsers.set(browser, { csrf });
      return { browser, csrf };
    },
    sessionFor(browser) {
      const session = browsers.get(browser)?.session;
      return session && { ...session };
    },
  });

  return Object.freeze({ setup, model: Object.freeze({ start, callback }) });
}
