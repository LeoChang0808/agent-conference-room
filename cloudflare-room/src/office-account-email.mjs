// Email OTP login, with the rules of account-email-otp.mjs on PostgreSQL:
// synthetic .invalid addresses, keyed code digests, browser and prior-session
// binding, bounded sends and attempts, one-time claim. Delivery is injected.
// Default off, no route. It writes no account or session.

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { WINDOW_MS, canonicalEmail, otp } from "./account-email-otp.mjs";
import { LOGIN_MS, isLiveBootstrap, issueBootstrap, readBootstrap } from "./account-login-admission.mjs";
import { sharedAdmissionOption, sharedRefusal, sharedWrite } from "./office-account-login-admission.mjs";
import { AccountReadError, monotonicClock, unavailable } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";

export const CHALLENGE_MS = 120_000;
export const ATTEMPTS = 3;
/** Per address, per source and in all, in one window. */
export const CAPS = Object.freeze({ send: Object.freeze([3, 12, 30]), verify: Object.freeze([8, 30, 100]) });
const HASH = /^[0-9a-f]{64}$/;
const CODE = /^[0-9]{8}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

const digest = value => createHash("sha256").update(value).digest("hex");
const prior = value => value === null || (typeof value === "string" && HASH.test(value));
const bounded = value => Number.isSafeInteger(value) && value >= 1 && value <= 10000;
const accepted = Object.freeze({ status: "accepted" });
const failed = Object.freeze({ status: "failed" });
const withinCaps = (action, used) => used.email < CAPS[action][0] && used.source < CAPS[action][1] &&
  used.all < CAPS[action][2];

/**
 * `deliver({ environment, purpose, email, code })` must resolve to true for the
 * code to become usable. `key` keys the code digests and `secret` signs the
 * anonymous browser value. `source` is the server's own label for the caller.
 * `sharedAdmission`, off by default, is { limit } and needs a store made with
 * sharedAdmission: true: a send that would issue a code is then also judged and
 * written by the shared login gate, in the same transaction.
 */
export function createAccountEmailLogin({ store, deliver, key, secret, origin, source = "local-fixture", environment, now,
  timeoutMs = 3000, deliveryTimeoutMs = 3000, enabled = false, sharedAdmission = null } = {}) {
  if (["send", "settle", "claim"].some(name => typeof store?.[name] !== "function") ||
      typeof deliver !== "function" || typeof now !== "function") {
    throw new TypeError("A transactional store, a delivery function and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (typeof origin !== "string" || !/^https:\/\/(?:[a-z0-9-]+\.)+invalid$/.test(origin)) {
    throw new TypeError("Only a synthetic .invalid origin is allowed");
  }
  if (typeof key !== "string" || !KEY.test(key) || typeof secret !== "string" || secret.length < 32 || key === secret) {
    throw new TypeError("A code key and a separate signing secret are required");
  }
  if (typeof source !== "string" || !source || source.length > 100 || !bounded(timeoutMs) || !bounded(deliveryTimeoutMs)) {
    throw new TypeError("The source label and deadlines must be bounded");
  }
  const shared = sharedAdmissionOption(sharedAdmission);
  const clock = monotonicClock(now);
  const seal = (email, id, code) =>
    createHmac("sha256", key).update(JSON.stringify([environment, "login", email, id, code])).digest("hex");
  const gate = () => {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
  };
  /**
   * Deadlines are judged at the time read after every wait. A count made in one
   * window admits nothing in the next: null, and nothing is written.
   */
  async function admit(action, used) {
    const window = Math.floor(clock() / WINDOW_MS);
    const counted = await used(window);
    const at = clock();
    return Math.floor(at / WINDOW_MS) === window ? { at, window, allowed: withinCaps(action, counted) } : null;
  }
  const inStore = (name, request, decide) =>
    withinDeadline(timeoutMs, signal => store[name]({ environment, source, ...request, signal }, decide));

  /**
   * A signed anonymous browser value. Writes nothing. `reuse`, when given, is the
   * value the browser already holds: it is returned unchanged (reused: true, same
   * expiry, never extended) only if this core's own verification finds it signed
   * for this origin and still live; anything else gets a fresh value.
   */
  async function bootstrap({ reuse = null } = {}) {
    gate();
    if (typeof reuse === "string" && isLiveBootstrap(await readBootstrap(secret, origin, reuse), clock())) {
      return Object.freeze({ browser: reuse, reused: true });
    }
    return Object.freeze({ browser: await issueBootstrap(secret, origin, clock()), reused: false });
  }

  /**
   * Always "accepted" when the service works, whether or not a code was sent, so
   * that no caller learns what exists or is limited.
   */
  async function send({ browser, priorTokenHash = null, email } = {}) {
    gate();
    const address = canonicalEmail(email);
    if (address === null || !prior(priorTokenHash)) return accepted;
    const expiry = await readBootstrap(secret, origin, browser);
    const live = () => isLiveBootstrap(expiry, clock());
    if (!live()) return accepted;
    const browserHash = digest(browser), id = randomUUID();
    const nothing = { value: null, write: null };
    const sent = await inStore("send", { email: address, browserHash }, async seen => {
      // With the shared gate configured, a store that did not take it admits nothing.
      if (shared !== null && typeof seen.shared?.countSince !== "function") throw unavailable();
      const across = shared === null ? null : seen.shared;
      // The browser value may have expired while this waited for the gates, or for the count.
      if (!live()) return nothing;
      if (across) {
        // The shared gate is judged first; its refusal writes nothing, not even the send budget.
        const before = clock();
        if (sharedRefusal({ method: "email", generation: across.generation, bootstrapExpiry: expiry, at: before }) ||
            !(await across.countSince(before) < shared.limit)) return nothing;
      }
      // admit reads the clock after its own count, the last wait: that one instant
      // decides this method and the shared gate alike.
      const admitted = await admit("send", seen.used);
      if (!admitted?.allowed || !isLiveBootstrap(expiry, admitted.at)) return nothing;
      const { at, window } = admitted;
      if (across && sharedRefusal({ method: "email", generation: across.generation, bootstrapExpiry: expiry, at })) {
        return nothing;
      }
      const { existing, generation } = seen;
      // A browser may replace only its own pending challenge for this address.
      const previous = existing?.browserHash === browserHash ? existing.id : null;
      // A refused generation still spends the send, as the D1 batch does.
      if (generation !== null && (generation.claimed || generation.expiresAt <= at || generation.challengeId !== previous)) {
        return { value: null, write: "budget", window, eventId: randomUUID(), at };
      }
      let code;
      do code = otp(); while (existing && seal(address, existing.id, code) === existing.otpHash);
      return { value: code, write: "challenge", window, eventId: id, at, id, otpHash: seal(address, id, code),
        priorHash: priorTokenHash, expiresAt: at + CHALLENGE_MS,
        // Never outlives the browser value, so pruning it cannot open a second one.
        generationExpiresAt: Math.min(at + LOGIN_MS, expiry),
        supersededBrowser: existing && existing.browserHash !== browserHash ? existing : null,
        shared: across && sharedWrite({ method: "email", generation: across.generation, bootstrapExpiry: expiry, at,
          admissionId: id }) };
    });
    if (sent === null) return accepted;

    let delivered = false;
    try {
      // The commit is a wait too: an expired browser value gets no code.
      delivered = live() && await withinDeadline(deliveryTimeoutMs, async () =>
        deliver({ environment, purpose: "login", email: address, code: sent })) === true;
    } catch {
      // Undelivered: the challenge is withdrawn below.
    }
    await inStore("settle", { email: address, browserHash, id }, () => ({ delivered, at: clock() }));
    return accepted;
  }

  /**
   * "verified" carries what a sign-in verifier returns. Every refusal is the
   * same "failed" and makes no proof.
   */
  async function claim({ browser, priorTokenHash = null, email, code } = {}) {
    gate();
    const address = canonicalEmail(email);
    if (address === null || typeof code !== "string" || !CODE.test(code) || !prior(priorTokenHash) ||
        await readBootstrap(secret, origin, browser) === null) return failed;
    const browserHash = digest(browser);
    return inStore("claim", { email: address, browserHash }, async seen => {
      // Every well-formed attempt is counted, whether or not it can match.
      const admitted = await admit("verify", seen.used);
      if (!admitted?.allowed) return { value: failed, write: null };
      const { at, window } = admitted;
      const spend = { window, eventId: randomUUID() };
      const { existing: challenge, generation } = seen;
      const bound = challenge !== null && generation !== null && challenge.browserHash === browserHash &&
        challenge.ready && !challenge.consumed && challenge.attempts < ATTEMPTS && challenge.expiresAt > at &&
        generation.challengeId === challenge.id && !generation.claimed && generation.expiresAt > at &&
        generation.priorHash === priorTokenHash;
      if (!bound) return { value: failed, write: "budget", ...spend };
      const matches = timingSafeEqual(Buffer.from(challenge.otpHash), Buffer.from(seal(address, challenge.id, code)));
      return {
        value: matches ? Object.freeze({ status: "verified", provider: "email", issuer: "email", subject: address,
          proofHash: digest("email-login:" + challenge.id), expiresAt: generation.expiresAt, priorTokenHash }) : failed,
        write: matches ? "claim" : "attempt", ...spend,
      };
    });
  }

  return Object.freeze({ bootstrap, send, claim });
}
