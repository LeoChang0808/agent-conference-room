// Real-seat Test authority for one server-chosen room: the local seat operator
// and its external checkpoint. Default off, imported by no Worker, route,
// runtime mode or MCP tool. Nothing here makes a network call, and no grant or
// credential exists until an operator runs it against a real Test room.
//
// Credentials live in the room partition (office-room-seat-credential.mjs,
// profile "test-seat"): only SHA-256 digests, one active per seat, expiry at
// most 24 hours, the four seat scopes. The bearer is returned once, from
// issue(), and stored nowhere.
//
// The checkpoint is a small file outside the database and its backups. It names
// the room and its credential generation. Every operator change runs this order:
//   1. under an exclusive operator lock, the checkpoint must be "committed" and
//      equal the room's generation (otherwise: quarantine, nothing changes);
//   2. the checkpoint is rewritten as "pending" at generation + 1 and fsynced,
//      with its directory, before the database is touched;
//   3. one room transaction applies the change and stores generation + 1,
//      compare-and-set against the generation read in step 1;
//   4. the checkpoint is rewritten as "committed" at generation + 1.
// The gate accepts a request only when the committed checkpoint equals the
// room's generation, read on every request. So a crash or unknown outcome after
// step 2 leaves every seat quarantined. reconcile() settles it only when the room
// holds that exact change (generation and random intent ID); otherwise, as for a
// restored (older) database, a missing, damaged or replaced checkpoint, or a
// database newer than the checkpoint, everything stays refused until resetAll()
// revokes every credential. A pending checkpoint is never rewound.

import { randomBytes, createHash } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { AGENTS } from "./office-task-model.mjs";
import { SEAT_SCOPES, testSeatRecords } from "./office-room-seat-credential.mjs";

/** Longest life of a real-seat Test credential and its grant. */
export const TEST_SEAT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_SCHEMA = "ai-office.seat-checkpoint.v1";
const MAX_CHECKPOINT_BYTES = 4096;
const FIELDS = ["schema", "environment", "officeId", "roomId", "generation", "state", "intent", "digest"];
const INTENTS = ["init", "issue", "revoke", "reset"];

const fail = (code, status) => { throw new OfficeAuthError(code, status); };
const quarantined = () => fail("E_QUARANTINED", 503);
const integer = (value, min) => Number.isSafeInteger(value) && value >= min;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const canonical = value => Array.isArray(value) ? "[" + value.map(canonical).join(",") + "]"
  : object(value) ? "{" + Object.keys(value).sort().map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}"
    : JSON.stringify(value);
const sealOf = body => createHash("sha256").update(canonical(body), "utf8").digest("hex");

function checkRoom({ environment, officeId, roomId }) {
  if (environment !== "test" || typeof officeId !== "string" || !/^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/.test(officeId) ||
    typeof roomId !== "string" || !/^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$/.test(roomId)) {
    throw new TypeError("A server-chosen real-seat Test office and room are required");
  }
}
// Each change carries a fresh random ID in the checkpoint and in the room, so a settlement names one attempt.
const INTENT_ID = /^[0-9a-f]{32}$/;
const validIntent = intent => intent === null || exact(intent, ["op", "seat", "id"]) && INTENTS.includes(intent.op) &&
  (intent.seat === null || AGENTS.includes(intent.seat)) && typeof intent.id === "string" && INTENT_ID.test(intent.id);
const intentOf = (op, seat = null) => ({ op, seat, id: randomBytes(16).toString("hex") });

/**
 * The checkpoint file for one room. read() opens the file on every call and
 * throws E_QUARANTINED for anything but a whole, sealed record of this room.
 */
export function createSeatCheckpoint({ path, environment, officeId, roomId } = {}) {
  checkRoom({ environment, officeId, roomId });
  if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("An absolute checkpoint path is required");
  const binding = { schema: CHECKPOINT_SCHEMA, environment, officeId, roomId };

  async function read() {
    let text;
    try {
      text = await readFile(path, "utf8");
    } catch {
      quarantined();
    }
    if (text.length > MAX_CHECKPOINT_BYTES) quarantined();
    let value;
    try { value = JSON.parse(text); } catch { quarantined(); }
    if (!exact(value, FIELDS) || Object.entries(binding).some(([key, expected]) => value[key] !== expected) ||
      !integer(value.generation, 1) || !["committed", "pending"].includes(value.state) || !validIntent(value.intent) ||
      (value.state === "committed") !== (value.intent === null) || typeof value.digest !== "string") quarantined();
    const { digest, ...body } = value;
    if (digest !== sealOf(body)) quarantined();
    return Object.freeze({ generation: value.generation, state: value.state,
      intent: value.intent && Object.freeze({ ...value.intent }) });
  }
  /** Whether a file exists at the path at all, whatever it holds. */
  async function exists() {
    try {
      await (await open(path, "r")).close();
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }
  /** Written whole to a new file, fsynced, renamed over the old one, and the directory fsynced. */
  async function write({ generation, state, intent }) {
    if (!integer(generation, 1) || !["committed", "pending"].includes(state) || !validIntent(intent) ||
      (state === "committed") !== (intent === null)) throw new TypeError("Invalid checkpoint");
    const body = { ...binding, generation, state, intent };
    const text = JSON.stringify({ ...body, digest: sealOf(body) }) + "\n";
    const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    const directory = await open(dirname(path), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
  return Object.freeze({ read, exists, write });
}

/**
 * The local seat operator. Never reachable from the gate, a tool or HTTP.
 * `lockPath` is a file beside the checkpoint that only one operator process
 * holds at a time; one left behind by a crash keeps every change refused until a
 * person removes it and runs reconcile().
 */
export function createSeatOperator({ openStore, environment, officeId, roomId, now, checkpoint, lockPath,
  lockWaitMs = 10000, enabled = false, cutoffAt } = {}) {
  checkRoom({ environment, officeId, roomId });
  if (typeof openStore !== "function" || typeof now !== "function" || typeof checkpoint?.read !== "function" ||
    typeof checkpoint.write !== "function" || typeof checkpoint.exists !== "function" ||
    typeof lockPath !== "string" || !lockPath.startsWith("/") || !integer(lockWaitMs, 0) || lockWaitMs > 60000) {
    throw new TypeError("A store, clock, checkpoint, absolute lock path and bounded lock wait are required");
  }
  if (cutoffAt !== undefined && !integer(cutoffAt, 1)) throw new TypeError("Invalid Test cutoff");
  const store = openStore({ environment, officeId, roomId, enabled });
  const room = testSeatRecords({ officeId, roomId });
  const { schemas } = room;

  async function serialized(work) {
    if (enabled !== true) fail("E_FEATURE_DISABLED", 403);
    const deadline = Date.now() + lockWaitMs;
    let lock;
    for (;;) {
      try {
        lock = await open(lockPath, "wx", 0o600);
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) fail("E_OPERATOR_BUSY", 409);
        await delay(20);
      }
    }
    try {
      await lock.writeFile(String(process.pid), "utf8");
      await lock.sync();
      return await work();
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }
  const generationNow = () => store.transaction(tx => room.generation(tx));
  // The room records which change set its generation, so reconcile can tell whose change was applied.
  const putGeneration = (tx, generation, intent) => tx.put("seat-generation", room.stamp(schemas.generation, { generation, intent }));
  async function revokeCredential(tx, digest) {
    const value = await room.credential(tx, digest);
    if (!value) fail("E_CREDENTIAL_CORRUPT", 500);
    if (!value.revoked) await tx.put("seat-credential:" + digest, { ...value, revoked: true });
    const grant = await tx.get("grant:" + value.grantRef);
    if (grant && !grant.revoked) await tx.put("grant:" + value.grantRef, { ...grant, revoked: true });
  }
  /**
   * Steps 2 to 4 of the order above. If step 3 throws, for any reason, the
   * checkpoint stays pending and every seat stays quarantined until reconcile().
   */
  async function advance(expected, intent, apply, beforeCommit) {
    const next = expected + 1;
    await checkpoint.write({ generation: next, state: "pending", intent });
    const result = await store.transaction(async tx => {
      if ((await room.generation(tx) ?? 0) !== expected) quarantined();
      const outcome = await apply(tx, next);
      await putGeneration(tx, next, intent);
      beforeCommit?.();
      return outcome;
    });
    await checkpoint.write({ generation: next, state: "committed", intent: null });
    return result;
  }
  /** Step 1: a committed checkpoint equal to the room, or nothing changes. */
  async function steady() {
    const mark = await checkpoint.read();
    if (mark.state !== "committed" || (await generationNow()) !== mark.generation) quarantined();
    return mark.generation;
  }

  function issueTime() {
    const at = now();
    if (cutoffAt !== undefined && (!integer(at, 1) || at >= cutoffAt)) fail("E_TEST_WINDOW", 409);
    return at;
  }

  return Object.freeze({
    /** Operator-only authority read. No credentials or record identifiers leave this room transaction. */
    status: () => serialized(async () => {
      const expected = await steady();
      const snapshot = await store.transaction(async tx => {
        if (await room.generation(tx) !== expected) quarantined();
        const seats = [];
        for (const seat of AGENTS) {
          const active = await room.active(tx, seat);
          if (!active) { seats.push({ seat, grantState: "not_issued", expiresAt: null }); continue; }
          const credential = await room.credential(tx, active.digest);
          if (credential?.seat !== seat || credential.epoch !== active.epoch) quarantined();
          const grant = await tx.get("grant:" + credential.grantRef);
          if (!exact(grant, ["kind", "seat", "expiresAt", "revoked"]) || grant.kind !== "agent" ||
            grant.seat !== seat || !integer(grant.expiresAt, 1) || typeof grant.revoked !== "boolean") quarantined();
          seats.push({ seat, revoked: credential.revoked || grant.revoked, issuedAt: credential.issuedAt,
            expiresAt: Math.min(credential.expiresAt, grant.expiresAt) });
        }
        return seats;
      });
      if (await steady() !== expected) quarantined();
      const checkedAt = now();
      if (!integer(checkedAt, 1)) quarantined();
      return Object.freeze({ checkedAt, seats: Object.freeze(snapshot.map(entry => {
        if (entry.issuedAt > checkedAt) quarantined();
        const grantState = entry.grantState ?? (entry.revoked ? "revoked" : checkedAt >= entry.expiresAt ? "expired" : "valid");
        return Object.freeze({ seat: entry.seat, grantState, expiresAt: entry.expiresAt });
      })) });
    }),
    /** First use of a room: no checkpoint file and no generation yet. */
    init: () => serialized(async () => {
      if (await checkpoint.exists() || (await generationNow()) !== undefined) fail("E_ALREADY_INITIALIZED", 409);
      await advance(0, intentOf("init"), async () => undefined);
      return Object.freeze({ generation: 1 });
    }),
    /**
     * A new credential and grant for one seat, replacing the seat's previous
     * ones. The bearer is in the return value only; show it once and drop it.
     */
    issue: ({ seat, ttlMs } = {}) => serialized(async () => {
      if (!AGENTS.includes(seat) || !integer(ttlMs, 1) || ttlMs > TEST_SEAT_MAX_TTL_MS) {
        throw new TypeError("A Dot, Claude or Grok seat and a lifetime of at most 24 hours are required");
      }
      if (cutoffAt !== undefined) issueTime();
      const expected = await steady();
      if (cutoffAt !== undefined) issueTime();
      const bearer = room.profile.bearerPrefix + randomBytes(32).toString("base64url");
      const digest = room.digestOf(bearer);
      const expiresAt = await advance(expected, intentOf("issue", seat), async (tx, next) => {
        const issued = await room.index(tx);
        if (issued.length >= 64) fail("E_CREDENTIAL_LIMIT", 409);
        const previous = await room.active(tx, seat);
        if (previous) await revokeCredential(tx, previous.digest);
        const grantRef = `grant-seat-${seat}-g${next}`;
        if (await tx.get("grant:" + grantRef)) fail("E_CREDENTIAL_CORRUPT", 500);
        const at = issueTime(), until = Math.min(at + ttlMs, cutoffAt ?? Infinity);
        await tx.put("grant:" + grantRef, { kind: "agent", seat, expiresAt: until, revoked: false });
        const epoch = (previous?.epoch ?? 0) + 1;
        await tx.put("seat-credential:" + digest, room.stamp(schemas.credential, { seat, grantRef, scopes: [...SEAT_SCOPES],
          epoch, issuedAt: at, expiresAt: until, revoked: false }));
        await tx.put("seat-credential-active:" + seat, room.stamp(schemas.active, { seat, digest, epoch }));
        await tx.put("seat-credential-index", room.stamp(schemas.index, { digests: [...issued, digest] }));
        return until;
      }, cutoffAt === undefined ? undefined : issueTime);
      if (cutoffAt !== undefined) issueTime();
      return Object.freeze({ bearer, seat, expiresAt });
    }),
    /** Revokes the seat's active credential and its grant. */
    revoke: ({ seat } = {}) => serialized(async () => {
      if (!AGENTS.includes(seat)) throw new TypeError("A Dot, Claude or Grok seat is required");
      const expected = await steady();
      const revoked = await advance(expected, intentOf("revoke", seat), async tx => {
        const current = await room.active(tx, seat);
        if (!current) return false;
        await revokeCredential(tx, current.digest);
        return true;
      });
      return Object.freeze({ seat, revoked });
    }),
    /**
     * After a crash or an unknown outcome: settles a pending checkpoint only when
     * the room holds that very change (same generation and intent ID). A room one
     * generation behind is never settled: a change that did not commit and a
     * committed change undone by a restore look the same, and rewinding could
     * bring back a revoked credential. That, and anything else, stays
     * quarantined for resetAll(), which revokes every credential.
     */
    reconcile: () => serialized(async () => {
      const mark = await checkpoint.read();
      const record = await store.transaction(tx => room.generationRecord(tx));
      const stored = record?.generation ?? 0;
      if (mark.state === "committed") {
        if (mark.generation !== stored) quarantined();
        return Object.freeze({ generation: stored, applied: null, intent: null });
      }
      if (stored !== mark.generation || record.intent.id !== mark.intent.id) quarantined();
      await checkpoint.write({ generation: stored, state: "committed", intent: null });
      return Object.freeze({ generation: stored, applied: true, intent: mark.intent });
    }),
    /**
     * Break glass for a missing, damaged or mismatched checkpoint, or a restored
     * database: revokes every credential and grant this room ever issued and
     * moves both sides past any generation either has seen.
     */
    resetAll: () => serialized(async () => {
      let seen = 0;
      try { seen = (await checkpoint.read()).generation; } catch (error) { if (error?.code !== "E_QUARANTINED") throw error; }
      const stored = await generationNow() ?? 0;
      if (stored === 0 && seen === 0) fail("E_NOT_INITIALIZED", 409);
      const target = Math.max(stored, seen) + 1;
      let count = 0;
      const intent = intentOf("reset");
      await checkpoint.write({ generation: target, state: "pending", intent });
      await store.transaction(async tx => {
        if ((await room.generation(tx) ?? 0) !== stored) quarantined();
        for (const digest of await room.index(tx)) { await revokeCredential(tx, digest); count++; }
        await putGeneration(tx, target, intent);
      });
      await checkpoint.write({ generation: target, state: "committed", intent: null });
      return Object.freeze({ generation: target, revoked: count });
    }),
  });
}
