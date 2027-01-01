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
// stored credential digest, a grant name, a gate cursor or a task-model cursor
// (outside the one field meant for a gate cursor) is refused
// under the room lock before anything is stored, audited or echoed.
//
// Outputs never carry the bearer, its digest or a grantRef. The four scopes
// only choose which operation may be called; the task model alone decides
// what the seat may read or write (Dot hosts; a lead sees only its own task
// and current attempt). There is no grant issue or revoke here, and the
// operator cannot hold a seat credential.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { AGENTS, MEETING_EXECUTION_LIMIT } from "./office-task-model.mjs";
import { readCurrentMeetingDecisionForDispatch } from "./office-room-meeting-thread.mjs";
import { isLiveMeetingRoomTransaction } from "./office-room-storage-port.mjs";
import { createRoomTaskService } from "./office-room-task-service.mjs";

export const SEAT_SCOPES = Object.freeze(["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"]);
/** Upper bounds approved for the synthetic Test fixture; callers must still choose each value. */
export const SEAT_LIMIT_BOUNDS = Object.freeze({ credentialTtlMs: 3600000, requestsPerMinute: 60, maxAuditEntries: 500,
  cursorTtlMs: 900000 });
const OPERATION_SCOPE = Object.freeze({
  write: "office.task:write", readTask: "office.task:read", readEvent: "office.task:read",
  readInbox: "office.inbox:read", ackInbox: "office.inbox:ack",
});
// The synthetic fixture class, unchanged; the real-seat Test class is in PROFILES below.
const BEARER = /^syn-seat_[A-Za-z0-9_-]{43}$/;
/** Fixture cap on credentials ever issued in one room, so the digest index stays finite. */
export const MAX_ROOM_CREDENTIALS = 64;
// Never legitimate inside a caller's request: credential and grant prefixes, task-model cursors.
const MATERIAL = /syn-seat_|syn-cur_|grant-syn-|(?:ack|page)_[0-9a-f]{8}-/i;
// A gate cursor names its purpose, inbox position and slot generation; the rest is a digest of the bearer
// and those three, so it is useless under any other credential, position or generation.
const CURSOR = /^syn-cur_([ap])([1-9][0-9]{0,15})g([1-9][0-9]{0,15})_([A-Za-z0-9_-]{43})$/;
const BASE64URL_RUN = /[A-Za-z0-9_-]{43,}/g;
const HEX_RUN = /[0-9a-f]{64,}/gi;
const MAX_DEPTH = 12;
const GRANT_REF = /^grant-syn-[A-Za-z0-9._-]+$/;
/**
 * Two credential classes that never accept each other's bearer, cursor or grant. "test-seat" records
 * are stamped synthetic: false; its bearers come only from the seat operator, and every request is
 * fenced by the external checkpoint (office-room-seat-authority.mjs).
 */
const PROFILES = Object.freeze({
  synthetic: Object.freeze({ namespace: "synthetic", bearer: BEARER, bearerPrefix: "syn-seat_", cursorPrefix: "syn-cur_",
    cursor: CURSOR, grant: GRANT_REF, material: MATERIAL, synthetic: true }),
  "test-seat": Object.freeze({ namespace: "test-seat", bearer: /^aot_[A-Za-z0-9_-]{43}$/, bearerPrefix: "aot_",
    cursorPrefix: "aot-cur_", cursor: /^aot-cur_([ap])([1-9][0-9]{0,15})g([1-9][0-9]{0,15})_([A-Za-z0-9_-]{43})$/,
    grant: /^grant-seat-[A-Za-z0-9][A-Za-z0-9._-]*$/,
    // Both classes' prefixes, so neither kind of material can be written into a real-seat room.
    material: /syn-seat_|syn-cur_|grant-syn-|aot_|aot-cur_|grant-seat-|(?:ack|page)_[0-9a-f]{8}-/i, synthetic: false }),
});
export const SEAT_PROFILES = Object.freeze(Object.keys(PROFILES));
const profileOf = name => {
  if (!Object.hasOwn(PROFILES, name)) throw new TypeError("Unknown seat credential profile");
  return PROFILES[name];
};
const GENERATION_SCHEMA = "ai-office.seat-generation.v1";
const MINUTE = 60000;
const CREDENTIAL_SCHEMA = "ai-office.seat-credential.v1";
const ACTIVE_SCHEMA = "ai-office.seat-credential-active.v1";
const RATE_SCHEMA = "ai-office.seat-rate.v1";
const INDEX_SCHEMA = "ai-office.seat-credential-index.v1";
const CURSOR_SCHEMA = "ai-office.seat-cursor.v1";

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
const rejectedCursor = () => fail("E_CURSOR_REJECTED", 403);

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
function holdsMaterial(value, skip, digests, profile = PROFILES.synthetic) {
  for (const text of strings(value, skip)) {
    if (profile.material.test(text)) return true;
    if (digests.size === 0) continue;
    for (const body of windows(text, BASE64URL_RUN, 43)) if (digests.has(digestOf(profile.bearerPrefix + body))) return true;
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

function records({ officeId, roomId, profile = PROFILES.synthetic }) {
  const here = { officeId, roomId };
  const owned = (value, schema, fields) => exact(value, ["schema", "synthetic", "officeId", "roomId", ...fields]) &&
    value.schema === schema && value.synthetic === profile.synthetic && value.officeId === officeId && value.roomId === roomId;
  async function credential(tx, digest) {
    const value = await tx.get("seat-credential:" + digest);
    if (value === undefined) return undefined;
    sound(owned(value, CREDENTIAL_SCHEMA, ["seat", "grantRef", "scopes", "epoch", "issuedAt", "expiresAt", "revoked"]) &&
      AGENTS.includes(value.seat) && typeof value.grantRef === "string" && profile.grant.test(value.grantRef) &&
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
  /**
   * The one slot of a seat, purpose and inbox position. A new generation overwrites it, so slots never
   * exceed positions; the generation only counts up.
   */
  async function slot(tx, seat, purpose, position) {
    const value = await tx.get(`seat-cursor:${seat}:${purpose}:${position}`);
    if (value === undefined) return undefined;
    sound(owned(value, CURSOR_SCHEMA, ["seat", "purpose", "position", "generation", "grantRef", "epoch", "modelCursor",
      "expiresAt"]) && value.seat === seat && value.purpose === purpose && value.position === position &&
      integer(value.generation, 1) && typeof value.grantRef === "string" && integer(value.epoch, 1) &&
      typeof value.modelCursor === "string" && Number.isFinite(value.expiresAt));
    return value;
  }
  /** The real-seat credential generation and the operator change that set it; undefined before init. */
  async function generationRecord(tx) {
    const value = await tx.get("seat-generation");
    if (value === undefined) return undefined;
    sound(owned(value, GENERATION_SCHEMA, ["generation", "intent"]) && integer(value.generation, 1) &&
      exact(value.intent, ["op", "seat", "id"]) && typeof value.intent.op === "string" &&
      (value.intent.seat === null || AGENTS.includes(value.intent.seat)) &&
      typeof value.intent.id === "string" && /^[0-9a-f]{32}$/.test(value.intent.id));
    return value;
  }
  const generation = async tx => (await generationRecord(tx))?.generation;
  const stamp = (schema, fields) => ({ schema, synthetic: profile.synthetic, ...here, ...fields });
  return { here, credential, active, index, slot, generation, generationRecord, stamp };
}

/**
 * For office-room-seat-authority.mjs only: the real-seat Test record helpers and bearer rules, so the
 * operator writes exactly the records this gate reads.
 */
export function testSeatRecords({ officeId, roomId }) {
  const profile = PROFILES["test-seat"];
  return Object.freeze({ ...records({ officeId, roomId, profile }), profile, digestOf, schemas: Object.freeze({
    credential: CREDENTIAL_SCHEMA, active: ACTIVE_SCHEMA, index: INDEX_SCHEMA, generation: GENERATION_SCHEMA }) });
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
  cursorTtlMs, enabled = false, profile: profileName = "synthetic", checkpoint, internalMeetingAuthority = false,
  meetingTasks = false, internalMeetingTaskCreate = false, meetingOnlyCreation = false } = {}) {
  checkScope({ environment, officeId, roomId, now, openStore });
  const profile = profileOf(profileName), fenced = profile.namespace === "test-seat";
  if (fenced !== (typeof checkpoint?.read === "function")) {
    throw new TypeError("A real-seat Test gate needs its external checkpoint; a synthetic gate takes none");
  }
  if (internalMeetingAuthority === true && !fenced) throw new TypeError("Meeting authority requires a real-seat Test gate");
  if (typeof meetingTasks !== "boolean" || typeof internalMeetingTaskCreate !== "boolean" || typeof meetingOnlyCreation !== "boolean" ||
    meetingTasks && !fenced || internalMeetingTaskCreate && !meetingTasks || meetingOnlyCreation && !meetingTasks) {
    throw new TypeError("Meeting task creation needs an explicit real-seat Test gate");
  }
  if (!object(limits) || !integer(limits.maxAuditEntries, 1) || limits.maxAuditEntries > SEAT_LIMIT_BOUNDS.maxAuditEntries ||
    !integer(requestsPerMinute, 1) || requestsPerMinute > SEAT_LIMIT_BOUNDS.requestsPerMinute ||
    !integer(cursorTtlMs, 1) || cursorTtlMs > SEAT_LIMIT_BOUNDS.cursorTtlMs) {
    throw new TypeError("Undecided limit: provide bounded audit and rate values explicitly");
  }
  limits = Object.freeze({ ...limits });
  const room = records({ officeId, roomId, profile });
  const lookupStore = openStore({ environment, officeId, roomId, enabled });
  /**
   * Real-seat Test only, on every request and under the room lock: the committed external checkpoint must
   * name exactly this room's credential generation. Missing, damaged, pending, older or newer: nothing is
   * decided and nothing is written. There is no cache, so a replaced file counts from the next request.
   */
  async function fence(tx) {
    if (!fenced) return;
    const stored = await room.generation(tx);
    const mark = await checkpoint.read();
    if (stored === undefined || mark?.state !== "committed" || mark.generation !== stored) fail("E_QUARANTINED", 503);
  }

  /** Everything the transaction must hold before the task model runs, judged at one clock reading. */
  async function admit(tx, digest, seat, grantRef, scope, request, skip, cursor) {
    await fence(tx);
    const value = await room.credential(tx, digest);
    const current = await room.active(tx, seat);
    const at = now();
    if (!value || value.revoked || !(at < value.expiresAt) || value.seat !== seat || value.grantRef !== grantRef ||
      current?.digest !== digest || current.epoch !== value.epoch) unauthenticated();
    if (!value.scopes.includes(scope)) fail("E_FORBIDDEN", 403);
    // Refused before the model sees it, so it is neither stored, audited nor echoed.
    if (holdsMaterial(request, skip, new Set(await room.index(tx)), profile)) fail("E_CREDENTIAL_CONTENT", 400);
    // Fixed one-minute windows, counted for an admitted seat only. Over the limit, nothing commits.
    const window = Math.floor(at / MINUTE) * MINUTE;
    const stored = await tx.get("seat-rate:" + seat);
    if (stored !== undefined) {
      sound(exact(stored, ["schema", "synthetic", "officeId", "roomId", "seat", "window", "count"]) &&
        stored.schema === RATE_SCHEMA && stored.seat === seat && integer(stored.count, 1) && Number.isSafeInteger(stored.window));
    }
    const count = stored?.window === window ? stored.count : 0;
    if (count >= requestsPerMinute) fail("E_RATE_LIMITED", 429);
    await tx.put("seat-rate:" + seat, room.stamp(RATE_SCHEMA, { seat, window, count: count + 1 }));
    // The cursor this request names must be the one this room bound to this bearer, purpose and position.
    if (cursor && (await bound(tx, cursor, value, at)) !== cursor.modelCursor) rejectedCursor();
    return { value, at };
  }
  const PURPOSE = { a: "ack", p: "page" };
  const macOf = (bearer, purpose, position, generation) => createHash("sha256")
    .update(["ai-office.seat-cursor.v2", bearer, officeId, roomId, purpose, String(position), String(generation)].join("\n"),
      "utf8").digest("base64url");
  const tokenOf = (bearer, purpose, position, generation) =>
    `${profile.cursorPrefix}${purpose[0]}${position}g${generation}_${macOf(bearer, purpose, position, generation)}`;
  /** A named cursor, parsed without storage: purpose, position, generation, and whether this bearer made it. */
  function parseCursor(bearer, token, purpose) {
    const match = typeof token === "string" ? profile.cursor.exec(token) : null;
    if (!match || PURPOSE[match[1]] !== purpose) return { purpose, ok: false };
    const position = Number(match[2]), generation = Number(match[3]);
    const ok = Number.isSafeInteger(position) && Number.isSafeInteger(generation) &&
      timingSafeEqual(Buffer.from(match[4]), Buffer.from(macOf(bearer, purpose, position, generation)));
    return { purpose, position, generation, ok };
  }
  /**
   * Unknown, altered, foreign, rotated, superseded and wrong-purpose cursors are indistinguishable. An
   * expired one says so while it is still the slot's current generation; a fresh read from the last ACK
   * then gives the position a new generation, and the expired token stays refused.
   */
  async function bound(tx, cursor, value, at) {
    if (!cursor.ok) rejectedCursor();
    const found = await room.slot(tx, value.seat, cursor.purpose, cursor.position);
    if (!found || found.generation !== cursor.generation || found.grantRef !== value.grantRef ||
      found.epoch !== value.epoch) rejectedCursor();
    if (!(at < found.expiresAt)) fail("E_CURSOR_EXPIRED", 409);
    return found.modelCursor;
  }
  /**
   * In the same transaction as the read: replaces each task-model cursor with this bearer's gate cursor.
   * A slot that is still live under this credential is handed out again unchanged, so its expiry never
   * moves; otherwise the slot gets the next generation and a fresh lifetime of at most `cursorTtlMs`.
   */
  async function issueCursors(tx, bearer, value, at, wanted) {
    const tokens = [];
    for (const { purpose, modelCursor } of wanted) {
      if (modelCursor === null) { tokens.push(null); continue; }
      const own = await tx.get("cursor:" + modelCursor);
      sound(exact(own, ["recipient", "position", "kind"]) && own.recipient === value.seat && own.kind === purpose &&
        integer(own.position, 1));
      const { position } = own;
      const held = await room.slot(tx, value.seat, purpose, position);
      if (held) sound(held.modelCursor === modelCursor);
      let generation = held?.generation;
      if (!(held && held.epoch === value.epoch && held.grantRef === value.grantRef && at < held.expiresAt)) {
        generation = (held?.generation ?? 0) + 1;
        sound(Number.isSafeInteger(generation));
        await tx.put(`seat-cursor:${value.seat}:${purpose}:${position}`, room.stamp(CURSOR_SCHEMA, {
          seat: value.seat, purpose, position, generation, grantRef: value.grantRef, epoch: value.epoch, modelCursor,
          expiresAt: Math.min(at + cursorTtlMs, value.expiresAt) }));
      }
      tokens.push(tokenOf(bearer, purpose, position, generation));
    }
    return tokens;
  }
  /** Gate cursors in, task-model cursors to the model, gate cursors out. */
  const cursors = {
    readInbox: {
      field: "cursor",
      named: (bearer, input) => input?.cursor === null ? null : parseCursor(bearer, input?.cursor, "page"),
      out: page => [...page.items.map(item => ({ purpose: "ack", modelCursor: item.ackCursor })),
        { purpose: "page", modelCursor: page.nextCursor }],
      put: (page, tokens) => ({ ...page, items: page.items.map((item, i) => ({ ...item, ackCursor: tokens[i] })),
        nextCursor: tokens.at(-1) }),
    },
    ackInbox: {
      field: "ackCursor",
      named: (bearer, input) => parseCursor(bearer, input?.ackCursor, "ack"),
      out: ack => [{ purpose: "ack", modelCursor: ack.progressCursor }],
      put: (ack, [token]) => ({ ...ack, progressCursor: token }),
    },
  };

  const operation = name => async (bearer, input) => {
    if (enabled !== true) fail("E_FEATURE_DISABLED", 403);
    if (typeof bearer !== "string" || !profile.bearer.test(bearer)) unauthenticated();
    const digest = digestOf(bearer), scope = OPERATION_SCOPE[name], rule = cursors[name];
    // The cursor field is checked as a gate cursor; every other string is scanned for credential material.
    const skip = rule ? [rule.field] : [];
    // A plain copy first: nothing below reads the caller's object, so no getter or proxy trap runs.
    let request, malformed = null;
    try { request = jsonOnly(input); } catch (error) { malformed = error; }
    // Names the seat, grant and task-model cursor only. The decision is taken again below, under the room lock.
    const named = rule && !malformed ? rule.named(bearer, request) : null;
    const found = await lookupStore.transaction(async tx => {
      const value = await room.credential(tx, digest);
      const held = value && named?.ok ? await room.slot(tx, value.seat, named.purpose, named.position) : undefined;
      return value && { value, modelCursor: held?.modelCursor ?? null };
    });
    if (!found) unauthenticated();
    if (malformed) throw malformed;
    const { seat, grantRef } = found.value;
    const cursor = named && { ...named, modelCursor: found.modelCursor };
    // The model sees its own cursor in place of the gate's; a refused cursor never reaches it.
    if (rule && cursor && object(request)) request[rule.field] = cursor.modelCursor ?? "";
    const guarded = scopeOptions => {
      const port = openStore(scopeOptions);
      return { transaction: work => port.transaction(async tx => {
        const { value, at } = await admit(tx, digest, seat, grantRef, scope, request, skip, cursor);
        const outcome = await work(tx);
        if (meetingTasks && name === "write" && outcome.result &&
          (await tx.get("task:" + request.taskId))?.schema === "ai-office.task.v2") {
          // A linked seat's write must still hold its current authority at return.
          await fence(tx);
          const last = await liveCredential(tx, digest);
          if (!last || last.value.seat !== seat || !last.value.scopes.includes(scope)) unauthenticated();
          await fence(tx);
        }
        if (!rule) return outcome;
        // The task model's own transaction result: { result } or { rejected }.
        sound(exact(outcome, ["result"]) || exact(outcome, ["rejected"]));
        if (!outcome.result) return outcome;
        return { result: rule.put(outcome.result, await issueCursors(tx, bearer, value, at, rule.out(outcome.result))) };
      }) };
    };
    const model = createRoomTaskService({ openStore: guarded, environment, officeId, roomId, now, limits, enabled,
      namespace: profile.namespace, meetingTasks, meetingOnlyCreation });
    const result = await model[name]({ environment, officeId, roomId, grantRef, kind: "agent", seat }, request);
    return projections[name](result);
  };
  /**
   * For a transport deciding whether to open or keep a session: the seat, scopes and expiry of a
   * credential that is valid now, with a valid grant. expiresAt (ms since the epoch) is the earlier of
   * the credential's and its own grant's expiry: the last moment either could still be accepted. It
   * authorises nothing; every operation decides again. No bearer, digest, grant reference or secret.
   */
  // The same credential/grant judgment for inspect and the opt-in internal meeting proof.
  // No token, digest, grant reference or raw credential leaves this local function.
  async function liveCredential(tx, digest, snapshotAt) {
    const value = await room.credential(tx, digest);
    const current = value && await room.active(tx, value.seat);
    const at = snapshotAt ?? now();
    if (!value || value.revoked || !(at < value.expiresAt) || current?.digest !== digest || current.epoch !== value.epoch) return null;
    const grant = await tx.get("grant:" + value.grantRef);
    if (!grant || grant.revoked || !(at < grant.expiresAt) || grant.kind !== "agent" || grant.seat !== value.seat) return null;
    return { value, grant };
  }
  async function inspectInTx(tx, bearer) {
    if (typeof bearer !== "string" || !profile.bearer.test(bearer)) unauthenticated();
    await fence(tx);
    const found = await liveCredential(tx, digestOf(bearer));
    if (!found) unauthenticated();
    const { value, grant } = found;
    return Object.freeze({ seat: value.seat, scopes: Object.freeze(SEAT_SCOPES.filter(s => value.scopes.includes(s))),
      expiresAt: Math.min(value.expiresAt, grant.expiresAt) });
  }
  async function inspect(bearer) {
    if (enabled !== true) fail("E_FEATURE_DISABLED", 403);
    if (typeof bearer !== "string" || !profile.bearer.test(bearer)) unauthenticated();
    return lookupStore.transaction(tx => inspectInTx(tx, bearer));
  }

  /** Internal-only Test snapshot, enabled explicitly for the joined meeting transaction.
   * Null means absent/expired/revoked, never a guessed epoch.
   */
  async function authorityInTx(tx, bearer) {
    if (typeof bearer !== "string" || !profile.bearer.test(bearer)) unauthenticated();
    await fence(tx);
    const generation = await room.generation(tx);
    const at = now();
    const actor = await liveCredential(tx, digestOf(bearer), at);
    if (!actor) unauthenticated();
    const epochs = {};
    for (const seat of ["dot", "claude", "grok"]) {
      const active = await room.active(tx, seat);
      const found = active && await liveCredential(tx, active.digest, at);
      epochs[seat] = found?.value.seat === seat && found.value.epoch === active.epoch &&
        found.value.scopes.includes("office.task:write") ? active.epoch : null;
    }
    await fence(tx);
    return Object.freeze({ generation, epochs: Object.freeze(epochs) });
  }
  async function meetingAuthority(bearer) {
    if (enabled !== true || internalMeetingAuthority !== true || !fenced) fail("E_FEATURE_DISABLED", 403);
    if (typeof bearer !== "string" || !profile.bearer.test(bearer)) unauthenticated();
    return lookupStore.transaction(tx => authorityInTx(tx, bearer));
  }

  /** Internal server call ONLY, on an existing joined room port transaction.
   * No nested transaction/commit: all checks and the model writes use roomTx.
   * The caller must propagate failure and commit the whole request once.
   * Gate ordinary write/read methods never gain this creation capability.
   */
  async function createMeetingTask(bearer, input, roomTx) {
    if (enabled !== true || !internalMeetingTaskCreate || !meetingTasks || !fenced) fail("E_FEATURE_DISABLED", 403);
    if (!roomTx || typeof roomTx !== "object") throw new TypeError("An already-held joined room transaction is required");
    const scope = { environment, officeId, roomId };
    if (!isLiveMeetingRoomTransaction(roomTx, scope)) fail("E_FORBIDDEN", 403);
    const request = jsonOnly(input);
    if (!exact(request, ["requestId", "ordinal"]) || typeof request.requestId !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(request.requestId) ||
      !Number.isSafeInteger(request.ordinal) || request.ordinal < 1 || request.ordinal > MEETING_EXECUTION_LIMIT) invalid();
    if (typeof bearer !== "string" || !profile.bearer.test(bearer)) unauthenticated();
    const digest = digestOf(bearer);
    const proofTx = { get: roomTx.get, inspect: token => inspectInTx(roomTx, token), authority: token => authorityInTx(roomTx, token) };
    // The entire decided plan must fit the existing execution cap, and every
    // projected workstream is scanned before any task write (never truncate).
    const initial = await readCurrentMeetingDecisionForDispatch({ scope, requestId: request.requestId, bearer, tx: proofTx });
    if (initial.decision.workstreams.length > MEETING_EXECUTION_LIMIT ||
      request.ordinal > initial.decision.workstreams.length) fail("E_MEETING_PLAN_LIMIT", 409);
    if (holdsMaterial(initial.decision.workstreams, [], new Set(await room.index(roomTx)), profile)) fail("E_CREDENTIAL_CONTENT", 400);
    const found = await liveCredential(roomTx, digest);
    if (!found || found.value.seat !== "dot") unauthenticated();
    const { seat, grantRef } = found.value;
    await admit(roomTx, digest, seat, grantRef, "office.task:write", request, [], null);
    const model = createRoomTaskService({
      ...scope, now, limits, enabled: true, namespace: profile.namespace, meetingTasks: true, meetingOnlyCreation,
      // Never call lookupStore/openStore here: this model's entire store is the
      // already-held transaction, including its audit/inbox/outbox writes.
      openStore: () => ({ transaction: work => work(roomTx) }),
      meetingDecisionReader: async (tx, id) => {
        if (tx !== roomTx || id !== request.requestId) fail("E_FORBIDDEN", 403);
        return readCurrentMeetingDecisionForDispatch({ scope, requestId: id, bearer, tx: proofTx, expected: initial });
      },
    });
    const result = await model.createMeetingTask({ ...scope, grantRef, kind: "agent", seat }, request);
    await readCurrentMeetingDecisionForDispatch({ scope, requestId: request.requestId, bearer, tx: proofTx, expected: initial });
    return projections.write(result);
  }

  return Object.freeze({ ...Object.fromEntries(Object.keys(OPERATION_SCOPE).map(name => [name, operation(name)])), inspect,
    ...(internalMeetingAuthority === true ? { meetingAuthority } : {}),
    ...(internalMeetingTaskCreate ? { createMeetingTask } : {}) });
}
