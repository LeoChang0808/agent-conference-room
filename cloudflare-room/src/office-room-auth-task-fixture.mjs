// Synthetic S2 trusted-context gate in front of the v2 room task bridge. Default
// off, test only, imported by no Worker. No token, OAuth scope or RPC exists here.
//
// A server context only says who the caller is. Whether that grant is still good
// is decided by the record in the room's own transaction; there is no second registry.
//
// Design only, not built: a rejection here touches no storage, so it leaves no
// audit and meets no rate limit. Both would need a server-owned sink outside the
// room, bounded in size, keyed by something the caller cannot choose, storing a
// reason code but never the context or the request. Its limits are undecided.

import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { createOfficeRoomTaskFixture } from "./office-room-task-fixture.mjs";

const PRINCIPAL = ["environment", "officeId", "roomId", "grantRef", "kind", "seat"];
const forbidden = () => { throw new OfficeAuthError("E_FORBIDDEN", 403); };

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

export function createOfficeRoomAuthTaskFixture({ storage, environment, officeId, roomId, contexts, now, limits, enabled = false } = {}) {
  if (typeof contexts?.resolve !== "function") throw new TypeError("A server context source is required");
  const room = createOfficeRoomTaskFixture({ storage, environment, officeId, roomId, now, limits, enabled });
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
