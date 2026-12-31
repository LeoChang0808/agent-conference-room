// The synthetic Google login, transport neutral: the Google login state core
// (office-account-oidc.mjs) feeds the sign-in core (office-account-signin.mjs).
// Default off, synthetic test environment only, no route of its own.
//
// The identity handed to sign-in is only ever the object the state core just
// returned on this server: the verifier accepts an object it was handed in this
// process, once, and nothing a browser sends. The session token and its CSRF
// value are random; only their digests leave this module, and the raw values are
// returned to the caller only after sign-in has committed.

import { createHash, randomBytes } from "node:crypto";
import { AccountReadError } from "./office-account-read.mjs";
import { createAccountSignIn } from "./office-account-signin.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const answer = status => Object.freeze({ status });
const failed = answer("failed");

/** A verifier that accepts exactly the objects handed to it in this process, each once. */
export function createProofHandoff() {
  const handed = new WeakSet();
  return Object.freeze({
    hand: proof => { handed.add(proof); },
    verifier: Object.freeze({
      async verify(proof) {
        if (proof === null || typeof proof !== "object" || !handed.has(proof)) return null;
        handed.delete(proof);
        return proof;
      },
    }),
  });
}

/**
 * `login` is a createAccountGoogleLogin service. `signInStore` and `policy` are
 * those of createAccountSignIn; `policy: null` creates no account.
 * Tokens are the raw cookie values; null when absent or malformed.
 */
export function createPortableGoogleLogin({ login, signInStore, policy = null, environment, now, timeoutMs = 3000,
  enabled = false } = {}) {
  if (["bootstrap", "start", "complete"].some(name => typeof login?.[name] !== "function")) {
    throw new TypeError("A Google login state service is required");
  }
  const { hand, verifier } = createProofHandoff();
  const signIn = createAccountSignIn({ store: signInStore, verifier, environment, now, policy, timeoutMs, enabled });
  const gate = () => {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
  };
  const priorHash = token => (typeof token === "string" && OPAQUE.test(token) ? digest(token) : null);

  return Object.freeze({
    async bootstrap({ reuse = null } = {}) {
      gate();
      // Only a value the core itself verifies as signed and live is reused.
      return login.bootstrap({ reuse: typeof reuse === "string" && OPAQUE.test(reuse) ? reuse : null });
    },
    /** "opened" with the provider location, or "stale", "busy", "limited". */
    async start({ browser, priorToken = null } = {}) {
      gate();
      return login.start({ browser, priorTokenHash: priorHash(priorToken) });
    },
    /**
     * "signed_in" with the new raw token and CSRF value, after the commit; every
     * refusal is the same "failed". A store failure or an unknown commit throws.
     */
    async finish({ browser, priorToken = null, callback } = {}) {
      gate();
      const verified = await login.complete({ browser, priorTokenHash: priorHash(priorToken), callback });
      if (verified?.status !== "verified") return failed;
      const { provider, issuer, subject, proofHash, expiresAt, priorTokenHash } = verified;
      const proof = Object.freeze({ provider, issuer, subject, proofHash, expiresAt, priorTokenHash });
      hand(proof);
      const token = random(), csrf = random();
      const result = await signIn.signIn({ proof, tokenHash: digest(token), csrfHash: digest(csrf) });
      if (result.status !== "signed_in") return failed;
      return Object.freeze({ status: "signed_in", token, csrf });
    },
  });
}
