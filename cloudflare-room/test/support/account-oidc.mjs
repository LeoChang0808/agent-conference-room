// Test only: a provider that checks PKCE and the nonce the way the real one
// would be asked to. No network and no token.
import { createHash } from "node:crypto";
import { NOW } from "../contracts/account-read-cases.mjs";

export const ORIGIN = "https://account-test.invalid";
export const CALLBACK = ORIGIN + "/auth/google/callback";
export const SECRET = "synthetic-test-only-bootstrap-secret-value";
export const CLIENT = "synthetic-client";
export const sha = value => createHash("sha256").update(value).digest("hex");
export const LOGIN = Object.freeze({ secret: SECRET, origin: ORIGIN, clientId: CLIENT, admissionLimit: 1000,
  environment: "test", now: () => NOW, enabled: true });

export function syntheticProvider() {
  const issued = new Map();
  const provider = {
    exchanges: [],
    behaviour: null,
    authorizationUrl({ state, nonce, challenge }) {
      issued.set(state, { nonce, challenge });
      return "https://provider.invalid/authorize?" + new URLSearchParams({ state, nonce, code_challenge: challenge });
    },
    /** What the provider would send the browser back with. */
    callback(location, subject = "subject-1") {
      const state = new URL(location).searchParams.get("state");
      return CALLBACK + "?" + new URLSearchParams({ state, code: subject + "~" + state, scope: "openid" });
    },
    async exchangeAndVerify({ code, verifier, nonce }) {
      const [subject, state] = code.split("~");
      const expected = issued.get(state);
      provider.exchanges.push({ code, verifier, nonce });
      if (provider.behaviour) return provider.behaviour({ code, verifier, nonce });
      if (!expected || expected.nonce !== nonce ||
          createHash("sha256").update(verifier).digest("base64url") !== expected.challenge) throw new Error("rejected");
      return { issuer: "https://accounts.google.com", sub: subject };
    },
  };
  return provider;
}
