// The room task service and its trusted-context gate, shared by every backend:
// the S1 task model over one v2 room store. Synthetic, default off, test only,
// imported by no Worker. No token, OAuth scope or RPC exists here.
//
// The server gives the scope once and opens the store for that same scope, so
// neither can come from request data. A server context only says who the caller
// is. Whether that grant is still good is decided by the record in the room's own
// transaction; there is no second registry. Nothing here touches office:v1.
//
// Writes persist inbox and outbox records. Nothing is pushed or delivered.
//
// Design only, not built: a gate rejection touches no storage, so it leaves no
// audit and meets no rate limit. Both would need a server-owned sink outside the
// room, bounded in size, keyed by something the caller cannot choose, storing a
// reason code but never the context or the request. Its limits are undecided.

import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { createOfficeTaskModel } from "./office-task-model.mjs";

const PRINCIPAL = ["environment", "officeId", "roomId", "grantRef", "kind", "seat"];
const forbidden = () => { throw new OfficeAuthError("E_FORBIDDEN", 403); };

/** `openStore(scope)` returns the room storage port for exactly that scope. */
export function createRoomTaskService({ openStore, environment, officeId, roomId, now, limits, enabled = false, observedHandoffs = false,
  namespace = "synthetic", meetingTasks = false, meetingDecisionReader, meetingOnlyCreation = false } = {}) {
  const store = openStore({ environment, officeId, roomId, enabled, ...(meetingTasks ? { meetingTaskRecords: true } : {}) });
  // observedHandoffs is a server option for the local Test import only; see office-room-observed-handoff.mjs.
  const model = createOfficeTaskModel({
    contract: "room-v2", environment, officeId, roomId, store, now, limits,
    rateGate: null, staleAfterMs: null, enabled, observedHandoffs, namespace, meetingTasks, meetingDecisionReader, meetingOnlyCreation,
  });
  // Synthetic grant setup never reaches a real-seat Test room; its grants come only from the seat operator.
  const setupOnly = () => { if (namespace !== "synthetic") throw new TypeError("Test-seat grants come only from the seat operator"); };
  // Record keys are built from IDs, so their length needs the same cap as the room's.
  if (!(limits.maxIdLength <= 128)) throw new TypeError("maxIdLength must be at most 128 for the room partition");

  return Object.freeze({
    ...model,
    /** Test setup only: stores a synthetic grant and returns the matching principal. */
    async putGrant({ grantRef, kind, seat, expiresAt }) {
      setupOnly();
      await store.transaction(async tx => {
        // Never replaced, so setup cannot bring a revoked grant back.
        if (await tx.get("grant:" + grantRef)) throw new TypeError("This grant already exists in the room");
        await tx.put("grant:" + grantRef, { kind, seat, expiresAt, revoked: false });
      });
      return { environment, officeId, roomId, grantRef, kind, seat };
    },
    /** Test setup only. Commits in this room's transaction order, so writes are either before or after it. */
    async revokeGrant({ grantRef }) {
      setupOnly();
      await store.transaction(async tx => {
        const grant = await tx.get("grant:" + grantRef);
        if (!grant) throw new TypeError("No such grant in this room");
        await tx.put("grant:" + grantRef, { ...grant, revoked: true });
      });
    },
  });
}

/** A frozen copy of an exact, well-formed principal; each field is read once. */
function checked(value) {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== PRINCIPAL.length ||
    !PRINCIPAL.every(key => Object.hasOwn(value, key))) forbidden();
  const copy = Object.fromEntries(PRINCIPAL.map(key => [key, value[key]]));
  const { grantRef, kind, seat } = copy;
  if (!["environment", "officeId", "roomId"].every(key => typeof copy[key] === "string") ||
    !(typeof grantRef === "string" && grantRef.length <= 128 && /^grant-syn-[A-Za-z0-9._-]+$/.test(grantRef)) ||
    !(kind === "operator" ? seat === null : kind === "agent" && ["dot", "grok", "claude"].includes(seat))) forbidden();
  return Object.freeze(copy);
}

/**
 * Stands in for a server that has already authenticated a session. Only the exact
 * object returned by issue() resolves, and only in this source and process.
 */
export function createSyntheticRoomContextSource() {
  const issued = new WeakMap();
  return Object.freeze({
    issue(principal) {
      const context = Object.freeze(Object.create(null));
      issued.set(context, checked(principal));
      return context;
    },
    resolve: context => issued.get(context),
  });
}

export function createRoomTaskGate({ contexts, ...options } = {}) {
  if (typeof contexts?.resolve !== "function") throw new TypeError("A server context source is required");
  const room = createRoomTaskService(options);
  const { environment, officeId, roomId, enabled = false } = options;
  const here = { environment, officeId, roomId };

  // Everything up to the room call is synchronous and reads no storage.
  const gate = operation => async (context, input) => {
    if (enabled !== true) throw new OfficeAuthError("E_FEATURE_DISABLED", 403);
    const principal = checked(contexts.resolve(context));
    if (Object.entries(here).some(([key, value]) => principal[key] !== value)) forbidden();
    return room[operation](principal, input);
  };
  // Grant setup and revocation are deliberately not reachable from here.
  return Object.freeze(Object.fromEntries(
    ["write", "readTask", "readEvent", "readInbox", "ackInbox"].map(name => [name, gate(name)])));
}
