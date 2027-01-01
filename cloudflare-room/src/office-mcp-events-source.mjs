// Package I: where MCP Events completions come from. A committed lead report
// (`task.reported`) lands in Dot's durable inbox in the same transaction as the
// task change. This module walks that inbox from a cursor kept in the events
// backend and emits one MCP event per report through G2's emitter, which fixes
// the eventId on the first emit and returns the same event for every later one.
// So a post-commit kick, a periodic sweep and a restart all converge on exactly
// one event per report, and a crash between the Office commit and the emit only
// delays the event until the next sweep.
//
// Default off, imported by no runtime. Reads the room store; writes only its own
// cursor in the events backend. Nothing here receives, accepts or starts work:
// Dot still pulls its inbox with its own credential.

import { createHash } from "node:crypto";
import { TENANT, ownerKey } from "./office-mcp-events.mjs";
import { EVENT_TYPES, OBSERVED_HANDOFF_TYPES } from "./office-task-model.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const damaged = () => Object.assign(new Error("E_SOURCE_DAMAGED"), { code: "E_SOURCE_DAMAGED" });
const MAX_ATTEMPTS_CHECKED = 32;
const canonicalTime = text => typeof text === "string" && Number.isFinite(Date.parse(text)) && new Date(Date.parse(text)).toISOString() === text;
const sameItem = (a, b) => a.position === b.position && a.seq === b.seq && a.taskId === b.taskId && a.attempt === b.attempt &&
  a.eventId === b.eventId;
const CURSOR_KEYS = ["position", "seq", "taskId", "attempt", "eventId"];

const checkRoom = ({ tenant, environment, officeId, roomId }) => {
  if (typeof tenant !== "string" || !TENANT.test(tenant) || environment !== "test" ||
    !/^office-test-[a-z0-9-]{1,48}$/.test(officeId ?? "") || !/^room-test-[a-z0-9-]{1,48}$/.test(roomId ?? "")) {
    throw new TypeError("A server-selected tenant and real-seat Test room are required");
  }
};

/**
 * The emitter's confirmCommitted: { committedAt } only when the room holds a committed `task.reported` event with
 * this task and event id (its idempotency record, for one of the task's attempts so far), where committedAt is
 * that event's own commit time as stored, in canonical ISO form; otherwise false.
 *
 * With `attempt` (QA fix: a rework attempt may reuse the same event id), only that exact attempt's idempotency record
 * counts, and the answer is { committedAt, firstAttempt }: firstAttempt is true when no lower attempt holds a committed
 * report with the same event id. The emitter keeps the original source identity for that first attempt, which is the
 * one the check without `attempt` always found, so events emitted before this fix keep their identities. An attempt
 * beyond MAX_ATTEMPTS_CHECKED can't be decided and answers false.
 */
export function createCommittedReportCheck({ enabled = false, openStore, tenant, environment, officeId, roomId } = {}) {
  checkRoom({ tenant, environment, officeId, roomId });
  if (typeof openStore !== "function") throw new TypeError("A room store is required");
  const store = openStore({ environment, officeId, roomId, enabled });
  return async ({ taskId, officeEventId, attempt: exact } = {}) => {
    if (enabled !== true || typeof taskId !== "string" || !ID.test(taskId) || typeof officeEventId !== "string" || !ID.test(officeEventId)) return false;
    if (exact !== undefined && (!count(exact, 1) || exact > MAX_ATTEMPTS_CHECKED)) return false;
    return store.transaction(async tx => {
      const task = await tx.get("task:" + taskId);
      if (!object(task) || !count(task.attempt, 1)) return false;
      const reportAt = async attempt => {
        const stored = await tx.get(`idem:${taskId}:${attempt}:${officeEventId}`);
        const event = stored?.result?.event;
        return object(event) && event.type === "task.reported" && event.taskId === taskId && event.eventId === officeEventId &&
          event.attempt === attempt && canonicalTime(event.committedAt) ? event.committedAt : null;
      };
      // For the exact-attempt answer, an idempotency row is absent, a committed report, another committed event of that
      // attempt with the same id (not a report), or damaged; damaged evidence never decides firstAttempt.
      const classify = async attempt => {
        const stored = await tx.get(`idem:${taskId}:${attempt}:${officeEventId}`);
        if (stored === null || stored === undefined) return { state: "absent" };
        const event = stored?.result?.event;
        if (!object(event) || event.taskId !== taskId || event.eventId !== officeEventId || event.attempt !== attempt ||
          typeof event.type !== "string") return { state: "damaged" };
        // Only a recognized committed event counts, a report or another kind: a known type and a canonical commit time.
        if (!canonicalTime(event.committedAt) || !(EVENT_TYPES.includes(event.type) || OBSERVED_HANDOFF_TYPES.includes(event.type))) {
          return { state: "damaged" };
        }
        return event.type === "task.reported" ? { state: "reported", committedAt: event.committedAt } : { state: "other" };
      };
      if (exact !== undefined) {
        if (exact > task.attempt) return false;
        const own = await classify(exact);
        if (own.state === "damaged") return { damaged: true };
        if (own.state !== "reported") return false;
        let firstAttempt = true;
        for (let lower = 1; lower < exact; lower++) {
          const earlier = await classify(lower);
          if (earlier.state === "damaged") return { damaged: true };
          if (earlier.state === "reported") firstAttempt = false;
        }
        return { committedAt: own.committedAt, firstAttempt };
      }
      for (let attempt = 1; attempt <= Math.min(task.attempt, MAX_ATTEMPTS_CHECKED); attempt++) {
        const committedAt = await reportAt(attempt);
        if (committedAt !== null) return { committedAt };
      }
      return false;
    });
  };
}

/**
 * createCompletionSource({ enabled, openStore, backend, emitter, tenant, environment, officeId, roomId, batchSize })
 *   -> { sweep() -> { scanned, emitted, duplicate, more, stopped? } }
 * One sweep reads up to batchSize inbox positions after the cursor in one room transaction, checks each against
 * its committed event, emits the reports, and moves the cursor only over positions whose emit settled. The cursor
 * names a position with the exact item there: its sequence, task, attempt and event id. If that position no
 * longer holds exactly that item (a restore, even one that reused the same sequence), or the cursor has any
 * other shape, nothing is emitted and the sweep fails closed.
 */
export function createCompletionSource({ enabled = false, openStore, backend, emitter, tenant, environment, officeId, roomId,
  batchSize } = {}) {
  checkRoom({ tenant, environment, officeId, roomId });
  if (typeof openStore !== "function" || typeof backend?.transaction !== "function" || typeof emitter?.emit !== "function") {
    throw new TypeError("A room store, an events backend and an emitter are required");
  }
  if (!count(batchSize, 1) || batchSize > 100) throw new TypeError("Undecided limit: batchSize, at most 100");
  const store = openStore({ environment, officeId, roomId, enabled });
  const owner = ownerKey({ tenant, environment, officeId, roomId });
  const cursorKey = "swp:" + createHash("sha256").update("office-mcp-events.sweep.v1\u0000" + owner).digest("base64url").slice(0, 22);
  let chain = Promise.resolve();

  async function pass() {
    if (enabled !== true) return { scanned: 0, emitted: 0, duplicate: 0, more: false, stopped: "off" };
    const cursor = await backend.transaction(tx => tx.get(cursorKey));
    if (cursor !== null && !(object(cursor) && Object.keys(cursor).length === CURSOR_KEYS.length &&
      CURSOR_KEYS.every(key => Object.hasOwn(cursor, key)) && count(cursor.position, 1) && count(cursor.seq, 1) &&
      typeof cursor.taskId === "string" && ID.test(cursor.taskId) && count(cursor.attempt, 1) &&
      typeof cursor.eventId === "string" && ID.test(cursor.eventId))) throw damaged();
    const found = await store.transaction(async tx => {
      const box = await tx.get("inbox:dot");
      const last = box === undefined ? 0 : box.last;
      if (!count(last, 0)) throw damaged();
      const read = async position => {
        const item = await tx.get(`inbox:dot:${position}`);
        if (!object(item) || !count(item.seq, 1) || !object(item.eventRef)) throw damaged();
        const { taskId, attempt, eventId } = item.eventRef;
        const event = await tx.get("event:" + item.seq);
        if (!object(event) || event.seq !== item.seq || event.taskId !== taskId || event.attempt !== attempt || event.eventId !== eventId ||
          typeof event.type !== "string" || !canonicalTime(event.committedAt)) throw damaged();
        return { position, seq: item.seq, taskId, attempt, eventId, type: event.type };
      };
      if (cursor) {
        if (cursor.position > last) throw damaged();
        const anchor = await read(cursor.position);
        if (!sameItem(anchor, cursor)) throw damaged();
      }
      const from = cursor?.position ?? 0;
      const end = Math.min(last, from + batchSize);
      const items = [];
      for (let position = from + 1; position <= end; position++) items.push(await read(position));
      return { items, more: end < last };
    });
    const summary = { scanned: 0, emitted: 0, duplicate: 0, more: found.more };
    let settled = null;
    for (const item of found.items) {
      if (item.type === "task.reported") {
        // The exact committed attempt from the inbox: a rework attempt that reuses an event id is its own completion.
        const outcome = await emitter.emit({ taskId: item.taskId, officeEventId: item.eventId, attempt: item.attempt });
        if (outcome?.emitted === true) summary.emitted++;
        else if (outcome?.duplicate === true) summary.duplicate++;
        else { summary.stopped = outcome?.reason ?? "unknown"; summary.more = true; break; }
      }
      settled = { position: item.position, seq: item.seq, taskId: item.taskId, attempt: item.attempt, eventId: item.eventId };
      summary.scanned++;
    }
    if (settled) await backend.transaction(tx => tx.put(cursorKey, settled));
    return summary;
  }
  /** Sweeps never overlap in one process; a second caller waits for the running one and then runs its own. */
  function sweep() {
    const next = chain.then(pass);
    chain = next.catch(() => {});
    return next;
  }
  return Object.freeze({ sweep });
}
