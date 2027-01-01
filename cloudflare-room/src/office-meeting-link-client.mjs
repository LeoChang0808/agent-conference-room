// N7-A2, default off: the gateway side of the meeting protocol (contract: tri-agent/n7-protocol-contract.md, v2). It
// holds no meeting state, record or database and decides nothing: it forwards one operation as a signed call to core's
// /internal/meeting/v1 with the bearer, the seat its own inspection saw and the room it is configured for. Core checks
// all three again. It opens no socket of its own: `transport` is node:http's request or a socket transport, always
// called with agent: false. An answer is accepted only in its exact shape (projectMeetingResult), authorityStatus passed
// through unchanged; it is information for the seat, never a capability.

import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { checkMeetingRoom, MEETING_LINK_PATH, MEETING_OPERATIONS, projectMeetingResult } from "./office-meeting-link.mjs";
import { MEETING_SEATS } from "./office-room-meeting-thread.mjs";

export const MEETING_CLIENT_LIMIT_BOUNDS = Object.freeze({ timeoutMs: 30000, maxOutstanding: 16, maxResponseBytes: 262144 });
const BEARER = /^aot_[A-Za-z0-9_-]{43}$/;
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const failure = (code, status, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });

/**
 * createMeetingLinkClient({ enabled, baseUrl, identity, limits, room, now, random, transport })
 *   -> { call(operation, { bearer, seat, input, signal }) -> result, stats() }
 * A refusal from core is thrown as { code, status[, currentVersion] }. A transport failure is E_CORE_UNAVAILABLE (503) for
 * a read and E_OUTCOME_UNKNOWN (504) for a write, whose outcome is then unknown: resend the same call to learn it.
 */
export function createMeetingLinkClient({ enabled = false, baseUrl, identity, limits, room, now = Date.now,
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
  if (!checkMeetingRoom(room)) throw new TypeError("The real-seat Test room this caller serves is required");
  if (!exactKeys(limits, Object.keys(MEETING_CLIENT_LIMIT_BOUNDS)) ||
    !Object.entries(MEETING_CLIENT_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) {
    throw new TypeError("Undecided limit: provide every meeting client limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });
  room = Object.freeze({ environment: room.environment, officeId: room.officeId, roomId: room.roomId });
  const host = url.host;
  let outstanding = 0;

  function send(body, signal) {
    const time = now(), nonce = random(16).toString("hex");
    const signature = identity.sign({ method: "POST", path: MEETING_LINK_PATH, time, nonce, body });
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
      const req = transport({ hostname: url.hostname, port: url.port || 80, method: "POST", path: MEETING_LINK_PATH,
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

  async function call(operation, { bearer, seat, input, signal } = {}) {
    if (enabled !== true) throw failure("E_FEATURE_DISABLED", 403);
    if (!Object.hasOwn(MEETING_OPERATIONS, operation) || typeof bearer !== "string" || !BEARER.test(bearer) ||
      !MEETING_SEATS.includes(seat) || !object(input)) throw failure("E_INVALID_REQUEST", 400);
    if (outstanding >= limits.maxOutstanding) throw failure("E_CORE_BUSY", 503);
    const lost = operation === "meetingRead" ? failure("E_CORE_UNAVAILABLE", 503) : failure("E_OUTCOME_UNKNOWN", 504);
    let body;
    try { body = Buffer.from(JSON.stringify({ operation, bearer, seat, room, input })); } catch { throw failure("E_INVALID_REQUEST", 400); }
    outstanding++;
    let reply;
    try {
      reply = await send(body, signal);
    } catch {
      throw lost;
    } finally {
      outstanding--;
    }
    let parsed;
    try { parsed = JSON.parse(reply.body.toString("utf8")); } catch { throw lost; }
    if (reply.status === 200 && exactKeys(parsed, ["result"])) {
      const value = projectMeetingResult(operation, parsed.result);
      if (value === null) throw lost;
      return value;
    }
    if (reply.status === 200 && exactKeys(parsed, ["refused"]) && typeof parsed.refused?.code === "string" &&
      /^E_[A-Z_]{1,48}$/.test(parsed.refused.code) && Number.isSafeInteger(parsed.refused.status)) {
      throw failure(parsed.refused.code, parsed.refused.status,
        Number.isSafeInteger(parsed.refused.currentVersion) ? { currentVersion: parsed.refused.currentVersion } : {});
    }
    if (reply.status === 503 && operation === "meetingRead") throw failure("E_CORE_UNAVAILABLE", 503);
    throw lost;
  }
  return Object.freeze({ call, stats: () => Object.freeze({ outstanding }) });
}

/**
 * meetingGateOperations({ client, inspect }) -> { meetingOpen, meetingRead, meetingContribute, meetingDecide }, each
 * (bearer, input, { signal }) -> result, as office-mcp-gateway.mjs calls a gate operation. The seat sent is this
 * request's own inspection of the bearer (core compares it again). A write whose outcome is unknown is reported as the
 * gateway's own E_GATE_TIMEOUT, so the gateway answers "Outcome unknown" rather than a refusal.
 */
export function meetingGateOperations({ client, inspect } = {}) {
  if (typeof client?.call !== "function" || typeof inspect !== "function") throw new TypeError("A meeting link client and inspect are required");
  return Object.freeze(Object.fromEntries(Object.keys(MEETING_OPERATIONS).map(operation => [operation, async (bearer, input, { signal } = {}) => {
    const seen = await inspect(bearer, { signal });
    try {
      return await client.call(operation, { bearer, seat: seen?.seat, input, signal });
    } catch (error) {
      if (error?.code === "E_OUTCOME_UNKNOWN") throw failure("E_GATE_TIMEOUT", 504);
      throw error;
    }
  }])));
}
