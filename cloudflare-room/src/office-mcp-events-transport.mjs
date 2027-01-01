// G3: the DNS resolver and HTTPS transport that G2's delivery leaves injected
// (`resolve(hostname, { signal })` and `transport.post(request)`). Default off
// in the sense that nothing imports this module: a later, reviewed wiring step
// builds it with the real `dns.promises.lookup` and `tls.connect`. This file
// opens no socket by itself, reads no environment for proxies, and logs nothing.
//
//   createPublicResolver      every answer for a G1-valid DNS name, bounded; G2's guard decides reachability
//   createPinnedHttpsTransport one HTTPS/1.1 POST to the pinned address, TLS verified for the callback's host
//                              name, no proxy, no reuse, no redirects, bounded request and response
//
// Errors leave as Error objects with `reason` in G2's set only: timeout, unreachable, tls,
// blocked_address, response_too_large. Nothing from the response but the status and the bounded body
// leaves the transport.
import { isIP } from "node:net";
import { checkServerIdentity as tlsCheckServerIdentity } from "node:tls";
import { MAX_EVENT_BODY_BYTES, isPublicAddress } from "./office-mcp-events-delivery.mjs";
import { callbackUrl } from "./office-mcp-events.mjs";

export const RESOLVER_LIMIT_BOUNDS = Object.freeze({ timeoutMs: 2000, maxAnswers: 16 });
export const TRANSPORT_LIMIT_BOUNDS = Object.freeze({
  connectTimeoutMs: 5000, timeoutMs: 10000, maxRequestBytes: MAX_EVENT_BODY_BYTES, maxResponseBytes: 65536,
  maxHeaderBytes: 16384, maxHeaderCount: 64, maxInFlight: 16,
});
// G2's header set, plus what the transport adds itself.
export const SIGNED_HEADERS = Object.freeze(["content-type", "webhook-id", "webhook-timestamp", "webhook-signature",
  "x-mcp-subscription-id"]);
const USER_AGENT = "ai-office-mcp-events/1";
const MAX_PATH = 2048;

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const failure = reason => Object.assign(new Error(reason), { reason });
const limitsOf = (limits, bounds, exact = {}) => {
  if (!object(limits) || Object.keys(limits).length !== Object.keys(bounds).length ||
    !Object.entries(bounds).every(([name, max]) => count(limits[name], 1) && limits[name] <= max &&
      (exact[name] === undefined || limits[name] === exact[name]))) {
    throw new TypeError("Undecided limit: provide every limit explicitly, within its bound");
  }
  return Object.freeze({ ...limits });
};
/** The canonical text of an IP address (IPv6 compressed and lower case), or null. */
export function normalizeAddress(address) {
  if (typeof address !== "string") return null;
  const family = isIP(address);
  if (family === 4) return address;
  if (family === 6) {
    try { return new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { return null; }
  }
  return null;
}

/**
 * `lookup(hostname, { all: true, order: "verbatim" })` is dns.promises.lookup in production (the OS resolver,
 * never DNS-over-HTTPS or a third party); tests inject a table. Every answer is returned, normalized, for G2's
 * guard to check: every one must be public. No cache: each call resolves again.
 * `sleep(ms, signal)` bounds the lookup.
 */
export function createPublicResolver({ lookup, limits, sleep } = {}) {
  if (typeof lookup !== "function" || typeof sleep !== "function") throw new TypeError("A lookup and sleep are required");
  limits = limitsOf(limits, RESOLVER_LIMIT_BOUNDS);
  return async function resolve(hostname, { signal } = {}) {
    // The G1 host syntax (lower-case DNS name, no IP literal, no trailing dot, no never-public name).
    if (typeof hostname !== "string" || isIP(hostname) || callbackUrl(`https://${hostname}/`) !== `https://${hostname}/`) {
      throw failure("blocked_address");
    }
    if (signal?.aborted) throw failure("timeout");
    const timer = new AbortController();
    const stop = () => timer.abort();
    signal?.addEventListener("abort", stop, { once: true });
    const deadline = Promise.resolve(sleep(limits.timeoutMs, timer.signal)).then(() => { throw failure("timeout"); });
    let answers;
    try {
      answers = await Promise.race([Promise.resolve().then(() => lookup(hostname, { all: true, order: "verbatim" })), deadline]);
    } catch (error) {
      throw error?.reason === "timeout" ? error : failure("unreachable");
    } finally {
      signal?.removeEventListener("abort", stop);
      timer.abort();
    }
    if (!Array.isArray(answers) || answers.length === 0 || answers.length > limits.maxAnswers) throw failure("unreachable");
    return answers.map(answer => {
      const address = normalizeAddress(answer?.address);
      if (!address || (answer.family !== undefined && answer.family !== isIP(address))) throw failure("unreachable");
      return Object.freeze({ address, family: isIP(address) });
    });
  };
}

const refuseLookup = () => { throw failure("blocked_address"); };
const safeValue = value => typeof value === "string" && value.length <= 1024 && !/[\r\n\0]/.test(value);

/**
 * `connect(options)` is tls.connect in production. It gets the pinned IP as `host`, the callback host name as
 * `servername`, rejectUnauthorized true, Node's own server identity check, TLS 1.2 or later, ALPN http/1.1
 * only, no agent, and a `lookup` that refuses, so no second DNS lookup can happen. The transport never takes
 * a `ca`: production verifies against the system store. It refuses to build when
 * NODE_TLS_REJECT_UNAUTHORIZED is "0". No proxy variable is read.
 * `sleep(ms, signal)` bounds connect+handshake and the whole exchange.
 */
export function createPinnedHttpsTransport({ connect, limits, sleep, env = process.env, ...rest } = {}) {
  if (Object.keys(rest).length) throw new TypeError("Unknown transport option: only connect, limits, sleep and env");
  if (typeof connect !== "function" || typeof sleep !== "function") throw new TypeError("A connect function and sleep are required");
  if (env?.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new TypeError("TLS verification is disabled in this process");
  limits = limitsOf(limits, TRANSPORT_LIMIT_BOUNDS, { maxRequestBytes: MAX_EVENT_BODY_BYTES });
  let inFlight = 0;

  function requestBytes({ servername, path, headers, body }) {
    if (!object(headers) || Object.keys(headers).length !== SIGNED_HEADERS.length ||
      !SIGNED_HEADERS.every(name => Object.hasOwn(headers, name) && safeValue(headers[name]))) throw failure("unreachable");
    if (typeof path !== "string" || !path.startsWith("/") || path.length > MAX_PATH || !/^[\x21-\x7e]+$/.test(path)) {
      throw failure("unreachable");
    }
    if (!Buffer.isBuffer(body) || body.length > limits.maxRequestBytes) throw failure("unreachable");
    const lines = [`POST ${path} HTTP/1.1`, `host: ${servername}`, ...SIGNED_HEADERS.map(name => `${name}: ${headers[name]}`),
      `content-length: ${body.length}`, `user-agent: ${USER_AGENT}`, "accept: application/json", "connection: close"];
    return Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n", "latin1"), body]);
  }

  async function post({ address, family, port, servername, host, path, headers, body, timeoutMs, maxResponseBytes, signal } = {}) {
    const pinned = normalizeAddress(address);
    if (!pinned || !isPublicAddress(pinned) || (family !== undefined && family !== isIP(pinned))) throw failure("blocked_address");
    if (port !== 443 || typeof servername !== "string" || isIP(servername) || host !== servername ||
      callbackUrl(`https://${servername}/`) !== `https://${servername}/`) throw failure("blocked_address");
    if (!count(timeoutMs, 1) || !count(maxResponseBytes, 1)) throw failure("unreachable");
    const wire = requestBytes({ servername, path, headers, body });
    const cap = Math.min(maxResponseBytes, limits.maxResponseBytes);
    if (inFlight >= limits.maxInFlight) throw failure("unreachable");
    if (signal?.aborted) throw failure("timeout");

    inFlight++;
    let released = false;
    const release = () => { if (!released) { released = true; inFlight--; } };
    const done = new AbortController();
    let socket;
    try {
      socket = connect({ host: pinned, port: 443, servername, ALPNProtocols: ["http/1.1"], minVersion: "TLSv1.2",
        rejectUnauthorized: true, checkServerIdentity: tlsCheckServerIdentity, autoSelectFamily: false, lookup: refuseLookup,
        agent: false, session: undefined });
    } catch {
      release();
      throw failure("unreachable");
    }
    if (!socket || typeof socket.on !== "function" || typeof socket.destroy !== "function") { release(); throw failure("unreachable"); }
    // In flight until the socket is really closed, not just until the promise settles.
    socket.once("close", release);
    const kill = () => { if (!socket.destroyed) socket.destroy(); };

    return new Promise((resolve, reject) => {
        let settled = false, secured = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          done.abort();
          signal?.removeEventListener("abort", onAbort);
          kill();
          if (error) reject(error); else resolve(value);
        };
        const onAbort = () => finish(failure("timeout"));
        signal?.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(sleep(limits.connectTimeoutMs, done.signal)).then(() => {
          if (!done.signal.aborted && !secured) finish(failure("timeout"));
        });
        Promise.resolve(sleep(Math.min(timeoutMs, limits.timeoutMs), done.signal)).then(() => {
          if (!done.signal.aborted) finish(failure("timeout"));
        });
        socket.once("error", error => finish(failure(secured ? "unreachable" : tlsError(error) ? "tls" : "unreachable")));
        socket.once("close", () => finish(failure("unreachable")));
        const parser = responseParser({ cap, limits }, (error, value) => finish(error, value));
        socket.once("secureConnect", () => {
          secured = true;
          const remote = normalizeAddress(socket.remoteAddress);
          if (socket.authorized !== true) return finish(failure("tls"));
          if (!["TLSv1.2", "TLSv1.3"].includes(socket.getProtocol?.())) return finish(failure("tls"));
          if (socket.alpnProtocol !== false && socket.alpnProtocol !== "http/1.1" && socket.alpnProtocol !== undefined) {
            return finish(failure("tls"));
          }
          if (remote !== pinned || !isPublicAddress(remote)) return finish(failure("blocked_address"));
          socket.on("data", chunk => parser.push(chunk));
          socket.once("end", () => parser.end());
          socket.write(wire);
        });
    });
    // The promise may settle before the socket closes; the slot is released on "close" only.
  }

  return Object.freeze({ post, stats: () => Object.freeze({ inFlight }) });
}

// Certificate, name and protocol failures during the handshake; anything else before it is unreachable.
const tlsError = error => typeof error?.code === "string" &&
  /^ERR_TLS_|^ERR_SSL_|CERT|SELF_SIGNED|UNABLE_TO_|ALTNAME|DEPTH_ZERO/.test(error.code);

/**
 * A strict HTTP/1.1 response reader: status line and headers within maxHeaderBytes and maxHeaderCount,
 * one "100 Continue" skipped, any other 1xx refused, identity encoding only, body by content-length,
 * chunked or close, stopping at cap + 1 bytes (which G2 turns into response_too_large).
 */
function responseParser({ cap, limits }, callback) {
  let buffer = Buffer.alloc(0), state = "head", continues = 0, status = 0, mode = null, remaining = 0;
  const body = [];
  let bodyBytes = 0, done = false;
  const finish = (error, value) => { if (!done) { done = true; callback(error, value); } };
  const result = () => finish(null, { status, body: Buffer.concat(body).subarray(0, cap + 1) });
  const take = bytes => {
    const room = cap + 1 - bodyBytes;
    const part = bytes.subarray(0, Math.max(0, room));
    if (part.length) { body.push(part); bodyBytes += part.length; }
    if (bodyBytes > cap) { result(); return false; }
    return true;
  };

  function head() {
    const end = buffer.indexOf("\r\n\r\n");
    if (end === -1) {
      if (buffer.length > limits.maxHeaderBytes) finish(failure("response_too_large"));
      return false;
    }
    if (end + 4 > limits.maxHeaderBytes) { finish(failure("response_too_large")); return false; }
    const lines = buffer.subarray(0, end).toString("latin1").split("\r\n");
    buffer = buffer.subarray(end + 4);
    const match = /^HTTP\/1\.[01] ([1-5][0-9]{2})(?: [\x20-\x7e\t]*)?$/.exec(lines[0]);
    if (!match) { finish(failure("unreachable")); return false; }
    if (lines.length - 1 > limits.maxHeaderCount) { finish(failure("response_too_large")); return false; }
    const code = Number(match[1]);
    const fields = new Map();
    for (const line of lines.slice(1)) {
      const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([\x20-\x7e\t]*?)[ \t]*$/.exec(line);
      if (!field) { finish(failure("unreachable")); return false; }
      const name = field[1].toLowerCase();
      if (fields.has(name) && (name === "content-length" || name === "transfer-encoding" || name === "content-encoding")) {
        finish(failure("unreachable"));
        return false;
      }
      fields.set(name, field[2]);
    }
    if (code >= 100 && code < 200) {
      if (code !== 100 || ++continues > 1) { finish(failure("unreachable")); return false; }
      return true; // Read the next head.
    }
    status = code;
    const encoding = fields.get("content-encoding");
    if (encoding !== undefined && encoding.toLowerCase() !== "identity") { finish(failure("unreachable")); return false; }
    const transfer = fields.get("transfer-encoding");
    const length = fields.get("content-length");
    if (transfer !== undefined) {
      if (transfer.toLowerCase() !== "chunked" || length !== undefined) { finish(failure("unreachable")); return false; }
      mode = "chunked";
      state = "chunk-size";
    } else if (length !== undefined) {
      if (!/^[0-9]{1,15}$/.test(length)) { finish(failure("unreachable")); return false; }
      remaining = Number(length);
      mode = "length";
      state = "body";
      if (remaining === 0) { result(); return false; }
    } else {
      mode = "close";
      state = "body";
    }
    return true;
  }

  function step() {
    while (!done) {
      if (state === "head") { if (!head()) return; continue; }
      if (mode === "length") {
        if (!buffer.length) return;
        const part = buffer.subarray(0, remaining);
        buffer = buffer.subarray(part.length);
        remaining -= part.length;
        if (!take(part)) return;
        if (remaining === 0) { result(); return; }
        continue;
      }
      if (mode === "close") {
        if (!buffer.length) return;
        const part = buffer;
        buffer = Buffer.alloc(0);
        if (!take(part)) return;
        continue;
      }
      // chunked
      if (state === "chunk-size") {
        const end = buffer.indexOf("\r\n");
        if (end === -1) { if (buffer.length > 1024) finish(failure("unreachable")); return; }
        const sizeLine = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 2);
        const size = /^([0-9a-fA-F]{1,8})(;[\x20-\x7e]*)?$/.exec(sizeLine);
        if (!size) { finish(failure("unreachable")); return; }
        remaining = parseInt(size[1], 16);
        state = remaining === 0 ? "trailer" : "chunk";
        continue;
      }
      if (state === "chunk") {
        if (!buffer.length) return;
        const part = buffer.subarray(0, remaining);
        buffer = buffer.subarray(part.length);
        remaining -= part.length;
        if (!take(part)) return;
        if (remaining === 0) state = "chunk-end";
        continue;
      }
      if (state === "chunk-end") {
        if (buffer.length < 2) return;
        if (buffer[0] !== 13 || buffer[1] !== 10) { finish(failure("unreachable")); return; }
        buffer = buffer.subarray(2);
        state = "chunk-size";
        continue;
      }
      if (state === "trailer") {
        // Trailers are read and ignored, within the header bound.
        const end = buffer.indexOf("\r\n");
        if (end === -1) { if (buffer.length > limits.maxHeaderBytes) finish(failure("response_too_large")); return; }
        const line = buffer.subarray(0, end);
        buffer = buffer.subarray(end + 2);
        if (line.length === 0) { result(); return; }
        continue;
      }
      return;
    }
  }

  return {
    push(chunk) {
      if (done) return;
      buffer = Buffer.concat([buffer, chunk]);
      step();
    },
    end() {
      if (done) return;
      if (state === "body" && mode === "close") return result();
      finish(failure("unreachable"));
    },
  };
}
