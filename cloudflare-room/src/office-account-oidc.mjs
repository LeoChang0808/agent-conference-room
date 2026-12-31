// Google sign-in state and admission: browser-bound single-use state, PKCE S256,
// nonce and prior-session binding, with the rules of the D1 flow in
// account-worker.mjs and account-login-admission.mjs. Synthetic .invalid origin,
// injected provider, default off, no route. It writes no account or session.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { LOGIN_MS, isLiveBootstrap, issueBootstrap, readBootstrap } from "./account-login-admission.mjs";
import { sharedAdmissionOption, sharedRefusal, sharedWrite } from "./office-account-login-admission.mjs";
import { AccountReadError, monotonicClock, unavailable } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";

export const SKEW_MS = 60_000;
export const CALLBACK_PATH = "/auth/google/callback";
const ISSUER = "https://accounts.google.com";
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[0-9a-f]{64}$/;
const SUBJECT = /^[\x21-\x7e]{1,255}$/;
const ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)+invalid$/;

const digest = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
// The predicate of account-google-oidc.mjs, which cannot be imported here
// without loading its token library. A test compares the two.
export const isAuthorizationCode = code => typeof code === "string" && code.length <= 4096 && code.trim().length > 0;
const answer = status => Object.freeze({ status });
const failed = answer("failed");
const prior = value => value === null || (typeof value === "string" && HASH.test(value));
const bounded = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max;

/** The code and state of a callback to exactly this redirect URI, or null. */
function callbackParams(callback, redirectUri) {
  if (typeof callback !== "string" || callback.length > 4096 || !callback.startsWith(redirectUri + "?")) return null;
  const query = new URLSearchParams(callback.slice(redirectUri.length + 1));
  const state = query.get("state"), code = query.get("code");
  if (callback.includes("#") || query.getAll("state").length !== 1 || query.getAll("code").length !== 1 ||
      query.has("error") || !OPAQUE.test(state) || !isAuthorizationCode(code)) return null;
  return { state, code };
}

/**
 * `provider` is { authorizationUrl({ state, nonce, challenge }),
 * exchangeAndVerify({ code, verifier, nonce }) → { issuer, sub } } and is bound
 * to `clientId` and to `origin + CALLBACK_PATH` by whoever injects it.
 * `secret` signs the anonymous browser value. `admissionLimit` bounds the states
 * opened in any LOGIN_MS window, across all browsers. `sharedAdmission`, off by
 * default, is { limit } and needs a store made with sharedAdmission: true: the
 * shared login gate is then judged and written in the same transaction as the
 * opening, before this method's own rules, which all still apply.
 */
export function createAccountGoogleLogin({ store, provider, secret, origin, clientId, admissionLimit, environment, now,
  timeoutMs = 3000, exchangeTimeoutMs = 5000, enabled = false, sharedAdmission = null } = {}) {
  if (["open", "claim", "settle", "purge"].some(name => typeof store?.[name] !== "function") ||
      typeof provider?.authorizationUrl !== "function" || typeof provider.exchangeAndVerify !== "function" ||
      typeof now !== "function") {
    throw new TypeError("A transactional store, a provider and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (typeof origin !== "string" || !ORIGIN.test(origin)) throw new TypeError("Only a synthetic .invalid origin is allowed");
  if (typeof secret !== "string" || secret.length < 32 || typeof clientId !== "string" || !SUBJECT.test(clientId)) {
    throw new TypeError("A signing secret and a client ID are required");
  }
  if (!bounded(admissionLimit, 999_999) || !bounded(timeoutMs, 10000) || !bounded(exchangeTimeoutMs, 10000)) {
    throw new TypeError("The admission limit and deadlines must be explicit and bounded");
  }
  const shared = sharedAdmissionOption(sharedAdmission);
  const redirectUri = origin + CALLBACK_PATH;
  const clock = monotonicClock(now);
  const gate = () => {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
  };
  const inStore = (name, request, decide) =>
    withinDeadline(timeoutMs, signal => store[name]({ environment, ...request, signal }, decide));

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
   * "opened" with the location, or "stale", "busy" or "limited" having written nothing.
   * The browser value and a released row must still be live after the lock and the count.
   */
  async function start({ browser, priorTokenHash = null } = {}) {
    gate();
    const expiry = await readBootstrap(secret, origin, browser);
    if (!isLiveBootstrap(expiry, clock()) || !prior(priorTokenHash)) {
      return answer("stale");
    }
    const state = random(), nonce = random(), verifier = random();
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    let location;
    try {
      location = provider.authorizationUrl({ state, nonce, challenge });
    } catch {
      throw unavailable();
    }
    const status = await inStore("open", { browserHash: digest(browser) }, async (row, openedSince, gate) => {
      // With the shared gate configured, a store that did not take it admits nothing.
      if (shared !== null && typeof gate?.countSince !== "function") throw unavailable();
      const across = shared === null ? null : gate;
      // The locks may have been waited for: the browser value is judged again under them.
      const seen = clock();
      if (!isLiveBootstrap(expiry, seen)) return { value: "stale", write: null };
      // The shared gate is judged first; a refusal writes nothing anywhere.
      const refused = across && sharedRefusal({ method: "google", generation: across.generation, bootstrapExpiry: expiry,
        at: seen });
      if (refused) return { value: refused, write: null };
      // Only a fresh or released generation that has not expired opens again.
      // The table allows no claimed or consumed row without a state.
      if (row && !(row.stateHash === null && row.expiresAt > seen)) {
        return { value: "busy", write: null };
      }
      if (!(await openedSince(seen) < admissionLimit)) return { value: "limited", write: null };
      if (across && !(await across.countSince(seen) < shared.limit)) return { value: "limited", write: null };
      // Counting may also have taken time. One instant, read after every wait, decides
      // and stamps the write, for this method and the shared gate alike; the counts at
      // an earlier instant can only be larger, since both gates are held.
      const at = clock();
      if (!isLiveBootstrap(expiry, at) || (row && !(row.expiresAt > at))) return { value: "stale", write: null };
      if (across && sharedRefusal({ method: "google", generation: across.generation, bootstrapExpiry: expiry, at })) {
        return { value: "stale", write: null };
      }
      const admissionId = randomUUID();
      return { value: "opened", write: { at, admissionId, expiresAt: at + LOGIN_MS,
        staleBefore: at - SKEW_MS, stateHash: digest(state), priorHash: priorTokenHash, clientId, redirectUri,
        nonce, verifier, shared: across && sharedWrite({ method: "google", generation: across.generation,
          bootstrapExpiry: expiry, at, admissionId }) } };
    });
    return Object.freeze(status === "opened" ? { status, location } : { status });
  }

  /**
   * The callback of the browser that started. "verified" carries what a sign-in
   * verifier returns; every refusal and provider failure is the same "failed".
   */
  async function complete({ browser, priorTokenHash = null, callback } = {}) {
    gate();
    const params = callbackParams(callback, redirectUri);
    // A value this server never signed reaches no storage. The row carries the deadline.
    if (params === null || !prior(priorTokenHash) || await readBootstrap(secret, origin, browser) === null) return failed;
    const browserHash = digest(browser), stateHash = digest(params.state);
    const claimed = await inStore("claim", { browserHash }, row => {
      const at = clock();
      if (row === null) return { value: null, write: null };
      if (row.expiresAt <= at) return { value: null, write: "erase" };
      const matches = !row.claimed && row.stateHash === stateHash && row.priorHash === priorTokenHash &&
        row.clientId === clientId && row.redirectUri === redirectUri;
      // The claim erases the verifier and nonce; they now exist only here.
      return matches ? { value: { nonce: row.nonce, verifier: row.verifier, expiresAt: row.expiresAt }, write: "claim" }
        : { value: null, write: null };
    });
    if (claimed === null) return failed;

    let subject = null;
    try {
      const identity = await withinDeadline(exchangeTimeoutMs, async () =>
        provider.exchangeAndVerify({ code: params.code, verifier: claimed.verifier, nonce: claimed.nonce }));
      if (identity?.issuer === ISSUER && typeof identity.sub === "string" && SUBJECT.test(identity.sub)) subject = identity.sub;
    } catch {
      // A failed exchange releases the state below.
    }
    // Consume on success, otherwise release so a fresh state can be opened.
    const verified = await inStore("settle", { browserHash, stateHash }, row => {
      const ok = subject !== null && row !== null && row.claimed && !row.consumed && row.expiresAt > clock();
      return { value: ok, write: ok ? "consume" : "release" };
    });
    if (!verified) return failed;
    return Object.freeze({ status: "verified", provider: "google", issuer: ISSUER, subject, proofHash: stateHash,
      expiresAt: claimed.expiresAt, priorTokenHash });
  }

  /** Erases the secrets of expired states and removes old rows. No timer runs it. */
  async function purge() {
    gate();
    await inStore("purge", {}, () => {
      const at = clock();
      return { at, staleBefore: at - SKEW_MS };
    });
  }

  return Object.freeze({ bootstrap, start, complete, purge });
}
