// S2.5A local fixture. The setup controls stand in for trusted server-side
// inputs and are private to the test harness. Only tests import this module.
import { createHash, randomUUID } from "node:crypto";

const ROLES = new Set(["owner", "member", "viewer"]);
const GOOGLE_ISSUER = "https://accounts.google.com";
const SYN_ID = /^syn-[a-z0-9-]+$/;
const EMAIL = /^([A-Za-z0-9._+-]+)@((?:[A-Za-z0-9-]+\.)+invalid)$/i;
const keyOf = (...parts) => JSON.stringify(parts);
const hash = value => createHash("sha256").update(value).digest("hex");

class AccountFixtureError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const deny = () => { throw new AccountFixtureError("E_FORBIDDEN", 403); };
const unauthenticated = () => { throw new AccountFixtureError("E_UNAUTHENTICATED", 401); };
const unavailable = () => { throw new AccountFixtureError("E_UNAVAILABLE", 503); };

function identityKey(result) {
  if (result?.provider === "google" &&
      [GOOGLE_ISSUER, "accounts.google.com"].includes(result.issuer) &&
      typeof result.sub === "string" && SYN_ID.test(result.sub)) {
    return keyOf("google", GOOGLE_ISSUER, result.sub);
  }
  if (result?.provider === "email" && result.verified === true && typeof result.email === "string") {
    const email = EMAIL.exec(result.email.trim());
    if (email) return keyOf("email", email[1] + "@" + email[2].toLowerCase());
  }
  throw new TypeError("Expected a trusted synthetic identity");
}

export function createOfficeAccountFixture({
  environment, now, idleMs, maxSessionMs, proofMs, enabled = false,
} = {}) {
  if (!["test", "production"].includes(environment) || typeof now !== "function" ||
      !Number.isSafeInteger(idleMs) || idleMs < 1 ||
      !Number.isSafeInteger(maxSessionMs) || maxSessionMs < idleMs ||
      !Number.isSafeInteger(proofMs) || proofMs < 1) {
    throw new TypeError("Explicit environment, clock and session/proof limits required");
  }

  const proofs = new WeakMap();
  const identities = new Map();
  const accounts = new Map();
  const memberships = new Map();
  const rooms = new Map();
  const approvedRooms = new Map();
  const offices = new Set();
  const sessions = new Map();
  const sessionPrefix = "session-syn-" + environment + "-";
  let lastTime = 0;

  function requireEnabled() {
    if (enabled !== true) throw new AccountFixtureError("E_FEATURE_DISABLED", 403);
  }

  function time() {
    let at;
    try {
      at = now();
    } catch {
      unavailable();
    }
    if (!Number.isSafeInteger(at) || at < lastTime || at > Number.MAX_SAFE_INTEGER - Math.max(maxSessionMs, proofMs)) {
      unavailable();
    }
    lastTime = at;
    return at;
  }

  function activeSession(sessionId, at) {
    if (typeof sessionId !== "string" || !sessionId.startsWith(sessionPrefix) ||
        sessionId.length !== sessionPrefix.length + 36) unauthenticated();
    const digest = hash(sessionId);
    const session = sessions.get(digest);
    if (!session || at >= session.expiresAt || at - session.lastUsedAt >= idleMs ||
        accounts.get(session.accountId)?.revoked !== false) unauthenticated();
    return { digest, session };
  }

  function signIn(proof, replaceSessionId) {
    requireEnabled();
    const at = time();
    const result = proofs.get(proof);
    if (!result) unauthenticated();
    proofs.delete(proof);
    if (at >= result.expiresAt) unauthenticated();

    const { identity } = result;
    const existing = identities.get(identity);
    if (existing && accounts.get(existing)?.revoked !== false) unauthenticated();
    const previous = replaceSessionId === undefined ? null : activeSession(replaceSessionId, at);
    if (previous && previous.session.accountId !== existing) unauthenticated();

    const accountId = existing ?? "account-syn-" + randomUUID();
    const sessionId = sessionPrefix + randomUUID();
    const expiresAt = previous?.session.expiresAt ?? at + maxSessionMs;
    if (!existing) {
      identities.set(identity, accountId);
      accounts.set(accountId, { revoked: false });
    }
    sessions.set(hash(sessionId), { accountId, lastUsedAt: at, expiresAt });
    if (previous) sessions.delete(previous.digest);
    return { accountId, sessionId, expiresAt };
  }

  function readWorkspace(sessionId, officeId, roomId) {
    requireEnabled();
    const at = time();
    const { session } = activeSession(sessionId, at);
    if (typeof officeId !== "string" || typeof roomId !== "string" ||
        !ROLES.has(memberships.get(keyOf(officeId, session.accountId))) ||
        approvedRooms.get(officeId) !== roomId) deny();

    const room = rooms.get(keyOf(officeId, roomId));
    if (!room) deny();
    session.lastUsedAt = at;
    return { ...room };
  }

  function signOut(sessionId) {
    requireEnabled();
    sessions.delete(activeSession(sessionId, time()).digest);
  }

  const setup = Object.freeze({
    // Mint one-use opaque capabilities from already trusted synthetic results.
    // The model's signIn accepts only capabilities minted by this fixture.
    trustIdentity(result) {
      if (result?.synthetic !== true || result.environment !== environment) {
        throw new TypeError("Expected an environment-bound synthetic identity");
      }
      const identity = identityKey(result);
      const proof = Object.freeze(Object.create(null));
      proofs.set(proof, { identity, expiresAt: time() + proofMs });
      return proof;
    },
    seedRoom({ officeId, roomId, title, status, revision, synthetic }) {
      if (synthetic !== true || typeof officeId !== "string" || !SYN_ID.test(officeId) ||
          typeof roomId !== "string" || !SYN_ID.test(roomId) ||
          typeof title !== "string" || !title.trim() || !["open", "closed"].includes(status) ||
          !Number.isSafeInteger(revision) || revision < 0) {
        throw new TypeError("Expected a synthetic room projection");
      }
      offices.add(officeId);
      rooms.set(keyOf(officeId, roomId), { synthetic, officeId, roomId, title, status, revision });
    },
    approveWorkspace(officeId, roomId) {
      if (!rooms.has(keyOf(officeId, roomId))) throw new TypeError("Unknown synthetic workspace");
      approvedRooms.set(officeId, roomId);
    },
    setMembership(accountId, officeId, role) {
      if (accounts.get(accountId)?.revoked !== false || !offices.has(officeId) ||
          !(role === null || ROLES.has(role))) throw new TypeError("Invalid synthetic membership");
      const key = keyOf(officeId, accountId);
      if (role === null) memberships.delete(key);
      else memberships.set(key, role);
    },
    revokeAccount(accountId) {
      const account = accounts.get(accountId);
      if (!account) throw new TypeError("Unknown synthetic account");
      account.revoked = true;
    },
  });

  return Object.freeze({ setup, model: Object.freeze({ signIn, signOut, readWorkspace }) });
}
