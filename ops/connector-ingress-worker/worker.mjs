// N7-EXT-C2: the public ingress Worker in front of the connector edge (design: docs/n7-ext-cloudflare-worker-vpc-ingress.md).
// Source only and default off. Nothing deploys it: there is no wrangler file, no account, route, hostname or binding ID
// here, and it imports nothing (not even the edge's modules), so a bundler would take this file alone.
//
// What it does, once a Worker runtime calls `fetch(request, env)`:
// - refuses everything unless env.INGRESS_ENABLED is exactly "true" and env.INGRESS_PUBLIC_HOST is one valid lower-case
//   host name (503, no subrequest);
// - accepts only the edge's exact routes and methods (POST/DELETE /mcp; the four OAuth routes only with
//   INGRESS_OAUTH="true"), the exact Host, https, a query only on GET /authorize; everything else 400/404/405/421;
// - forwards only six base headers plus route-specific Origin / Sec-Fetch-Site security evidence, refuses
//   transfer-encoding and joined duplicates, requires Content-Length on
//   POST and reads at most 16 KiB (the edge listener's limit, as session A's relay); no body on GET/DELETE;
// - calls env.EDGE.fetch (the single Workers VPC Service binding) once, to https://<public host><path>, with
//   redirect "manual" and no retry; one finite 15 s deadline covers admission, the binding call and the response, even
//   when the binding or a stream ignores AbortSignal, and no cancel is ever waited on; once the deadline passes an
//   irrevocable expired state (set before any abort or cancel) stops the request: no binding call after a 408, no
//   read result used, and a late answer's body is cancelled unread and left unlocked;
// - returns the edge's status and body unchanged, buffered up to 256 KiB, with a fixed response header allowlist and
//   no-store; 101/204/205/304 bodyless; the only redirect passed is the edge's OAuth 302 from POST /authorize to a
//   provider callback carrying this host as `iss`; anything else from upstream (throw, timeout, redirect, over-long body)
//   becomes a fixed 502, which says "outcome_unknown" for any request that may have changed state (every /authorize
//   request included: GET creates a pending pairing challenge).
// Paths: WHATWG URL parsing (in Node, and as far as known in Workers) removes dot segments and turns backslashes into
// slashes before this code sees request.url, so the raw-path checks below only act where a runtime leaves the raw path
// visible; they do not prove exact raw rejection. Whether Cloudflare normalizes before the Worker, and how, must be
// confirmed live; the edge checks the exact path again behind the tunnel.
// It holds no secret, reads no Authorization value (only passes it on), stores nothing, caches nothing and logs nothing by default.
// Identity, grants, seats and OAuth stay with the edge and core.

export const INGRESS_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxResponseBytes: 262144, deadlineMs: 15000,
  maxHeaderValueLength: 4096, maxQueryLength: 2048, maxUrlLength: 4096 });

// The provider callbacks the edge can redirect to (office-connector-edge.mjs CLAUDE_HOSTED_REDIRECT_URI and
// OPENAI_REDIRECT_DOMAINS), copied so this file stands alone; a test keeps them equal.
export const INGRESS_REDIRECTS = Object.freeze({ claude: "https://claude.ai/api/mcp/auth_callback", openaiDomains: Object.freeze(["chatgpt.com", "openai.com"]) });
const BODYLESS = [101, 204, 205, 304];

// The edge's paths (office-connector-edge.mjs EDGE_PATHS), copied so this file stands alone; a test keeps them equal.
export const INGRESS_PATHS = Object.freeze({
  mcp: "/mcp",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  serverMetadata: "/.well-known/oauth-authorization-server",
  authorize: "/authorize",
  token: "/token",
});

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
// Base request headers; Host comes from the fixed URL. Security evidence is added only by the route-specific rules.
const FORWARD = ["content-type", "content-length", "accept", "authorization", "mcp-session-id", "mcp-protocol-version"];
// Headers a Fetch runtime joins with ", " when sent twice; a comma in them means a duplicate (or a bad value).
const SINGLE = ["authorization", "content-length", "content-type", "mcp-session-id", "mcp-protocol-version", "host", "origin", "sec-fetch-site"];
// Hop-by-hop and proxy headers: refused outright (a client cannot nominate a header to be dropped or kept this way).
const HOP = ["transfer-encoding", "upgrade", "te", "trailer", "keep-alive", "proxy-connection", "proxy-authorization"];
// The only Connection values accepted; any other token nominates a header as hop-by-hop and is refused.
const CONNECTION = ["keep-alive", "close"];
const RAW_PATH = /^\/[A-Za-z0-9._\/-]*$/;
// Response headers that come back (session A's relay list).
const RETURN = ["content-type", "cache-control", "pragma", "mcp-session-id", "www-authenticate", "allow", "location",
  "content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy"];
const FIXED = Object.freeze({ "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });

/** Method list per exact path: /mcp always, the OAuth paths only when asked for. */
export function ingressRoutes(oauth) {
  const routes = { [INGRESS_PATHS.mcp]: ["POST", "DELETE"] };
  if (oauth === true) {
    routes[INGRESS_PATHS.resourceMetadata] = ["GET"];
    routes[INGRESS_PATHS.serverMetadata] = ["GET"];
    routes[INGRESS_PATHS.authorize] = ["GET", "POST"];
    routes[INGRESS_PATHS.token] = ["POST"];
  }
  return Object.freeze(routes);
}

/** The settings, or null (off, or anything not exactly right: fail closed). */
export function ingressSettings(env) {
  if (!env || typeof env !== "object" || env.INGRESS_ENABLED !== "true") return null;
  const host = env.INGRESS_PUBLIC_HOST;
  if (typeof host !== "string" || host.length > 253 || !HOST.test(host)) return null;
  if (env.INGRESS_OAUTH !== undefined && env.INGRESS_OAUTH !== "true") return null;
  if (typeof env.EDGE?.fetch !== "function") return null;
  const { AI_OFFICE_TEST_WINDOW: profile, AI_OFFICE_TEST_CUTOFF_MS: raw } = env;
  const bounded = profile !== undefined || raw !== undefined;
  if (bounded && (profile !== "bounded" || typeof raw !== "string" || !/^[1-9][0-9]{12}$/.test(raw))) return null;
  return Object.freeze({ cutoffAt: bounded ? Number(raw) : null, host, routes: ingressRoutes(env.INGRESS_OAUTH === "true"), edge: env.EDGE });
}

function fixed(status, error, extra = {}) {
  return new Response(JSON.stringify({ error }), { status, headers: { ...FIXED, ...extra } });
}

/**
 * A request that may have changed state upstream: its lost answer is "outcome unknown", never "failed". Every method on
 * /mcp and /token, and every /authorize request (GET stores a pending pairing challenge, POST spends it).
 */
function mayChangeState(method, path) {
  return path === INGRESS_PATHS.mcp || path === INGRESS_PATHS.token || path === INGRESS_PATHS.authorize;
}

/** Cancels without waiting: a stream that ignores cancel must not hold the answer. */
function drop(target) {
  try { Promise.resolve(target?.cancel?.()).catch(() => {}); } catch {}
}

class Expired extends Error {}

/** Throws once the deadline has passed: no read result, subrequest or response is used after that point. */
function live(state) {
  if (state.expired || windowClosed(state)) throw new Expired("expired");
}

function windowClosed(state) {
  if (state.cutoffAt !== null && !(state.now() < state.cutoffAt)) state.windowExpired = true;
  return state.windowExpired === true;
}

/** Releases a reader's lock if that is possible now; never throws, never waits. */
function release(reader) {
  try { reader.releaseLock(); } catch {}
}

/**
 * Reads at most `limit` bytes; null when the stream is longer. Registers its reader so a deadline can drop it, and
 * stops (throwing Expired) as soon as a read settles after the deadline, without looking at what it returned.
 */
async function readBounded(stream, limit, state) {
  if (stream === null || stream === undefined) return new Uint8Array(0);
  live(state);
  const reader = stream.getReader();
  state.open.add(reader);
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      live(state);
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new TypeError("Not bytes");
      total += value.byteLength;
      if (total > limit) {
        drop(reader);
        return null;
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Expired) drop(reader);
    throw error;
  } finally {
    state.open.delete(reader);
    release(reader);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}

/** The checks before anything leaves: [error response] or [null, path, search, headers, body]. */
async function admit(request, settings, state) {
  const bad = reason => [fixed(400, "bad_request"), reason];
  let url;
  if (typeof request?.url !== "string" || request.url.length > INGRESS_LIMITS.maxUrlLength || request.url.includes("#")) {
    return bad("url_shape");
  }
  try { url = new URL(request.url); } catch { return bad("url_parse"); }
  if (url.protocol !== "https:") return [fixed(400, "https_required"), "https_required"];
  if (HOP.some(name => request.headers.has(name))) return bad("hop");
  const connection = request.headers.get("connection");
  if (connection !== null && !connection.split(",").map(token => token.trim().toLowerCase()).every(token => CONNECTION.includes(token))) {
    return bad("connection");
  }
  for (const name of SINGLE) {
    const value = request.headers.get(name);
    if (value !== null && value.includes(",")) return bad("duplicate");
  }
  const hostHeader = request.headers.get("host");
  if (url.host !== settings.host || (hostHeader !== null && hostHeader !== settings.host)) return [fixed(421, "misdirected")];
  if (url.username || url.password) return bad("userinfo");
  const path = url.pathname;
  // The path exactly as sent, where the runtime leaves it visible: no dot segments, empty segments, encoding, trailing
  // slash or other characters, and the same as the parsed one.
  const rawStart = request.url.indexOf("/", url.protocol.length + 2);
  const rawEnd = request.url.indexOf("?");
  const rawPath = rawStart === -1 ? "" : request.url.slice(rawStart, rawEnd === -1 ? undefined : rawEnd);
  if (rawPath !== path || !RAW_PATH.test(rawPath) || rawPath.includes("//") || /\/\.\.?(\/|$)/.test(rawPath)) {
    return [fixed(404, "not_found")];
  }
  const methods = Object.hasOwn(settings.routes, path) ? settings.routes[path] : null;
  if (!methods) return [fixed(404, "not_found")];
  const method = request.method;
  if (!methods.includes(method)) return [fixed(405, "method_not_allowed", { allow: methods.join(", ") })];
  // The raw request line can carry a "?" with nothing after it; URL drops it, so check the raw text too.
  const rawQuery = request.url.includes("?");
  if (rawQuery && !(path === INGRESS_PATHS.authorize && method === "GET")) return [fixed(404, "not_found")];
  if (rawQuery && url.search.length - 1 > INGRESS_LIMITS.maxQueryLength) return [fixed(414, "uri_too_long")];
  const headers = new Headers();
  // Preserve browser security evidence only where the existing edge consumes it.
  // Server-only token/MCP routes must see both browser evidence headers if supplied.
  const securityHeaders = path === INGRESS_PATHS.authorize && method === "POST" ? ["origin", "sec-fetch-site"]
    : path === INGRESS_PATHS.token || path === INGRESS_PATHS.mcp ? ["origin", "sec-fetch-site"] : [];
  for (const name of [...FORWARD, ...securityHeaders]) {
    const value = request.headers.get(name);
    if (value === null) continue;
    if (value.length > INGRESS_LIMITS.maxHeaderValueLength) {
      return bad("header_length");
    }
    headers.set(name, value);
  }
  let body;
  const declared = request.headers.get("content-length");
  if (method === "POST") {
    if (declared === null || !/^(0|[1-9][0-9]{0,5})$/.test(declared)) return [fixed(411, "length_required")];
    const length = Number(declared);
    if (length > INGRESS_LIMITS.maxBodyBytes) return [fixed(413, "body_too_large")];
    body = await readBounded(request.body, INGRESS_LIMITS.maxBodyBytes, state);
    if (body === null) return [fixed(413, "body_too_large")];
    if (body.byteLength !== length) return bad("length");
  } else {
    if (declared !== null && declared !== "0") return bad("unexpected_length");
    const rest = await readBounded(request.body, 0, state);
    if (rest === null) return bad("unexpected_body");
    body = undefined;
    headers.delete("content-length");
  }
  return [null, path, rawQuery ? url.search : "", headers, body];
}

/** The answer, or a fixed 502 (outcome unknown when the request may have changed state). */
async function relay(settings, method, path, search, headers, body, state) {
  const failed = () => mayChangeState(method, path) ? fixed(502, "outcome_unknown") : fixed(502, "upstream_unavailable");
  let upstream;
  // The last check before anything leaves: once the deadline has passed (and 408 may already be answered), never call.
  live(state);
  const outgoing = new Request(`https://${settings.host}${path}${search}`,
    { method, headers, body, redirect: "manual", signal: state.controller.signal });
  live(state);
  state.sent = true;
  try {
    upstream = await settings.edge.fetch(outgoing);
  } catch {
    live(state);
    return failed();
  }
  // A late answer (after the deadline's 502): its body is dropped unread, never waited on.
  if (state.expired || windowClosed(state)) {
    drop(upstream?.body);
    live(state);
  }
  if (!(upstream instanceof Response)) return failed();
  const status = upstream.status;
  if (!Number.isInteger(status) || status < 200 || status > 599 ||
    status >= 300 && status < 400 && status !== 304 && !trustedRedirect(settings, method, path, status, upstream.headers.get("location"))) {
    drop(upstream.body);
    return failed();
  }
  let data;
  try {
    data = await readBounded(upstream.body, INGRESS_LIMITS.maxResponseBytes, state);
  } catch (error) {
    if (error instanceof Expired) throw error;
    return failed();
  }
  if (data === null) return failed();
  const out = new Headers();
  for (const name of RETURN) {
    const value = upstream.headers.get(name);
    if (value === null) continue;
    if (name === "location" && !(status >= 300 && status < 400 && status !== 304)) continue;
    out.set(name, value);
  }
  out.set("cache-control", "no-store");
  if (!out.has("x-content-type-options")) out.set("x-content-type-options", "nosniff");
  if (BODYLESS.includes(status)) drop(upstream.body);
  try {
    return new Response(BODYLESS.includes(status) ? null : data, { status, headers: out });
  } catch {
    return failed();
  }
}

/**
 * The edge's one redirect: 302 from POST /authorize with this host as `iss`. Trust boundary: the Worker checks only its
 * shape (https, no user info, port or fragment; Claude's exact callback URL, or an https host on or under chatgpt.com or
 * openai.com; exactly one `iss` equal to this host). It does not know which callback each client registered: the edge
 * enforces the exact registered redirect URI (RFC 6749 4.1.2.1) before it ever answers 302. The Worker keeps no list of
 * registered callbacks and adds none without a reviewed contract.
 */
function trustedRedirect(settings, method, path, status, location) {
  if (status !== 302 || method !== "POST" || path !== INGRESS_PATHS.authorize || typeof location !== "string") return false;
  let target;
  try { target = new URL(location); } catch { return false; }
  if (target.href !== location || target.protocol !== "https:" || target.username || target.password || target.port || target.hash) {
    return false;
  }
  const callback = target.origin + target.pathname === INGRESS_REDIRECTS.claude ||
    INGRESS_REDIRECTS.openaiDomains.some(domain => target.hostname === domain || target.hostname.endsWith("." + domain));
  return callback && target.searchParams.getAll("iss").length === 1 && target.searchParams.get("iss") === `https://${settings.host}`;
}

async function run(request, settings, state) {
  let admitted;
  try {
    admitted = await admit(request, settings, state);
  } catch (error) {
    if (error instanceof Expired) throw error;
    state.reason = "admission_error";
    return fixed(400, "bad_request");
  }
  live(state);
  const [refusal, reason] = admitted;
  if (refusal) {
    if (refusal.status === 400) state.reason = reason;
    return refusal;
  }
  const [, path, search, headers, body] = admitted;
  state.mutating = mayChangeState(request.method, path);
  return relay(settings, request.method, path, search, headers, body, state);
}

/**
 * One request through the ingress, within one finite deadline for everything (admission, binding call, response).
 * At the deadline the answer is fixed: 408 if nothing was sent, otherwise 502 (outcome_unknown for a request that may
 * have changed state). Open readers and the binding call are cancelled without waiting. `options.deadlineMs` is for tests.
 */
export async function handleIngress(request, env, options = {}) {
  const settings = ingressSettings(env);
  if (!settings) return fixed(503, "unavailable");
  const now = options.now ?? Date.now;
  const state = { sent: false, expired: false, mutating: true, open: new Set(), controller: new AbortController(),
    cutoffAt: settings.cutoffAt, now };
  if (windowClosed(state)) return fixed(503, "unavailable");
  const deadlineMs = Math.min(options.deadlineMs ?? INGRESS_LIMITS.deadlineMs,
    settings.cutoffAt === null ? Infinity : Math.max(0, settings.cutoffAt - now()));
  let timer;
  const expired = new Promise(resolve => { timer = setTimeout(() => resolve(null), deadlineMs); });
  let answer;
  try {
    answer = await Promise.race([run(request, settings, state).catch(() => null), expired]);
  } finally {
    clearTimeout(timer);
  }
  const ended = windowClosed(state);
  if (answer instanceof Response && !ended) {
    if (env.INGRESS_HTTP_DIAGNOSTICS === "true" && (answer.status === 400 || answer.status === 429)) {
      const reason = state.sent ? "upstream" : state.reason;
      if (reason === "upstream" || (answer.status === 400 && ["url_shape", "url_parse", "https_required",
        "hop", "connection", "duplicate", "userinfo", "header_length", "length", "unexpected_length",
        "unexpected_body", "admission_error"].includes(reason))) {
        try { console.log({ layer: "worker", status: answer.status, reason }); } catch {}
      }
    }
    return answer;
  }
  // Irrevocable, and set before abort and cancel: anything they make settle sees it and stops (no late subrequest).
  state.expired = true;
  try { state.controller.abort(); } catch {}
  for (const reader of state.open) drop(reader);
  state.open.clear();
  if (!state.sent) return ended ? fixed(503, "unavailable") : fixed(408, "request_timeout");
  return state.mutating ? fixed(502, "outcome_unknown") : fixed(502, "upstream_unavailable");
}

export default Object.freeze({ fetch: (request, env) => handleIngress(request, env) });
