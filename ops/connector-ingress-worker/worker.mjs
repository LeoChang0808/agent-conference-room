// N7-EXT-C2: the public ingress Worker in front of the connector edge (design: docs/n7-ext-cloudflare-worker-vpc-ingress.md).
// Source only and default off. Nothing deploys it: there is no wrangler file, no account, route, hostname or binding ID
// here, and it imports nothing (not even the edge's modules), so a bundler would take this file alone.
//
// What it does, once a Worker runtime calls `fetch(request, env)`:
// - refuses everything unless env.INGRESS_ENABLED is exactly "true" and env.INGRESS_PUBLIC_HOST is one valid lower-case
//   host name (503, no subrequest);
// - accepts only the edge's exact routes and methods (POST/DELETE /mcp; the four OAuth routes only with
//   INGRESS_OAUTH="true"), the exact Host, https, a query only on GET /authorize; everything else 400/404/405/421;
// - forwards only six request headers, refuses transfer-encoding and joined duplicates, requires Content-Length on
//   POST and reads at most 16 KiB (the edge listener's limit, as session A's relay); no body on GET/DELETE;
// - calls env.EDGE.fetch (the single Workers VPC Service binding) once, to https://<public host><path>, with
//   redirect "manual", a 15 s deadline and no retry;
// - returns the edge's status and body unchanged, buffered up to 256 KiB, with a fixed response header allowlist and
//   no-store; a redirect only from /authorize; anything else from upstream (throw, timeout, redirect, over-long body)
//   becomes a fixed 502, which says "outcome_unknown" for any request that may have changed state.
// It holds no secret, reads no Authorization value (only passes it on), stores nothing, caches nothing and logs nothing.
// Identity, grants, seats and OAuth stay with the edge and core.

export const INGRESS_LIMITS = Object.freeze({ maxBodyBytes: 16384, maxResponseBytes: 262144, deadlineMs: 15000,
  maxHeaderValueLength: 4096 });

// The edge's paths (office-connector-edge.mjs EDGE_PATHS), copied so this file stands alone; a test keeps them equal.
export const INGRESS_PATHS = Object.freeze({
  mcp: "/mcp",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  serverMetadata: "/.well-known/oauth-authorization-server",
  authorize: "/authorize",
  token: "/token",
});

const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
// Request headers that go on; Host comes from the fixed URL. Everything else is dropped.
const FORWARD = ["content-type", "content-length", "accept", "authorization", "mcp-session-id", "mcp-protocol-version"];
// Headers a Fetch runtime joins with ", " when sent twice; a comma in them means a duplicate (or a bad value).
const SINGLE = ["authorization", "content-length", "mcp-session-id", "mcp-protocol-version"];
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
  return Object.freeze({ host, routes: ingressRoutes(env.INGRESS_OAUTH === "true"), edge: env.EDGE });
}

function fixed(status, error, extra = {}) {
  return new Response(JSON.stringify({ error }), { status, headers: { ...FIXED, ...extra } });
}

/** A request that may have changed state upstream: its lost answer is "outcome unknown", never "failed". */
function mayChangeState(method, path) {
  return method === "DELETE" || method === "POST" && (path === INGRESS_PATHS.mcp || path === INGRESS_PATHS.token ||
    path === INGRESS_PATHS.authorize);
}

/** Reads at most `limit` bytes; null when the stream is longer. */
async function readBounded(stream, limit) {
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
  return out;
}

/** The checks before anything leaves: [error response] or [null, path, search, headers, body]. */
async function admit(request, settings) {
  let url;
  try { url = new URL(request.url); } catch { return [fixed(400, "bad_request")]; }
  if (url.protocol !== "https:") return [fixed(400, "https_required")];
  const hostHeader = request.headers.get("host");
  if (url.host !== settings.host || (hostHeader !== null && hostHeader !== settings.host)) return [fixed(421, "misdirected")];
  if (url.username || url.password) return [fixed(400, "bad_request")];
  const path = url.pathname;
  const methods = Object.hasOwn(settings.routes, path) ? settings.routes[path] : null;
  if (!methods) return [fixed(404, "not_found")];
  const method = request.method;
  if (!methods.includes(method)) return [fixed(405, "method_not_allowed", { allow: methods.join(", ") })];
  // The raw request line can carry a "?" with nothing after it; URL drops it, so check the raw text too.
  const rawQuery = request.url.includes("?");
  if (rawQuery && !(path === INGRESS_PATHS.authorize && method === "GET")) return [fixed(404, "not_found")];
  if (request.headers.has("transfer-encoding")) return [fixed(400, "bad_request")];
  const headers = new Headers();
  for (const name of FORWARD) {
    const value = request.headers.get(name);
    if (value === null) continue;
    if (value.length > INGRESS_LIMITS.maxHeaderValueLength || SINGLE.includes(name) && value.includes(",")) {
      return [fixed(400, "bad_request")];
    }
    headers.set(name, value);
  }
  let body;
  const declared = request.headers.get("content-length");
  if (method === "POST") {
    if (declared === null || !/^(0|[1-9][0-9]{0,5})$/.test(declared)) return [fixed(411, "length_required")];
    const length = Number(declared);
    if (length > INGRESS_LIMITS.maxBodyBytes) return [fixed(413, "body_too_large")];
    body = await readBounded(request.body, INGRESS_LIMITS.maxBodyBytes);
    if (body === null) return [fixed(413, "body_too_large")];
    if (body.byteLength !== length) return [fixed(400, "bad_request")];
  } else {
    if (declared !== null && declared !== "0") return [fixed(400, "bad_request")];
    const rest = await readBounded(request.body, 0);
    if (rest === null) return [fixed(400, "bad_request")];
    body = undefined;
    headers.delete("content-length");
  }
  return [null, path, rawQuery ? url.search : "", headers, body];
}

/** The answer, or a fixed 502 (outcome unknown when the request may have changed state). */
async function relay(settings, method, path, search, headers, body, options) {
  const failed = () => mayChangeState(method, path) ? fixed(502, "outcome_unknown") : fixed(502, "upstream_unavailable");
  const signal = AbortSignal.timeout(options.deadlineMs ?? INGRESS_LIMITS.deadlineMs);
  let upstream;
  try {
    upstream = await settings.edge.fetch(new Request(`https://${settings.host}${path}${search}`,
      { method, headers, body, redirect: "manual", signal }));
  } catch {
    return failed();
  }
  if (!(upstream instanceof Response)) return failed();
  const status = upstream.status;
  const redirect = status >= 300 && status < 400;
  if (redirect && !(path === INGRESS_PATHS.authorize && upstream.headers.has("location"))) {
    await upstream.body?.cancel().catch(() => {});
    return failed();
  }
  let data;
  try {
    data = await readBounded(upstream.body, INGRESS_LIMITS.maxResponseBytes);
  } catch {
    return failed();
  }
  if (data === null) return failed();
  const out = new Headers();
  for (const name of RETURN) {
    const value = upstream.headers.get(name);
    if (value === null) continue;
    if (name === "location" && path !== INGRESS_PATHS.authorize) continue;
    out.set(name, value);
  }
  out.set("cache-control", "no-store");
  if (!out.has("x-content-type-options")) out.set("x-content-type-options", "nosniff");
  const empty = status === 204 || status === 304 || method === "HEAD";
  return new Response(empty ? null : data, { status, headers: out });
}

/** One request through the ingress. `options.deadlineMs` exists for tests. */
export async function handleIngress(request, env, options = {}) {
  const settings = ingressSettings(env);
  if (!settings) return fixed(503, "unavailable");
  let admitted;
  try {
    admitted = await admit(request, settings);
  } catch {
    return fixed(400, "bad_request");
  }
  const [refusal, path, search, headers, body] = admitted;
  if (refusal) return refusal;
  return relay(settings, request.method, path, search, headers, body, options);
}

export default Object.freeze({ fetch: (request, env) => handleIngress(request, env) });
