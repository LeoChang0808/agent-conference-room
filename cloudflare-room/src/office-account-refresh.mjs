// The WRITE half of the approved workspace read: one locked transaction answers
// the request and, if it was approved, moves the session's idle deadline. It is
// the only write here. Synthetic test scope, default off, connected to no route.
//
// Authorization is the read repository's; thresholds are the D1 module's.

import { AccountReadError, decideWorkspace, liveSession, monotonicClock, scopeId, sound, unavailable }
  from "./office-account-read.mjs";
import { IDLE_MS, IDLE_REFRESH_MS } from "./account-workspace-read.mjs";

const HASH = /^[0-9a-f]{64}$/;

/** The new idle deadline, or null. It only moves forward and never passes expiresAt. */
function nextIdle({ expiresAt, idleExpiresAt }, at) {
  const next = Math.min(at + IDLE_MS, expiresAt);
  return idleExpiresAt < next && (next - idleExpiresAt >= IDLE_REFRESH_MS || next === expiresAt) ? next : null;
}

/**
 * Settles with work(signal) or fails after timeoutMs and aborts the signal.
 * Every failure crosses as the same 503 without detail.
 */
export async function withinDeadline(timeoutMs, work) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(unavailable());
        }, timeoutMs);
      }),
    ]);
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `store.transact({ environment, tokenHash, officeId, roomId, signal }, decide)`
 * locks the rows of one snapshot, calls decide(snapshot) once while they are
 * locked, writes its `idleExpiresAt` if not null, commits, and returns `value`.
 */
export function createAccountSessionRefresh({ store, environment, now, timeoutMs = 3000, enabled = false } = {}) {
  if (typeof store?.transact !== "function" || typeof now !== "function") {
    throw new TypeError("A transactional store and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("The deadline must be 1 to 10000 ms");
  }
  const clock = monotonicClock(now);

  async function readWorkspaceAndRefresh({ tokenHash, accountId, officeId, roomId } = {}) {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
    if (typeof tokenHash !== "string" || !HASH.test(tokenHash)) return Object.freeze({ status: "unauthenticated" });
    const office = scopeId(officeId), room = scopeId(roomId);
    const decide = snapshot => {
      // After the locks: what is judged cannot change before the commit.
      const at = clock();
      const active = liveSession(sound(snapshot), at);
      const value = decideWorkspace(snapshot, { active, accountId, officeId: office, roomId: room });
      return { value, idleExpiresAt: value.status === "ok" ? nextIdle(snapshot.session, at) : null };
    };
    return withinDeadline(timeoutMs, signal =>
      store.transact({ environment, tokenHash, officeId: office, roomId: room, signal }, decide));
  }

  return Object.freeze({ readWorkspaceAndRefresh });
}
