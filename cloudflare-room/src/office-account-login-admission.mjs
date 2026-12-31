// Shared login admission for the synthetic Google and Email logins: one limit
// across both methods in any LOGIN_MS window, and one method per browser
// generation. Default off, "test" only, digests only, no route. The two login
// cores can take the same gate inside their own transaction when they are given
// a `sharedAdmission` option (default off); see ACCOUNT-LOGIN-ADMISSION.md.

import { randomUUID } from "node:crypto";
import { LOGIN_MS, isLiveBootstrap } from "./account-login-admission.mjs";
import { AccountReadError, monotonicClock, unavailable } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";

export const SKEW_MS = 60_000;
export const METHODS = Object.freeze(["google", "email"]);
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9-]{1,64}$/;

const answer = status => Object.freeze({ status });
const bounded = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;

/**
 * Under the shared gate, at instant `at`: "stale" when the browser value has
 * expired, "busy" when a live generation of this browser belongs to the other
 * method, otherwise null.
 */
export function sharedRefusal({ method, generation, bootstrapExpiry, at }) {
  if (!isLiveBootstrap(bootstrapExpiry, at)) return "stale";
  if (generation && generation.expiresAt > at && generation.method !== method) return "busy";
  return null;
}

/** The shared rows to write at instant `at`, read after every wait. */
export function sharedWrite({ method, generation, bootstrapExpiry, at, admissionId }) {
  if (typeof admissionId !== "string" || !ID.test(admissionId)) throw unavailable();
  const live = generation !== null && generation.expiresAt > at;
  // Never extended, never past the browser value.
  const expiresAt = Math.min(live ? generation.expiresAt : at + LOGIN_MS, at + LOGIN_MS, bootstrapExpiry);
  return { at, method, admissionId, slotExpiresAt: at + LOGIN_MS, expiresAt, staleBefore: at - SKEW_MS };
}

/**
 * The `sharedAdmission` option of a login core: null (off, the default) or
 * { limit }, the shared limit across both methods in any LOGIN_MS window.
 */
export function sharedAdmissionOption(option) {
  if (option === null || option === undefined) return null;
  if (typeof option !== "object" || !bounded(option.limit, 999_999)) {
    throw new TypeError("The shared admission limit must be explicit and bounded");
  }
  return Object.freeze({ limit: option.limit });
}

/**
 * `store` is { admit({ environment, browserHash, signal }, decide), purge({ environment, signal }, decide) }.
 * admit takes the shared per-environment gate, reads the browser's generation and
 * calls decide(generation, countSince) once under it; it writes decide's `write`
 * if not null, commits, and returns `value`.
 */
export function createAccountLoginAdmission({ store, limit, environment, now, timeoutMs = 3000, enabled = false,
  newAdmissionId = randomUUID } = {}) {
  if (typeof store?.admit !== "function" || typeof store.purge !== "function" || typeof now !== "function" ||
      typeof newAdmissionId !== "function") {
    throw new TypeError("A transactional store and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (!bounded(limit, 999_999) || !bounded(timeoutMs, 10000)) {
    throw new TypeError("The admission limit and deadline must be explicit and bounded");
  }
  const clock = monotonicClock(now);
  const gate = () => {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
  };
  const inStore = (name, request, decide) =>
    withinDeadline(timeoutMs, signal => store[name]({ environment, ...request, signal }, decide));

  /**
   * `browserHash` is the digest of a signed browser value whose expiry the caller
   * read as `bootstrapExpiry`. "admitted" with the generation's expiry, or
   * "stale", "busy" or "limited" having written nothing.
   */
  async function admit({ method, browserHash, bootstrapExpiry } = {}) {
    gate();
    if (!METHODS.includes(method) || typeof browserHash !== "string" || !HASH.test(browserHash) ||
        !Number.isSafeInteger(bootstrapExpiry) || !isLiveBootstrap(bootstrapExpiry, clock())) {
      return answer("stale");
    }
    const status = await inStore("admit", { browserHash }, async (generation, countSince) => {
      // The gate may have been waited for: the browser value is judged again under it.
      // A live generation belongs to one method until it expires.
      const seen = clock();
      const refused = sharedRefusal({ method, generation, bootstrapExpiry, at: seen });
      if (refused !== null) return { value: refused, write: null };
      if (!(await countSince(seen) < limit)) return { value: "limited", write: null };
      // Counting may also have taken time. One instant, read after every wait, decides
      // and stamps the write. Nothing was admitted meanwhile (the gate is held), so the
      // count at the earlier instant can only be larger than at this one.
      const at = clock();
      if (!isLiveBootstrap(bootstrapExpiry, at)) return { value: "stale", write: null };
      let admissionId;
      try {
        admissionId = newAdmissionId();
      } catch {
        throw unavailable();
      }
      const write = sharedWrite({ method, generation, bootstrapExpiry, at, admissionId });
      return { value: { admissionId, expiresAt: write.expiresAt }, write };
    });
    if (typeof status === "string") return answer(status);
    return Object.freeze({ status: "admitted", admissionId: status.admissionId, expiresAt: status.expiresAt });
  }

  /** Removes slots and generations expired for longer than SKEW_MS. No timer runs it. */
  async function purge() {
    gate();
    await inStore("purge", {}, () => ({ staleBefore: clock() - SKEW_MS }));
  }

  return Object.freeze({ admit, purge });
}
