// Local S2.5A fixture. Delivery is an injected test-only sink, never a mail client.
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

const LOGIN = "login";
const ACCEPTED = Object.freeze({ status: 202, message: "If eligible, a code will be sent." });
const DENIED = Object.freeze({ status: 401, message: "Email verification failed." });
const SCOPES = ["email", "source", "environment"];
const EMAIL = /^([A-Za-z0-9._+-]+)@((?:[A-Za-z0-9-]+\.)+invalid)$/i;
const positive = value => Number.isSafeInteger(value) && value > 0;

function canonicalEmail(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = trimmed.length <= 254 && EMAIL.exec(trimmed);
  return match ? match[1] + "@" + match[2].toLowerCase() : null;
}

function isSyntheticOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.origin === origin && url.protocol === "https:" && url.hostname.endsWith(".invalid");
  } catch {
    return false;
  }
}

export function createOfficeAccountEmailFixture({
  environment, origin, now, ttlMs, windowMs, challengeAttempts, sendLimits, attemptLimits,
  deliver, account, enabled = false,
} = {}) {
  if (!["test", "production"].includes(environment) || !isSyntheticOrigin(origin) ||
      typeof now !== "function" || ![ttlMs, windowMs, challengeAttempts].every(positive) ||
      SCOPES.some(scope => !positive(sendLimits?.[scope]) || !positive(attemptLimits?.[scope])) ||
      typeof deliver !== "function" || typeof account?.setup?.trustIdentity !== "function" ||
      typeof account?.model?.signIn !== "function" || typeof account?.model?.signOut !== "function") {
    throw new TypeError("Explicit synthetic Email fixture settings required");
  }

  const key = randomBytes(32);
  const browsers = new WeakMap();
  const challenges = new Map();
  const sends = new Map();
  const attempts = new Map();
  const sendCaps = { ...sendLimits };
  const attemptCaps = { ...attemptLimits };
  let lastTime = 0;
  let bucket = -1;

  function time() {
    const at = now();
    if (!Number.isSafeInteger(at) || at < lastTime || at > Number.MAX_SAFE_INTEGER - ttlMs) {
      throw new Error("Synthetic Email clock unavailable");
    }
    lastTime = at;
    const nextBucket = Math.floor(at / windowMs);
    if (nextBucket !== bucket) {
      sends.clear();
      attempts.clear();
      bucket = nextBucket;
    }
    return at;
  }

  function accountBoundary(browser, request) {
    const context = browsers.get(browser);
    return enabled === true && context && request?.origin === origin &&
      request.csrf === context.csrf && request.purpose === LOGIN ? context : null;
  }

  function charge(counts, caps, email, source) {
    const keys = { email, source, environment };
    const entries = SCOPES.map(scope => {
      const id = scope + ":" + keys[scope];
      return { id, count: counts.get(id) ?? 0, cap: caps[scope] };
    });
    if (entries.some(({ count, cap }) => count >= cap)) return false;
    for (const { id, count } of entries) counts.set(id, count + 1);
    return true;
  }

  function digest(challenge, code) {
    return createHmac("sha256", key).update(JSON.stringify([
      environment, LOGIN, challenge.email, challenge.id, code,
    ])).digest();
  }

  async function start(browser, request) {
    try {
      const context = accountBoundary(browser, request);
      const email = canonicalEmail(request?.email);
      if (!context || !email) return ACCEPTED;
      const at = time();
      if (!charge(sends, sendCaps, email, context.source)) return ACCEPTED;

      const previous = challenges.get(email);
      const challenge = {
        id: randomBytes(32).toString("base64url"), email, browser, previousSession: context.session,
        expiresAt: at + ttlMs, ready: false, failures: 0,
      };
      let code;
      do {
        code = String(randomInt(100_000_000)).padStart(8, "0");
      } while (previous && timingSafeEqual(digest(previous, code), previous.digest));
      challenge.digest = digest(challenge, code);
      challenges.set(email, challenge);

      try {
        const delivered = await deliver({ environment, purpose: LOGIN, email, code });
        if (delivered === true && time() < challenge.expiresAt && challenges.get(email) === challenge) {
          challenge.ready = true;
        }
      } finally {
        if (!challenge.ready && challenges.get(email) === challenge) challenges.delete(email);
      }
    } catch {
      // Disabled, malformed, throttled and failed deliveries have one response.
    }
    return ACCEPTED;
  }

  function verify(browser, request) {
    try {
      const context = accountBoundary(browser, request);
      const email = canonicalEmail(request?.email);
      if (!context || !email) return DENIED;
      const at = time();
      if (!charge(attempts, attemptCaps, email, context.source)) return DENIED;

      const challenge = challenges.get(email);
      if (!challenge?.ready || challenge.browser !== browser || at >= challenge.expiresAt ||
          challenge.previousSession !== context.session) return DENIED;
      const code = request.code;
      if (typeof code !== "string" || !/^[0-9]{8}$/.test(code) ||
          !timingSafeEqual(digest(challenge, code), challenge.digest)) {
        if (++challenge.failures >= challengeAttempts) challenges.delete(email);
        return DENIED;
      }

      // No await before or after claiming the challenge. The trusted Account
      // fixture is synchronous, so a second verification cannot mint a session.
      challenges.delete(email);
      const proof = account.setup.trustIdentity({
        synthetic: true, environment, provider: "email", email, verified: true,
      });
      const next = account.model.signIn(proof);
      const previous = context.session;
      if (previous) {
        try {
          account.model.signOut(previous.sessionId);
        } catch (error) {
          if (error?.code !== "E_UNAUTHENTICATED" || error.status !== 401) {
            account.model.signOut(next.sessionId);
            throw error;
          }
        }
      }
      context.session = next;
      return { status: 200, redirectTo: "/workspace" };
    } catch {
      return DENIED;
    }
  }

  const setup = Object.freeze({
    createBrowser(source) {
      if (typeof source !== "string" || !/^syn-[a-z0-9-]+$/.test(source)) {
        throw new TypeError("Expected a trusted synthetic source");
      }
      const browser = Object.freeze(Object.create(null));
      const csrf = randomBytes(32).toString("base64url");
      browsers.set(browser, { csrf, source });
      return { browser, csrf };
    },
    sessionFor(browser) {
      const session = browsers.get(browser)?.session;
      return session && { ...session };
    },
  });

  return Object.freeze({ setup, model: Object.freeze({ start, verify }) });
}
