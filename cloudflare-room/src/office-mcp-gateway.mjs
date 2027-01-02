// The public-path MCP gateway for real-seat Test, as a request handler only.
// Default off and not imported by any runtime, server or Worker. This file
// opens no socket, binds no port, names no domain, reads no token and calls no
// provider. It holds no database credential: every credential and task
// decision goes to the injected seat gate (`inspect` plus the five task
// operations), which a later package provides.
//
// Only the MCP handshake (initialize, notifications/initialized, ping),
// tools/list and tools/call for the five task tools pass. Each request is
// checked for path, method, Host, Origin, headers, body, JSON-RPC shape,
// session, protocol version and rate before the gate is asked, and the gate
// decides again on every request. Errors leave as fixed codes only. The log
// gets a request number, a status and a fixed reason, never a header, bearer,
// session ID, body or gate result.
//
// GET /mcp (the server-to-client SSE stream) is refused with 405; whether a
// provider needs it is unresolved. Responses are plain JSON, never a stream.
//
// The kill switch is read again after every gate call; once engaged, no session
// is created and no gate answer is returned. Before any gate call, a credential
// without a live session must take a slot of the failed-authentication budget,
// so unknown credentials can never have more calls in flight than that budget
// allows, and every credential has a bound on its requests in flight.
//
// A call timeout, or an engaged kill switch, only ends the response. The gate
// gets an AbortSignal (`{ signal }`) it may use, but aborting rolls nothing back:
// a write may have committed. The client learns only that the outcome is unknown
// and recovers by sending the same request again (the same eventId), which the
// task model answers idempotently. The gateway never retries on its own.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { MEETING_DISPATCH_TOOL, MEETING_TOOLS } from "./office-meeting-mcp.mjs";

export const GATEWAY_PATH = "/mcp";
export const GATEWAY_PROTOCOL_VERSIONS = Object.freeze(["2025-06-18", "2025-11-25"]);
export const GATEWAY_LIMIT_BOUNDS = Object.freeze({
  maxBodyBytes: 65536, requestsPerMinute: 120, failedAuthPerMinute: 120, maxSessions: 64,
  maxSessionsPerCredential: 4, maxPendingPerCredential: 16, sessionIdleMs: 3600000, sessionMaxMs: 86400000,
  callTimeoutMs: 30000,
});
const SCOPES = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const EVENT_METHODS = Object.freeze(["events/list", "events/subscribe", "events/unsubscribe"]);
// Fixed local diagnostic categories for authenticated JSON-RPC -32602 responses.
// Never interpolate request keys/values, tool names, identity, message ids or transport data.
export const GATEWAY_PROTOCOL_REJECTIONS = Object.freeze([
  "initialize_params_shape", "initialize_params_version", "initialize_params_capabilities",
  "initialize_clientinfo_shape", "initialize_clientinfo_name", "initialize_clientinfo_version",
  "list_params_cursor_null", "list_params_cursor_string", "list_params_cursor_other", "list_params_keys",
  "ping_params_keys", "tool_params_shape", "tool_name_shape", "tool_unavailable",
  "events:list:-32602", "events:subscribe:-32602", "events:unsubscribe:-32602",
]);
const DUET_DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DUET_PROTOCOL_VERSIONS = [DUET_DEFAULT_PROTOCOL_VERSION, ...GATEWAY_PROTOCOL_VERSIONS];
const MINUTE = 60000;
const SESSION_ID = /^[A-Za-z0-9_-]{22}$/;
const ID = "^[A-Za-z0-9][A-Za-z0-9._-]*$";
const SAFE_ID = new RegExp(ID);
const SERVER_INFO = Object.freeze({ name: "ai-office-test-task-gateway", version: "0.1.0" });
const HEADERS = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
// Headers a client may send, and headers an edge in front may add, which are ignored and never logged.
// Anything else, a cookie or a method override included, is refused.
const ALLOWED_HEADERS = new Set(["host", "authorization", "content-type", "content-length", "accept", "accept-encoding",
  "accept-language", "user-agent", "sec-fetch-mode", "mcp-session-id", "mcp-protocol-version"]);
const EDGE_HEADERS = new Set(["cdn-loop", "x-forwarded-for", "x-forwarded-proto", "forwarded", "via", "true-client-ip",
  "x-real-ip"]);
const permitted = name => ALLOWED_HEADERS.has(name) || EDGE_HEADERS.has(name) || /^cf-[a-z0-9-]{1,40}$/.test(name);

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const keysWithin = (value, allowed) => object(value) && Object.keys(value).every(key => allowed.includes(key));
const exactKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const id = value => typeof value === "string" && value.length >= 1 && value.length <= 128 && SAFE_ID.test(value);
const cursor = value => typeof value === "string" && value.length >= 1 && value.length <= 64;

// The five tools of portable-office-task-mcp.mjs, with the same names, operations, scopes and inputs.
const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: ID };
const countSchema = min => ({ type: "integer", minimum: min, maximum: Number.MAX_SAFE_INTEGER });
const strict = (properties, check) => ({
  schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  check: value => exactKeys(value, Object.keys(properties)) && check(value),
});
export const GATEWAY_TOOLS = Object.freeze([
  ["office_task_write", "write", "office.task:write", "Submit one ai-office.write.v1 event for a task this seat may write.",
    strict({ schema: { const: "ai-office.write.v1" }, synthetic: { const: true }, taskId: idSchema, attempt: countSchema(1),
      eventId: idSchema, expectedVersion: countSchema(0), type: { type: "string", minLength: 1, maxLength: 64 },
      payload: { type: "object" } }, v => v.schema === "ai-office.write.v1" && v.synthetic === true && id(v.taskId) &&
      count(v.attempt, 1) && id(v.eventId) && count(v.expectedVersion, 0) && typeof v.type === "string" &&
      v.type.length >= 1 && v.type.length <= 64 && object(v.payload))],
  ["office_task_read", "readTask", "office.task:read", "Read one task this seat may see.",
    strict({ taskId: idSchema }, v => id(v.taskId))],
  ["office_event_read", "readEvent", "office.task:read", "Read one committed event of a task this seat may see.",
    strict({ taskId: idSchema, attempt: countSchema(1), eventId: idSchema }, v => id(v.taskId) && count(v.attempt, 1) &&
      id(v.eventId))],
  ["office_inbox_read", "readInbox", "office.inbox:read",
    "Read this seat's inbox from its last ACK, or from a page cursor this server issued.",
    strict({ cursor: { type: ["string", "null"], minLength: 1, maxLength: 64 }, limit: { type: "integer", minimum: 1, maximum: 50 } },
      v => (v.cursor === null || cursor(v.cursor)) && Number.isSafeInteger(v.limit) && v.limit >= 1 && v.limit <= 50)],
  ["office_inbox_ack", "ackInbox", "office.inbox:ack", "Acknowledge this seat's inbox up to an item it has received.",
    strict({ ackCursor: { type: "string", minLength: 1, maxLength: 64 } }, v => cursor(v.ackCursor))],
].map(([name, operation, scope, description, input]) => Object.freeze({ name, operation, scope, description, input })));

// N3, default off: Dot's two triage tools (office-room-task-request-triage.mjs), listed only with triageTools: true and
// only to Dot's seat. The input is only shape-checked here; core decides everything again in one transaction.
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
export const TRIAGE_TOOLS = Object.freeze([
  ["office_task_requests_pending", "triageList", "office.task:read",
    "List the owner's pending task requests for this room (Dot only), oldest first.", strict({}, () => true)],
  ["office_task_request_decide", "triageDecide", "office.task:write",
    "Decide one owner task request (Dot only): accept it with 1 to 3 lead tasks, created now as Dot, or decline it with a reason.", {
      schema: { type: "object", required: ["requestId", "decision"], additionalProperties: false, properties: {
        requestId: { type: "string", pattern: UUID_PATTERN }, decision: { enum: ["accept", "decline"] },
        tasks: { type: "array", minItems: 1, maxItems: 3, items: { type: "object", required: ["assignee", "title", "acceptance"],
          additionalProperties: false, properties: { assignee: { enum: ["claude", "grok"] }, title: { type: "string", minLength: 1 },
            acceptance: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", required: ["id", "check", "evidence"],
              additionalProperties: false, properties: { id: idSchema, check: { type: "string", minLength: 1 },
                evidence: { type: "string", minLength: 1 } } } } } } },
        reason: { type: "string", minLength: 1, maxLength: 400 } } },
      check: value => object(value) && typeof value.requestId === "string" && new RegExp(UUID_PATTERN).test(value.requestId) &&
        (value.decision === "accept" ? exactKeys(value, ["requestId", "decision", "tasks"]) && Array.isArray(value.tasks)
          : value.decision === "decline" && exactKeys(value, ["requestId", "decision", "reason"]) && typeof value.reason === "string"),
    }],
].map(([name, operation, scope, description, input]) => Object.freeze({ name, operation, scope, description, input, dotOnly: true })));

// N7-A2, default off: the three seats' four meeting tools (office-meeting-mcp.mjs), listed only with meetingTools: true,
// with the existing scopes only; open and decide only to Dot's seat. The gate's meeting operations forward to core's
// meeting link (office-meeting-link-client.mjs), where the room, seat, authority and phase are decided again.
const gatewayTool = ({ name, operation, scope, description, schema, check, dotOnly }) =>
  Object.freeze({ name, operation, scope, description, input: Object.freeze({ schema, check }), dotOnly });
export const MEETING_GATEWAY_TOOLS = Object.freeze(MEETING_TOOLS.map(gatewayTool));
// N7-A3, default off: Dot's dispatch tool, listed only with meetingDispatchTool: true (which needs meetingTools: true).
export const MEETING_DISPATCH_GATEWAY_TOOL = gatewayTool(MEETING_DISPATCH_TOOL);

/** Only a fixed code, its status and a current version ever leave a tool as an error. */
function toolError(error) {
  const known = typeof error?.code === "string" && /^E_[A-Z_]+$/.test(error.code) &&
    Number.isSafeInteger(error.status) && error.status >= 400 && error.status < 500;
  const body = known ? { code: error.code, status: error.status,
    ...(Number.isSafeInteger(error.currentVersion) ? { currentVersion: error.currentVersion } : {}) } : { code: "E_DENIED" };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

class Refusal extends Error {
  constructor(status, reason, extra = {}) {
    super(reason);
    Object.assign(this, { status, reason, extra });
  }
}
const refuse = (status, reason, extra) => { throw new Refusal(status, reason, extra); };
const stopped = code => Object.assign(new Error(code), { code });

/**
 * `gate` is the seat gate interface: inspect(bearer) -> { seat, scopes }, and
 * write, readTask, readEvent, readInbox, ackInbox(bearer, input).
 * `killSwitch()` is read on every request; anything but exactly false stops the gateway.
 * `allowedHost` and `bearerPattern` are the server's; `limits` must give every value in GATEWAY_LIMIT_BOUNDS.
 * `sleep(ms, signal)` bounds gate calls; `log(entry)` receives only { request, status, reason }.
 * Each gate call also gets `{ signal }`, aborted when the gateway stops waiting; it undoes nothing.
 */
export function createOfficeMcpGateway({ enabled = false, killSwitch, gate, allowedHost, bearerPattern, limits, now, sleep,
  log = () => {}, random = size => randomBytes(size), events, triageTools = false, meetingTools = false,
  meetingDispatchTool = false, duetTransport } = {}) {
  if (duetTransport !== undefined && typeof duetTransport !== "function") throw new TypeError("Invalid Duet transport");
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof sleep !== "function" ||
    typeof log !== "function" || typeof random !== "function") {
    throw new TypeError("A kill switch, clock, sleep, log and randomness are required");
  }
  if (typeof gate?.inspect !== "function" || !GATEWAY_TOOLS.every(tool => typeof gate[tool.operation] === "function")) {
    throw new TypeError("A seat gate with inspect and the five task operations is required");
  }
  if (triageTools !== false && (triageTools !== true || !TRIAGE_TOOLS.every(tool => typeof gate[tool.operation] === "function"))) {
    throw new TypeError("triageTools must be false, or true with a gate that has the triage operations");
  }
  if (meetingTools !== false && (meetingTools !== true || !MEETING_GATEWAY_TOOLS.every(tool => typeof gate[tool.operation] === "function"))) {
    throw new TypeError("meetingTools must be false, or true with a gate that has the meeting operations");
  }
  if (meetingDispatchTool !== false && (meetingDispatchTool !== true || meetingTools !== true || triageTools !== true ||
    typeof gate.meetingDispatch !== "function")) {
    throw new TypeError("meetingDispatchTool must be false, or true with meetingTools, triageTools and a gate that has meetingDispatch");
  }
  const allTools = [...GATEWAY_TOOLS, ...(triageTools === true ? TRIAGE_TOOLS : []), ...(meetingTools === true ? MEETING_GATEWAY_TOOLS : []),
    ...(meetingDispatchTool === true ? [MEETING_DISPATCH_GATEWAY_TOOL] : [])];
  // Optional MCP Events (office-mcp-events-route.mjs). Absent: this gateway behaves exactly as without it.
  if (events !== undefined && (typeof events?.capability !== "function" || typeof events?.handle !== "function")) {
    throw new TypeError("events must be an MCP Events route with capability and handle");
  }
  if (typeof allowedHost !== "string" || !/^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(allowedHost) ||
    !(bearerPattern instanceof RegExp) || !bearerPattern.source.startsWith("^") || !bearerPattern.source.endsWith("$") ||
    bearerPattern.flags !== "") {
    throw new TypeError("The server must fix the expected Host and an anchored bearer pattern");
  }
  if (!exactKeys(limits, Object.keys(GATEWAY_LIMIT_BOUNDS)) ||
    !Object.entries(GATEWAY_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max) ||
    limits.sessionIdleMs > limits.sessionMaxMs || limits.maxSessionsPerCredential > limits.maxSessions) {
    throw new TypeError("Undecided limit: provide every gateway limit explicitly, within its bound");
  }
  limits = Object.freeze({ ...limits });

  const sessions = new Map();
  const windows = new Map();
  const pending = new Map();
  let failed = { window: -1, count: 0 }, requests = 0, unknownInFlight = 0;

  const digestOf = bearer => createHash("sha256").update(bearer, "utf8").digest();
  const off = () => {
    let engaged;
    try {
      engaged = killSwitch() !== false;
    } catch {
      engaged = true;
    }
    if (enabled !== true || engaged) {
      sessions.clear();
      return true;
    }
    return false;
  };
  const windowOf = at => Math.floor(at / MINUTE);
  function noteFailedAuth(at) {
    if (failed.window !== windowOf(at)) failed = { window: windowOf(at), count: 0 };
    failed.count++;
  }
  const failedNow = at => failed.window === windowOf(at) ? failed.count : 0;
  const hasLive = digest => [...sessions.values()].some(session => timingSafeEqual(session.digest, digest));
  function limited(key, at) {
    const window = windowOf(at);
    // Old windows are dropped, so the map holds at most one entry per recent credential.
    for (const [other, value] of windows) if (value.window !== window) windows.delete(other);
    const entry = windows.get(key);
    // Only admitted credentials reach here, but the map is bounded in its own right too.
    if (!entry && windows.size >= limits.failedAuthPerMinute + limits.maxSessions) return true;
    const next = entry ? entry.count + 1 : 1;
    windows.set(key, { window, count: next });
    return next > limits.requestsPerMinute;
  }
  function expire(at) {
    for (const [key, session] of sessions) {
      if (at - session.usedAt >= limits.sessionIdleMs || at - session.createdAt >= limits.sessionMaxMs) sessions.delete(key);
    }
  }

  /**
   * A gate call that cannot hold the request longer than callTimeoutMs. On timeout
   * its signal is aborted; whatever the gate already did stands.
   */
  async function bounded(call) {
    const timer = new AbortController(), cancel = new AbortController();
    const timeout = Promise.resolve(sleep(limits.callTimeoutMs, timer.signal)).then(() => {
      if (timer.signal.aborted) return;
      cancel.abort();
      throw stopped("E_GATE_TIMEOUT");
    });
    try {
      return await Promise.race([Promise.resolve().then(() => call(cancel.signal)), timeout]);
    } finally {
      timer.abort();
    }
  }
  /** After any wait: an engaged kill switch ends the request with no session and no answer. */
  const stillOn = (reason, extra) => { if (off()) refuse(503, reason, extra); };

  function headerChecks(request) {
    const { method, path, headers } = request;
    if (path !== GATEWAY_PATH) refuse(404, "path");
    if (method === "GET") refuse(405, "sse_unresolved", { allow: true });
    if (method !== "POST" && method !== "DELETE") refuse(405, "method", { allow: true });
    if (!object(headers)) refuse(400, "headers");
    for (const [name, value] of Object.entries(headers)) {
      if (name !== name.toLowerCase() || typeof value !== "string" || value.length > 4096) refuse(400, "headers");
    }
    // Sec-Fetch-Site is browser-site evidence; server-side Node fetch may still send Sec-Fetch-Mode.
    if (headers.origin !== undefined || headers["sec-fetch-site"] !== undefined) refuse(403, "origin");
    if (Object.keys(headers).some(name => !permitted(name))) refuse(400, "header_not_allowed");
    if (headers.host !== allowedHost) refuse(421, "host");
    const match = /^Bearer ([^\s]+)$/.exec(headers.authorization ?? "");
    if (!match || !bearerPattern.test(match[1])) refuse(401, "bearer_format");
    return match[1];
  }

  function parse(request) {
    const type = request.headers["content-type"];
    if (!/^application\/json(;\s*charset=utf-8)?$/i.test(type ?? "")) refuse(415, "content_type");
    const accept = (request.headers.accept ?? "").split(",").map(part => part.split(";")[0].trim().toLowerCase());
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) refuse(406, "accept");
    const body = request.body;
    if (!(body instanceof Uint8Array) || body.length === 0) refuse(400, "body");
    if (body.length > limits.maxBodyBytes) refuse(413, "body_size");
    let message;
    try {
      message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      refuse(400, "parse", { rpc: { id: null, code: -32700, message: "Parse error" } });
    }
    // One message per request; batches and client responses are refused.
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
      !keysWithin(message, ["jsonrpc", "id", "method", "params"]) ||
      (Object.hasOwn(message, "params") && !object(message.params)) ||
      (Object.hasOwn(message, "id") && !(typeof message.id === "string" && message.id.length <= 128 ||
        Number.isSafeInteger(message.id)))) {
      refuse(400, "rpc_shape", { rpc: { id: null, code: -32600, message: "Invalid Request" } });
    }
    return message;
  }

  function sessionFor(request, digest, at) {
    const key = request.headers["mcp-session-id"];
    if (key === undefined) return undefined;
    if (!SESSION_ID.test(key)) refuse(400, "session_format");
    const session = sessions.get(key);
    if (!session) refuse(404, "session_unknown");
    // A session belongs to the credential that opened it.
    if (!timingSafeEqual(session.digest, digest)) refuse(404, "session_unknown");
    if (request.headers["mcp-protocol-version"] !== session.version) refuse(400, "protocol_version");
    session.usedAt = at;
    return { key, session };
  }

  const reply = (status, body, extra = {}) => ({ status, headers: { ...HEADERS, ...(body === undefined ? {} :
    { "content-type": "application/json" }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = (message, value, extra) => reply(200, { jsonrpc: "2.0", id: message.id, result: value }, extra);
  const rpcError = (message, code, text) => reply(200, { jsonrpc: "2.0", id: message.id, error: { code, message: text } });

  async function dispatch(request, bearer, digest, at, seen) {
    if (request.method === "DELETE") {
      const found = sessionFor(request, digest, at);
      if (!found) refuse(400, "session_missing");
      sessions.delete(found.key);
      return [reply(204), "session_closed"];
    }
    const message = parse(request);
    // Only the authenticated Claude seat in the opt-in Test entry point. No seat, token,
    // headers or Core client crosses into the SDK. All admission budgets remain above dispatch.
    if (duetTransport && seen.seat === "claude") {
      if (request.headers["mcp-session-id"] !== undefined) refuse(400, "session_format");
      const version = request.headers["mcp-protocol-version"];
      if (version !== undefined && !DUET_PROTOCOL_VERSIONS.includes(version)) {
        refuse(400, "protocol_version");
      }
      if (message.method === "initialize") {
        if (!Object.hasOwn(message, "id")) refuse(400, "initialize_state");
        const rejected = initializeRejection(message.params);
        if (rejected) return [rpcError(message, -32602, "Invalid params"), rejected];
        if (!DUET_PROTOCOL_VERSIONS.includes(message.params.protocolVersion) ||
            (version && message.params.protocolVersion !== version)) refuse(400, "protocol_version");
      }
      if (message.method === "notifications/initialized") {
        if (Object.hasOwn(message, "id") || !keysWithin(message.params ?? {}, ["_meta"])) refuse(400, "notification");
      } else if (!Object.hasOwn(message, "id")) refuse(400, "notification");
      if (!["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"].includes(message.method)) {
        return [rpcError(message, -32601, "Method not found"), "method"];
      }
      let invoked = false;
      const response = await duetTransport(message, version ?? (message.method === "initialize"
        ? message.params.protocolVersion : DUET_DEFAULT_PROTOCOL_VERSION), SERVER_INFO, async () => {
        if (invoked || !["tools/list", "tools/call"].includes(message.method)) refuse(500, "internal");
        invoked = true;
        stillOn("off_during_call");
        if (now() >= seen.expiresAt) refuse(401, "unauthenticated");
        return dispatchTool(message, bearer, seen);
      });
      stillOn("off_during_call", { unknown: invoked });
      return [{ ...response, headers: { ...HEADERS, ...response.headers } }, "duet_sdk"];
    }
    const found = sessionFor(request, digest, at);
    const { method } = message;
    const notification = !Object.hasOwn(message, "id");

    if (method === "initialize") {
      if (found || notification) refuse(400, "initialize_state");
      const params = message.params;
      const initRejected = initializeRejection(params);
      if (initRejected !== null) {
        return [rpcError(message, -32602, "Invalid params"), initRejected];
      }
      const held = [...sessions.values()].filter(session => timingSafeEqual(session.digest, digest)).length;
      if (sessions.size >= limits.maxSessions || held >= limits.maxSessionsPerCredential) refuse(429, "session_limit");
      const version = GATEWAY_PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion
        : GATEWAY_PROTOCOL_VERSIONS.at(-1);
      const key = Buffer.from(random(16)).toString("base64url");
      if (!SESSION_ID.test(key) || sessions.has(key)) refuse(500, "session_id");
      sessions.set(key, { digest, version, initialized: false, createdAt: at, usedAt: at });
      let advertised = false;
      try { advertised = events !== undefined && events.capability(seen) !== undefined; } catch { advertised = false; }
      return [result(message, { protocolVersion: version, capabilities: advertised ? { tools: {}, events: {} } : { tools: {} },
        serverInfo: SERVER_INFO }, { "mcp-session-id": key }), "initialize"];
    }
    if (!found) refuse(400, "session_missing");
    const { session } = found;
    if (method === "notifications/initialized") {
      if (!notification || Object.keys(message.params ?? {}).some(key => key !== "_meta")) refuse(400, "notification");
      session.initialized = true;
      return [reply(202), "initialized"];
    }
    if (notification) refuse(400, "notification");
    if (method === "ping") {
      if (Object.keys(message.params ?? {}).some(key => key !== "_meta")) return [rpcError(message, -32602, "Invalid params"), "ping_params_keys"];
      return [result(message, {}), "ping"];
    }
    if (events !== undefined && EVENT_METHODS.includes(method)) {
      if (!session.initialized) return [rpcError(message, -32600, "Not initialized"), "not_initialized"];
      let answer;
      try {
        // The route gets this request's inspection, a recheck of the same bearer, and the bearer itself for a route
        // that forwards to core (office-mcp-events-core-client.mjs), as tool calls do; it decides everything else.
        answer = await bounded(signal => events.handle({ seen, method, params: message.params, signal, bearer,
          revalidate: () => bounded(inner => gate.inspect(bearer, { signal: inner })) }));
      } catch (error) {
        if (error?.code === "E_GATE_TIMEOUT") refuse(504, "events_timeout", { unknown: true });
        stillOn("off_during_call", { unknown: true });
        return [rpcError(message, -32603, "Internal error"), "events_error"];
      }
      stillOn("off_during_call", { unknown: true });
      const name = "events:" + method.slice("events/".length);
      if (object(answer) && object(answer.result)) return [result(message, answer.result), name];
      const code = Number.isSafeInteger(answer?.error?.code) ? answer.error.code : -32603;
      const reason = typeof answer?.error?.data?.reason === "string" && /^[a-z_]{1,40}$/.test(answer.error.data.reason)
        ? answer.error.data.reason : undefined;
      return [reply(200, { jsonrpc: "2.0", id: message.id, error: { code, message: typeof answer?.error?.message === "string" &&
        answer.error.message.length <= 64 ? answer.error.message : "Internal error", ...(reason ? { data: { reason } } : {}) } }),
      name + ":" + code];
    }
    if (method !== "tools/list" && method !== "tools/call") return [rpcError(message, -32601, "Method not found"), "method"];
    if (!session.initialized) return [rpcError(message, -32600, "Not initialized"), "not_initialized"];
    return dispatchTool(message, bearer, seen, found);
  }

  async function dispatchTool(message, bearer, seen, found) {
    const { method } = message;
    // This request's own inspection decides the scopes; a session never keeps a scope the credential lost.
    const scopes = SCOPES.filter(scope => seen.scopes.includes(scope));
    const tools = allTools.filter(tool => scopes.includes(tool.scope) && (!tool.dotOnly || seen.seat === "dot"));
    if (method === "tools/list") {
      if (Object.keys(message.params ?? {}).some(key => key !== "_meta")) {
        const params = message.params;
        const reason = !Object.hasOwn(params, "cursor") ? "list_params_keys" : params.cursor === null ? "list_params_cursor_null"
          : typeof params.cursor === "string" ? "list_params_cursor_string" : "list_params_cursor_other";
        return [rpcError(message, -32602, "Invalid params"), reason];
      }
      return [result(message, { tools: tools.map(({ name, description, input }) =>
        ({ name, description, inputSchema: input.schema })) }), "tools/list"];
    }
    const params = message.params;
    const validShape = keysWithin(params, ["name", "arguments", "_meta"]);
    const tool = validShape && tools.find(item => item.name === params.name);
    if (!tool) return [rpcError(message, -32602, "Unknown tool"), !validShape ? "tool_params_shape"
      : typeof params.name !== "string" ? "tool_name_shape" : "tool_unavailable"];
    if (!tool.input.check(params.arguments)) {
      return [result(message, toolError({ code: "E_INVALID_REQUEST", status: 400 })), "tool_input:" + tool.name];
    }
    let value;
    try {
      value = await bounded(signal => gate[tool.operation](bearer, params.arguments, { signal }));
    } catch (error) {
      // The operation may have committed: say only that the outcome is unknown.
      if (error?.code === "E_GATE_TIMEOUT") refuse(504, "tool_timeout", { unknown: true });
      stillOn("off_during_call", { unknown: true });
      if (error?.code === "E_UNAUTHENTICATED") {
        if (found) sessions.delete(found.key);
        refuse(401, "tool_unauthenticated");
      }
      return [result(message, toolError(error)), "tool_error:" + tool.name];
    }
    stillOn("off_during_call", { unknown: true });
    return [result(message, { content: [{ type: "text", text: JSON.stringify(value) }] }), "tool:" + tool.name];
  }

  /**
   * One HTTP request, already read: { method, path, headers (lower-case names, string
   * values), body (Uint8Array or undefined) }. Returns { status, headers, body }.
   */
  async function handle(request) {
    const number = ++requests;
    let response, reason;
    try {
      if (off()) refuse(503, "off");
      const bearer = headerChecks(request);
      const at = now();
      expire(at);
      const digest = digestOf(bearer), key = digest.toString("base64url");
      // A credential without a live session needs a slot of the failed-authentication budget;
      // the slots still in flight count against it, so concurrent unknown credentials cannot pile up.
      const unknown = !hasLive(digest);
      if (unknown && failedNow(at) + unknownInFlight >= limits.failedAuthPerMinute) refuse(429, "auth_rate");
      if ((pending.get(key) ?? 0) >= limits.maxPendingPerCredential) refuse(429, "pending");
      if (limited(key, at)) refuse(429, "rate");
      pending.set(key, (pending.get(key) ?? 0) + 1);
      let reserved = unknown;
      if (reserved) unknownInFlight++;
      const release = () => {
        if (reserved) unknownInFlight--;
        reserved = false;
      };
      try {
        // Every request is authenticated again before anything else happens.
        let seen;
        try {
          seen = await bounded(signal => gate.inspect(bearer, { signal }));
          if (!object(seen) || typeof seen.seat !== "string" || !Array.isArray(seen.scopes) ||
              (duetTransport && seen.seat === "claude" && (!Number.isSafeInteger(seen.expiresAt) || now() >= seen.expiresAt))) throw stopped("E_UNAUTHENTICATED");
        } catch (error) {
          release();
          if (error?.code === "E_GATE_TIMEOUT") refuse(504, "gate_timeout");
          stillOn("off_during_call");
          noteFailedAuth(at);
          // A credential that no longer holds ends its sessions.
          for (const [other, session] of sessions) if (timingSafeEqual(session.digest, digest)) sessions.delete(other);
          refuse(401, "unauthenticated");
        }
        release();
        stillOn("off_during_call");
        [response, reason] = await dispatch(request, bearer, digest, at, seen);
      } finally {
        release();
        const left = pending.get(key) - 1;
        if (left > 0) pending.set(key, left);
        else pending.delete(key);
      }
    } catch (error) {
      if (!(error instanceof Refusal)) {
        [response, reason] = [reply(500, { error: "Request refused" }), "internal"];
      } else {
        reason = error.reason;
        const extra = error.extra.allow ? { allow: "POST, DELETE" } : {};
        if (error.status === 401) extra["www-authenticate"] = "Bearer";
        response = error.extra.rpc
          ? reply(error.status, { jsonrpc: "2.0", id: error.extra.rpc.id, error: { code: error.extra.rpc.code, message: error.extra.rpc.message } })
          : reply(error.status, { error: error.extra.unknown ? "Outcome unknown" : "Request refused" }, extra);
      }
    }
    try {
      log(Object.freeze({ request: number, status: response.status, reason }));
    } catch {
      // Logging never changes the answer.
    }
    return response;
  }

  return Object.freeze({ handle, sessionCount: () => sessions.size,
    /** Counts only, for tests and health checks; no key, digest or session ID. */
    stats: () => Object.freeze({ sessions: sessions.size, pending: [...pending.values()].reduce((a, b) => a + b, 0),
      unknownInFlight, windows: windows.size }) });
}

// Metadata from the negotiated MCP Implementation schema is inert: validate
// bounded shape only, never log, retain, render, resolve, or dereference it.
// 2025-06-18 permits title; 2025-11-25 adds description, websiteUrl, icons.
// Existing body caps also apply to the aggregate request.
const metadataString = (v, limit) => typeof v === "string" && v.length <= limit;
function metadataUrl(value, { icon = false } = {}) {
  if (!metadataString(value, icon ? 8192 : 2048) || value.length === 0) return false;
  if (icon && /^data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const data = value.slice(value.indexOf(",") + 1);
    return data.length % 4 === 0;
  }
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}
function implementationIcons(value) {
  return Array.isArray(value) && value.length <= 4 && value.every(icon =>
    keysWithin(icon, ["src", "mimeType", "sizes", "theme"]) && metadataUrl(icon.src, { icon: true }) &&
    (!Object.hasOwn(icon, "mimeType") || metadataString(icon.mimeType, 128) && /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(icon.mimeType)) &&
    (!Object.hasOwn(icon, "sizes") || Array.isArray(icon.sizes) && icon.sizes.length <= 8 &&
      icon.sizes.every(size => metadataString(size, 24) && /^(?:any|[1-9][0-9]{0,5}x[1-9][0-9]{0,5})$/.test(size))) &&
    (!Object.hasOwn(icon, "theme") || icon.theme === "light" || icon.theme === "dark"));
}
function initializeRejection(params) {
  if (!keysWithin(params, ["protocolVersion", "capabilities", "clientInfo", "_meta"])) return "initialize_params_shape";
  if (typeof params.protocolVersion !== "string" || params.protocolVersion.length > 32) return "initialize_params_version";
  if (!object(params.capabilities)) return "initialize_params_capabilities";
  const value = params.clientInfo;
  const version = GATEWAY_PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion
    : GATEWAY_PROTOCOL_VERSIONS.at(-1);
  const modern = version === "2025-11-25";
  if (!keysWithin(value, modern ? ["name", "version", "title", "description", "websiteUrl", "icons"] : ["name", "version", "title"])) return "initialize_clientinfo_shape";
  if (typeof value.name !== "string" || value.name.length > 128) return "initialize_clientinfo_name";
  if (typeof value.version !== "string" || value.version.length > 64) return "initialize_clientinfo_version";
  if ((Object.hasOwn(value, "title") && !metadataString(value.title, 128)) ||
      (Object.hasOwn(value, "description") && !metadataString(value.description, 1024)) ||
      (Object.hasOwn(value, "websiteUrl") && !metadataUrl(value.websiteUrl)) ||
      (Object.hasOwn(value, "icons") && !implementationIcons(value.icons))) return "initialize_clientinfo_shape";
  // Limit this entire optional metadata object independently of HTTP body caps.
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 12288) return "initialize_clientinfo_shape";
  return null;
}

/**
 * A Node `request` listener around `handle`. It reads at most maxBodyBytes within
 * bodyTimeoutMs, refuses chunked or duplicate-critical-header requests, and never
 * listens itself: whoever creates the server decides where it binds.
 */
export function createGatewayNodeListener(gateway, { maxBodyBytes, bodyTimeoutMs, maxHeaderCount, log = () => {} } = {}) {
  if (typeof gateway?.handle !== "function" || !count(maxBodyBytes, 1) || maxBodyBytes > GATEWAY_LIMIT_BOUNDS.maxBodyBytes ||
    !count(bodyTimeoutMs, 1) || bodyTimeoutMs > 60000 || !count(maxHeaderCount, 1) || maxHeaderCount > 64) {
    throw new TypeError("A gateway and explicit body, time and header limits are required");
  }
  const single = new Set(["host", "authorization", "content-type", "content-length", "mcp-session-id",
    "mcp-protocol-version", "origin", "sec-fetch-site", "transfer-encoding", "cookie"]);
  const send = (res, { status, headers, body }) => {
    res.writeHead(status, headers);
    res.end(body);
  };
  const refused = status => ({ status, headers: { ...HEADERS, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ error: "Request refused" }) });

  return async function listener(req, res) {
    const raw = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
    const names = raw.filter((_, index) => index % 2 === 0).map(name => String(name).toLowerCase());
    if (names.length > maxHeaderCount || names.filter(name => single.has(name)).length !==
      new Set(names.filter(name => single.has(name))).size) {
      req.resume?.();
      try { log({ status: 400, reason: "headers" }); } catch {}
      return send(res, refused(400));
    }
    const headers = {};
    for (let index = 0; index < raw.length; index += 2) headers[String(raw[index]).toLowerCase()] = String(raw[index + 1]);
    if (headers["transfer-encoding"] !== undefined) {
      req.resume?.();
      return send(res, refused(411));
    }
    let body;
    if (req.method === "POST") {
      const declared = headers["content-length"];
      if (!/^[0-9]{1,6}$/.test(declared ?? "")) {
        req.resume?.();
        return send(res, refused(411));
      }
      if (Number(declared) > maxBodyBytes) {
        req.resume?.();
        return send(res, refused(413));
      }
      try {
        body = await readBody(req, Number(declared), bodyTimeoutMs);
      } catch (error) {
        req.destroy?.();
        if (error.code !== "E_BODY_TIMEOUT") { try { log({ status: 400, reason: "body" }); } catch {} }
        return send(res, refused(error.code === "E_BODY_TIMEOUT" ? 408 : 400));
      }
    } else {
      req.resume?.();
    }
    delete headers["content-length"];
    delete headers.connection;
    send(res, await gateway.handle({ method: req.method, path: req.url, headers, body }));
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
      req.removeListener?.("data", onData);
      req.removeListener?.("end", onEnd);
      req.removeListener?.("error", onError);
      if (error) reject(error);
      else resolve(value);
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > expected) return finish(stopped("E_BODY_SIZE"));
      chunks.push(chunk);
    };
    const onEnd = () => size === expected ? finish(null, Buffer.concat(chunks)) : finish(stopped("E_BODY_SIZE"));
    const onError = () => finish(stopped("E_BODY_READ"));
    const timer = setTimeout(() => finish(stopped("E_BODY_TIMEOUT")), timeoutMs);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}
