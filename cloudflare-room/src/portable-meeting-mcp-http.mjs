// Loopback-only synthetic HTTP binding for the official Streamable HTTP SDK.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { isInitializeRequest, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { SCOPES } from "./core.mjs";
import { createPortableMeetingMcp } from "./portable-meeting-mcp.mjs";
import { createPortableOfficeTaskMcp } from "./portable-office-task-mcp.mjs";

const PATH = "/mcp";
const BODY_LIMIT = 64 * 1024;
const REQUEST_MS = 4000;
const MAX_SESSIONS = 16;
const MAX_ACTIVE = 16;
const SESSION_MS = 5 * 60_000;
const SESSION_ID = /^[a-f0-9-]{36}$/;
const JSON_TYPE = /^application\/json(?:;\s*charset=utf-8)?$/i;
const PUBLIC_ERROR = "Request denied or invalid state";
// Only with the explicit officeTasks option: a synthetic seat credential, never passed to resolveContext.
const SEAT_BEARER = /^Bearer (syn-seat_[A-Za-z0-9_-]{43})$/;
const TOOL_ERROR = /^\{"code":"E_[A-Z_]+"(?:,"status":4[0-9]{2}(?:,"currentVersion":(?:0|[1-9][0-9]{0,15}))?)?\}$/;

class HttpError extends Error {
  constructor(status) { super(PUBLIC_ERROR); this.status = status; }
}
const denied = status => { throw new HttpError(status); };

function header(req, name) {
  const values = req.headersDistinct[name];
  if (values && values.length !== 1) denied(400);
  return values?.[0];
}

function send(res, status, json, extra = {}) {
  const body = json === undefined ? "" : JSON.stringify(json);
  res.writeHead(status, {
    "Cache-Control": "no-store", "Connection": "close", "X-Content-Type-Options": "nosniff",
    ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
    ...extra,
  });
  res.end(body);
}

function readBody(req, signal) {
  if (signal.aborted) denied(408);
  if (Number(header(req, "content-length")) > BODY_LIMIT) denied(413);
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    function finish(error, parsed) {
      req.pause();
      req.off("data", data);
      req.off("end", end);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(parsed);
    }
    function abort() { finish(new HttpError(408)); }
    function data(chunk) {
      size += chunk.length;
      if (size > BODY_LIMIT) finish(new HttpError(413));
      else parts.push(chunk);
    }
    function end() {
      try {
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, size)));
        if (!value || typeof value !== "object" || Array.isArray(value)) denied(400);
        finish(undefined, value);
      } catch { finish(new HttpError(400)); }
    }
    signal.addEventListener("abort", abort, { once: true });
    req.on("data", data).once("end", end);
  });
}

/**
 * resolveContext receives only the opaque Authorization header and an abort
 * signal. It must consult trusted server state and return a stable issued context.
 * No authorization data is passed to the SDK or derived from the session ID.
 */
export function createPortableMeetingMcpHttp({
  enabled = false, meeting, contexts, resolveContext, environment, officeId, roomPartition, officeTasks,
} = {}) {
  if (enabled === true && (environment !== "test" || typeof officeId !== "string" ||
      typeof roomPartition !== "string" || typeof meeting?.agent !== "function" ||
      typeof contexts?.resolve !== "function" || typeof resolveContext !== "function")) {
    throw new TypeError("Fixed synthetic test scope, meeting and trusted resolver required");
  }
  // Opt-in, default absent: the seat gate of this same synthetic room. Without it nothing below changes.
  if (officeTasks !== undefined && typeof officeTasks?.gate?.inspect !== "function") {
    throw new TypeError("The office task tools need the seat gate of this room");
  }

  const sessions = new Map();
  let active = 0, origin, starting, closing;

  async function discard(session) {
    if (sessions.get(session.id) !== session) return;
    sessions.delete(session.id);
    await session.server.close();
  }

  async function handle(req, res, signal, owned) {
    if (header(req, "host") !== new URL(origin).host) denied(403);
    const requestOrigin = header(req, "origin");
    if (requestOrigin !== undefined && requestOrigin !== origin) denied(403);
    if (req.url !== PATH) denied(404);
    // GET/SSE resumption is optional. This binding only serves JSON POST and DELETE.
    if (!["POST", "DELETE"].includes(req.method)) {
      return send(res, 405, { error: PUBLIC_ERROR }, { Allow: "POST, DELETE" });
    }

    const credential = header(req, "authorization");
    if (!credential || credential.length > 1024) denied(401);
    const headers = new Headers();
    for (const name of ["accept", "mcp-protocol-version", "mcp-session-id"]) {
      const value = header(req, name);
      if (value !== undefined) headers.set(name, value);
    }

    let body;
    if (req.method === "POST") {
      const type = header(req, "content-type");
      if (!JSON_TYPE.test(type ?? "") || header(req, "content-encoding") !== undefined) denied(415);
      headers.set("content-type", type);
      body = await readBody(req, signal);
    } else if (req.headers["transfer-encoding"] || Number(header(req, "content-length") ?? 0) !== 0) {
      denied(400);
    }
    if (signal.aborted || closing) denied(408);

    let context, principal, scopes, build, seat;
    const seatBearer = officeTasks && SEAT_BEARER.exec(credential)?.[1];
    if (seatBearer) {
      // Opens or keeps a session only; every tool call is decided again under the room lock.
      try { seat = await officeTasks.gate.inspect(seatBearer); } catch { denied(401); }
      if (signal.aborted || closing) denied(408);
      context = "seat:" + createHash("sha256").update(seatBearer).digest("hex");
      scopes = seat.scopes.join(" ");
      build = () => createPortableOfficeTaskMcp({ gate: officeTasks.gate, bearer: seatBearer, scopes: [...seat.scopes] });
    } else {
      try {
        context = await resolveContext(credential, { signal });
        principal = context && contexts.resolve(context);
      } catch { denied(401); }
      if (signal.aborted || closing) denied(408);
      if (!principal) denied(401);
      if (principal.kind !== "agent" || principal.environment !== environment ||
          principal.officeId !== officeId || principal.roomId !== roomPartition ||
          !principal.scopes.some(scope => SCOPES.includes(scope))) denied(403);
      scopes = SCOPES.filter(scope => principal.scopes.includes(scope)).join(" ");
      build = () => createPortableMeetingMcp({ meeting, contexts, context, environment, officeId, roomPartition });
    }
    const id = header(req, "mcp-session-id");
    const existing = id && SESSION_ID.test(id) ? sessions.get(id) : undefined;
    if (id !== undefined && (!existing || existing.context !== context || existing.scopes !== scopes ||
        performance.now() >= existing.expires)) denied(404);
    if (existing?.busy) denied(429);

    if (req.method === "DELETE" && !existing) denied(400);

    let session = existing;
    if (!session) {
      if (!isInitializeRequest(body)) denied(400);
      for (const expired of sessions.values()) {
        if (!expired.busy && performance.now() >= expired.expires) await discard(expired);
      }
      if (signal.aborted || closing) denied(408);
      if (sessions.size >= MAX_SESSIONS) denied(429);
      const id = randomUUID();
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => id,
        enableJsonResponse: true, keepAliveMs: 0, maxRequestBodySize: BODY_LIMIT });
      const server = build();
      session = { id, server, transport, context, scopes, seat: Boolean(seatBearer), expires: performance.now() + SESSION_MS,
        busy: true };
      sessions.set(id, session);
    }
    session.busy = true;
    owned.session = session;
    try {
      if (!existing) await session.server.connect(session.transport);
      if (signal.aborted) denied(408);
      const response = await session.transport.handleRequest(
        new Request(origin + PATH, { method: req.method, headers, signal }), { parsedBody: body });
      const sessionHeader = response.headers.get("mcp-session-id");
      let result;
      if (response.body) {
        if (!JSON_TYPE.test(response.headers.get("content-type") ?? "")) {
          await response.body.cancel();
          denied(500);
        }
        result = await response.json();
        // SDK validation messages may include caller-controlled arguments.
        if (result.error) result.error = { code: result.error.code, message: PUBLIC_ERROR };
        // A seat tool may return its own fixed error code; anything else is replaced.
        const fixed = session.seat && result.result?.content?.length === 1 && result.result.content[0].type === "text" &&
          TOOL_ERROR.test(result.result.content[0].text);
        if (result.result?.isError && !fixed) {
          result.result = { isError: true, content: [{ type: "text", text: PUBLIC_ERROR }] };
        } else if (result.result?.isError) {
          result.result = { isError: true, content: [{ type: "text", text: result.result.content[0].text }] };
        }
      }
      if (signal.aborted) denied(408);
      if (!existing && sessionHeader !== session.id) denied(400);
      send(res, response.status, result, sessionHeader === session.id ? { "Mcp-Session-Id": session.id } : {});
    } finally {
      session.busy = false;
      if (signal.aborted || req.method === "DELETE" || (!existing && !session.transport.sessionId)) {
        await discard(session);
      }
    }
  }

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 2000, requestTimeout: 5000,
    connectionsCheckingInterval: 500 }, (req, res) => {
    if (active >= MAX_ACTIVE || closing) return send(res, 503, { error: PUBLIC_ERROR });
    active++;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      if (!res.writableEnded && !res.destroyed) send(res, 408, { error: PUBLIC_ERROR });
    }, REQUEST_MS);
    const owned = {};
    res.once("close", () => {
      if (!res.writableEnded) controller.abort();
      if (controller.signal.aborted && owned.session) void discard(owned.session).catch(() => {});
    });
    req.on("error", () => controller.abort());
    void handle(req, res, controller.signal, owned).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      send(res, error instanceof HttpError ? error.status : 500, { error: PUBLIC_ERROR });
    }).finally(() => {
      clearTimeout(timeout);
      active--;
    });
  });
  server.maxConnections = MAX_ACTIVE * 2;

  return Object.freeze({
    async start() {
      if (enabled !== true) throw new Error("Synthetic MCP HTTP is disabled");
      if (starting || closing) throw new Error("MCP HTTP already started or closed");
      starting = once(server, "listening").then(() => {
        origin = `http://127.0.0.1:${server.address().port}`;
        return origin + PATH;
      });
      server.listen(0, "127.0.0.1");
      return starting;
    },
    close() {
      closing ??= Promise.resolve(starting).catch(() => {}).then(async () => {
        const listener = new Promise((resolve, reject) => server.close(error => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        }));
        server.closeAllConnections();
        await Promise.all([listener, ...[...sessions.values()].map(discard)]);
      });
      return closing;
    },
  });
}
