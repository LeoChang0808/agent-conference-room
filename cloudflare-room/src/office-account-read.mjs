// Platform neutral READ side of human accounts, sessions and memberships.
// Synthetic test scope, default off, imported by no Worker, API or runtime.
//
// The authorization rules are those of account-workspace-read.mjs (D1), applied
// here once for every storage. A source only returns one consistent snapshot of
// the exactly keyed rows. Nothing is written: no login, no logout, no idle
// refresh. Account access says nothing about agent seat grants.

const HASH = /^[0-9a-f]{64}$/;
const MAX_ID = 200;

export class AccountReadError extends Error {
  constructor(code, status) {
    super(code);
    this.name = "AccountReadError";
    this.code = code;
    this.status = status;
  }
}

// No cause and no detail cross the boundary.
export const unavailable = () => new AccountReadError("E_ACCOUNT_UNAVAILABLE", 503);

const time = value => Number.isSafeInteger(value) && value >= 0;
const mark = value => value === null || time(value);
const text = value => typeof value === "string" && value.length > 0;
/** A scope id that no storage could rewrite into another one, else null. */
export const scopeId = value => typeof value === "string" && value.length > 0 && value.length <= MAX_ID &&
  !value.includes("\0") && value.isWellFormed() ? value : null;

/** Throws unless every row of the snapshot has the expected shape. */
export function sound(snapshot) {
  const { session, account, membership, mappedRoomId, room } = snapshot;
  const row = (value, check) => value === null || (typeof value === "object" && check(value));
  const ok = row(session, s => scopeId(s.accountId) !== null && time(s.expiresAt) && time(s.idleExpiresAt) && mark(s.revokedAt)) &&
    row(account, a => mark(a.revokedAt)) &&
    row(membership, m => ["owner", "member", "viewer"].includes(m.role) && mark(m.revokedAt)) &&
    (mappedRoomId === null || scopeId(mappedRoomId) !== null) &&
    row(room, r => text(r.title) && ["open", "closed"].includes(r.status) && time(r.revision) &&
      (r.synthetic === 0 || r.synthetic === 1));
  if (!ok) throw unavailable();
  return snapshot;
}

/** The highest time seen. A clock that steps back cannot revive a session. */
export function monotonicClock(now) {
  let latest = 0;
  return () => {
    const at = now();
    if (!time(at)) throw unavailable();
    latest = Math.max(latest, at);
    return latest;
  };
}

export const liveSession = ({ session, account }, at) => session !== null && account !== null &&
  session.revokedAt === null && account.revokedAt === null && session.expiresAt > at && session.idleExpiresAt > at;

/** The answer for one account and scope; officeId and roomId are scopeId results. */
export function decideWorkspace(snapshot, { active, accountId, officeId, roomId }) {
  if (!active || scopeId(accountId) === null || snapshot.session.accountId !== accountId) {
    return Object.freeze({ status: "unauthenticated" });
  }
  const { membership, mappedRoomId, room } = snapshot;
  if (officeId === null || roomId === null || membership === null || membership.revokedAt !== null ||
      mappedRoomId !== roomId || room === null || room.synthetic !== 1) {
    return Object.freeze({ status: "forbidden" });
  }
  const { title, status, revision } = room;
  return Object.freeze({
    status: "ok",
    workspace: Object.freeze({ synthetic: true, officeId, roomId, title, status, revision }),
  });
}

/**
 * `source.read({ environment, tokenHash, officeId, roomId, signal })` returns
 * { session, account, membership, mappedRoomId, room }, each null when absent,
 * from one snapshot of the authoritative store. officeId and roomId may be null.
 * The server picks the environment and clock; a request supplies neither.
 */
function createSnapshotLoader({ source, environment, now, timeoutMs = 3000, enabled = false } = {}) {
  if (typeof source?.read !== "function" || typeof now !== "function") {
    throw new TypeError("A snapshot source and a clock are required");
  }
  if (environment !== "test") throw new TypeError("Only the synthetic test environment is allowed");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("The deadline must be 1 to 10000 ms");
  }

  const clock = monotonicClock(now);

  /** The snapshot and whether its session is live at this instant. */
  async function load(tokenHash, officeId, roomId) {
    if (enabled !== true) throw new AccountReadError("E_ACCOUNT_DISABLED", 404);
    if (typeof tokenHash !== "string" || !HASH.test(tokenHash)) return { active: false };
    const controller = new AbortController();
    let timer;
    try {
      clock();
      const snapshot = sound(await Promise.race([
        source.read({ environment, tokenHash, officeId, roomId, signal: controller.signal }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(unavailable());
          }, timeoutMs);
        }),
      ]));
      // Judged now, not when the read began: a deadline may pass while it is pending.
      return { ...snapshot, active: liveSession(snapshot, clock()) };
    } catch {
      throw unavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  return load;
}

export function createAccountReadRepository(options) {
  const load = createSnapshotLoader(options);

  /** The account of a live session, or null. */
  async function readSession({ tokenHash } = {}) {
    const found = await load(tokenHash, null, null);
    return found.active ? Object.freeze({ accountId: found.session.accountId }) : null;
  }

  /**
   * One room of one office for one account. All three are required and are
   * re-checked against the session in the same snapshot.
   * "unauthenticated" is the D1 route's 401, "forbidden" its 403.
   */
  async function readWorkspace({ tokenHash, accountId, officeId, roomId } = {}) {
    const office = scopeId(officeId), room = scopeId(roomId);
    const found = await load(tokenHash, office, room);
    return decideWorkspace(found, { active: found.active, accountId, officeId: office, roomId: room });
  }

  return Object.freeze({ readSession, readWorkspace });
}

/**
 * One server-fixed Office room. This read boundary returns display metadata
 * from the Account projection only. It confers no agent or operator authority.
 */
export function createAccountOfficeOwnerReader({ officeId, roomId, ...options } = {}) {
  if (scopeId(officeId) === null || scopeId(roomId) === null) {
    throw new TypeError("A fixed office and room are required");
  }
  const load = createSnapshotLoader(options);
  const unavailableProjection = Object.freeze({ available: false });

  return Object.freeze({
    async read(input) {
      if (input === null || typeof input !== "object" ||
          Reflect.ownKeys(input).length !== 1 || !Object.hasOwn(input, "tokenHash")) return unavailableProjection;
      const snapshot = await load(input.tokenHash, officeId, roomId);
      if (!snapshot.active || snapshot.membership?.role !== "owner") return unavailableProjection;
      const result = decideWorkspace(snapshot, {
        active: true, accountId: snapshot.session.accountId, officeId, roomId,
      });
      if (result.status !== "ok") return unavailableProjection;
      const { title, status, revision, synthetic } = result.workspace;
      return Object.freeze({ available: true, room: Object.freeze({ title, status, revision, synthetic }) });
    },
  });
}
