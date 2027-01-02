// A-ext prototype, default off, standalone: the private HTTPS adapter in front of the existing connector edge's Unix
// socket (docs/n7-https-edge-transport.md). It exists only for an ingress that cannot reach a Unix socket (a Workers
// VPC Service is expected to need a host and port; to be verified). It is not imported by edge.mjs or any runtime,
// it changes no accepted file, and it is not packaged.
//
// One job: terminate TLS from the tunnel connector, which must be its only peer, and hand exactly the connector edge's
// own routes to the edge socket, unchanged in meaning. It decides nothing about seats, grants or OAuth: the edge and
// the gateway behind it keep every check (Host, path, bearer, per-seat grant, signed core link, kill file). It adds:
// - a TLS 1.3 listener on loopback only (127.0.0.1 or ::1, inside the tunnel connector's own network namespace) or on
//   a Unix socket (cloudflared's unix+tls: service), never on another address; no plain HTTP, no HTTP/2;
// - the same exact Host and a fixed method/path allowlist: POST and DELETE /mcp, and only with
//   CONNECTOR_RELAY_OAUTH=true the edge's four OAuth paths (query only on GET /authorize);
// - a fixed request header allowlist (no cookies, no forwarded or cf-* header, no duplicate), x-forwarded-proto set
//   here because TLS ends here, a bounded Content-Length body (no chunked), a fixed response header allowlist, a
//   bounded response, a deadline, a concurrency cap and the edge's own control directory (run, no kill).
// No secret is in this file or its config: the operator makes the private CA, certificate and key offline.
//
// Environment (read once; anything missing or malformed refuses to start):
//   CONNECTOR_RELAY_ENABLED   exactly "true", or the process exits without listening
//   CONNECTOR_RELAY_LISTEN    "127.0.0.1:<port>", "[::1]:<port>" (port 1024-65535) or an absolute Unix socket path in
//                             a directory owned by this user, mode 0700
//   CONNECTOR_RELAY_TLS_CERT  absolute path of the certificate chain (PEM) issued by the operator's private CA
//   CONNECTOR_RELAY_TLS_KEY   absolute path of its key: a regular file owned by this user, mode 0600
//   CONNECTOR_RELAY_EDGE_SOCKET the connector edge's socket (CONNECTOR_EDGE_SOCKET), same user
//   CONNECTOR_RELAY_PUBLIC_HOST the edge's CONNECTOR_EDGE_PUBLIC_HOST, exactly
//   CONNECTOR_RELAY_CONTROL   the edge's CONNECTOR_EDGE_CONTROL directory
//   CONNECTOR_RELAY_OAUTH     absent (only /mcp) or exactly "true" (also the edge's OAuth paths)
//   CONNECTOR_RELAY_CLIENT_CA required absolute path of the trusted private CA (PEM) whose client certificate the tunnel
//                             presents. Mutual TLS is mandatory for every enabled listener; no-client and untrusted
//                             client certificates fail the handshake. If the tunnel cannot present one, remain OFF.
import { constants as FS, promises as fs } from "node:fs";
import { X509Certificate } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EDGE_PATHS } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { controlKillSwitch, httpRefusalLine } from "./edge.mjs";

export const RELAY_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxResponseBytes: 262144, maxHeaderCount: 32, maxHeaderBytes: 8192,
  bodyTimeoutMs: 5000, callTimeoutMs: 10000, maxInFlight: 16, maxConnections: 32, handshakeTimeoutMs: 5000, keepAliveTimeoutMs: 5000 });
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const KNOWN = ["CONNECTOR_RELAY_ENABLED", "CONNECTOR_RELAY_LISTEN", "CONNECTOR_RELAY_TLS_CERT", "CONNECTOR_RELAY_TLS_KEY",
  "CONNECTOR_RELAY_EDGE_SOCKET", "CONNECTOR_RELAY_PUBLIC_HOST", "CONNECTOR_RELAY_CONTROL", "CONNECTOR_RELAY_OAUTH",
  "CONNECTOR_RELAY_CLIENT_CA"];
// Request headers that reach the edge; everything else is dropped. x-forwarded-proto is set here, never taken.
const FORWARD = ["host", "content-type", "content-length", "accept", "authorization", "mcp-session-id", "mcp-protocol-version"];
// Headers whose duplicates are refused outright (a second copy could be read differently by two parsers): every header
// that is forwarded, every forwarding header, and the hop-by-hop controls.
const SINGLE = [...FORWARD, "origin", "sec-fetch-site", "transfer-encoding", "connection", "x-forwarded-proto", "x-forwarded-for", "x-forwarded-host", "forwarded"];
// Connection may only say close or keep-alive: nominating any other header as hop-by-hop is refused, since the relay
// would otherwise forward a header a proxy in front meant to drop (or drop one the edge needs).
const CONNECTION = ["close", "keep-alive"];
// Requests that may change state at the edge (a session, a pairing, a pending challenge, a token): once sent, a lost or
// withheld answer is an unknown outcome, never a failure.
const MUTATING = ["POST", "DELETE"];
// Response headers that go back to the ingress; the edge's other headers are dropped.
const RETURN = ["content-type", "cache-control", "pragma", "mcp-session-id", "www-authenticate", "allow", "location",
  "content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy"];
const FIXED = Object.freeze({ "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
const usage = reason => Object.assign(new Error("E_RELAY_CONFIG"), { code: "E_RELAY_CONFIG", reason });

/** The routes this relay passes: method list per exact path. OAuth paths only when asked for. */
export function relayRoutes(oauth) {
  const routes = { [EDGE_PATHS.mcp]: ["POST", "DELETE"] };
  if (oauth) {
    routes[EDGE_PATHS.resourceMetadata] = ["GET"];
    routes[EDGE_PATHS.serverMetadata] = ["GET"];
    routes[EDGE_PATHS.authorize] = ["GET", "POST"];
    routes[EDGE_PATHS.token] = ["POST"];
  }
  return Object.freeze(routes);
}

/** The relay's settings from env, or null when it is not enabled. Throws E_RELAY_CONFIG with a fixed reason. */
export function loadRelayConfig(env) {
  if (env.CONNECTOR_RELAY_ENABLED !== "true") {
    if (env.CONNECTOR_RELAY_ENABLED !== undefined && env.CONNECTOR_RELAY_ENABLED !== "false") throw usage("enabled");
    return null;
  }
  for (const name of Object.keys(env)) if (name.startsWith("CONNECTOR_RELAY_") && !KNOWN.includes(name)) throw usage("unknown_setting");
  const listen = parseListen(env.CONNECTOR_RELAY_LISTEN);
  const absolute = value => typeof value === "string" && isAbsolute(value) && resolve(value) === value;
  for (const name of ["CONNECTOR_RELAY_TLS_CERT", "CONNECTOR_RELAY_TLS_KEY", "CONNECTOR_RELAY_EDGE_SOCKET", "CONNECTOR_RELAY_CONTROL"]) {
    if (!absolute(env[name])) throw usage(name.slice("CONNECTOR_RELAY_".length).toLowerCase());
  }
  if (Buffer.byteLength(env.CONNECTOR_RELAY_EDGE_SOCKET) > 100) throw usage("edge_socket");
  if (!HOST.test(env.CONNECTOR_RELAY_PUBLIC_HOST ?? "")) throw usage("public_host");
  if (env.CONNECTOR_RELAY_OAUTH !== undefined && env.CONNECTOR_RELAY_OAUTH !== "true") throw usage("oauth");
  if (!absolute(env.CONNECTOR_RELAY_CLIENT_CA)) throw usage("client_ca");
  if (listen.path && [env.CONNECTOR_RELAY_EDGE_SOCKET, env.CONNECTOR_RELAY_TLS_KEY].some(other => dirname(other) === dirname(listen.path))) {
    throw usage("listen_shared");
  }
  return Object.freeze({ listen, certPath: env.CONNECTOR_RELAY_TLS_CERT, keyPath: env.CONNECTOR_RELAY_TLS_KEY,
    edgeSocket: env.CONNECTOR_RELAY_EDGE_SOCKET, publicHost: env.CONNECTOR_RELAY_PUBLIC_HOST, controlDir: env.CONNECTOR_RELAY_CONTROL,
    oauth: env.CONNECTOR_RELAY_OAUTH === "true", clientCaPath: env.CONNECTOR_RELAY_CLIENT_CA });
}

/** Loopback only, or an absolute Unix socket path; never another address. */
export function parseListen(value) {
  if (typeof value !== "string") throw usage("listen");
  if (value.startsWith("/")) {
    if (resolve(value) !== value || Buffer.byteLength(value) > 100) throw usage("listen");
    return Object.freeze({ path: value });
  }
  const match = /^(127\.0\.0\.1|\[::1\]):([0-9]{4,5})$/.exec(value);
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1024 || port > 65535) throw usage("listen");
  return Object.freeze({ host: match[1] === "[::1]" ? "::1" : match[1], port });
}

/** A directory that only this user (or root) can change: a real directory (no link), not writable by group or others. */
/**
 * Every ancestor of a trusted path, up to /: a real directory (no link), owned by this user or root, and not writable by
 * group or others unless its sticky bit is set (so nobody else can rename or replace an entry they do not own).
 */
async function trustedAncestors(dir, uid, reason) {
  for (let current = dirname(dir); ; current = dirname(current)) {
    const stat = await fs.lstat(current).catch(() => null);
    if (!stat?.isDirectory() || !(stat.uid === uid || stat.uid === 0) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) throw usage(reason);
    if (current === "/") return;
  }
}

async function trustedDirectory(dir, uid, reason, { ownerOnly = false } = {}) {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat?.isDirectory() || !(stat.uid === uid || (!ownerOnly && stat.uid === 0)) ||
    (stat.mode & (ownerOnly ? 0o077 : 0o022)) !== 0) throw usage(reason);
  // No link anywhere on the path: the resolved path must be the configured one.
  if ((await fs.realpath(dir).catch(() => null)) !== dir) throw usage(reason);
  await trustedAncestors(dir, uid, reason);
}

/** Opens a file without following a link, checks the open file itself (type, owner, mode), and reads it. */
async function trustedFile(path, uid, reason, modeOk) {
  await trustedDirectory(dirname(path), uid, reason);
  let handle;
  try {
    handle = await fs.open(path, FS.O_RDONLY | FS.O_NOFOLLOW | (FS.O_NONBLOCK ?? 0));
  } catch {
    throw usage(reason);
  }
  try {
    const stat = await handle.stat();
    // One link only: a hard link elsewhere could be changed through another path.
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || !modeOk(stat.mode & 0o777) || stat.size > 65536) throw usage(reason);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** A nonempty, strictly parsed PEM bundle of currently valid CA certificates only. OpenSSL can ignore some
 * malformed/non-certificate entries in a CA bundle, so require every byte outside the PEM blocks to be whitespace.
 * The deployment operator selects the trusted private CA; this validates that anchor, never loads system roots.
 */
function requireClientCa(clientCa) {
  if (!Buffer.isBuffer(clientCa) || clientCa.length === 0 || clientCa.length > 65536) throw usage("client_ca_invalid");
  const pem = clientCa.toString("utf8");
  const pattern = /-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/= \t\r\n]+?)-----END CERTIFICATE-----/g;
  const blocks = Array.from(pem.matchAll(pattern));
  if (!blocks?.length || pem.replace(pattern, "").trim() !== "") throw usage("client_ca_invalid");
  try {
    const now = Date.now();
    for (const [, body] of blocks) {
      const encoded = body.replace(/\s+/g, "");
      const der = Buffer.from(encoded, "base64");
      if (der.length === 0 || der.toString("base64") !== encoded) throw usage("client_ca_invalid");
      const ca = new X509Certificate(der);
      if (!ca.raw.equals(der)) throw usage("client_ca_invalid");
      if (!ca.ca || !Number.isFinite(Date.parse(ca.validFrom)) || !Number.isFinite(Date.parse(ca.validTo)) ||
        now < Date.parse(ca.validFrom) || now >= Date.parse(ca.validTo)) throw usage("client_ca_invalid");
    }
  } catch {
    throw usage("client_ca_invalid");
  }
  return clientCa;
}

function requireClientCaPath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw usage("client_ca");
}

/**
 * The TLS files: the key a regular file of this user, mode 0600; the certificate and client CA regular files of this
 * user, not writable by group or others; each in a directory only this user or root can change; none through a link.
 */
export async function readTlsFiles({ certPath, keyPath, clientCaPath }, { uid = process.getuid?.() } = {}) {
  requireClientCaPath(clientCaPath);
  const key = await trustedFile(keyPath, uid, "tls_key_unsafe", mode => mode === 0o600);
  const cert = await trustedFile(certPath, uid, "tls_cert_unsafe", mode => (mode & 0o022) === 0);
  const clientCa = requireClientCa(await trustedFile(clientCaPath, uid, "client_ca_unsafe", mode => (mode & 0o022) === 0));
  return { key, cert, clientCa };
}

/**
 * The edge's socket and control directory, before anything listens: the socket a real socket of this user, mode 0600,
 * in an owner-only directory of this user; the control directory a real directory only this user or root can change.
 */
export async function checkEdgePaths({ edgeSocket, controlDir }, { uid = process.getuid?.() } = {}) {
  await trustedDirectory(dirname(edgeSocket), uid, "edge_socket_dir", { ownerOnly: true });
  const socket = await fs.lstat(edgeSocket).catch(() => null);
  if (!socket?.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600) throw usage("edge_socket_unsafe");
  await trustedDirectory(controlDir, uid, "control_dir");
  return edgeIdentity(edgeSocket);
}

/**
 * The socket's and its directory's identity (device, inode, owner, mode, and change and birth times, since an inode
 * number can be reused at once for a new socket), for the check before each forward.
 */
async function edgeIdentity(edgeSocket) {
  const [socket, dir] = await Promise.all([fs.lstat(edgeSocket, { bigint: true }), fs.lstat(dirname(edgeSocket), { bigint: true })]);
  const of = stat => [stat.dev, stat.ino, stat.uid, stat.mode, stat.ctimeNs, stat.birthtimeNs, stat.isSocket(), stat.isDirectory()].join(":");
  return of(socket) + "|" + of(dir);
}

/**
 * Before each forward: the edge socket and its directory must still be the very ones checked at start (same device,
 * inode, owner, mode, change and birth times). A rename or replacement, even by the same user, refuses the request with nothing sent.
 */
export function pinnedEdgeForward(edgeSocket, expected, forward) {
  return async request => {
    const now = await edgeIdentity(edgeSocket).catch(() => null);
    if (now !== expected) throw Object.assign(new Error("edge rebound"), { code: "E_RELAY_EDGE_REBOUND" });
    return forward(request);
  };
}

/**
 * The relay's request handler, as a plain function over a parsed request, for tests and for the listener below:
 *   handle({ method, path, rawHeaders, body }) -> { status, headers, body }
 * `forward({ method, path, headers, body })` sends to the edge socket and returns { status, headers, body }.
 */
export function createRelayHandler({ publicHost, oauth = false, killSwitch, forward, log = () => {}, limits = RELAY_LIMITS }) {
  if (!HOST.test(publicHost ?? "") || typeof killSwitch !== "function" || typeof forward !== "function" || typeof oauth !== "boolean") {
    throw new TypeError("A public host, kill switch and forward are required");
  }
  const routes = relayRoutes(oauth);
  let requests = 0, inFlight = 0;
  const fixed = (status, extra = {}) => ({ status, headers: { ...FIXED, ...extra },
    body: Buffer.from(JSON.stringify({ error: status === 504 ? "Outcome unknown" : status === 503 ? "Unavailable" : "Request refused" })) });
  const stopped = () => { try { return killSwitch() !== false; } catch { return true; } };

  function check({ method, path, rawHeaders, body }) {
    if (typeof method !== "string" || typeof path !== "string" || !Array.isArray(rawHeaders)) return ["shape", fixed(400)];
    if (rawHeaders.length / 2 > limits.maxHeaderCount) return ["headers", fixed(431)];
    const seen = new Map();
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = String(rawHeaders[i]).toLowerCase(), value = String(rawHeaders[i + 1]);
      if (SINGLE.includes(name) && seen.has(name)) return ["duplicate", fixed(400)];
      if (["origin", "sec-fetch-site"].includes(name) && value.includes(",")) return ["duplicate", fixed(400)];
      seen.set(name, value);
    }
    if (seen.get("host") !== publicHost) return ["host", fixed(421)];
    if (seen.has("transfer-encoding")) return ["chunked", fixed(400)];
    if (seen.has("upgrade")) return ["upgrade", fixed(400)];
    if (seen.has("connection") && !seen.get("connection").split(",").map(token => token.trim().toLowerCase())
      .every(token => CONNECTION.includes(token))) return ["connection", fixed(400)];
    const mark = path.indexOf("?");
    const bare = mark === -1 ? path : path.slice(0, mark);
    const allowed = Object.hasOwn(routes, bare) ? routes[bare] : null;
    if (!allowed) return ["path", fixed(404)];
    if (!allowed.includes(method)) return ["method", fixed(405, { allow: allowed.join(", ") })];
    if (mark !== -1 && !(bare === EDGE_PATHS.authorize && method === "GET")) return ["query", fixed(404)];
    if (method === "POST" && !seen.has("content-length")) return ["length", fixed(411)];
    if (seen.has("content-length") && !/^[0-9]{1,6}$/.test(seen.get("content-length"))) return ["length", fixed(400)];
    if (Number(seen.get("content-length") ?? 0) > limits.maxBodyBytes) return ["size", fixed(413)];
    if ((method === "GET" || method === "DELETE") && Number(seen.get("content-length") ?? 0) !== 0) return ["body", fixed(400)];
    if (!Buffer.isBuffer(body) || body.length !== Number(seen.get("content-length") ?? 0)) return ["length", fixed(400)];
    const headers = { "x-forwarded-proto": "https" };
    const securityHeaders = bare === EDGE_PATHS.authorize && method === "POST" ? ["origin", "sec-fetch-site"]
      : bare === EDGE_PATHS.token || bare === EDGE_PATHS.mcp ? ["origin", "sec-fetch-site"] : [];
    for (const name of [...FORWARD, ...securityHeaders]) if (seen.has(name)) headers[name] = seen.get(name);
    // GET /authorize creates a pending pairing challenge at the edge, so it counts as a change too.
    const mutating = MUTATING.includes(method) || bare === EDGE_PATHS.authorize;
    return [null, { method, path, headers, body }, mutating];
  }

  async function handle(request = {}) {
    const number = ++requests;
    let reason, response;
    if (stopped()) [reason, response] = ["off", fixed(503)];
    else {
      const [refusal, outgoing, mutating] = check(request);
      if (refusal) [reason, response] = [refusal, outgoing];
      else if (inFlight >= limits.maxInFlight) [reason, response] = ["busy", fixed(503)];
      else {
        inFlight++;
        try {
          const answer = await forward(outgoing);
          const headers = {};
          for (const name of RETURN) if (typeof answer.headers?.[name] === "string") headers[name] = answer.headers[name];
          [reason, response] = ["ok", { status: answer.status, headers, body: answer.body }];
        } catch (error) {
          // Nothing was sent when the edge socket is missing or refuses the connection; anything else may have reached
          // the edge, so a change's outcome is unknown (never a failure, never retried).
          if (error?.code === "E_RELAY_EDGE_REBOUND") [reason, response] = ["edge_rebound", fixed(503)];
          else if (["ENOENT", "ECONNREFUSED"].includes(error?.code)) [reason, response] = ["edge_missing", fixed(503)];
          else if (mutating) [reason, response] = ["outcome_unknown", fixed(504)];
          else [reason, response] = [error?.code === "E_RELAY_TIMEOUT" ? "timeout" : "edge_failed", fixed(error?.code === "E_RELAY_TIMEOUT" ? 504 : 502)];
        } finally {
          inFlight--;
        }
        // An engaged kill switch withholds even a finished answer; for a change that answer's outcome is then unknown.
        // A sent change whose answer is already unknown stays unknown; a read, or a refusal before sending, is 503.
        if (stopped() && reason !== "outcome_unknown") {
          [reason, response] = mutating && reason === "ok" ? ["off_outcome_unknown", fixed(504)] : ["off", fixed(503)];
        }
      }
    }
    try { log(Object.freeze({ request: number, status: response.status, reason })); } catch { /* logging never changes the answer */ }
    return response;
  }
  return Object.freeze({ handle, stats: () => Object.freeze({ inFlight, requests }) });
}

/** Sends one request to the edge's Unix socket: no agent, no proxy, a deadline and a response size cap. */
export function edgeForward(socketPath, { limits = RELAY_LIMITS, request = httpRequest } = {}) {
  return ({ method, path, headers, body }) => new Promise((resolvePromise, reject) => {
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) { req.destroy(); reject(error); } else resolvePromise(value);
    };
    const req = request({ socketPath, method, path, headers: { ...headers, "content-length": String(body.length) }, agent: false,
      setHost: false }, res => {
      const chunks = [];
      let size = 0;
      res.on("data", chunk => {
        size += chunk.length;
        if (size > limits.maxResponseBytes) return finish(Object.assign(new Error("too large"), { code: "E_RELAY_TOO_LARGE" }));
        chunks.push(chunk);
      });
      res.on("end", () => finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", error => finish(error));
    });
    const timer = setTimeout(() => finish(Object.assign(new Error("timeout"), { code: "E_RELAY_TIMEOUT" })), limits.callTimeoutMs);
    req.on("error", error => finish(error));
    req.end(body);
  });
}

/**
 * The TLS listener around a relay handler. Bounded before any body is read: at most maxConnections accepted
 * connections, a handshake deadline, a header deadline, at most maxInFlight requests being read or answered (the next
 * is refused at once, its body unread), and at most maxBodyBytes within bodyTimeoutMs. Every timer is cleared when the
 * request ends, fails or the peer goes away.
 */
export function createRelayServer({ key, cert, clientCa, handler, limits = RELAY_LIMITS }) {
  // No enabled listener (including direct construction) may omit mTLS or fall back to the system trust store.
  const mutual = { ca: requireClientCa(clientCa), requestCert: true, rejectUnauthorized: true };
  let active = 0;
  const refusal = status => ({ status, headers: { ...FIXED, connection: "close" }, body: Buffer.from(JSON.stringify({ error: "Request refused" })) });
  const server = createServer({ key, cert, ...mutual, minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"], maxHeaderSize: limits.maxHeaderBytes,
    handshakeTimeout: limits.handshakeTimeoutMs, requestTimeout: limits.callTimeoutMs + limits.bodyTimeoutMs,
    headersTimeout: limits.bodyTimeoutMs, keepAliveTimeout: limits.keepAliveTimeoutMs }, (req, res) => {
    let answered = false, counted = false;
    const send = answer => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(answer.status, { ...answer.headers, "content-length": String(answer.body.length) });
      res.end(answer.body);
    };
    if (active >= limits.maxInFlight) {
      answered = true;
      send({ ...refusal(503), body: Buffer.from(JSON.stringify({ error: "Unavailable" })) });
      req.resume();
      return;
    }
    active++;
    counted = true;
    const chunks = [];
    let size = 0, over = false;
    const timer = setTimeout(() => req.destroy(), limits.bodyTimeoutMs);
    const release = () => {
      clearTimeout(timer);
      if (counted) { counted = false; active--; }
    };
    const respond = async () => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      try {
        send(over ? refusal(413)
          : await handler.handle({ method: req.method, path: req.url, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks) }));
      } finally {
        release();
      }
    };
    req.on("data", chunk => {
      if (over) return;
      size += chunk.length;
      if (size > limits.maxBodyBytes) { over = true; respond(); return; }
      chunks.push(chunk);
    });
    req.on("end", respond);
    // The peer went away or the body failed: nothing more is read; a request already sent to the edge still finishes
    // there (a cancel would not undo it), and its answer is dropped.
    req.on("error", () => { if (!answered) { answered = true; release(); } });
    req.on("close", () => { if (!answered) { answered = true; release(); } });
    res.on("close", () => clearTimeout(timer));
  });
  server.maxConnections = limits.maxConnections;
  server.on("tlsClientError", (error, socket) => socket.destroy());
  server.stats = () => Object.freeze({ active });
  return server;
}

/** Listens as configured: loopback TCP, or a Unix socket in an owner-only directory (0600 socket). */
export async function startRelay(config, { log = () => {}, uid = process.getuid?.() } = {}) {
  requireClientCaPath(config?.clientCaPath); // Refuse direct callers that bypass config parsing, before opening anything.
  const identity = await checkEdgePaths(config, { uid });
  const { key, cert, clientCa } = await readTlsFiles(config, { uid });
  const handler = createRelayHandler({ publicHost: config.publicHost, oauth: config.oauth, killSwitch: controlKillSwitch(config.controlDir),
    forward: pinnedEdgeForward(config.edgeSocket, identity, edgeForward(config.edgeSocket)), log });
  const server = createRelayServer({ key, cert, clientCa, handler });
  if (config.listen.path) {
    const dir = await fs.lstat(dirname(config.listen.path)).catch(() => null);
    if (!dir?.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700) throw usage("listen_dir");
    await trustedDirectory(dirname(config.listen.path), uid, "listen_dir", { ownerOnly: true });
    if (await fs.lstat(config.listen.path).catch(() => null)) throw usage("listen_exists");
    await new Promise((ok, fail) => server.once("error", fail).listen(config.listen.path, ok));
    await fs.chmod(config.listen.path, 0o600);
  } else {
    await new Promise((ok, fail) => server.once("error", fail).listen(config.listen.port, config.listen.host, ok));
  }
  return { server, handler, close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections?.(); }) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const config = loadRelayConfig(process.env);
  if (!config) process.exit(0);
  const relay = await startRelay(config, { log: entry => {
    const line = entry.status === 400 || entry.status === 429
      ? httpRefusalLine({ layer: "relay", ...entry }) : JSON.stringify(entry) + "\n";
    if (line) process.stdout.write(line);
  } });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => relay.close().then(() => process.exit(0)));
}
