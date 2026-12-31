// Synthetic stand-in for Google's authorization server, held by the local test
// server itself. Nothing here talks to a network or holds a credential.
//
// It plays the provider's part honestly: a code is random, single use, short
// lived and bound to the nonce and PKCE challenge of one authorization request,
// so a code from another flow, a wrong verifier or a wrong nonce gets nothing.
// The subject is fixed by the server's configuration; no request chooses it.

import { createHash, randomBytes } from "node:crypto";
import { LOGIN_MS } from "./account-login-admission.mjs";

export const SYNTHETIC_AUTHORIZE = "https://oidc-synthetic.invalid/authorize";
const ISSUER = "https://accounts.google.com";
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;
// Who may consent: the digests of the browser value and of the prior session.
const binding = value => value !== null && typeof value === "object" && typeof value.browserHash === "string" &&
  HASH.test(value.browserHash) && (value.priorHash === null || (typeof value.priorHash === "string" && HASH.test(value.priorHash)));
const SUBJECT = /^synthetic-[a-z0-9-]{1,64}$/;
const CODE_MS = 60_000;

const random = () => randomBytes(32).toString("base64url");
const s256 = value => createHash("sha256").update(value).digest("base64url");

/**
 * `subject` is the one synthetic identity this provider vouches for.
 * `maxPending` bounds the authorization requests and codes held in memory.
 */
export function createSyntheticGoogleProvider({ subject, now, maxPending = 64 } = {}) {
  if (typeof subject !== "string" || !SUBJECT.test(subject) || typeof now !== "function" ||
      !Number.isSafeInteger(maxPending) || maxPending < 1 || maxPending > 1024) {
    throw new TypeError("A synthetic subject, a clock and a bounded memory are required");
  }
  const requests = new Map(), codes = new Map();
  const time = () => {
    const at = now();
    if (!Number.isSafeInteger(at)) throw new Error("Clock unavailable");
    return at;
  };
  const sweep = at => {
    for (const [key, entry] of requests) if (entry.expiresAt <= at) requests.delete(key);
    for (const [key, entry] of codes) if (entry.expiresAt <= at) codes.delete(key);
  };

  return Object.freeze({
    /** Where the browser would be sent. Throws when the memory bound is reached. */
    authorizationUrl({ state, nonce, challenge }) {
      if (![state, nonce, challenge].every(value => typeof value === "string" && OPAQUE.test(value))) {
        throw new TypeError("Malformed authorization request");
      }
      const at = time();
      sweep(at);
      if (requests.size + codes.size >= maxPending || requests.has(state)) throw new Error("Busy");
      requests.set(state, { nonce, challenge, expiresAt: at + LOGIN_MS, bound: null });
      return SYNTHETIC_AUTHORIZE + "?" + new URLSearchParams({ response_type: "code", state,
        code_challenge: challenge, code_challenge_method: "S256", nonce });
    },
    /**
     * Records who started a live request, once, right after the login state was
     * opened. Only digests are kept, and only as long as the request lives.
     */
    bind(state, who) {
      if (typeof state !== "string" || !OPAQUE.test(state) || !binding(who)) return false;
      const at = time();
      sweep(at);
      const request = requests.get(state);
      if (!request || request.bound !== null) return false;
      request.bound = Object.freeze({ browserHash: who.browserHash, priorHash: who.priorHash });
      return true;
    },
    /**
     * The consent step: a fresh code for one live request that `who` started,
     * once, or null. A request that is unbound or someone else's is left as it was.
     */
    grant(state, who) {
      if (typeof state !== "string" || !OPAQUE.test(state) || !binding(who)) return null;
      const at = time();
      sweep(at);
      const request = requests.get(state);
      if (!request || request.bound === null || request.bound.browserHash !== who.browserHash ||
          request.bound.priorHash !== who.priorHash) return null;
      requests.delete(state);
      const code = random();
      codes.set(code, { nonce: request.nonce, challenge: request.challenge, expiresAt: Math.min(at + CODE_MS, request.expiresAt) });
      return code;
    },
    async exchangeAndVerify({ code, verifier, nonce }) {
      const entry = typeof code === "string" ? codes.get(code) : undefined;
      // A code is spent by any attempt, right or wrong.
      if (entry) codes.delete(code);
      if (!entry || entry.expiresAt <= time() || entry.nonce !== nonce || typeof verifier !== "string" ||
          s256(verifier) !== entry.challenge) {
        throw new Error("rejected");
      }
      return { issuer: ISSUER, sub: subject };
    },
  });
}
