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

import { MEETING_PHASES, MEETING_SEATS } from "./office-room-meeting-thread.mjs";

export const MEETING_LINK_PATH = "/internal/meeting/v1";
export const MEETING_OPERATIONS = Object.freeze({
  meetingOpen: Object.freeze({ method: "open", scope: "office.task:write", dotOnly: true }),
  meetingRead: Object.freeze({ method: "read", scope: "office.task:read", dotOnly: false }),
  meetingContribute: Object.freeze({ method: "contribute", scope: "office.task:write", dotOnly: false }),
  meetingDecide: Object.freeze({ method: "decide", scope: "office.task:write", dotOnly: true }),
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
const VIEW = ["requestId", "agenda", "chair", "phase", "version", "contributions", "submitted", "decision"];
const RESULT_KEYS = Object.freeze({
  meetingOpen: [...VIEW, "replayed", "authorityStatus"],
  meetingRead: [...VIEW, "authorityStatus"],
  meetingContribute: ["phase", "version", "replayed", "authorityStatus"],
  meetingDecide: ["decision", "version", "replayed", "authorityStatus"],
});
const STATES = [...MEETING_PHASES, "awaiting_decision", "decided"];

/**
 * The one answer shape of each operation, or null. authorityStatus is required and is one of the three values; the
 * phase, version, replay flag and seat lists are checked; contributions and decision are the N7 core's own view. Any
 * other field (an authority pin, a generation, an epoch, a counter) makes the whole answer invalid.
 */
export function projectMeetingResult(operation, value) {
  const keys = RESULT_KEYS[operation];
  if (!keys || !exactKeys(value, keys) || !MEETING_AUTHORITY_STATUSES.includes(value.authorityStatus) ||
    !count(value.version, 1) || ("replayed" in value && typeof value.replayed !== "boolean")) return null;
  if ("phase" in value && !STATES.includes(value.phase)) return null;
  if ("submitted" in value && !(Array.isArray(value.submitted) && value.submitted.every(seat => MEETING_SEATS.includes(seat)))) return null;
  if ("contributions" in value && !(object(value.contributions) && Object.keys(value.contributions).every(phase => MEETING_PHASES.includes(phase)))) {
    return null;
  }
  if ("decision" in value && value.decision !== null && !object(value.decision)) return null;
  if (operation === "meetingDecide" && !object(value.decision)) return null;
  if ("chair" in value && value.chair !== "dot") return null;
  return value;
}

/**
 * createMeetingLinkHandler({ enabled, killSwitch, identity, allowedHost, limits, room, threads, inspect, now, sleep, log })
 *   -> { handle({ method, path, headers, body }, { signal }) -> { status, headers, body }, stats() }
 * `room` is core's own real-seat Test room; `threads` its strict N7 meetings (open, read, contribute, decide); `inspect`
 * its real-seat gate's inspect(bearer) -> { seat, scopes }, used only to compare the declared seat before any meeting
 * transaction.
 */
export function createMeetingLinkHandler({ enabled = false, killSwitch, identity, allowedHost, limits, room, threads, inspect, now, sleep,
  log = () => {} } = {}) {
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof sleep !== "function" || typeof log !== "function" ||
    typeof identity?.verify !== "function" || typeof identity.keyId !== "string") {
    throw new TypeError("A kill switch, clock, sleep, log and service identity are required");
  }
  if (typeof allowedHost !== "string" || !/^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(allowedHost)) {
    throw new TypeError("The server must fix the expected Host");
  }
  if (!checkMeetingRoom(room) || typeof inspect !== "function" ||
    !Object.values(MEETING_OPERATIONS).every(({ method }) => typeof threads?.[method] === "function")) {
    throw new TypeError("Core's own real-seat Test room, its strict meetings and its seat gate inspection are required");
  }
  if (!exactKeys(limits, Object.keys(MEETING_LINK_LIMIT_BOUNDS)) ||
    !Object.entries(MEETING_LINK_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every meeting link limit explicitly, within its bound");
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
    if (inFlight >= limits.maxInFlight) refuse(503, "busy");
    inFlight++;
    const work = Promise.resolve().then(async () => {
      // Core's own gate: the bearer's seat must be the declared one. Epoch, revocation and expiry are decided again
      // inside the meeting transaction, with the all-seat authority pin.
      const seen = await inspect(bearer);
      if (seen?.seat !== seat) throw Object.assign(new Error("E_SEAT_MISMATCH"), { code: "E_SEAT_MISMATCH", status: 403 });
      const value = projectMeetingResult(operation, await threads[MEETING_OPERATIONS[operation].method](bearer, input));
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
