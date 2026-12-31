// Ends ONE session: the one named by its token digest, owned by that account and
// proven by its CSRF digest. No other session is touched and there is no bulk
// revocation. Synthetic test scope, default off, connected to no route.
//
// The rules are those of the D1 logout in account-worker.mjs. Only digests cross
// this boundary; a token or CSRF value is never received, stored or logged.

import { AccountReadError, liveSession, monotonicClock, scopeId, sound, unavailable } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";

const HASH = /^[0-9a-f]{64}$/;
const canonical = value => typeof value === "string" && HASH.test(value);

/** Both are canonical digests of one length; every position is compared. */
function sameDigest(a, b) {
  let difference = 0;
  for (let index = 0; index < 64; index++) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

const answer = status => Object.freeze({ status });

/**
 * `store.revoke({ environment, tokenHash, signal }, decide)` locks the session
 * and its account, calls decide({ session, account, csrfHash }) while they are
 * locked, sets revoked_at to `revokeAt` if not null, commits, returns `value`.
 */
export function createAccountLogout({ store, environment, now, timeoutMs = 3000, enabled = false } = {}) {
  if (typeof store?.revoke !== "function" || typeof now !== "function") {
    throw new TypeError("A transactional store and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("The deadline must be 1 to 10000 ms");
  }
  const clock = monotonicClock(now);

  /**
   * "logged_out" is the D1 route's 204, "forbidden" its 403 (live session, wrong
   * proof), "unauthenticated" its 401, which is also the answer to a repeat.
   */
  async function logout({ tokenHash, accountId, csrfHash } = {}) {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
    if (!canonical(tokenHash)) return answer("unauthenticated");
    const decide = ({ session, account, csrfHash: stored }) => {
      // After the locks: what is judged cannot change before the commit.
      const at = clock();
      sound({ session, account, membership: null, mappedRoomId: null, room: null });
      if (!liveSession({ session, account }, at) || scopeId(accountId) === null || session.accountId !== accountId) {
        return { value: answer("unauthenticated"), revokeAt: null };
      }
      if (!canonical(stored)) throw unavailable();
      if (!canonical(csrfHash) || !sameDigest(stored, csrfHash)) return { value: answer("forbidden"), revokeAt: null };
      return { value: answer("logged_out"), revokeAt: at };
    };
    return withinDeadline(timeoutMs, signal => store.revoke({ environment, tokenHash, signal }, decide));
  }

  return Object.freeze({ logout });
}
