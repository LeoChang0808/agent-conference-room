// D draft, default off and imported by no runtime, route, tool or worker: one seat's durable "what is waiting for me"
// signals, derived only from records that are already committed in one room. Design:
// docs/d-durable-inbox-pending-signals.md.
//
// Sources (nothing else is read, nothing is written):
//   - the seat's task inbox (inbox:<seat>, inbox:<seat>:<position>, event:<seq>) written by office-task-model.mjs;
//   - the N7 meeting threads (meeting-thread-index, meeting-thread:<requestId>) of office-room-meeting-thread.mjs.
// The caller MUST read every row from ONE committed, room-keyed snapshot of the server-bound room (never from client or
// provider input) and pass the core's own meeting authority judgement and request state read in that same snapshot.
//
// A signal is neither authority nor a wake. It says only "a committed record suggests this seat has something to do;
// pull it with your own credential". Projecting consumes nothing: the same committed state always gives the same signal
// IDs, so a missed or lost manual notice is repaired by pulling again. A signal goes away only when the seat acts through
// the existing tools (office_inbox_ack; office_meeting_contribute / office_meeting_decide) or the meeting moves on.
//
// Every signal carries source:
//   "fixture"  the room is in the synthetic namespace (office-syn-/room-syn-/grant-syn-): fixture data, never real;
//   "room_committed" the room is in the real-seat Test namespace (office-test-/room-test-/grant-seat-) and the rows agree
//              with each other (and, for a meeting, the core judged its all-seat authority "current" and the owner
//              request is still open in that same snapshot). "room_committed" is record consistency, not event actor
//              authentication, live grant/seat validity, snapshot freshness, a provider/person/agent confirmation,
//              or evidence the seat was woken;
//   "unknown"  anything that could not be confirmed; the seat should read the source itself before acting.
// No text content (agenda, titles, payloads, contributions), grant name, cursor or bearer is ever returned.
import { createHash } from "node:crypto";
import { EVENT_TYPES } from "./office-task-model.mjs";
import { MEETING_PHASES, MEETING_SEATS, readMeetingThread } from "./office-room-meeting-thread.mjs";

export const PENDING_SIGNALS_SCHEMA = "ai-office.seat-pending-signals.v1";
export const SIGNAL_SOURCES = Object.freeze(["room_committed", "fixture", "unknown"]);
export const SIGNAL_KINDS = Object.freeze(["task_inbox", "meeting_contribution", "meeting_decision", "unreadable"]);
export const UNKNOWN_REASONS = Object.freeze(["event_unconfirmed", "authority_not_current", "request_not_open", "malformed"]);
/** Only pull: nothing here notifies or wakes any seat. */
export const SIGNAL_DELIVERY = "manual_pull";
/** Bounds: the gateway's inbox page maximum, and the meeting core's thread cap. */
export const PENDING_LIMITS = Object.freeze({ inboxItems: 50, meetings: 20 });

const SEATS = MEETING_SEATS;
const NAMESPACES = Object.freeze({
  fixture: Object.freeze({ office: /^office-syn-[A-Za-z0-9._-]{1,117}$/, room: /^room-syn-[A-Za-z0-9._-]{1,119}$/,
    grant: /^grant-syn-[A-Za-z0-9._-]{1,118}$/ }),
  "test-seat": Object.freeze({ office: /^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/, room: /^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$/,
    grant: /^grant-seat-[A-Za-z0-9][A-Za-z0-9._-]{0,116}$/ }),
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CURSOR = { ack: /^ack_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, page: /^page_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/ };
const REQUIRES = [null, "acknowledgement", "attention", "verification", "answer"];
const AUTHORITY = ["current", "stale", "unbound", "unconfirmed"];

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const safeId = value => typeof value === "string" && ID.test(value);
const isoTime = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
/** A plain JSON copy, so no getter, proxy or prototype of the caller's object runs later; undefined when not JSON. */
function plain(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
}
function deepFreeze(value) {
  if (value !== null && typeof value === "object") { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}

function namespaceOf(scope) {
  if (!exact(scope, ["environment", "officeId", "roomId"]) || scope.environment !== "test" ||
    typeof scope.officeId !== "string" || typeof scope.roomId !== "string") return null;
  return Object.keys(NAMESPACES).find(name => NAMESPACES[name].office.test(scope.officeId) && NAMESPACES[name].room.test(scope.roomId)) ?? null;
}

/**
 * Create one pure, server-bound projector for one seat of one Test room. Null from project() means disabled.
 * project(snapshot), snapshot = {
 *   inbox:    { box: row | null, items: [row], events: [row] },      // items: every unacknowledged position, oldest first,
 *                                                                     // up to PENDING_LIMITS.inboxItems
 *   meetings: { index: row | null, threads: [{ row, authorityStatus, requestOpen }] }   // one entry per indexed thread
 * }
 * A row is { environment, officeId, roomId, record, value } exactly. authorityStatus is the core's judgement in the same
 * snapshot ("current" | "stale" | "unbound"), "unconfirmed" or null when it could not be asked; requestOpen is the owner
 * request's pending state in the same snapshot, or null when unknown.
 */
export function createSeatPendingSignals({ enabled = false, scope, recipient } = {}) {
  if (typeof enabled !== "boolean" || !SEATS.includes(recipient)) throw new TypeError("An explicit seat and enabled flag are required");
  const namespace = namespaceOf(scope);
  if (!namespace) throw new TypeError("An explicit synthetic or real-seat Test room is required");
  const fixed = Object.freeze({ ...scope });
  const space = NAMESPACES[namespace];
  const confirmedSource = namespace === "fixture" ? "fixture" : "room_committed";

  const signalId = identity => "sig_" + createHash("sha256")
    .update(JSON.stringify([PENDING_SIGNALS_SCHEMA, fixed.environment, fixed.officeId, fixed.roomId, recipient, ...identity]))
    .digest("hex").slice(0, 32);
  /** The row's value when it is exactly this room's record; undefined otherwise. */
  const valueOf = (row, record) => exact(row, ["environment", "officeId", "roomId", "record", "value"]) &&
    row.environment === fixed.environment && row.officeId === fixed.officeId && row.roomId === fixed.roomId &&
    row.record === record ? row.value : undefined;
  const unreadable = (area, requestId) => ({ signalId: signalId(["unreadable", area, requestId ?? null]), kind: "unreadable", area,
    ...(requestId === undefined ? {} : { requestId }), source: "unknown", reason: "malformed" });

  function checkEvent(event, seq, ref) {
    return exact(event, ["schema", "synthetic", "seq", "taskId", "attempt", "eventId", "version", "type", "actor", "committedAt", "payload"]) &&
      event.schema === "ai-office.event.v1" && event.synthetic === true && event.seq === seq && event.taskId === ref.taskId &&
      event.attempt === ref.attempt && event.eventId === ref.eventId && count(event.version, 1) && EVENT_TYPES.includes(event.type) &&
      exact(event.actor, ["kind", "seat", "grantRef"]) && typeof event.actor.grantRef === "string" && space.grant.test(event.actor.grantRef) &&
      isoTime(event.committedAt) && object(event.payload);
  }

  function inboxSignals(inbox, out) {
    if (!exact(inbox, ["box", "items", "events"]) || !Array.isArray(inbox.items) || !Array.isArray(inbox.events)) {
      out.signals.push(unreadable("task_inbox")); out.complete = false; return;
    }
    const box = inbox.box === null ? { last: 0, delivered: 0, highWater: 0 } : valueOf(inbox.box, "inbox:" + recipient);
    if (!exact(box, ["last", "delivered", "highWater"]) || !count(box.highWater, 0) || !count(box.delivered, box.highWater) ||
      !count(box.last, box.delivered)) { out.signals.push(unreadable("task_inbox")); out.complete = false; return; }
    const expected = Math.min(box.last - box.highWater, PENDING_LIMITS.inboxItems);
    if (inbox.items.length !== expected || inbox.events.length > expected) { out.signals.push(unreadable("task_inbox")); out.complete = false; return; }
    const events = new Map();
    for (const row of inbox.events) {
      const seq = typeof row?.record === "string" && /^event:[1-9][0-9]{0,15}$/.test(row.record) ? Number(row.record.slice(6)) : NaN;
      const value = valueOf(row, "event:" + seq);
      if (value === undefined || events.has(seq)) { out.signals.push(unreadable("task_inbox")); out.complete = false; return; }
      events.set(seq, value);
    }
    const found = [];
    for (let i = 0; i < expected; i++) {
      const position = box.highWater + 1 + i;
      const item = valueOf(inbox.items[i], "inbox:" + recipient + ":" + position);
      const cursorKeys = object(item) ? Object.keys(item).filter(key => key === "ack" || key === "page") : [];
      if (!exact(item, ["eventRef", "seq", "requires", ...cursorKeys]) || !cursorKeys.every(key => typeof item[key] === "string" && CURSOR[key].test(item[key])) ||
        !exact(item.eventRef, ["taskId", "attempt", "eventId"]) || !safeId(item.eventRef.taskId) || !count(item.eventRef.attempt, 1) ||
        !safeId(item.eventRef.eventId) || !count(item.seq, 1) || !REQUIRES.includes(item.requires)) {
        out.signals.push(unreadable("task_inbox")); out.complete = false; return;
      }
      const id = signalId(["task_inbox", position, item.seq]);
      const event = events.get(item.seq);
      if (checkEvent(event, item.seq, item.eventRef)) {
        found.push({ signalId: id, kind: "task_inbox", source: confirmedSource, position, seq: item.seq, taskId: item.eventRef.taskId,
          attempt: item.eventRef.attempt, eventId: item.eventRef.eventId, type: event.type, requires: item.requires });
      } else {
        found.push({ signalId: id, kind: "task_inbox", source: "unknown", reason: "event_unconfirmed", position, seq: item.seq, requires: item.requires });
      }
    }
    out.signals.push(...found);
    if (box.last - box.highWater > expected) { out.more = true; out.complete = false; }
  }

  function meetingSignals(meetings, out) {
    if (!exact(meetings, ["index", "threads"]) || !Array.isArray(meetings.threads)) {
      out.signals.push(unreadable("meeting")); out.complete = false; return;
    }
    // The N7 meeting thread exists only in real-seat Test rooms; a fixture room has none to read.
    const index = meetings.index === null ? [] : valueOf(meetings.index, "meeting-thread-index");
    if (!Array.isArray(index) || index.length > PENDING_LIMITS.meetings || !index.every(id => typeof id === "string" && UUID.test(id)) ||
      new Set(index).size !== index.length || meetings.threads.length !== index.length || (namespace === "fixture" && index.length !== 0)) {
      out.signals.push(unreadable("meeting")); out.complete = false; return;
    }
    index.forEach((requestId, i) => {
      const entry = meetings.threads[i];
      let thread;
      try {
        if (!exact(entry, ["row", "authorityStatus", "requestOpen"]) || !(entry.authorityStatus === null || AUTHORITY.includes(entry.authorityStatus)) ||
          !(entry.requestOpen === null || typeof entry.requestOpen === "boolean")) throw new Error("entry");
        const value = valueOf(entry.row, "meeting-thread:" + requestId);
        if (value === undefined) throw new Error("row");
        thread = readMeetingThread(value, fixed, requestId);
      } catch {
        out.signals.push(unreadable("meeting", requestId)); out.complete = false; return;
      }
      let kind = null;
      if (MEETING_PHASES.includes(thread.phase) && !thread.contributions[thread.phase][recipient]) kind = "meeting_contribution";
      else if (thread.phase === "awaiting_decision" && recipient === "dot") kind = "meeting_decision";
      if (!kind) return;
      const reason = entry.authorityStatus !== "current" || thread.schema !== "ai-office.meeting-thread.v2" ? "authority_not_current" :
        entry.requestOpen !== true ? "request_not_open" : null;
      out.signals.push({ signalId: signalId([kind, requestId, thread.phase]), kind, source: reason ? "unknown" : confirmedSource,
        ...(reason ? { reason } : {}), requestId, phase: thread.phase, version: thread.version });
    });
  }

  return Object.freeze({
    scope: fixed, recipient,
    project(snapshot) {
      if (!enabled) return null;
      const input = plain(snapshot);
      const out = { schema: PENDING_SIGNALS_SCHEMA, recipient, delivery: SIGNAL_DELIVERY, complete: true, more: false, signals: [] };
      if (!exact(input, ["inbox", "meetings"])) {
        out.signals.push(unreadable("meeting"), unreadable("task_inbox"));
        out.complete = false;
      } else {
        meetingSignals(input.meetings, out);
        inboxSignals(input.inbox, out);
      }
      // A structurally listed item with stale, missing or conflicting evidence
      // cannot support a complete projection. The caller must re-read the source.
      // This flag is not an authorization or freshness judgement.
      if (out.signals.some(signal => signal.source === "unknown")) out.complete = false;
      out.counts = Object.fromEntries(SIGNAL_SOURCES.map(source => [source, out.signals.filter(s => s.source === source).length]));
      return deepFreeze(out);
    },
  });
}
