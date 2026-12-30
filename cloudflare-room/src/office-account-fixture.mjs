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

function validLinkSettings(linking) {
  try {
    const url = new URL(linking.origin);
    return url.origin === linking.origin && url.protocol === "https:" && url.hostname.endsWith(".invalid") &&
      Number.isSafeInteger(linking.ttlMs) && linking.ttlMs > 0;
  } catch {
    return false;
  }
}

export function createOfficeAccountFixture({
  environment, now, idleMs, maxSessionMs, proofMs, enabled = false, linking,
} = {}) {
  if (!["test", "production"].includes(environment) || typeof now !== "function" ||
      !Number.isSafeInteger(idleMs) || idleMs < 1 ||
      !Number.isSafeInteger(maxSessionMs) || maxSessionMs < idleMs ||
      !Number.isSafeInteger(proofMs) || proofMs < 1 ||
      (linking !== undefined && !validLinkSettings(linking))) {
    throw new TypeError("Explicit environment, clock and session/proof limits required");
  }

  const linkOrigin = linking?.origin;
  const linkMs = linking?.ttlMs ?? 0;
  const proofs = new WeakMap();
  const linkTransactions = new WeakMap();
  const linkProofs = new WeakMap();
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
    if (!Number.isSafeInteger(at) || at < lastTime || at > Number.MAX_SAFE_INTEGER - Math.max(maxSessionMs, proofMs, linkMs)) {
      unavailable();
    }
    lastTime = at;
    return at;
  }

  function activeSession(sessionId, at) {
    if (typeof sessionId !== "string" || !sessionId.startsWith(sessionPrefix) ||
        sessionId.length !== sessionPrefix.length + 36) unauthenticated();
    const digest = hash(sessionId);
    return { digest, session: currentSession(digest, at) };
  }

  function currentSession(digest, at) {
    const session = sessions.get(digest);
    if (!session || at >= session.expiresAt || at - session.lastUsedAt >= idleMs ||
        accounts.get(session.accountId)?.revoked !== false) unauthenticated();
    return session;
  }

  function freshSession(accountId, at, expiresAt) {
    const sessionId = sessionPrefix + randomUUID();
    const csrf = linkOrigin ? randomUUID() : null;
    return {
      digest: hash(sessionId),
      record: { accountId, lastUsedAt: at, expiresAt, csrf },
      result: { accountId, sessionId, expiresAt },
    };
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
    const next = freshSession(accountId, at, previous?.session.expiresAt ?? at + maxSessionMs);
    if (!existing) {
      identities.set(identity, accountId);
      accounts.set(accountId, { revoked: false });
    }
    sessions.set(next.digest, next.record);
    if (previous) sessions.delete(previous.digest);
    return next.result;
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

  function linkSession(sessionId, request) {
    requireEnabled();
    const { origin, csrf } = request ?? {};
    const at = time();
    const { digest, session } = activeSession(sessionId, at);
    if (!linkOrigin || origin !== linkOrigin || typeof csrf !== "string" || csrf !== session.csrf) deny();
    return { digest, session, at };
  }

  function liveLink(handle, at) {
    const link = linkTransactions.get(handle);
    if (!link || at >= link.expiresAt) deny();
    return link;
  }

  function beginLink(sessionId, request) {
    const { digest, session, at } = linkSession(sessionId, request);
    const handle = Object.freeze(Object.create(null));
    linkTransactions.set(handle, { digest, accountId: session.accountId, expiresAt: at + linkMs });
    return handle;
  }

  function completeLink(sessionId, request, handle, existingProof, newProof) {
    const { digest, session, at } = linkSession(sessionId, request);
    const link = liveLink(handle, at);
    if (link.digest !== digest || link.accountId !== session.accountId) deny();

    const existing = linkProofs.get(existingProof);
    const incoming = linkProofs.get(newProof);
    if (existing?.link !== link || incoming?.link !== link ||
        at >= existing.expiresAt || at >= incoming.expiresAt ||
        existing.provider === incoming.provider ||
        identities.get(existing.identity) !== link.accountId ||
        identities.has(incoming.identity)) deny();

    const next = freshSession(link.accountId, at, session.expiresAt);
    // No yielding or external calls during the in-memory commit.
    linkTransactions.delete(handle);
    linkProofs.delete(existingProof);
    linkProofs.delete(newProof);
    identities.set(incoming.identity, link.accountId);
    sessions.set(next.digest, next.record);
    sessions.delete(digest);
    return next.result;
  }

  const setup = Object.freeze({
    // Mint one-use opaque capabilities from already trusted synthetic results.
    // The model's signIn accepts only capabilities minted by this fixture.
    trustIdentity(result) {
      if (result?.synthetic !== true || result.environment !== environment ||
          (result.purpose !== undefined && result.purpose !== "login")) {
        throw new TypeError("Expected an environment-bound synthetic identity");
      }
      const identity = identityKey(result);
      const proof = Object.freeze(Object.create(null));
      proofs.set(proof, { identity, expiresAt: time() + proofMs });
      return proof;
    },
    // Test harness stands in for the session-bound CSRF cookie and the two
    // fresh reauthentication providers. These controls are outside the model.
    linkCsrf(sessionId) {
      return activeSession(sessionId, time()).session.csrf;
    },
    trustLinkIdentity(handle, result) {
      requireEnabled();
      if (result?.synthetic !== true || result.environment !== environment || result.purpose !== "link") {
        throw new TypeError("Expected an environment-bound synthetic link proof");
      }
      const identity = identityKey(result);
      const at = time();
      const link = liveLink(handle, at);
      if (currentSession(link.digest, at).accountId !== link.accountId) deny();
      const proof = Object.freeze(Object.create(null));
      linkProofs.set(proof, { link, identity, provider: result.provider, expiresAt: at + proofMs });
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

  return Object.freeze({ setup, model: Object.freeze({ signIn, signOut, readWorkspace, beginLink, completeLink }) });
}
