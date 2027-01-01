// N7-A2, default off: the core side of the meeting protocol (contract: tri-agent/n7-protocol-contract.md, v2). One signed
// internal path, /internal/meeting/v1, with the seat gate's signing scheme: the caller's service signature over the
// method, path, time, a fresh nonce and the body, a bounded nonce cache, a clock-skew window, a fixed Host and fixed
// headers only. Whoever builds the server chooses the socket (ops/seat-test-runtime/meeting.mjs: core's existing link
// socket only).
//
// The request names the operation, the bearer, the seat the caller's own inspection saw, the room the caller is
// configured for, and the tool's input. Core enforces, in order, before any meeting transaction: the exact room; Dot
// only for open and decide; core's own real-seat gate inspection of the bearer, which must give the declared seat (a
// bearer belongs to one seat for its whole life, so this cannot change later). Then the strict N7 meetings of core's
// room decide everything again inside the one room transaction: the acting seat's credential, grant and epoch, the
// all-seat authority pin (v2), the phase, replay and plan rules. `threads` must be those strict meetings, for example
// createPgRoomMeetingThreads (office-room-meeting-thread-pg.mjs); this module never builds or weakens them.
//
// Answers are projected exactly (projectMeetingResult): the fields of the N7 view and authorityStatus
// ("current" | "stale" | "unbound"), passed through as core computed it. No authority pin, generation, epoch or other
// counter ever leaves core, and authorityStatus is information, never a capability: nothing here grants or dispatches.
//
// `log` gets only { request, status, reason, operation }: never a header, bearer, signature, nonce, body or answer.

import { MEETING_LIMITS, MEETING_PHASES, MEETING_SEATS, MEETING_STATES } from "./office-room-meeting-thread.mjs";

export const MEETING_LINK_PATH = "/internal/meeting/v1";
export const MEETING_OPERATIONS = Object.freeze({
  meetingOpen: Object.freeze({ method: "open", scope: "office.task:write", dotOnly: true }),
  meetingRead: Object.freeze({ method: "read", scope: "office.task:read", dotOnly: false }),
  meetingContribute: Object.freeze({ method: "contribute", scope: "office.task:write", dotOnly: false }),
  meetingDecide: Object.freeze({ method: "decide", scope: "office.task:write", dotOnly: true }),
  // N7-A3: the decided plan's tasks, through C4/C5's createPgMeetingDispatch only, when core switched it on.
  meetingDispatch: Object.freeze({ method: "dispatch", scope: "office.task:write", dotOnly: true }),
});
export const MEETING_LINK_LIMIT_BOUNDS = Object.freeze({ maxBodyBytes: 65536, maxInFlight: 16, callTimeoutMs: 30000,
  clockSkewMs: 5000, maxNonces: 10000 });
const HEADERS = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/json" });
const REQUIRED = ["host", "content-type", "x-office-service-key", "x-office-service-time", "x-office-service-nonce",
  "x-office-service-signature"];
const TOLERATED = ["accept-encoding"];
const BEARER = /^aot_[A-Za-z0-9_-]{43}$/;
const TEST_OFFICE = /^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/;
const TEST_ROOM = /^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const count = (value, min) => Number.isSafeInteger(value) && value >= min;

class Refusal extends Error {
  constructor(status, reason) { super(reason); Object.assign(this, { status, reason }); }
}
const refuse = (status, reason) => { throw new Refusal(status, reason); };
const TEXT = { 503: "Unavailable", 504: "Outcome unknown" };

/** Only a fixed code, its status and a current version leave core. */
function refusal(error) {
  const known = typeof error?.code === "string" && /^E_[A-Z_]{1,48}$/.test(error.code) &&
    Number.isSafeInteger(error.status) && error.status >= 400 && error.status <= 599;
  return known ? { code: error.code, status: error.status,
    ...(Number.isSafeInteger(error.currentVersion) ? { currentVersion: error.currentVersion } : {}) }
    : { code: "E_CORE_FAILED", status: 500 };
}

/** The room a request names, in its exact shape: { environment: "test", officeId, roomId }. */
export function checkMeetingRoom(value) {
  return exactKeys(value, ["environment", "officeId", "roomId"]) && value.environment === "test" &&
    typeof value.officeId === "string" && TEST_OFFICE.test(value.officeId) && typeof value.roomId === "string" && TEST_ROOM.test(value.roomId);
}

export const MEETING_AUTHORITY_STATUSES = Object.freeze(["current", "stale", "unbound"]);
const L = MEETING_LIMITS;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const str = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max;
const list = (value, max, each, min = 0) => Array.isArray(value) && value.length >= min && value.length <= max && value.every(each);
const time = value => Number.isSafeInteger(value) && value >= 0;
const uuid = value => typeof value === "string" && UUID_RE.test(value);
const id = value => typeof value === "string" && ID_RE.test(value);
const seat = value => MEETING_SEATS.includes(value);
const CONTENT = {
  proposal: v => exactKeys(v, ["text", "evidence", "uncertainty"]) && str(v.text, L.text) && str(v.evidence, L.evidence) &&
    str(v.uncertainty, L.uncertainty),
  review: v => exactKeys(v, ["reviews"]) && list(v.reviews, 2, r => exactKeys(r, ["of", "text"]) && seat(r.of) && str(r.text, L.review), 2),
  revision: v => exactKeys(v, ["text", "unresolved"]) && str(v.text, L.text) && list(v.unresolved, L.unresolvedItems, u => str(u, L.unresolved)),
};
const acceptance = value => list(value, L.acceptanceItems, a => exactKeys(a, ["id", "check", "evidence"]) && id(a.id) &&
  str(a.check, L.acceptanceText) && str(a.evidence, L.acceptanceText), 1);
const workstream = w => exactKeys(w, Object.hasOwn(w ?? {}, "delegate") ? ["id", "owner", "title", "acceptance", "verifier", "delegate"]
  : ["id", "owner", "title", "acceptance", "verifier"]) && id(w.id) && seat(w.owner) && str(w.title, L.title) && acceptance(w.acceptance) &&
  seat(w.verifier) && (!Object.hasOwn(w, "delegate") || w.delegate === "codex");
const decision = d => exactKeys(d, ["summary", "evidence", "workstreams", "unresolved", "decidedBy", "decidedAt"]) && str(d.summary, L.summary) &&
  list(d.evidence, L.evidenceItems, e => exactKeys(e, ["seat", "phase"]) && seat(e.seat) && MEETING_PHASES.includes(e.phase), 1) &&
  list(d.workstreams, L.workstreams, workstream, 1) &&
  list(d.unresolved, 3, u => exactKeys(u, ["seat", "items"]) && seat(u.seat) && list(u.items, L.unresolvedItems, i => str(i, L.unresolved))) &&
  d.decidedBy === "dot" && time(d.decidedAt);
const contributions = c => object(c) && Object.entries(c).every(([phase, bySeat]) => MEETING_PHASES.includes(phase) && object(bySeat) &&
  Object.entries(bySeat).every(([who, entry]) => seat(who) && exactKeys(entry, ["seat", "at", "content"]) && entry.seat === who &&
    time(entry.at) && CONTENT[phase](entry.content)));
const common = v => Number.isSafeInteger(v.version) && v.version >= 1 && MEETING_AUTHORITY_STATUSES.includes(v.authorityStatus);
const VIEW = ["requestId", "agenda", "chair", "phase", "version", "contributions", "submitted", "decision", "authorityStatus"];
const view = v => common(v) && uuid(v.requestId) && str(v.agenda, L.agenda) && v.chair === "dot" && MEETING_STATES.includes(v.phase) &&
  contributions(v.contributions) && list(v.submitted, 3, seat) && new Set(v.submitted).size === v.submitted.length &&
  (v.decision === null || decision(v.decision)) && (v.phase === "decided") === (v.decision !== null);
const SHAPES = Object.freeze({
  meetingOpen: v => exactKeys(v, [...VIEW, "replayed"]) && typeof v.replayed === "boolean" && view(v),
  meetingRead: v => exactKeys(v, VIEW) && view(v),
  meetingContribute: v => exactKeys(v, ["phase", "version", "replayed", "authorityStatus"]) && common(v) && MEETING_STATES.includes(v.phase) &&
    typeof v.replayed === "boolean",
  meetingDecide: v => exactKeys(v, ["decision", "version", "replayed", "authorityStatus"]) && common(v) && decision(v.decision) &&
    typeof v.replayed === "boolean",
  meetingDispatch: v => exactKeys(v, ["status", "requestId", "tasks", "decidedAt", "replayed"]) && v.status === "dispatched" &&
    uuid(v.requestId) && Number.isSafeInteger(v.decidedAt) && v.decidedAt > 0 && typeof v.replayed === "boolean" &&
    list(v.tasks, 3, (t, i) => exactKeys(t, ["taskId", "ordinal", "workstreamId", "assignee", "verifier"]) && t.ordinal === i + 1 &&
      t.taskId === `tr-${v.requestId}-${i + 1}` && id(t.workstreamId) && seat(t.assignee) && seat(t.verifier) && t.verifier !== t.assignee, 1),
});

/**
 * The one answer shape of each operation, checked all the way down, or null: every object has exactly its keys, every
 * string is bounded, every seat is one of the three, authorityStatus is one of three values (not on dispatch). Any other
 * field anywhere (an authority pin, generation, epoch, counter, grant or digest) makes the whole answer invalid.
 */
export function projectMeetingResult(operation, value) {
  const shape = Object.hasOwn(SHAPES, operation) ? SHAPES[operation] : null;
  try {
    return shape && shape(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * createMeetingLinkHandler({ enabled, killSwitch, identity, allowedHost, limits, room, threads, inspect, dispatch, now, sleep, log })
 *   -> { handle({ method, path, headers, body }, { signal }) -> { status, headers, body }, stats() }
 * `room` is core's own real-seat Test room; `threads` its strict N7 meetings (open, read, contribute, decide); `inspect`
 * its real-seat gate's inspect(bearer) -> { seat, scopes }, used only to compare the declared seat before any meeting
 * transaction. `dispatch` (optional, N7-A3) is the room's createPgMeetingDispatch (C4/C5); without it meetingDispatch is
 * refused with E_FEATURE_DISABLED before anything opens.
 */
export function createMeetingLinkHandler({ enabled = false, killSwitch, identity, allowedHost, limits, room, threads, inspect, dispatch,
  now, sleep, log = () => {} } = {}) {
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof sleep !== "function" || typeof log !== "function" ||
    typeof identity?.verify !== "function" || typeof identity.keyId !== "string") {
    throw new TypeError("A kill switch, clock, sleep, log and service identity are required");
  }
  if (typeof allowedHost !== "string" || !/^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(allowedHost)) {
    throw new TypeError("The server must fix the expected Host");
  }
  if (!checkMeetingRoom(room) || typeof inspect !== "function" ||
    !Object.entries(MEETING_OPERATIONS).every(([name, { method }]) => name === "meetingDispatch" || typeof threads?.[method] === "function")) {
    throw new TypeError("Core's own real-seat Test room, its strict meetings and its seat gate inspection are required");
  }
  if (!exactKeys(limits, Object.keys(MEETING_LINK_LIMIT_BOUNDS)) ||
    !Object.entries(MEETING_LINK_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every meeting link limit explicitly, within its bound");
  }
  if (dispatch !== undefined && (typeof dispatch?.dispatch !== "function" || dispatch.scope?.environment !== room.environment ||
    dispatch.scope.officeId !== room.officeId || dispatch.scope.roomId !== room.roomId)) {
    throw new TypeError("A dispatch for core's own room is required");
  }
  limits = Object.freeze({ ...limits });
  room = Object.freeze({ ...room });
  const nonces = new Map();
  let inFlight = 0, requests = 0;
  const off = () => {
    if (enabled !== true) return true;
    try { return killSwitch() !== false; } catch { return true; }
  };

  function authenticate({ method, path, headers, body }) {
    const at = now();
    const time = headers["x-office-service-time"], nonce = headers["x-office-service-nonce"];
    if (headers["x-office-service-key"] !== identity.keyId || !/^[0-9]{1,16}$/.test(time) || !/^[0-9a-f]{32}$/.test(nonce)) {
      refuse(401, "signature");
    }
    if (!identity.verify({ keyId: identity.keyId, method, path, time: Number(time), nonce, body },
      headers["x-office-service-signature"])) refuse(401, "signature");
    if (Math.abs(at - Number(time)) > limits.clockSkewMs) refuse(401, "time");
    for (const [seen, until] of nonces) if (until < at) nonces.delete(seen);
    if (nonces.has(nonce)) refuse(401, "replay");
    if (nonces.size >= limits.maxNonces) refuse(503, "busy");
    nonces.set(nonce, Number(time) + limits.clockSkewMs);
  }
  function parse(body) {
    let value;
    try { value = JSON.parse(decoder.decode(body)); } catch { refuse(400, "json"); }
    if (!exactKeys(value, ["operation", "bearer", "seat", "room", "input"]) || !Object.hasOwn(MEETING_OPERATIONS, value.operation) ||
      typeof value.bearer !== "string" || !BEARER.test(value.bearer) || !MEETING_SEATS.includes(value.seat) ||
      !checkMeetingRoom(value.room) || !object(value.input)) refuse(400, "shape");
    return value;
  }
  async function call({ operation, bearer, seat, room: named, input }, signal) {
    // The exact room and the chair rule come first, before any transaction.
    if (named.officeId !== room.officeId || named.roomId !== room.roomId || named.environment !== room.environment) {
      return { refused: { code: "E_ROOM_MISMATCH", status: 403 } };
    }
    if (MEETING_OPERATIONS[operation].dotOnly && seat !== "dot") return { refused: { code: "E_FORBIDDEN", status: 403 } };
    if (operation === "meetingDispatch" && dispatch === undefined) return { refused: { code: "E_FEATURE_DISABLED", status: 403 } };
    if (inFlight >= limits.maxInFlight) refuse(503, "busy");
    inFlight++;
    const work = Promise.resolve().then(async () => {
      // Core's own gate: the bearer's seat must be the declared one. Epoch, revocation and expiry are decided again
      // inside the meeting transaction, with the all-seat authority pin.
      const seen = await inspect(bearer);
      if (seen?.seat !== seat) throw Object.assign(new Error("E_SEAT_MISMATCH"), { code: "E_SEAT_MISMATCH", status: 403 });
      const target = operation === "meetingDispatch" ? dispatch : threads;
      const value = projectMeetingResult(operation, await target[MEETING_OPERATIONS[operation].method](bearer, input));
      if (value === null) throw new Refusal(500, "answer_shape"); // a write may have committed: the caller learns it by resending
      return value;
    });
    work.then(() => {}, () => {}).finally(() => { inFlight--; });
    const stop = new AbortController();
    const gone = signal ? new Promise(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", resolve, { once: true });
    }) : new Promise(() => {});
    const timer = Promise.resolve(sleep(limits.callTimeoutMs, stop.signal));
    try {
      return await Promise.race([
        work.then(result => ({ result }), error => { if (error instanceof Refusal) throw error; return { refused: refusal(error) }; }),
        timer.then(() => { if (!stop.signal.aborted) refuse(504, "deadline"); return new Promise(() => {}); }),
        gone.then(() => refuse(504, "caller_left")),
      ]);
    } finally {
      stop.abort();
    }
  }

  return Object.freeze({
    async handle({ method, path, headers, body } = {}, { signal } = {}) {
      const request = ++requests;
      let operation = null;
      const answer = (status, payload, reason) => {
        log({ request, status, reason, operation });
        return { status, headers: { ...HEADERS, ...(status === 405 ? { allow: "POST" } : {}) },
          body: JSON.stringify(payload ?? { error: TEXT[status] ?? "Request refused" }) };
      };
      try {
        if (off()) refuse(503, "off");
        if (path !== MEETING_LINK_PATH) refuse(404, "path");
        if (method !== "POST") refuse(405, "method");
        if (!object(headers)) refuse(400, "headers");
        for (const [name, value] of Object.entries(headers)) {
          if (name !== name.toLowerCase() || typeof value !== "string" || value.length > 1024 ||
            !(REQUIRED.includes(name) || TOLERATED.includes(name))) refuse(400, "headers");
        }
        if (REQUIRED.some(name => headers[name] === undefined)) refuse(400, "headers");
        if (headers.host !== allowedHost) refuse(400, "host");
        if (headers["content-type"] !== "application/json") refuse(415, "content_type");
        if (!Buffer.isBuffer(body) || body.length === 0) refuse(400, "body");
        if (body.length > limits.maxBodyBytes) refuse(413, "size");
        authenticate({ method, path, headers, body });
        const parsed = parse(body);
        operation = parsed.operation;
        const outcome = await call(parsed, signal);
        // An engaged kill switch withholds even a finished answer.
        if (off()) refuse(503, "off");
        return answer(200, outcome, outcome.refused ? "refused:" + outcome.refused.code : "ok");
      } catch (error) {
        if (error instanceof Refusal) return answer(error.status, null, error.reason);
        return answer(500, { error: "Request refused" }, "internal");
      }
    },
    stats: () => Object.freeze({ inFlight, nonces: nonces.size, requests }),
  });
}
