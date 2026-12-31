// Local synthetic HTTP transport. The caller supplies the fixed room gate and
// a trusted resolver. This module never builds a principal from HTTP input.
import { once } from "node:events";
import { createServer } from "node:http";

const ROUTES = new Map([
  ["/v1/tasks/write", ["write", ["schema", "synthetic", "taskId", "attempt", "eventId", "expectedVersion", "type", "payload"]]],
  ["/v1/tasks/read", ["readTask", ["taskId"]]],
  ["/v1/events/read", ["readEvent", ["taskId", "attempt", "eventId"]]],
  ["/v1/inbox/read", ["readInbox", ["cursor", "limit"]]],
  ["/v1/inbox/ack", ["ackInbox", ["ackCursor"]]],
]);
const HEALTH = new Set(["/healthz", "/readyz"]);
const MAX_BODY = 16 * 1024;
const BODY_TIMEOUT = 2000;
const PUBLIC_ERRORS = new Map([
  [400, "invalid_request"], [403, "forbidden"], [404, "not_found"], [409, "conflict"],
  [413, "payload_too_large"], [429, "rate_limited"],
]);

class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function reply(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Connection": "close",
    ...headers,
  });
  res.end(json);
}

function readJson(req) {
  const types = req.headersDistinct["content-type"];
  if (types?.length !== 1 || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(types[0]) ||
      req.headers["content-encoding"] !== undefined) {
    throw new RequestError(415, "unsupported_media_type");
  }
  if (Number(req.headers["content-length"]) > MAX_BODY) throw new RequestError(413, "payload_too_large");

  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => stop(new RequestError(408, "request_timeout")), BODY_TIMEOUT);
    function stop(error, value) {
      clearTimeout(timer);
      req.pause();
      req.off("data", data);
      req.off("end", end);
      req.off("close", closed);
      if (error) reject(error);
      else resolve(value);
    }
    function data(chunk) {
      size += chunk.length;
      if (size > MAX_BODY) stop(new RequestError(413, "payload_too_large"));
      else chunks.push(chunk);
    }
    function end() {
      try {
        stop(null, JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))));
      } catch {
        stop(new RequestError(400, "invalid_request"));
      }
    }
    function closed() {
      stop(new RequestError(400, "invalid_request"));
    }
    req.on("data", data).once("end", end).once("close", closed);
  });
}

/**
 * start() binds 127.0.0.1 on an ephemeral port and returns its origin.
 * probeReadiness({ signal }) checks the expected DB schema and returns true
 * only when ready. resolveContext receives only the Authorization value and
 * returns a server-issued opaque context, or undefined to deny.
 */
export function createPortableApiServer({
  isLive = () => true,
  probeReadiness,
  readinessTimeoutMs = 250,
  syntheticEnabled = false,
  roomGate,
  resolveContext,
} = {}) {
  if (typeof isLive !== "function" || (probeReadiness !== undefined && typeof probeReadiness !== "function") ||
      !Number.isSafeInteger(readinessTimeoutMs) || readinessTimeoutMs < 1 || readinessTimeoutMs > 5000) {
    throw new TypeError("Invalid health configuration");
  }
  const gate = new Map();
  if (syntheticEnabled === true) {
    if (typeof resolveContext !== "function") throw new TypeError("A trusted context resolver is required");
    for (const [path, [name, keys]] of ROUTES) {
      if (typeof roomGate?.[name] !== "function") throw new TypeError("All five room gate methods are required");
      gate.set(path, [roomGate[name].bind(roomGate), keys]);
    }
  }

  let origin, starting, closing, pendingProbe, activeCheck;
  function live() {
    try { return !closing && isLive() === true; }
    catch { return false; }
  }

  function ready() {
    if (!probeReadiness || !live()) return false;
    if (activeCheck) return activeCheck;
    // An adapter that ignores abort must settle before another probe is issued.
    if (pendingProbe) return false;
    const controller = new AbortController();
    const probe = Promise.resolve().then(() => probeReadiness({ signal: controller.signal }))
      .then(result => result === true, () => false);
    pendingProbe = probe;
    void probe.then(() => { pendingProbe = undefined; });
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        resolve(false);
        controller.abort();
      }, readinessTimeoutMs);
    });
    activeCheck = Promise.race([probe, timeout]).finally(() => {
      clearTimeout(timer);
      activeCheck = undefined;
    });
    return activeCheck;
  }

  async function handle(req, res) {
    const { host, origin: origins, authorization } = req.headersDistinct;
    const address = server.address();
    if (!address || host?.length !== 1 || host[0] !== `127.0.0.1:${address.port}` ||
        (origins && (origins.length !== 1 || origins[0] !== origin))) {
      throw new RequestError(403, "forbidden");
    }
    const path = req.url;
    const health = HEALTH.has(path);
    const route = gate.get(path);
    if (!health && !route) throw new RequestError(404, "not_found");
    const method = health ? "GET" : "POST";
    if (req.method !== method) return reply(res, 405, { error: "method_not_allowed" }, { Allow: method });

    if (health) {
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        throw new RequestError(400, "invalid_request");
      }
      const ok = path === "/healthz" ? live() : await ready() && live();
      return reply(res, ok ? 200 : 503, { status: ok ? "ok" : "unavailable" });
    }

    if (!live()) throw new RequestError(503, "unavailable");
    const context = authorization?.length === 1 ? await resolveContext(authorization[0]) : undefined;
    if (context === undefined || context === null) throw new RequestError(401, "unauthorized");
    const [operation, keys] = route;
    const input = await readJson(req);
    // A fixed allowlist rejects caller-selected scope, principal and grant fields.
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) {
      throw new RequestError(400, "invalid_request");
    }
    if (!live()) throw new RequestError(503, "unavailable");
    try {
      reply(res, 200, await operation(context, input));
    } catch (error) {
      const code = PUBLIC_ERRORS.get(error?.status);
      throw new RequestError(code ? error.status : 500, code ?? "internal_error");
    }
  }

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 2000, requestTimeout: 5000,
    connectionsCheckingInterval: 500 }, (req, res) => {
    // A disconnected client may emit a request error after the body reader exits.
    req.on("error", () => {});
    void handle(req, res).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      const known = error instanceof RequestError;
      reply(res, known ? error.status : 500, { error: known ? error.code : "internal_error" });
    });
  });
  return Object.freeze({
    async start() {
      if (starting || closing) throw new Error("Server already started or closed");
      starting = once(server, "listening").then(() => {
        origin = `http://127.0.0.1:${server.address().port}`;
        return origin;
      });
      server.listen(0, "127.0.0.1");
      return starting;
    },
    close() {
      if (!closing) {
        closing = Promise.resolve(starting).catch(() => {}).then(() => new Promise((resolve, reject) => {
          server.close(error => {
            if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
            else resolve();
          });
        }));
      }
      return closing;
    },
  });
}
