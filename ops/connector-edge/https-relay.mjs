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
//   CONNECTOR_RELAY_CLIENT_CA absolute path of the private CA (PEM) whose client certificate the tunnel presents: mutual
//                             TLS, a peer without that certificate never completes the handshake. Absent: no client
//                             certificate (only acceptable while the listener is loopback in the tunnel's own namespace
//                             or a Unix socket; whether the tunnel can present one is still to be verified)
import { promises as fs } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EDGE_PATHS } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { controlKillSwitch } from "./edge.mjs";

export const RELAY_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxResponseBytes: 262144, maxHeaderCount: 32, maxHeaderBytes: 8192,
  bodyTimeoutMs: 5000, callTimeoutMs: 10000, maxInFlight: 16 });
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const KNOWN = ["CONNECTOR_RELAY_ENABLED", "CONNECTOR_RELAY_LISTEN", "CONNECTOR_RELAY_TLS_CERT", "CONNECTOR_RELAY_TLS_KEY",
  "CONNECTOR_RELAY_EDGE_SOCKET", "CONNECTOR_RELAY_PUBLIC_HOST", "CONNECTOR_RELAY_CONTROL", "CONNECTOR_RELAY_OAUTH",
  "CONNECTOR_RELAY_CLIENT_CA"];
// Request headers that reach the edge; everything else is dropped. x-forwarded-proto is set here, never taken.
const FORWARD = ["host", "content-type", "content-length", "accept", "authorization", "mcp-session-id", "mcp-protocol-version"];
// Headers whose duplicates are refused outright (a second copy could be read differently by two parsers).
const SINGLE = ["host", "content-type", "content-length", "authorization", "mcp-session-id", "mcp-protocol-version", "transfer-encoding"];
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
  if (env.CONNECTOR_RELAY_CLIENT_CA !== undefined && !absolute(env.CONNECTOR_RELAY_CLIENT_CA)) throw usage("client_ca");
  if (listen.path && [env.CONNECTOR_RELAY_EDGE_SOCKET, env.CONNECTOR_RELAY_TLS_KEY].some(other => dirname(other) === dirname(listen.path))) {
    throw usage("listen_shared");
  }
  return Object.freeze({ listen, certPath: env.CONNECTOR_RELAY_TLS_CERT, keyPath: env.CONNECTOR_RELAY_TLS_KEY,
    edgeSocket: env.CONNECTOR_RELAY_EDGE_SOCKET, publicHost: env.CONNECTOR_RELAY_PUBLIC_HOST, controlDir: env.CONNECTOR_RELAY_CONTROL,
    oauth: env.CONNECTOR_RELAY_OAUTH === "true", clientCaPath: env.CONNECTOR_RELAY_CLIENT_CA ?? null });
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

/** The key: a regular file of this user, mode 0600; the certificate: a regular file of this user, not writable by others. */
export async function readTlsFiles({ certPath, keyPath, clientCaPath = null }, { uid = process.getuid?.() } = {}) {
  const key = await fs.lstat(keyPath).catch(() => null);
  if (!key?.isFile() || key.uid !== uid || (key.mode & 0o777) !== 0o600) throw usage("tls_key_unsafe");
  const cert = await fs.lstat(certPath).catch(() => null);
  if (!cert?.isFile() || cert.uid !== uid || (cert.mode & 0o022) !== 0) throw usage("tls_cert_unsafe");
  let clientCa = null;
  if (clientCaPath !== null) {
    const ca = await fs.lstat(clientCaPath).catch(() => null);
    if (!ca?.isFile() || ca.uid !== uid || (ca.mode & 0o022) !== 0) throw usage("client_ca_unsafe");
    clientCa = await fs.readFile(clientCaPath);
  }
  return { key: await fs.readFile(keyPath), cert: await fs.readFile(certPath), clientCa };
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
      seen.set(name, value);
    }
    if (seen.get("host") !== publicHost) return ["host", fixed(421)];
    if (seen.has("transfer-encoding")) return ["chunked", fixed(400)];
    const mark = path.indexOf("?");
    const bare = mark === -1 ? path : path.slice(0, mark);
    const allowed = Object.hasOwn(routes, bare) ? routes[bare] : null;
    if (!allowed) return ["path", fixed(404)];
    if (!allowed.includes(method)) return ["method", fixed(405, { allow: allowed.join(", ") })];
    if (mark !== -1 && !(bare === EDGE_PATHS.authorize && method === "GET")) return ["query", fixed(404)];
    if (method === "POST" && !seen.has("content-length")) return ["length", fixed(411)];
    if (seen.has("content-length") && !/^[0-9]{1,6}$/.test(seen.get("content-length"))) return ["length", fixed(400)];
    if (Number(seen.get("content-length") ?? 0) > limits.maxBodyBytes) return ["size", fixed(413)];
    if (!Buffer.isBuffer(body) || body.length !== Number(seen.get("content-length") ?? 0)) return ["length", fixed(400)];
    const headers = { "x-forwarded-proto": "https" };
    for (const name of FORWARD) if (seen.has(name)) headers[name] = seen.get(name);
    return [null, { method, path, headers, body }];
  }

  async function handle(request = {}) {
    const number = ++requests;
    let reason, response;
    if (stopped()) [reason, response] = ["off", fixed(503)];
    else {
      const [refusal, outgoing] = check(request);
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
          // A write may have reached the edge: say only that the outcome is unknown.
          [reason, response] = error?.code === "E_RELAY_TIMEOUT" ? ["timeout", fixed(504)]
            : error?.code === "E_RELAY_TOO_LARGE" ? ["too_large", fixed(502)]
            // Nothing was sent: the edge socket is missing or not listening.
            : ["ENOENT", "ECONNREFUSED"].includes(error?.code) ? ["edge_missing", fixed(503)] : ["edge_failed", fixed(502)];
        } finally {
          inFlight--;
        }
        // An engaged kill switch withholds even a finished answer.
        if (stopped()) [reason, response] = ["off", fixed(503)];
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

/** The TLS listener around a relay handler. Reads at most maxBodyBytes within bodyTimeoutMs. */
export function createRelayServer({ key, cert, clientCa = null, handler, limits = RELAY_LIMITS }) {
  // With a client CA, mutual TLS: the handshake fails for any peer without a certificate from it.
  const mutual = clientCa ? { ca: clientCa, requestCert: true, rejectUnauthorized: true } : {};
  const server = createServer({ key, cert, ...mutual, minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"], maxHeaderSize: limits.maxHeaderBytes,
    requestTimeout: limits.callTimeoutMs + limits.bodyTimeoutMs, headersTimeout: limits.bodyTimeoutMs }, (req, res) => {
    const chunks = [];
    let size = 0, over = false, answered = false;
    const timer = setTimeout(() => req.destroy(), limits.bodyTimeoutMs);
    const respond = async () => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      const answer = over ? { status: 413, headers: { ...FIXED }, body: Buffer.from(JSON.stringify({ error: "Request refused" })) }
        : await handler.handle({ method: req.method, path: req.url, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks) });
      res.writeHead(answer.status, { ...answer.headers, "content-length": String(answer.body.length), ...(over ? { connection: "close" } : {}) });
      res.end(answer.body);
    };
    req.on("data", chunk => {
      if (over) return;
      size += chunk.length;
      if (size > limits.maxBodyBytes) { over = true; respond(); return; }
      chunks.push(chunk);
    });
    req.on("end", respond);
  });
  return server;
}

/** Listens as configured: loopback TCP, or a Unix socket in an owner-only directory (0600 socket). */
export async function startRelay(config, { log = () => {}, uid = process.getuid?.() } = {}) {
  const { key, cert, clientCa } = await readTlsFiles(config, { uid });
  const handler = createRelayHandler({ publicHost: config.publicHost, oauth: config.oauth, killSwitch: controlKillSwitch(config.controlDir),
    forward: edgeForward(config.edgeSocket), log });
  const server = createRelayServer({ key, cert, clientCa, handler });
  if (config.listen.path) {
    const dir = await fs.lstat(dirname(config.listen.path)).catch(() => null);
    if (!dir?.isDirectory() || dir.uid !== uid || (dir.mode & 0o777) !== 0o700) throw usage("listen_dir");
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
  const relay = await startRelay(config, { log: entry => process.stdout.write(JSON.stringify(entry) + "\n") });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => relay.close().then(() => process.exit(0)));
}
