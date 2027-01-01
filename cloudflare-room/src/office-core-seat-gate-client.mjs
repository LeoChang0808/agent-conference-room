// The gateway side of the internal seat-gate call: the same interface the MCP
// gateway takes as its `gate` (inspect plus the five task operations, each with
// an optional { signal }), sent to the core adapter over the core network.
// Default off; it sends exactly the headers it signs and nothing else.
//
// No retries. A call that fails in transport, outlives timeoutMs or is aborted
// ends with E_OUTCOME_UNKNOWN (504), or E_CORE_UNAVAILABLE (503) for inspect:
// the core may still have done the work. The caller resends the same write
// (same eventId) to learn the outcome. At most maxOutstanding calls are open;
// beyond that E_CORE_BUSY (503) and nothing is sent. The core adapter bounds
// its own work independently of this client.

import { request as httpRequest } from "node:http";
import { randomBytes } from "node:crypto";
import { CORE_OPERATIONS, CORE_SEAT_GATE_PATH, TRIAGE_OPERATIONS } from "./office-core-seat-gate.mjs";

export const CLIENT_LIMIT_BOUNDS = Object.freeze({ timeoutMs: 30000, maxOutstanding: 64, maxResponseBytes: 1048576 });
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));

class CoreSeatGateError extends Error {
  constructor({ code, status, currentVersion }) {
    super(code);
    this.name = "CoreSeatGateError";
    this.code = code;
    this.status = status;
    if (Number.isSafeInteger(currentVersion)) this.currentVersion = currentVersion;
  }
}
const stop = details => { throw new CoreSeatGateError(details); };

/**
 * `baseUrl` is "http://<host>[:port]" with no path, on the core network. `transport`
 * is node:http's request (injectable for tests); it is always called with
 * agent: false, so no connection is reused across calls.
 */
export function createCoreSeatGateClient({ enabled = false, baseUrl, identity, limits, now = Date.now,
  random = size => randomBytes(size), transport = httpRequest } = {}) {
  let url;
  try { url = new URL(baseUrl); } catch { url = null; }
  if (!url || url.protocol !== "http:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password ||
    !/^[a-z0-9.-]{1,253}$/.test(url.hostname) || typeof baseUrl !== "string" || baseUrl.endsWith("/")) {
    throw new TypeError("A core base URL of the form http://host[:port] is required");
  }
  if (typeof identity?.sign !== "function" || typeof identity.keyId !== "string" || typeof now !== "function" ||
    typeof random !== "function" || typeof transport !== "function") {
    throw new TypeError("A service identity, clock, randomness and transport are required");
  }
  if (!exactKeys(limits, Object.keys(CLIENT_LIMIT_BOUNDS)) ||
    !Object.entries(CLIENT_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every client limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  const host = url.host;
  let outstanding = 0;

  /** One signed POST. Resolves with { status, body } or rejects; never retried. */
  function send(body, signal) {
    const time = now(), nonce = random(16).toString("hex");
    const signature = identity.sign({ method: "POST", path: CORE_SEAT_GATE_PATH, time, nonce, body });
    const headers = { host, "content-type": "application/json", "content-length": String(body.length),
      "x-office-service-key": identity.keyId, "x-office-service-time": String(time), "x-office-service-nonce": nonce,
      "x-office-service-signature": signature };
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error) { req.destroy(); reject(error); } else resolve(value);
      };
      const req = transport({ hostname: url.hostname, port: url.port || 80, method: "POST", path: CORE_SEAT_GATE_PATH,
        headers, agent: false, setHost: false }, res => {
        const chunks = [];
        let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > limits.maxResponseBytes) return finish(new Error("response too large"));
          chunks.push(chunk);
        });
        res.on("end", () => finish(null, { status: res.statusCode, body: Buffer.concat(chunks) }));
        res.on("error", error => finish(error));
      });
      const onAbort = () => finish(new Error("aborted"));
      const timer = setTimeout(() => finish(new Error("timeout")), limits.timeoutMs);
      if (signal?.aborted) return finish(new Error("aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", error => finish(error));
      req.end(body);
    });
  }

  function operation(name) {
    const lost = name === "inspect" ? { code: "E_CORE_UNAVAILABLE", status: 503 } : { code: "E_OUTCOME_UNKNOWN", status: 504 };
    return async (bearer, ...rest) => {
      const [input, options] = name === "inspect" ? [undefined, rest[0]] : rest;
      if (enabled !== true) stop({ code: "E_FEATURE_DISABLED", status: 403 });
      if (outstanding >= limits.maxOutstanding) stop({ code: "E_CORE_BUSY", status: 503 });
      let body;
      try {
        body = Buffer.from(JSON.stringify(name === "inspect" ? { operation: name, bearer } : { operation: name, bearer, input }));
      } catch {
        stop({ code: "E_INVALID_REQUEST", status: 400 });
      }
      outstanding++;
      let reply;
      try {
        reply = await send(body, options?.signal);
      } catch {
        stop(lost);
      } finally {
        outstanding--;
      }
      let parsed;
      try { parsed = JSON.parse(reply.body.toString("utf8")); } catch { stop(lost); }
      if (reply.status === 200 && exactKeys(parsed, ["result"])) return parsed.result;
      if (reply.status === 200 && exactKeys(parsed, ["refused"]) && typeof parsed.refused?.code === "string" &&
        /^E_[A-Z_]{1,48}$/.test(parsed.refused.code) && Number.isSafeInteger(parsed.refused.status)) stop(parsed.refused);
      // Any other reply is a transport refusal; the core may or may not have run the call.
      stop(reply.status === 503 && name !== "inspect" ? { code: "E_OUTCOME_UNKNOWN", status: 504 } : lost);
    };
  }
  return Object.freeze({
    ...Object.fromEntries([...CORE_OPERATIONS, ...TRIAGE_OPERATIONS].map(name => [name, operation(name)])),
    stats: () => Object.freeze({ outstanding }),
  });
}
