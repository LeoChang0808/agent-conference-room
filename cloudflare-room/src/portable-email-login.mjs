// The synthetic Email OTP login, transport neutral: the Email OTP core
// (office-account-email.mjs) feeds the sign-in core (office-account-signin.mjs).
// Default off, synthetic test environment only, no route, no real mail.
//
// - Only the server's fixed synthetic addresses can sign in; any other address
//   gets the same answers and reaches no storage.
// - The browser value is signed by the Email core and must come back twice (the
//   value and its echo, as cookie and header would), so a request that carries
//   only the value is refused before anything is read.
// - The identity handed to sign-in is only the object the Email core returned in
//   this process, once. This module never sees a code; delivery is injected
//   into the Email core by whoever builds it.
// - Session token and CSRF value are random; only their digests reach storage,
//   and the raw values are returned only after the sign-in has committed.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalEmail } from "./account-email-otp.mjs";
import { AccountReadError } from "./office-account-read.mjs";
import { createAccountSignIn } from "./office-account-signin.mjs";
import { createProofHandoff } from "./portable-google-login.mjs";

const digest = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const answer = status => Object.freeze({ status });
const accepted = answer("accepted");
const failed = answer("failed");

/** The value and its echo are both present, well formed and equal. */
function echoed(browser, csrf) {
  if (typeof browser !== "string" || typeof csrf !== "string" || !OPAQUE.test(browser) || !OPAQUE.test(csrf)) return false;
  return timingSafeEqual(Buffer.from(browser), Buffer.from(csrf));
}

/**
 * `login` is a createAccountEmailLogin service, built with an injected fake
 * delivery. `addresses` are the one to eight synthetic .invalid addresses this
 * server lets sign in, in their canonical spelling. `signInStore` and `policy`
 * are those of createAccountSignIn; `policy: null` creates no account.
 * Tokens are raw cookie values; null when absent or malformed.
 */
export function createPortableEmailLogin({ login, signInStore, policy = null, addresses, environment, now,
  timeoutMs = 3000, enabled = false } = {}) {
  if (["bootstrap", "send", "claim"].some(name => typeof login?.[name] !== "function")) {
    throw new TypeError("An Email login service is required");
  }
  if (!Array.isArray(addresses) || addresses.length < 1 || addresses.length > 8 ||
      addresses.some(address => canonicalEmail(address) !== address) || new Set(addresses).size !== addresses.length) {
    throw new TypeError("One to eight canonical synthetic .invalid addresses are required");
  }
  const allowed = new Set(addresses);
  const { hand, verifier } = createProofHandoff();
  const signIn = createAccountSignIn({ store: signInStore, verifier, environment, now, policy, timeoutMs, enabled });
  const gate = () => {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
  };
  const priorHash = token => (typeof token === "string" && OPAQUE.test(token) ? digest(token) : null);
  // The canonical spelling of an allowed address, or null.
  const fixed = email => {
    const address = canonicalEmail(email);
    return address !== null && allowed.has(address) ? address : null;
  };

  return Object.freeze({
    /** A signed anonymous browser value. Writes nothing. */
    async bootstrap({ reuse = null } = {}) {
      gate();
      // Only a value the core itself verifies as signed and live is reused.
      return login.bootstrap({ reuse: typeof reuse === "string" && OPAQUE.test(reuse) ? reuse : null });
    },
    /** Always "accepted": whether a code was sent is not told. */
    async send({ browser, csrf, priorToken = null, email } = {}) {
      gate();
      const address = fixed(email);
      if (address === null || !echoed(browser, csrf)) return accepted;
      await login.send({ browser, priorTokenHash: priorHash(priorToken), email: address });
      return accepted;
    },
    /**
     * "signed_in" with the new raw token and CSRF value, after the commit; every
     * refusal is the same "failed". A store failure or an unknown commit throws,
     * and then the code is spent: the browser starts again.
     */
    async finish({ browser, csrf, priorToken = null, email, code } = {}) {
      gate();
      const address = fixed(email);
      if (address === null || !echoed(browser, csrf)) return failed;
      const verified = await login.claim({ browser, priorTokenHash: priorHash(priorToken), email: address, code });
      if (verified?.status !== "verified") return failed;
      const { provider, issuer, subject, proofHash, expiresAt, priorTokenHash } = verified;
      const proof = Object.freeze({ provider, issuer, subject, proofHash, expiresAt, priorTokenHash });
      hand(proof);
      const token = random(), sessionCsrf = random();
      const result = await signIn.signIn({ proof, tokenHash: digest(token), csrfHash: digest(sessionCsrf) });
      if (result.status !== "signed_in") return failed;
      return Object.freeze({ status: "signed_in", token, csrf: sessionCsrf });
    },
  });
}
