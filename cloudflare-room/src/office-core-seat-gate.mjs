// The core side of the internal seat-gate call: the MCP gateway (edge and core
// networks) reaches the real-seat Test gate (core and db networks) only through
// this handler. Default off; it opens no socket, reads no env or file, and
// calls nothing outside the injected gate. Whoever creates the server decides
// where it binds (the core network only, no published port).
//
// Every request must carry the gateway's service signature (office-core-service-
// identity.mjs) over the method, path, time, a fresh nonce and the body. The
// request names only an operation, a bearer and the operation's input: never a
// seat, room, grant or session, and forwarded or other edge headers are refused.
// The room is the server's; this module builds the P1 gate itself with the
// "test-seat" profile, so credential, epoch, role and checkpoint are decided by
// that gate on every operation, under the room lock.
//
// Bounds: at most maxInFlight gate calls exist at once, counted until the gate
// itself settles. A caller that disconnects or gives up (callTimeoutMs, 504)
// stops the wait, not the work, so outstanding work never exceeds the bound.
// A 504 means the outcome is unknown: the gate may have committed. Nothing here
// retries; the caller resends the same write (same eventId) to learn it.
//
// `log` gets only { request, status, reason, operation }: never a header, bearer,
// signature, nonce, body or gate answer.

import { createSeatCredentialTaskGate } from "./office-room-seat-credential.mjs";

export const CORE_SEAT_GATE_PATH = "/internal/seat-gate/v1";
export const CORE_OPERATIONS = Object.freeze(["inspect", "write", "readTask", "readEvent", "readInbox", "ackInbox"]);
// N3, default off: Dot's triage of owner task requests (office-room-task-request-triage.mjs). Accepted only when
// the server passes a triage; the triage itself decides Dot, room and request inside its own transaction.
export const TRIAGE_OPERATIONS = Object.freeze(["triageList", "triageDecide"]);
export const CORE_LIMIT_BOUNDS = Object.freeze({ maxBodyBytes: 65536, maxInFlight: 64, callTimeoutMs: 30000,
  clockSkewMs: 5000, maxNonces: 10000 });
const HEADERS = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff", "content-type": "application/json" });
const REQUIRED = ["host", "content-type", "x-office-service-key", "x-office-service-time", "x-office-service-nonce",
  "x-office-service-signature"];
const TOLERATED = ["accept-encoding"];
const BEARER = /^aot_[A-Za-z0-9_-]{43}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const count = (value, min) => Number.isSafeInteger(value) && value >= min;

class Refusal extends Error {
  constructor(status, reason) { super(reason); Object.assign(this, { status, reason }); }
}
const refuse = (status, reason) => { throw new Refusal(status, reason); };
const TEXT = { 400: "Request refused", 401: "Request refused", 404: "Request refused", 405: "Request refused",
  413: "Request refused", 415: "Request refused", 503: "Unavailable", 504: "Outcome unknown" };

/** Only a fixed code, its status and a current version leave the gate. */
function refusal(error) {
  const known = typeof error?.code === "string" && /^E_[A-Z_]{1,48}$/.test(error.code) &&
    Number.isSafeInteger(error.status) && error.status >= 400 && error.status <= 599;
  return known ? { code: error.code, status: error.status,
    ...(Number.isSafeInteger(error.currentVersion) ? { currentVersion: error.currentVersion } : {}) }
    : { code: "E_CORE_FAILED", status: 500 };
}

export function createCoreSeatGateHandler({ enabled = false, killSwitch, openStore, checkpoint, now, sleep, environment, officeId,
  roomId, gateLimits, identity, allowedHost, limits, log = () => {}, triage, meetingTasks = false, meetingOnlyCreation = false } = {}) {
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof sleep !== "function" || typeof log !== "function" ||
    typeof identity?.verify !== "function" || typeof identity.keyId !== "string") {
    throw new TypeError("A kill switch, clock, sleep, log and service identity are required");
  }
  if (typeof allowedHost !== "string" || !/^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(allowedHost)) {
    throw new TypeError("The server must fix the expected Host");
  }
  if (!exactKeys(limits, Object.keys(CORE_LIMIT_BOUNDS)) ||
    !Object.entries(CORE_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every core adapter limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  if (triage !== undefined && (typeof triage?.list !== "function" || typeof triage.decide !== "function" ||
      triage.scope?.environment !== environment || triage.scope.officeId !== officeId || triage.scope.roomId !== roomId)) {
    throw new TypeError("A triage for this server's own room is required");
  }
  const operations = triage !== undefined ? [...CORE_OPERATIONS, ...TRIAGE_OPERATIONS] : CORE_OPERATIONS;
  // N7-A2, default off: the real-seat gate's linked lifecycle for meeting-created tasks (ai-office.task.v2), and Dot's
  // strict meeting-only creation. Neither adds an operation: internal meeting task creation is never built here.
  if (typeof meetingTasks !== "boolean" || typeof meetingOnlyCreation !== "boolean") throw new TypeError("Meeting gate options must be true or false");
  // Built only when enabled: the real-seat Test profile, the server's room and checkpoint, nothing from a request.
  const gate = enabled === true ? createSeatCredentialTaskGate({ openStore, environment, officeId, roomId, now,
    limits: gateLimits?.limits, requestsPerMinute: gateLimits?.requestsPerMinute, cursorTtlMs: gateLimits?.cursorTtlMs,
    enabled: true, profile: "test-seat", checkpoint, meetingTasks, meetingOnlyCreation }) : null;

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
    // Kept until its time window has passed, so a captured request cannot be sent again.
    nonces.set(nonce, Number(time) + limits.clockSkewMs);
  }
  function parse(body) {
    let value;
    try { value = JSON.parse(decoder.decode(body)); } catch { refuse(400, "json"); }
    const { operation } = value ?? {};
    if (!operations.includes(operation)) refuse(400, "operation");
    if (!exactKeys(value, operation === "inspect" ? ["operation", "bearer"] : ["operation", "bearer", "input"]) ||
      typeof value.bearer !== "string" || !BEARER.test(value.bearer) ||
      (operation !== "inspect" && !object(value.input)) ||
      (operation === "triageList" && Object.keys(value.input).length !== 0)) refuse(400, "shape");
    return value;
  }
  /** Stops waiting at the deadline or when the caller leaves; the gate call itself keeps its slot until it settles. */
  async function call({ operation, bearer, input }, signal) {
    if (inFlight >= limits.maxInFlight) refuse(503, "busy");
    inFlight++;
    const work = Promise.resolve().then(() => operation === "inspect" ? gate.inspect(bearer)
      : operation === "triageList" ? triage.list(bearer) : operation === "triageDecide" ? triage.decide(bearer, input)
        : gate[operation](bearer, input));
    work.then(() => {}, () => {}).finally(() => { inFlight--; });
    const stop = new AbortController();
    const gone = signal ? new Promise(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", resolve, { once: true });
    }) : new Promise(() => {});
    const timer = Promise.resolve(sleep(limits.callTimeoutMs, stop.signal));
    try {
      return await Promise.race([
        work.then(result => ({ result }), error => ({ refused: refusal(error) })),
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
        if (path !== CORE_SEAT_GATE_PATH) refuse(404, "path");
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
    /** Counts only. */
    stats: () => Object.freeze({ inFlight, nonces: nonces.size, requests }),
  });
}

/**
 * A Node `request` listener around `handle`: one bounded body read, no chunked
 * bodies, no repeated headers, and a signal that fires when the caller leaves.
 * It never listens itself.
 */
export function createCoreSeatGateNodeListener(handler, { maxBodyBytes, bodyTimeoutMs } = {}) {
  if (typeof handler?.handle !== "function" || !count(maxBodyBytes, 1) || maxBodyBytes > CORE_LIMIT_BOUNDS.maxBodyBytes ||
    !count(bodyTimeoutMs, 1) || bodyTimeoutMs > 60000) {
    throw new TypeError("A handler and explicit body and time limits are required");
  }
  const send = (res, { status, headers, body }) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { ...headers, connection: "close" });
    res.end(body);
  };
  const refused = status => ({ status, headers: HEADERS, body: JSON.stringify({ error: "Request refused" }) });
  return async function listener(req, res) {
    const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
    const names = raw.filter((_, index) => index % 2 === 0).map(name => String(name).toLowerCase());
    if (names.length > 16 || new Set(names).size !== names.length) {
      req.resume();
      return send(res, refused(400));
    }
    const headers = {};
    for (let index = 0; index < raw.length; index += 2) headers[String(raw[index]).toLowerCase()] = String(raw[index + 1]);
    const declared = headers["content-length"];
    if (headers["transfer-encoding"] !== undefined || !/^[0-9]{1,6}$/.test(declared ?? "")) {
      req.resume();
      return send(res, refused(411));
    }
    if (Number(declared) > maxBodyBytes) {
      req.resume();
      return send(res, refused(413));
    }
    let body;
    try {
      body = await readBody(req, Number(declared), bodyTimeoutMs);
    } catch (error) {
      req.destroy();
      return send(res, refused(error.code === "E_BODY_TIMEOUT" ? 408 : 400));
    }
    delete headers["content-length"];
    delete headers.connection;
    const left = new AbortController();
    res.on("close", () => { if (!res.writableFinished) left.abort(); });
    send(res, await handler.handle({ method: req.method, path: req.url, headers, body }, { signal: left.signal }));
  };
}

function readBody(req, expected, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      if (error) reject(error); else resolve(value);
    };
    const fail = code => Object.assign(new Error(code), { code });
    const onData = chunk => {
      size += chunk.length;
      if (size > expected) return finish(fail("E_BODY_SIZE"));
      chunks.push(chunk);
    };
    const onEnd = () => size === expected ? finish(null, Buffer.concat(chunks)) : finish(fail("E_BODY_SIZE"));
    const onError = () => finish(fail("E_BODY_READ"));
    const timer = setTimeout(() => finish(fail("E_BODY_TIMEOUT")), timeoutMs);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}
