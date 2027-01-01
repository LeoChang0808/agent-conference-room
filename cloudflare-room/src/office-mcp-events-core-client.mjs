// Package K: the gateway side of MCP Events over the internal link. This is the
// `events` option of createOfficeMcpGateway when the gateway runs apart from core:
// it holds no database, events record or sealing key, and decides nothing. It
// advertises the capability only to a Dot inspection and forwards the three event
// methods to core as signed calls (office-mcp-events-core.mjs), with the request's
// bearer, exactly as the seat-gate client forwards tool calls. Core inspects the
// bearer again and G1 decides. Default off; it opens no socket of its own.

import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { CORE_EVENTS_PATH, CORE_EVENT_METHODS } from "./office-mcp-events-core.mjs";

export const EVENTS_CLIENT_LIMIT_BOUNDS = Object.freeze({ timeoutMs: 30000, maxOutstanding: 16, maxResponseBytes: 65536 });
const BEARER = /^aot_[A-Za-z0-9_-]{43}$/;
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const failure = code => Object.assign(new Error(code), { code });
const hidden = () => ({ error: { code: -32601, message: "Method not found" } });

/**
 * createCoreEventsClient({ enabled, baseUrl, identity, limits, now, random, transport })
 *   -> { capability(seen), handle({ seen, method, params, bearer, signal }), stats() }
 * `baseUrl` is "http://<link host>" with no path; `transport` is node:http's request or the runtime's socket
 * transport, always called with agent: false.
 */
export function createCoreEventsClient({ enabled = false, baseUrl, identity, limits, now = Date.now, random = size => randomBytes(size),
  transport = httpRequest } = {}) {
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
  if (!exactKeys(limits, Object.keys(EVENTS_CLIENT_LIMIT_BOUNDS)) ||
    !Object.entries(EVENTS_CLIENT_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every events client limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  const host = url.host;
  let outstanding = 0;

  function send(body, signal) {
    const time = now(), nonce = random(16).toString("hex");
    const signature = identity.sign({ method: "POST", path: CORE_EVENTS_PATH, time, nonce, body });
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
      const req = transport({ hostname: url.hostname, port: url.port || 80, method: "POST", path: CORE_EVENTS_PATH,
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

  /** An advertisement only: core and G1 decide every call again. */
  function capability(seen) {
    return enabled === true && object(seen) && seen.seat === "dot" && Array.isArray(seen.scopes) &&
      seen.scopes.includes("office.inbox:read") ? {} : undefined;
  }

  async function handle({ method, params, bearer, signal } = {}) {
    if (enabled !== true || !CORE_EVENT_METHODS.includes(method) || typeof bearer !== "string" || !BEARER.test(bearer)) return hidden();
    if (params !== undefined && !object(params)) return { error: { code: -32602, message: "Invalid params" } };
    if (outstanding >= limits.maxOutstanding) throw failure("E_CORE_BUSY");
    const body = Buffer.from(JSON.stringify({ method, bearer, params: params ?? {} }));
    outstanding++;
    let reply;
    try {
      reply = await send(body, signal);
    } catch {
      throw failure("E_CORE_UNAVAILABLE"); // The gateway answers a fixed internal error; a subscribe may or may not have run.
    } finally {
      outstanding--;
    }
    let parsed;
    try { parsed = JSON.parse(reply.body.toString("utf8")); } catch { throw failure("E_CORE_UNAVAILABLE"); }
    if (reply.status !== 200) throw failure("E_CORE_UNAVAILABLE");
    if (exactKeys(parsed, ["result"]) && object(parsed.result)) return { result: parsed.result };
    if (exactKeys(parsed, ["refused"])) return hidden(); // Core's own inspection refused the bearer.
    if (exactKeys(parsed, ["error"]) && object(parsed.error) && Number.isSafeInteger(parsed.error.code)) return { error: parsed.error };
    throw failure("E_CORE_UNAVAILABLE");
  }
  return Object.freeze({ capability, handle, stats: () => Object.freeze({ outstanding }) });
}
