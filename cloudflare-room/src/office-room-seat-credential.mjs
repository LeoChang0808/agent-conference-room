// Synthetic, persistent per-seat credentials for the room task gate. Test only,
// default off, imported by no Worker, route or runtime mode. Nothing here is a
// real credential: a bearer is a random fake value that the test issuer hands
// to an in-process synthetic client, and the room stores only its SHA-256
// digest, inside the room partition.
//
// Every call is decided in one room transaction, under the room lock: the
// credential record (not revoked, not expired, still the seat's active one,
// holding the scope of the operation), the per-seat rate window, and then the
// task model's own grant check and role rules. A lookup before that
// transaction only names the seat and grant; it decides nothing, so a
// credential or grant revoked after the lookup is still refused.
//
// Caller-controlled input never carries credential material either: a request
// whose strings or keys hold a seat bearer (with or without its prefix), a
// stored credential digest, a grant name or a task-model cursor is refused
// under the room lock before anything is stored, audited or echoed.
//
// Outputs never carry the bearer, its digest or a grantRef. The four scopes
// only choose which operation may be called; the task model alone decides
// what the seat may read or write (Dot hosts; a lead sees only its own task
// and current attempt). There is no grant issue or revoke here, and the
// operator cannot hold a seat credential.

import { createHash, randomBytes } from "node:crypto";
import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { AGENTS } from "./office-task-model.mjs";
import { createRoomTaskService } from "./office-room-task-service.mjs";

export const SEAT_SCOPES = Object.freeze(["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"]);
/** Upper bounds approved for the synthetic Test fixture; callers must still choose each value. */
export const SEAT_LIMIT_BOUNDS = Object.freeze({ credentialTtlMs: 3600000, requestsPerMinute: 60, maxAuditEntries: 500 });
const OPERATION_SCOPE = Object.freeze({
  write: "office.task:write", readTask: "office.task:read", readEvent: "office.task:read",
  readInbox: "office.inbox:read", ackInbox: "office.inbox:ack",
});
const BEARER = /^syn-seat_[A-Za-z0-9_-]{43}$/;
/** Fixture cap on credentials ever issued in one room, so the digest index stays finite. */
export const MAX_ROOM_CREDENTIALS = 64;
// Never legitimate inside a caller's request: credential and grant prefixes, task-model cursors.
const MATERIAL = /syn-seat_|grant-syn-|(?:ack|page)_[0-9a-f]{8}-/i;
const BASE64URL_RUN = /[A-Za-z0-9_-]{43,}/g;
const HEX_RUN = /[0-9a-f]{64,}/gi;
const MAX_DEPTH = 12;
const GRANT_REF = /^grant-syn-[A-Za-z0-9._-]+$/;
const MINUTE = 60000;
const CREDENTIAL_SCHEMA = "ai-office.seat-credential.v1";
const ACTIVE_SCHEMA = "ai-office.seat-credential-active.v1";
const RATE_SCHEMA = "ai-office.seat-rate.v1";
const INDEX_SCHEMA = "ai-office.seat-credential-index.v1";

const fail = (code, status) => { throw new OfficeAuthError(code, status); };
const unauthenticated = () => fail("E_UNAUTHENTICATED", 401);
/** A stored record that is not what was written. Nothing is decided from it. */
const sound = condition => condition || fail("E_CREDENTIAL_CORRUPT", 500);
const integer = (value, min) => Number.isSafeInteger(value) && value >= min;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Reflect.ownKeys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const digestOf = bearer => createHash("sha256").update(bearer, "utf8").digest("hex");
const invalid = () => fail("E_INVALID_REQUEST", 400);

/**
 * A plain JSON copy, taken before any transaction. Accessors, prototypes and
 * exotic values are refused without being read, so nothing caller-defined runs.
 */
function jsonOnly(value, depth = 0) {
  if (depth > MAX_DEPTH) invalid();
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : invalid();
  if (typeof value !== "object") invalid();
  if (Array.isArray(value)) {
    const copy = [];
    for (let i = 0; i < value.length; i++) {
      const property = Object.getOwnPropertyDescriptor(value, i);
      if (!property || !Object.hasOwn(property, "value")) invalid();
      copy.push(jsonOnly(property.value, depth + 1));
    }
    return copy;
  }
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  const copy = {};
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || key === "__proto__" || !property.enumerable || !Object.hasOwn(property, "value")) invalid();
    copy[key] = jsonOnly(property.value, depth + 1);
  }
  return copy;
}

/** Every string and key in a JSON value, except the fields named in `skip` at its top level. */
function* strings(value, skip = [], top = true) {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* strings(item, skip, false);
  else if (object(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (top && skip.includes(key)) continue;
      yield key;
      yield* strings(item, skip, false);
    }
  }
}
/** Every window of `size` characters inside the runs that `pattern` finds. */
function* windows(text, pattern, size) {
  for (const [run] of text.matchAll(pattern)) for (let i = 0; i + size <= run.length; i++) yield run.slice(i, i + size);
}
/**
 * Whether any string holds credential material: a known prefix, or the body of
 * a bearer or a digest that this room has issued (letters of a digest in either case).
 */
function holdsMaterial(value, skip, digests) {
  for (const text of strings(value, skip)) {
    if (MATERIAL.test(text)) return true;
    if (digests.size === 0) continue;
    for (const body of windows(text, BASE64URL_RUN, 43)) if (digests.has(digestOf("syn-seat_" + body))) return true;
    for (const hex of windows(text, HEX_RUN, 64)) if (digests.has(hex.toLowerCase())) return true;
  }
  return false;
}

function checkScope({ environment, officeId, roomId, now, openStore }) {
  if (environment !== "test" || typeof officeId !== "string" || typeof roomId !== "string" ||
    typeof now !== "function" || typeof openStore !== "function") {
    throw new TypeError("A server-chosen synthetic test room, clock and store are required");
  }
}

function records({ officeId, roomId }) {
  const here = { officeId, roomId };
  const owned = (value, schema, fields) => exact(value, ["schema", "synthetic", "officeId", "roomId", ...fields]) &&
    value.schema === schema && value.synthetic === true && value.officeId === officeId && value.roomId === roomId;
  async function credential(tx, digest) {
    const value = await tx.get("seat-credential:" + digest);
    if (value === undefined) return undefined;
    sound(owned(value, CREDENTIAL_SCHEMA, ["seat", "grantRef", "scopes", "epoch", "issuedAt", "expiresAt", "revoked"]) &&
      AGENTS.includes(value.seat) && typeof value.grantRef === "string" && GRANT_REF.test(value.grantRef) &&
      Array.isArray(value.scopes) && value.scopes.length > 0 && new Set(value.scopes).size === value.scopes.length &&
      value.scopes.every(scope => SEAT_SCOPES.includes(scope)) && integer(value.epoch, 1) &&
      Number.isFinite(value.issuedAt) && Number.isFinite(value.expiresAt) && value.issuedAt < value.expiresAt &&
      typeof value.revoked === "boolean");
    return value;
  }
  async function active(tx, seat) {
    const value = await tx.get("seat-credential-active:" + seat);
    if (value === undefined) return undefined;
    sound(owned(value, ACTIVE_SCHEMA, ["seat", "digest", "epoch"]) && value.seat === seat &&
      typeof value.digest === "string" && /^[0-9a-f]{64}$/.test(value.digest) && integer(value.epoch, 1));
    return value;
  }
  async function index(tx) {
    const value = await tx.get("seat-credential-index");
    if (value === undefined) return [];
    sound(owned(value, INDEX_SCHEMA, ["digests"]) && Array.isArray(value.digests) &&
      value.digests.length <= MAX_ROOM_CREDENTIALS && new Set(value.digests).size === value.digests.length &&
      value.digests.every(digest => typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)));
    return value.digests;
  }
  return { here, credential, active, index };
}

/**
 * Test setup only, never reachable from the gate or a tool: issues a fake
 * bearer for a seat whose room grant is valid now, revoking that seat's
 * previous credential in the same transaction. The credential never outlives
 * its grant or `credentialTtlMs`.
 */
export function createSyntheticSeatCredentialIssuer({ openStore, environment, officeId, roomId, now, enabled = false } = {}) {
  checkScope({ environment, officeId, roomId, now, openStore });
  const store = openStore({ environment, officeId, roomId, enabled });
  const room = records({ officeId, roomId });

  async function issue({ seat, grantRef, scopes, ttlMs } = {}) {
    if (!AGENTS.includes(seat) || typeof grantRef !== "string" || !GRANT_REF.test(grantRef) || !Array.isArray(scopes) ||
      scopes.length === 0 || new Set(scopes).size !== scopes.length || !scopes.every(scope => SEAT_SCOPES.includes(scope)) ||
      !integer(ttlMs, 1) || ttlMs > SEAT_LIMIT_BOUNDS.credentialTtlMs) {
      throw new TypeError("A synthetic agent seat, its room grant, approved scopes and a bounded lifetime are required");
    }
    const bearer = "syn-seat_" + randomBytes(32).toString("base64url");
    const digest = digestOf(bearer);
    const expiresAt = await store.transaction(async tx => {
      const at = now();
      const grant = await tx.get("grant:" + grantRef);
      if (!grant || grant.revoked || !(at < grant.expiresAt) || grant.kind !== "agent" || grant.seat !== seat) {
        throw new TypeError("No valid room grant for this seat");
      }
      const issued = await room.index(tx);
      if (issued.length >= MAX_ROOM_CREDENTIALS) throw new TypeError("This synthetic room has issued its fixture maximum of credentials");
      const previous = await room.active(tx, seat);
      if (previous) {
        const old = await room.credential(tx, previous.digest);
        sound(old && old.seat === seat && old.epoch === previous.epoch);
        if (!old.revoked) await tx.put("seat-credential:" + previous.digest, { ...old, revoked: true });
      }
      // The grant's own period bounds every credential issued under it, so rotation never extends it.
      const until = Math.min(at + ttlMs, grant.expiresAt);
      const epoch = (previous?.epoch ?? 0) + 1;
      await tx.put("seat-credential:" + digest, { schema: CREDENTIAL_SCHEMA, synthetic: true, ...room.here, seat, grantRef,
        scopes: [...scopes], epoch, issuedAt: at, expiresAt: until, revoked: false });
      await tx.put("seat-credential-active:" + seat, { schema: ACTIVE_SCHEMA, synthetic: true, ...room.here, seat, digest, epoch });
      await tx.put("seat-credential-index", { schema: INDEX_SCHEMA, synthetic: true, ...room.here, digests: [...issued, digest] });
      return until;
    });
    return Object.freeze({ bearer, seat, expiresAt });
  }

  /** Test setup only: revokes the seat's active credential, if any. */
  async function revoke({ seat } = {}) {
    if (!AGENTS.includes(seat)) throw new TypeError("A synthetic agent seat is required");
    await store.transaction(async tx => {
      const current = await room.active(tx, seat);
      if (!current) return;
      const value = await room.credential(tx, current.digest);
      sound(value && value.seat === seat && value.epoch === current.epoch);
      if (!value.revoked) await tx.put("seat-credential:" + current.digest, { ...value, revoked: true });
    });
  }
  return Object.freeze({ issue, revoke });
}

/** Removes the internal grant name from an event before it leaves the gate. */
function publicEvent(event) {
  const { actor: { kind, seat }, ...rest } = event;
  return { ...rest, actor: { kind, seat } };
}
const projections = {
  write: result => ({ event: publicEvent(result.event), task: result.task }),
  readEvent: publicEvent,
  readTask: task => task,
  readInbox: page => page,
  ackInbox: ack => ack,
};

/**
 * The seat-credential gate over one server-chosen room. Each operation takes
 * the opaque bearer and the request the task model expects.
 * `limits` holds every task-model limit; `maxAuditEntries` and
 * `requestsPerMinute` must stay within SEAT_LIMIT_BOUNDS.
 */
export function createSeatCredentialTaskGate({ openStore, environment, officeId, roomId, now, limits, requestsPerMinute,
  enabled = false } = {}) {
  checkScope({ environment, officeId, roomId, now, openStore });
  if (!object(limits) || !integer(limits.maxAuditEntries, 1) || limits.maxAuditEntries > SEAT_LIMIT_BOUNDS.maxAuditEntries ||
    !integer(requestsPerMinute, 1) || requestsPerMinute > SEAT_LIMIT_BOUNDS.requestsPerMinute) {
    throw new TypeError("Undecided limit: provide bounded audit and rate values explicitly");
  }
  limits = Object.freeze({ ...limits });
  const room = records({ officeId, roomId });
  const lookupStore = openStore({ environment, officeId, roomId, enabled });

  /** Everything the transaction must hold before the task model runs, judged at one clock reading. */
  async function admit(tx, digest, seat, grantRef, scope, request, skip) {
    const value = await room.credential(tx, digest);
    const current = await room.active(tx, seat);
    const at = now();
    if (!value || value.revoked || !(at < value.expiresAt) || value.seat !== seat || value.grantRef !== grantRef ||
      current?.digest !== digest || current.epoch !== value.epoch) unauthenticated();
    if (!value.scopes.includes(scope)) fail("E_FORBIDDEN", 403);
    // Refused before the model sees it, so it is neither stored, audited nor echoed.
    if (holdsMaterial(request, skip, new Set(await room.index(tx)))) fail("E_CREDENTIAL_CONTENT", 400);
    // Fixed one-minute windows, counted for an admitted seat only. Over the limit, nothing commits.
    const window = Math.floor(at / MINUTE) * MINUTE;
    const stored = await tx.get("seat-rate:" + seat);
    if (stored !== undefined) {
      sound(exact(stored, ["schema", "synthetic", "officeId", "roomId", "seat", "window", "count"]) &&
        stored.schema === RATE_SCHEMA && stored.seat === seat && integer(stored.count, 1) && Number.isSafeInteger(stored.window));
    }
    const count = stored?.window === window ? stored.count : 0;
    if (count >= requestsPerMinute) fail("E_RATE_LIMITED", 429);
    await tx.put("seat-rate:" + seat, { schema: RATE_SCHEMA, synthetic: true, ...room.here, seat, window, count: count + 1 });
  }

  // These fields are cursors the task model checks itself; every other string is scanned.
  const CURSOR_FIELDS = { readInbox: ["cursor"], ackInbox: ["ackCursor"] };
  const operation = name => async (bearer, input) => {
    if (enabled !== true) fail("E_FEATURE_DISABLED", 403);
    if (typeof bearer !== "string" || !BEARER.test(bearer)) unauthenticated();
    const digest = digestOf(bearer), scope = OPERATION_SCOPE[name], skip = CURSOR_FIELDS[name] ?? [];
    // Names the seat and grant only. The decision is taken again below, under the room lock.
    const found = await lookupStore.transaction(tx => room.credential(tx, digest));
    if (!found) unauthenticated();
    const { seat, grantRef } = found;
    const request = jsonOnly(input);
    const guarded = scopeOptions => {
      const port = openStore(scopeOptions);
      return { transaction: work => port.transaction(async tx => {
        await admit(tx, digest, seat, grantRef, scope, request, skip);
        return work(tx);
      }) };
    };
    const model = createRoomTaskService({ openStore: guarded, environment, officeId, roomId, now, limits, enabled });
    const result = await model[name]({ environment, officeId, roomId, grantRef, kind: "agent", seat }, request);
    return projections[name](result);
  };
  return Object.freeze(Object.fromEntries(Object.keys(OPERATION_SCOPE).map(name => [name, operation(name)])));
}
