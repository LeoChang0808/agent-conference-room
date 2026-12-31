// Explicitly FAKE in-browser delivery for the synthetic Email OTP login. No mail
// is sent anywhere: the Email core's injected `deliver` keeps the code in this
// process's memory, keyed by the digests of the browser value and of the prior
// session that asked for it, and the "synthetic Test mailbox" hands it out once.
//
// - A code is held only while a send() made through run() is in progress, so the
//   binding comes from the server's own request, never from the message.
// - take() returns it to the same browser and prior session only, once, before
//   its bounded TTL; then it is gone. Nothing is logged or written to storage.

import { AsyncLocalStorage } from "node:async_hooks";

const HASH = /^[0-9a-f]{64}$/;
const binding = who => who !== null && typeof who === "object" && typeof who.browserHash === "string" &&
  HASH.test(who.browserHash) && (who.priorHash === null || (typeof who.priorHash === "string" && HASH.test(who.priorHash)));
const keyOf = who => who.browserHash + ":" + (who.priorHash ?? "");

/** `ttlMs` bounds how long a code is shown; `maxHeld` bounds the codes in memory. */
export function createSyntheticEmailMailbox({ now, ttlMs = 60_000, maxHeld = 64 } = {}) {
  if (typeof now !== "function" || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 120_000 ||
      !Number.isSafeInteger(maxHeld) || maxHeld < 1 || maxHeld > 1024) {
    throw new TypeError("A clock, a TTL of at most two minutes and a bounded memory are required");
  }
  const current = new AsyncLocalStorage();
  const held = new Map();
  const time = () => {
    const at = now();
    if (!Number.isSafeInteger(at)) throw new Error("Clock unavailable");
    return at;
  };
  const sweep = at => {
    for (const [key, entry] of held) if (entry.expiresAt <= at) held.delete(key);
  };

  return Object.freeze({
    /** The Email core's delivery: true only when the code was kept for the requesting browser. */
    async deliver({ environment, purpose, email, code } = {}) {
      const who = current.getStore();
      if (!binding(who) || environment !== "test" || purpose !== "login" || typeof email !== "string" ||
          !email.endsWith(".invalid") || typeof code !== "string" || !/^[0-9]{8}$/.test(code)) return false;
      const at = time();
      sweep(at);
      const key = keyOf(who);
      if (!held.has(key) && held.size >= maxHeld) return false;
      held.set(key, Object.freeze({ email, code, expiresAt: at + ttlMs }));
      return true;
    },
    /** Runs `work` (a send) with `who` as the only binding a delivery may take. */
    run(who, work) {
      if (!binding(who)) throw new TypeError("A browser binding is required");
      return current.run(Object.freeze({ browserHash: who.browserHash, priorHash: who.priorHash }), work);
    },
    /** The held message for exactly this browser and prior session, once, or null. */
    take(who) {
      if (!binding(who)) return null;
      const at = time();
      sweep(at);
      const key = keyOf(who);
      const entry = held.get(key);
      if (!entry) return null;
      held.delete(key);
      return Object.freeze({ email: entry.email, code: entry.code });
    },
    /** How many codes are held; for tests. */
    size: () => held.size,
  });
}
