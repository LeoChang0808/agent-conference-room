// Turns an identity the SERVER has verified into a session, creating a pending
// account if the identity is new. It keeps the rules of the D1 batch in
// account-session-write.mjs. Synthetic test scope, default off, no route.
//
// Nothing the client says about who it is is used: the identity comes only from
// the injected verifier. Only digests are received and stored. No membership,
// seat or grant is ever created here.

import { randomUUID } from "node:crypto";
import { canonicalEmail } from "./account-email-otp.mjs";
import { LOGIN_MS } from "./account-login-admission.mjs";
import { IDLE_MS } from "./account-workspace-read.mjs";
import { AccountReadError, liveSession, monotonicClock, unavailable } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";

export const SESSION_MS = 43_200_000;
const HASH = /^[0-9a-f]{64}$/;
const canonical = value => typeof value === "string" && HASH.test(value);
const ISSUERS = { google: "https://accounts.google.com", email: "email" };
const SUBJECT = /^[\x21-\x7e]{1,255}$/;
const within = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;
// The ranges of pendingPolicy: both counts, and a window of 1 to 9999999 seconds
// that arrives here in milliseconds.
const MAX_COUNT = 9_999_999;
const MAX_WINDOW_MS = MAX_COUNT * 1000;

/** A frozen copy of exactly the fields used, or null. */
function verified(context) {
  if (context === null || typeof context !== "object") return null;
  const { provider, issuer, subject, proofHash, expiresAt, priorTokenHash = null } = context;
  if (!Object.hasOwn(ISSUERS, provider) || issuer !== ISSUERS[provider] ||
      typeof subject !== "string" || !SUBJECT.test(subject) ||
      // Email identities are synthetic addresses in their one canonical spelling.
      (provider === "email" && canonicalEmail(subject) !== subject) ||
      !canonical(proofHash) || !Number.isSafeInteger(expiresAt) ||
      (priorTokenHash !== null && !canonical(priorTokenHash))) return null;
  return Object.freeze({ identity: Object.freeze({ provider, issuer, subject }), proofHash, expiresAt, priorTokenHash });
}

const answer = status => Object.freeze({ status });
const refuse = status => ({ value: answer(status), write: null });

/**
 * `verifier.verify(proof)` resolves to null or { provider, issuer, subject,
 * proofHash, expiresAt, priorTokenHash? }: what this server itself established.
 * `store.signIn(request, decide)` locks, awaits decide(seen, createdSince)
 * and writes what it returned, all in one transaction.
 *
 * `policy` is { stock, window, windowMs } or null; null creates no account.
 */
export function createAccountSignIn({ store, verifier, environment, now, policy = null, timeoutMs = 3000,
  enabled = false, newAccountId = randomUUID } = {}) {
  if (typeof store?.signIn !== "function" || typeof verifier?.verify !== "function" || typeof now !== "function" ||
      typeof newAccountId !== "function") {
    throw new TypeError("A transactional store, a verifier and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("The deadline must be 1 to 10000 ms");
  }
  if (policy !== null && !(within(policy.stock, MAX_COUNT) && within(policy.window, MAX_COUNT) &&
      within(policy.windowMs, MAX_WINDOW_MS))) {
    throw new TypeError("The admission policy must be explicit positive limits or null");
  }
  const limits = policy && Object.freeze({ stock: policy.stock, window: policy.window, windowMs: policy.windowMs });
  const clock = monotonicClock(now);

  /**
   * "signed_in", or nothing was written: "unauthenticated" (no live proof),
   * "replayed" (proof already used), "forbidden" (revoked account or prior
   * session), "limited" (pending admission). An HTTP layer must not tell these
   * apart to the browser.
   */
  async function signIn({ proof, tokenHash, csrfHash } = {}) {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
    if (!canonical(tokenHash) || !canonical(csrfHash) || tokenHash === csrfHash) return answer("unauthenticated");
    return withinDeadline(timeoutMs, async signal => {
      const context = verified(await verifier.verify(proof));
      if (context === null) return answer("unauthenticated");
      const { identity, proofHash, expiresAt, priorTokenHash } = context;
      if (priorTokenHash === tokenHash) return answer("unauthenticated");

      const decide = async (seen, createdSince) => {
        // Locked rows stay stable, but the proof may expire during a quota read.
        let at = clock();
        if (expiresAt <= at || expiresAt > at + LOGIN_MS) return refuse("unauthenticated");
        if (seen.used) {
          // The same request again, as after an unknown commit, writes nothing.
          const same = seen.used.tokenHash === tokenHash && seen.session?.csrfHash === csrfHash && seen.session.accountId === seen.accountId &&
            seen.account !== null && liveSession(seen, at);
          return refuse(same ? "signed_in" : "replayed");
        }
        if (seen.priorRevoked) return refuse("forbidden");
        if (seen.accountId !== null && (seen.account === null || seen.account.revokedAt !== null)) return refuse("forbidden");
        const create = seen.accountId === null;
        if (create) {
          if (limits === null || !(seen.pending < limits.stock)) return refuse("limited");
          // Keep the earlier cutoff: that count is conservative at the final time.
          const created = await createdSince(at - limits.windowMs);
          if (signal.aborted) throw unavailable();
          at = clock();
          if (expiresAt <= at) return refuse("unauthenticated");
          if (!(created < limits.window)) return refuse("limited");
        }
        return {
          value: answer("signed_in"),
          write: { accountId: create ? newAccountId() : seen.accountId, create, at, csrfHash,
            proofExpiresAt: expiresAt, expiresAt: at + SESSION_MS, idleExpiresAt: at + IDLE_MS },
        };
      };
      // Nothing is started once the caller has given up.
      if (signal.aborted) throw unavailable();
      return store.signIn({ environment, identity, proofHash, tokenHash, priorTokenHash,
        signal }, decide);
    });
  }

  return Object.freeze({ signIn });
}
