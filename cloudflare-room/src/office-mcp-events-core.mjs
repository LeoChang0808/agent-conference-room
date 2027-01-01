// Package K: the core side of MCP Events over the internal link. The gateway never
// touches the room database, the events records or the signing-secret sealing key:
// it forwards events/list, events/subscribe and events/unsubscribe here as signed
// internal calls, exactly like the seat-gate protocol (office-core-seat-gate.mjs):
// the gateway's service signature over the method, path, time, a fresh nonce and
// the body, a bounded nonce cache, a clock-skew window, fixed headers only.
//
// The request names only the method, the bearer and the MCP params: never a seat,
// tenant, room, grant or session. Core inspects the bearer itself with its own
// real-seat Test gate, builds the principal from that inspection and its own
// tenant and room (office-mcp-events-route.mjs), and gives G1 a recheck of the same
// bearer. Default off; it opens no socket, reads no env or file, and calls nothing
// outside the injected gate and events runtime.
//
// createCoreLinkRouter puts this next to the seat gate on the same link socket:
// createCoreSeatGateNodeListener(createCoreLinkRouter({ [CORE_SEAT_GATE_PATH]: seatGate,
// [CORE_EVENTS_PATH]: events }), ...). Neither handler ever sees the other's path.
//
// `log` gets only { request, status, reason, method }: never a header, bearer,
// signature, nonce, body or answer.

export const CORE_EVENTS_PATH = "/internal/mcp-events/v1";
export const CORE_EVENT_METHODS = Object.freeze(["events/list", "events/subscribe", "events/unsubscribe"]);
export const CORE_EVENTS_LIMIT_BOUNDS = Object.freeze({ maxBodyBytes: 65536, maxInFlight: 16, callTimeoutMs: 30000,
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
const TEXT = { 503: "Unavailable", 504: "Outcome unknown" };

/** Only a JSON-RPC code, a short message and a fixed-form reason leave core. */
function rpcAnswer(answer) {
  if (object(answer) && object(answer.result)) return { result: answer.result };
  const error = answer?.error;
  const code = Number.isSafeInteger(error?.code) ? error.code : -32603;
  const message = typeof error?.message === "string" && error.message.length <= 64 ? error.message : "Internal error";
  const reason = typeof error?.data?.reason === "string" && /^[a-z_]{1,40}$/.test(error.data.reason) ? error.data.reason : undefined;
  return { error: { code, message, ...(reason ? { data: { reason } } : {}) } };
}

/**
 * createCoreEventsHandler({ enabled, killSwitch, identity, allowedHost, limits, inspect, route, now, sleep, log })
 *   -> { handle({ method, path, headers, body }, { signal }) -> { status, headers, body }, stats() }
 * `inspect(bearer)` is core's own real-seat Test gate inspect; `route` is the events route for core's tenant and
 * room (runtime.route). Replies: 200 { result } or { error } (JSON-RPC error object), or 200 { refused } when the
 * bearer does not inspect; transport refusals are fixed { error } bodies as in the seat-gate protocol.
 */
export function createCoreEventsHandler({ enabled = false, killSwitch, identity, allowedHost, limits, inspect, route, now, sleep,
  log = () => {} } = {}) {
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof sleep !== "function" || typeof log !== "function" ||
    typeof identity?.verify !== "function" || typeof identity.keyId !== "string") {
    throw new TypeError("A kill switch, clock, sleep, log and service identity are required");
  }
  if (typeof inspect !== "function" || typeof route?.handle !== "function") throw new TypeError("Core's inspect and events route are required");
  if (typeof allowedHost !== "string" || !/^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(allowedHost)) {
    throw new TypeError("The server must fix the expected Host");
  }
  if (!exactKeys(limits, Object.keys(CORE_EVENTS_LIMIT_BOUNDS)) ||
    !Object.entries(CORE_EVENTS_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every core events limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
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
    if (!exactKeys(value, ["method", "bearer", "params"]) || !CORE_EVENT_METHODS.includes(value.method) ||
      typeof value.bearer !== "string" || !BEARER.test(value.bearer) || !object(value.params)) refuse(400, "shape");
    return value;
  }
  /** Core inspects the bearer itself, then G1 decides; the slot is held until that work settles. */
  async function call({ method, bearer, params }, signal) {
    if (inFlight >= limits.maxInFlight) refuse(503, "busy");
    inFlight++;
    const work = Promise.resolve().then(async () => {
      let seen;
      try { seen = await inspect(bearer); } catch { return { refused: { code: "E_UNAUTHENTICATED", status: 401 } }; }
      return rpcAnswer(await route.handle({ seen, method, params, revalidate: () => inspect(bearer) }));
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
        work.catch(() => ({ error: { code: -32603, message: "Internal error" } })),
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
      let rpcMethod = null;
      const answer = (status, payload, reason) => {
        log({ request, status, reason, method: rpcMethod });
        return { status, headers: { ...HEADERS, ...(status === 405 ? { allow: "POST" } : {}) },
          body: JSON.stringify(payload ?? { error: TEXT[status] ?? "Request refused" }) };
      };
      try {
        if (off()) refuse(503, "off");
        if (path !== CORE_EVENTS_PATH) refuse(404, "path");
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
        rpcMethod = parsed.method;
        const outcome = await call(parsed, signal);
        if (off()) refuse(503, "off");
        return answer(200, outcome, outcome.refused ? "refused" : outcome.error ? "error:" + outcome.error.code : "ok");
      } catch (error) {
        if (error instanceof Refusal) return answer(error.status, null, error.reason);
        return answer(500, { error: "Request refused" }, "internal");
      }
    },
    stats: () => Object.freeze({ inFlight, nonces: nonces.size, requests }),
  });
}

/**
 * One link socket, several internal handlers, chosen by exact path before anything else is read. An unknown path
 * gets the same fixed 404 as the seat gate. Every handler keeps its own signature, nonce and limit checks.
 */
export function createCoreLinkRouter(handlers) {
  if (!object(handlers) || Object.keys(handlers).length === 0 ||
    !Object.entries(handlers).every(([path, handler]) => /^\/internal\/[a-z0-9-]+\/v[0-9]+$/.test(path) && typeof handler?.handle === "function")) {
    throw new TypeError("Internal paths and their handlers are required");
  }
  const table = new Map(Object.entries(handlers));
  return Object.freeze({
    handle(request = {}, options = {}) {
      const handler = table.get(request.path);
      if (!handler) return { status: 404, headers: HEADERS, body: JSON.stringify({ error: "Request refused" }) };
      return handler.handle(request, options);
    },
  });
}
