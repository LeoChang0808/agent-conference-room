// A default-off, host-only browser preview for the opt-in Account service, for
// a future approval. The Account role starts the relay and the account-preview
// role starts the preview only when AI_OFFICE_ACCOUNT_PREVIEW_ENABLED is exactly
// "true", which compose.json never sets; only the override
// compose.account-preview.json publishes a host port, and it is never applied by
// default. See ACCOUNT-PREVIEW.md.
//
// Two pieces, so the Account container itself stays private (db network only,
// no published port, server on its own 127.0.0.1):
//
//   startAccountRelay    inside the Account container: a Unix socket (0600, in
//                        a memory volume only the Account and preview containers
//                        mount) whose connections are piped to 127.0.0.1:<account
//                        port>. No HTTP parsing, no network listener.
//   createPreviewHandler in the preview container: the only thing the host's
//                        loopback reaches. It accepts a request only when its
//                        framing is unambiguous (one Host, one Origin at most, one
//                        Content-Length at most, no Transfer-Encoding, no Expect,
//                        no body on GET or HEAD, a plain origin-form path), its
//                        Host is exactly 127.0.0.1:<port>, any Origin is exactly
//                        http://127.0.0.1:<port> (and POST always carries it),
//                        Fetch Metadata never says cross-site, and the method and
//                        size are bounded. A refused request never reaches the
//                        relay: every check runs before the upstream request. It rewrites Host and Origin to the
//                        Account server's own, so that server's exact checks
//                        stay as they are, and passes responses back unchanged:
//                        Set-Cookie (Secure, HttpOnly, SameSite, __Host-) is never
//                        edited, and a Location on the Account origin is mapped
//                        to the preview origin. No body, cookie or header is logged.
//
// The port is explicit (no default), 1024-65535, and never 8787, 18765 or 8765.
// The listener address is checked: only a loopback address or the preview
// container's own interface address, never 0.0.0.0, ::, or any other address.
import { lookup as dnsLookup } from "node:dns/promises";
import { createConnection, createServer as createNetServer, isIP } from "node:net";
import { createServer, request } from "node:http";
import { networkInterfaces } from "node:os";
import { markReady, ownerDirectory } from "./files.mjs";
import { ACCOUNT_PORT, PREVIEW } from "./layout.mjs";
import { listenOnSocket } from "./link.mjs";

const coded = code => Object.assign(new Error(code), { code });
export const RESERVED_PORTS = Object.freeze([8787, 18765, 8765]);
const LIMITS = Object.freeze({ maxBodyBytes: 65536, maxHeaderBytes: 16384, timeoutMs: 15000, maxConnections: 16 });
// Request headers passed upstream. Everything else (Forwarded, X-Forwarded-*, hop-by-hop) is dropped.
const PASS_REQUEST = new Set(["accept", "accept-language", "content-type", "content-length", "cookie", "user-agent",
  "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user", "x-account-claim", "x-account-csrf", "if-none-match"]);
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"]);
// Headers that must appear at most once; a repeat is ambiguous, so the request is refused rather than guessed at.
const SINGLE = ["host", "origin", "content-length", "content-type", "cookie", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user", "x-account-claim", "x-account-csrf"];
// Origin-form only: one leading slash, visible ASCII path and query characters, well-formed percent escapes.
const PATH = /^\/(?!\/)(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/;
const MAX_PATH = 2048;

/** The explicit preview port, or E_PREVIEW_PORT. */
export function previewPort(value) {
  const port = typeof value === "string" && /^[1-9][0-9]{3,4}$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || RESERVED_PORTS.includes(port)) throw coded("E_PREVIEW_PORT");
  return port;
}

/** A listener address that is loopback or the one given container interface address; never a wildcard. */
export function previewListenAddress(address, { interfaceAddress } = {}) {
  if (typeof address !== "string" || isIP(address) === 0) throw coded("E_PREVIEW_ADDRESS");
  if (address === "0.0.0.0" || address === "::" || address === "::0" || /^0+(\.0+){3}$/.test(address)) throw coded("E_PREVIEW_ADDRESS");
  const loopback = /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(address) || address === "::1";
  if (!loopback && address !== interfaceAddress) throw coded("E_PREVIEW_ADDRESS");
  return address;
}

/** Inside the Account container: pipes each socket connection to the Account server's own loopback port. */
export async function startAccountRelay({ socketPath, targetPort, maxConnections = LIMITS.maxConnections,
  connect = () => createConnection({ host: "127.0.0.1", port: targetPort }) }) {
  if (!Number.isSafeInteger(targetPort) || targetPort < 1024 || targetPort > 65535) throw new TypeError("A target port is required");
  const open = new Set();
  const server = createNetServer(client => {
    // `connect` is a test seam; in the container it is always 127.0.0.1:<targetPort>.
    const upstream = connect();
    const pair = { client, upstream };
    open.add(pair);
    const end = () => { open.delete(pair); client.destroy(); upstream.destroy(); };
    client.on("error", end).on("close", end);
    upstream.on("error", end).on("close", hadError => {
      // A graceful upstream EOF is already propagated by pipe(). Destroying the
      // downstream here discards its buffered writes when the peer is slow.
      if (hadError || !upstream.readableEnded) end();
    });
    client.setTimeout(LIMITS.timeoutMs, end);
    client.pipe(upstream).pipe(client);
  });
  server.maxConnections = maxConnections;
  await listenOnSocket(server, socketPath);
  // Shutdown stops listening (Node removes the socket file) and ends every open connection at once.
  return {
    close: () => new Promise(resolve => {
      server.close(() => resolve());
      for (const { client, upstream } of open) { client.destroy(); upstream.destroy(); }
      open.clear();
    }),
  };
}

const refuse = (res, status) => {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" });
  res.end(String(status));
};

/**
 * The preview's request handler. `upstream` is { socketPath, port } of the Account
 * relay and server; `port` is the preview's own explicit port on the host loopback.
 */
export function createPreviewHandler({ enabled, port, upstream, limits = LIMITS }) {
  const own = previewPort(port);
  if (typeof upstream?.socketPath !== "string" || !upstream.socketPath.startsWith("/")) throw new TypeError("An upstream socket is required");
  const accountPort = previewPort(upstream.port);
  const host = `127.0.0.1:${own}`, origin = `http://${host}`;
  const accountHost = `127.0.0.1:${accountPort}`, accountOrigin = `http://${accountHost}`;
  return function handle(req, res) {
    if (enabled !== true) return refuse(res, 404);
    const raw = req.headersDistinct;
    // Framing first: anything ambiguous is refused before any other decision, and never forwarded.
    if (SINGLE.some(name => raw[name] !== undefined && raw[name].length !== 1)) return refuse(res, 400);
    if (raw["transfer-encoding"] !== undefined) return refuse(res, 400);
    if (raw.expect !== undefined) return refuse(res, 417);
    if (req.httpVersion !== "1.1") return refuse(res, 400);
    const one = name => raw[name]?.[0];
    if (one("host") !== host) return refuse(res, 421);
    const requestOrigin = one("origin");
    if (requestOrigin !== undefined && requestOrigin !== origin) return refuse(res, 403);
    if (!["GET", "HEAD", "POST"].includes(req.method)) return refuse(res, 405);
    if (req.method === "POST" && requestOrigin !== origin) return refuse(res, 403);
    const site = one("sec-fetch-site");
    if (site === "cross-site" || site === "same-site") return refuse(res, 403);
    if (req.url.length > MAX_PATH || !PATH.test(req.url) ||
        req.url.split("?")[0].split("/").some(segment => /^(?:\.|%2e){1,2}$/i.test(segment))) return refuse(res, 400);
    const length = one("content-length");
    if (length !== undefined && !/^(?:0|[1-9][0-9]{0,6})$/.test(length)) return refuse(res, 400);
    if (length !== undefined && Number(length) > limits.maxBodyBytes) return refuse(res, 413);
    if (req.method !== "POST" && length !== undefined && length !== "0") return refuse(res, 400);
    if (req.method === "POST" && length === undefined) return refuse(res, 411);
    const headers = {};
    for (const [name, values] of Object.entries(raw)) {
      if (PASS_REQUEST.has(name) && values.length === 1) headers[name] = values[0];
    }
    headers.host = accountHost;
    if (requestOrigin !== undefined) headers.origin = accountOrigin;
    let done = false;
    const fail = status => {
      if (done) return;
      done = true;
      if (res.headersSent) res.destroy(); else refuse(res, status);
    };
    const upstreamRequest = request({ socketPath: upstream.socketPath, method: req.method, path: req.url, headers,
      agent: false, setHost: false, timeout: limits.timeoutMs }, response => {
      const out = {};
      for (const [name, values] of Object.entries(response.headersDistinct)) {
        if (HOP.has(name)) continue;
        // Set-Cookie and every other header pass unchanged; only an Account-origin Location is mapped.
        out[name] = name === "location" ? values.map(value => value.startsWith(accountOrigin + "/") || value === accountOrigin
          ? origin + value.slice(accountOrigin.length) : value) : values;
      }
      out.connection = "close";
      res.writeHead(response.statusCode, out);
      response.on("aborted", () => fail(502));
      response.on("error", () => fail(502));
      response.pipe(res);
      response.on("end", () => { done = true; });
    });
    upstreamRequest.on("timeout", () => { upstreamRequest.destroy(); fail(504); });
    upstreamRequest.on("error", () => fail(502));
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limits.maxBodyBytes) { upstreamRequest.destroy(); req.destroy(); fail(413); }
    });
    req.pipe(upstreamRequest);
  };
}

/**
 * The preview's HTTP server: Node's strict parser, bounded headers and times, and Expect handled here (417 before
 * any 100 Continue and before the handler), so no body is ever invited for a request that is then refused.
 */
export function createPreviewServer(handler, limits = LIMITS) {
  const server = createServer({ requestTimeout: limits.timeoutMs, headersTimeout: 5000, maxHeaderSize: limits.maxHeaderBytes,
    insecureHTTPParser: false, joinDuplicateHeaders: false }, handler);
  server.on("checkContinue", (req, res) => refuse(res, 417));
  server.on("checkExpectation", (req, res) => refuse(res, 417));
  // CONNECT and Upgrade are never relayed: the connection is dropped without an answer.
  for (const name of ["connect", "upgrade"]) server.on(name, (req, socket) => socket.destroy());
  server.maxConnections = limits.maxConnections;
  return server;
}

/**
 * Starts the preview listener, or refuses: disabled, no explicit port, or an
 * address that is not loopback or this container's interface.
 */
export async function startPreview({ env = process.env, listenAddress, interfaceAddress, upstream, listen }) {
  if (env.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED !== "true") throw coded("E_PREVIEW_DISABLED");
  const port = previewPort(env.AI_OFFICE_ACCOUNT_PREVIEW_PORT);
  const address = previewListenAddress(listenAddress, { interfaceAddress });
  const server = createPreviewServer(createPreviewHandler({ enabled: true, port, upstream }));
  // `listen` is a test seam (a Unix socket); otherwise the checked address and the explicit port.
  await new Promise((resolve, reject) => server.once("error", reject).listen(...(listen ?? [port, address]), resolve));
  return { port, address, close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

/** This container's own non-loopback IPv4 addresses. */
export const ownAddresses = (interfaces = networkInterfaces()) =>
  Object.values(interfaces).flat().filter(entry => entry?.family === "IPv4" && !entry.internal).map(entry => entry.address);

const untilAborted = signal => new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", resolve, { once: true }));

/**
 * The account-preview role. Refuses before any lookup unless enabled with an explicit port; listens only on its
 * own alias's address on the preview network, and only when that address is one of this container's interfaces.
 */
export async function runPreview({ signal, say, paths, env = process.env, lookup = dnsLookup, interfaces = ownAddresses, listen }) {
  if (env.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED !== "true") throw coded("E_PREVIEW_DISABLED");
  previewPort(env.AI_OFFICE_ACCOUNT_PREVIEW_PORT);
  let address;
  try {
    ({ address } = await lookup(PREVIEW.alias, { family: 4 }));
  } catch {
    throw coded("E_PREVIEW_ADDRESS");
  }
  const own = interfaces().includes(address) ? address : undefined;
  const preview = await startPreview({ env, listenAddress: address, interfaceAddress: own,
    upstream: { socketPath: paths.accountLink, port: ACCOUNT_PORT }, listen });
  try {
    await ownerDirectory(paths.run);
    await markReady(paths.run, paths.ready("account-preview"));
    say("seat_runtime_account_preview_ready");
    await untilAborted(signal);
  } finally {
    await preview.close();
  }
}
