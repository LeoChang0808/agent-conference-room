// The public edge in front of the real-seat Test MCP gateway, as a request
// handler only. Default off and not imported by any runtime, server or Worker.
// It opens no socket, binds no port, names no domain, reads no env or secret on
// its own and calls no provider. TLS ends at the tunnel edge in front of it; it
// refuses any request that did not arrive there over HTTPS.
//
// What it adds to the gateway:
// - one exact public Host and an exact path allowlist, with no decoding, no
//   trailing slash and no query except on GET /authorize;
// - POST/DELETE /mcp go to the injected gateway unchanged, so the gateway keeps
//   every check it already makes (and its own Host check must name the same host);
// - optionally, for one seat only (Claude Duet), the smallest OAuth front that
//   Claude's hosted connector client needs: protected resource metadata,
//   authorization server metadata, a consent page and a token endpoint. It mints
//   nothing. The token it hands out is the seat bearer that the local operator
//   already issued, sealed under a one-time pairing code that only the person at
//   the operator terminal sees. No dynamic client registration, no client ID
//   metadata fetch, no refresh token: when the bearer expires, the operator
//   issues a new one and the person connects again.
//
// The log gets a request number, a status and a fixed reason, never a header,
// query, form field, code, bearer, state or body.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as FS, promises as fs } from "node:fs";

export const EDGE_PATHS = Object.freeze({
  mcp: "/mcp",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  serverMetadata: "/.well-known/oauth-authorization-server",
  authorize: "/authorize",
  token: "/token",
});
// The redirect URI Claude's hosted apps (web, desktop, mobile, Duet) register, from
// Anthropic's connector authentication documentation. Claude Code uses a loopback
// redirect instead and is not a supported client here.
export const CLAUDE_HOSTED_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export const EDGE_SCOPES = Object.freeze(["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"]);
export const OAUTH_LIMIT_BOUNDS = Object.freeze({
  pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 8, maxAttempts: 5, requestsPerMinute: 60, maxFormBytes: 4096,
});
export const PAIRING_MAX_TTL_MS = 15 * 60000;

const BEARER = /^aot_[A-Za-z0-9_-]{43}$/;
const PAIRING_CODE = /^aop_[A-Za-z0-9_-]{22}$/;
const PAIRING_ID = /^[A-Za-z0-9_-]{22}$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SEATS = ["claude", "grok"];
const MINUTE = 60000;
const INFO = "ai-office-test-pairing-v1";
const NO_STORE = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff" });

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const b64 = buffer => Buffer.from(buffer).toString("base64url");
const sha256 = value => createHash("sha256").update(value).digest();
const sameText = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const escape = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function keyFor(code, salt, id) {
  return Buffer.from(hkdfSync("sha256", Buffer.from(code, "utf8"), salt, Buffer.from(`${INFO}|${id}`, "utf8"), 32));
}
const aadOf = record => Buffer.from(JSON.stringify({ v: record.v, id: record.id, seat: record.seat,
  clientId: record.clientId, expiresAt: record.expiresAt }), "utf8");

/**
 * Operator side, on the local terminal only. Seals a seat bearer that the
 * operator already issued under a fresh one-time pairing code. The record holds
 * no bearer in the clear and no digest of the code; only someone with the code
 * can open it. The code is returned once and must never be stored.
 */
export function sealPairing({ bearer, bearerExpiresAt, seat, clientId, ttlMs, now, random = size => randomBytes(size) } = {}) {
  if (typeof now !== "function" || typeof random !== "function") throw new TypeError("A clock and randomness are required");
  const at = now();
  if (typeof bearer !== "string" || !BEARER.test(bearer) || !SEATS.includes(seat) || typeof clientId !== "string" ||
    !CLIENT_ID.test(clientId) || !count(ttlMs, 1) || ttlMs > PAIRING_MAX_TTL_MS || !count(bearerExpiresAt, 1) ||
    bearerExpiresAt <= at + ttlMs) {
    throw new TypeError("A seat bearer that outlives the pairing, a lead seat, a client ID and a pairing of at most 15 minutes are required");
  }
  const code = "aop_" + b64(random(16));
  const record = { v: 1, id: b64(random(16)), seat, clientId, expiresAt: at + ttlMs };
  const salt = random(16), iv = random(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(code, salt, record.id), iv);
  cipher.setAAD(aadOf(record));
  const data = Buffer.concat([cipher.update(JSON.stringify({ bearer, expiresAt: bearerExpiresAt }), "utf8"), cipher.final()]);
  return Object.freeze({ code, record: Object.freeze({ ...record, salt: b64(salt), iv: b64(iv), data: b64(data),
    tag: b64(cipher.getAuthTag()) }) });
}

/** Opens a sealed pairing with its code; throws E_PAIRING on any mismatch. */
export function openPairing(record, code, { seat, clientId, now }) {
  const fail = () => { throw Object.assign(new Error("E_PAIRING"), { code: "E_PAIRING" }); };
  if (!object(record) || record.v !== 1 || typeof record.id !== "string" || !PAIRING_ID.test(record.id) ||
    record.seat !== seat || record.clientId !== clientId || !count(record.expiresAt, 1) || now() >= record.expiresAt ||
    typeof code !== "string" || !PAIRING_CODE.test(code)) fail();
  let opened;
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFor(code, Buffer.from(record.salt, "base64url"), record.id),
      Buffer.from(record.iv, "base64url"));
    decipher.setAAD(aadOf(record));
    decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
    opened = JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.data, "base64url")), decipher.final()]).toString("utf8"));
  } catch {
    fail();
  }
  if (!object(opened) || typeof opened.bearer !== "string" || !BEARER.test(opened.bearer) || !count(opened.expiresAt, 1) ||
    now() >= opened.expiresAt) fail();
  return opened;
}

/** A pairing store in memory, for tests and for a server that loads the record itself. */
export function createMemoryPairingStore(record = null) {
  let held = record;
  return { read: async () => held, burn: async id => { if (held?.id === id) held = null; },
    put: next => { held = next; } };
}

/**
 * A pairing store over one file the operator writes (0600, owned by this
 * process's user, not a link). Burning it removes the file.
 */
export function createFilePairingStore(path) {
  if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("An absolute path is required");
  return {
    async read() {
      let handle;
      try {
        handle = await fs.open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096 ||
          (typeof process.getuid === "function" && stat.uid !== process.getuid())) return null;
        return JSON.parse(await handle.readFile("utf8"));
      } catch {
        return null;
      } finally {
        await handle.close();
      }
    },
    async burn() {
      await fs.rm(path, { force: true });
    },
  };
}

function page(title, lines, extra = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">` +
    `<title>${escape(title)}</title></head><body><h1>${escape(title)}</h1>` +
    lines.map(line => `<p>${escape(line)}</p>`).join("") + extra + `</body></html>`;
}

function strictParams(text, maxPairs) {
  const params = new URLSearchParams(text);
  const out = {};
  let pairs = 0;
  for (const [name, value] of params) {
    if (++pairs > maxPairs || Object.hasOwn(out, name) || name.length > 64 || value.length > 1024) return null;
    out[name] = value;
  }
  return out;
}

/**
 * `gateway` is the object createOfficeMcpGateway returns (its `handle` only).
 * `publicHost` is the one hostname the tunnel routes here, lower case, no port.
 * `killSwitch()` must return exactly false to run; it is read on every request.
 * `oauth`, when given, must be `{ enabled: true, seat, clientId, redirectUri, pairings, limits }`.
 */
export function createConnectorEdge({ enabled = false, killSwitch, publicHost, gateway, now, random = size => randomBytes(size),
  log = () => {}, oauth } = {}) {
  if (typeof killSwitch !== "function" || typeof now !== "function" || typeof random !== "function" ||
    typeof log !== "function" || typeof gateway?.handle !== "function") {
    throw new TypeError("A kill switch, clock, randomness, log and gateway are required");
  }
  if (typeof publicHost !== "string" || publicHost.length > 253 || !HOST.test(publicHost)) {
    throw new TypeError("The server must fix one lower-case public hostname with no port");
  }
  const origin = `https://${publicHost}`, resource = origin + EDGE_PATHS.mcp;
  let auth = null;
  if (oauth !== undefined) {
    const redirect = (() => { try { return new URL(oauth?.redirectUri); } catch { return null; } })();
    if (!object(oauth) || oauth.enabled !== true || !SEATS.includes(oauth.seat) || typeof oauth.clientId !== "string" ||
      !CLIENT_ID.test(oauth.clientId) || !redirect || redirect.protocol !== "https:" || redirect.href !== oauth.redirectUri ||
      redirect.search || redirect.hash || redirect.username || redirect.password ||
      typeof oauth.pairings?.read !== "function" || typeof oauth.pairings?.burn !== "function" ||
      !object(oauth.limits) || Object.keys(oauth.limits).length !== Object.keys(OAUTH_LIMIT_BOUNDS).length ||
      !Object.entries(OAUTH_LIMIT_BOUNDS).every(([name, max]) => count(oauth.limits[name], 1) && oauth.limits[name] <= max)) {
      throw new TypeError("OAuth needs enabled true, one lead seat, a client ID, an exact https redirect URI, a pairing store and every limit");
    }
    auth = Object.freeze({ seat: oauth.seat, clientId: oauth.clientId, redirectUri: oauth.redirectUri,
      redirectOrigin: redirect.origin, pairings: oauth.pairings, limits: Object.freeze({ ...oauth.limits }) });
  }

  const pending = new Map(), codes = new Map(), failures = new Map();
  let requests = 0, window = { minute: -1, count: 0 };
  const reply = (status, body, headers = {}, type = "application/json") => ({ status,
    headers: { ...NO_STORE, ...(body === undefined ? {} : { "content-type": type }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const refused = status => reply(status, { error: "Request refused" });
  const html = (status, body, headers = {}) => reply(status, body, {
    "content-security-policy": `default-src 'none'; form-action 'self' ${auth.redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
    "x-frame-options": "DENY", "referrer-policy": "no-referrer", ...headers }, "text/html; charset=utf-8");
  const off = () => {
    let engaged;
    try {
      engaged = killSwitch() !== false;
    } catch {
      engaged = true;
    }
    if (enabled !== true || engaged) {
      pending.clear();
      codes.clear();
      failures.clear();
      return true;
    }
    return false;
  };
  const expire = at => {
    for (const [key, entry] of pending) if (at - entry.createdAt >= auth.limits.pendingTtlMs) pending.delete(key);
    for (const [key, entry] of codes) if (at - entry.createdAt >= auth.limits.codeTtlMs) codes.delete(key);
  };
  const limited = at => {
    const minute = Math.floor(at / MINUTE);
    if (window.minute !== minute) window = { minute, count: 0 };
    return ++window.count > auth.limits.requestsPerMinute;
  };

  function serverMetadata() {
    // No registration endpoint and no client ID metadata documents: the client ID is pre-registered.
    return { issuer: origin, authorization_endpoint: origin + EDGE_PATHS.authorize, token_endpoint: origin + EDGE_PATHS.token,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...EDGE_SCOPES], authorization_response_iss_parameter_supported: true };
  }

  async function authorizePage(query, at) {
    const params = strictParams(query, 12);
    // A bad client or redirect URI is never redirected to (RFC 6749 4.1.2.1).
    if (!params || !sameText(params.client_id, auth.clientId) || params.redirect_uri !== auth.redirectUri) {
      return ["client", html(400, page("Request refused", ["This sign-in request is not for this connector."]))];
    }
    const scopes = (params.scope ?? EDGE_SCOPES.join(" ")).split(" ").filter(Boolean);
    if (params.response_type !== "code" || params.code_challenge_method !== "S256" ||
      !CHALLENGE.test(params.code_challenge ?? "") || typeof params.state !== "string" || !/^[\x21-\x7e]{1,512}$/.test(params.state) ||
      (params.resource !== undefined && params.resource !== resource) || scopes.length === 0 ||
      !scopes.every(scope => EDGE_SCOPES.includes(scope)) || new Set(scopes).size !== scopes.length) {
      return ["params", html(400, page("Request refused", ["This sign-in request is incomplete or asks for more than this connector allows."]))];
    }
    const record = await auth.pairings.read();
    if (!object(record) || record.seat !== auth.seat || record.clientId !== auth.clientId || !count(record.expiresAt, 1) ||
      at >= record.expiresAt) {
      return ["no_pairing", html(409, page("No pairing is open", ["Ask the operator to issue a seat credential and a pairing code, then start again."]))];
    }
    if (pending.size >= auth.limits.maxPending) return ["pending_full", html(429, page("Too many sign-ins", ["Try again in a few minutes."]))];
    const id = b64(random(16));
    pending.set(id, { challenge: params.code_challenge, state: params.state, scope: scopes.join(" "), createdAt: at });
    const form = `<form method="post" action="${EDGE_PATHS.authorize}"><input type="hidden" name="request" value="${escape(id)}">` +
      `<label>Pairing code <input name="pairing_code" autocomplete="off" spellcheck="false" required></label> ` +
      `<button type="submit">Connect</button></form>`;
    return ["authorize_page", html(200, page("Connect an AI Office Test seat", [
      `Seat: ${auth.seat}. Test data only.`,
      `After you enter the pairing code, you go back to ${new URL(auth.redirectUri).host}, which then holds this seat's credential until it expires.`,
      `Scopes: ${scopes.join(", ")}.`,
    ], form))];
  }

  async function authorizeSubmit(request, at) {
    const headers = request.headers;
    // A browser form post carries its own origin; anything else is not this page.
    if (headers.origin !== origin || (headers["sec-fetch-site"] !== undefined && headers["sec-fetch-site"] !== "same-origin")) {
      return ["csrf", html(403, page("Request refused", ["This form was not sent from this page."]))];
    }
    const form = formOf(request);
    // Any form that names a request spends it, well formed or not.
    const entry = typeof form?.request === "string" ? pending.get(form.request) : undefined;
    if (typeof form?.request === "string") pending.delete(form.request);
    if (!form || Object.keys(form).length !== 2 || typeof form.request !== "string" || typeof form.pairing_code !== "string") {
      return ["form", html(400, page("Request refused", ["The form is incomplete."]))];
    }
    if (!entry) return ["request_unknown", html(400, page("Request expired", ["Start the connection again from your app."]))];
    const record = await auth.pairings.read();
    let opened;
    try {
      opened = openPairing(record, form.pairing_code.trim(), { seat: auth.seat, clientId: auth.clientId, now: () => at });
    } catch {
      if (object(record) && PAIRING_ID.test(record.id ?? "")) {
        const attempts = (failures.get(record.id) ?? 0) + 1;
        failures.set(record.id, attempts);
        if (attempts >= auth.limits.maxAttempts) {
          failures.delete(record.id);
          await auth.pairings.burn(record.id);
        }
      }
      return ["pairing_refused", html(400, page("Pairing code refused", ["Start the connection again and check the code."]))];
    }
    // One pairing gives one authorization code, once.
    failures.delete(record.id);
    await auth.pairings.burn(record.id);
    const code = b64(random(32));
    codes.set(b64(sha256(code)), { bearer: opened.bearer, expiresAt: opened.expiresAt, challenge: entry.challenge,
      scope: entry.scope, createdAt: at });
    const location = new URL(auth.redirectUri);
    location.search = new URLSearchParams({ code, state: entry.state, iss: origin }).toString();
    return ["authorized", reply(302, undefined, { location: location.href, "referrer-policy": "no-referrer" })];
  }
  function formOf(request) {
    if (!/^application\/x-www-form-urlencoded(;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) return null;
    const body = request.body;
    if (!(body instanceof Uint8Array) || body.length === 0 || body.length > auth.limits.maxFormBytes) return null;
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      return null;
    }
    return strictParams(text, 8);
  }

  function token(request, at) {
    const error = (status, code) => reply(status, { error: code }, { pragma: "no-cache" });
    // The token endpoint is called server to server; a browser origin is not expected.
    if (request.headers.origin !== undefined) return ["origin", error(400, "invalid_request")];
    if (request.headers.authorization !== undefined) return ["client_auth", error(401, "invalid_client")];
    const form = formOf(request);
    if (!form) return ["form", error(400, "invalid_request")];
    if (form.grant_type !== "authorization_code") return ["grant_type", error(400, "unsupported_grant_type")];
    if (!sameText(form.client_id, auth.clientId)) return ["client", error(401, "invalid_client")];
    const key = typeof form.code === "string" && form.code.length <= 64 ? b64(sha256(form.code)) : null;
    const entry = key && codes.get(key);
    if (key) codes.delete(key); // A code is spent by its first use, right or wrong.
    if (!entry || at - entry.createdAt >= auth.limits.codeTtlMs || form.redirect_uri !== auth.redirectUri ||
      (form.resource !== undefined && form.resource !== resource) || typeof form.code_verifier !== "string" ||
      !VERIFIER.test(form.code_verifier) || !sameText(b64(sha256(form.code_verifier)), entry.challenge)) {
      return ["grant", error(400, "invalid_grant")];
    }
    const expiresIn = Math.floor((entry.expiresAt - at) / 1000);
    if (expiresIn < 60) return ["expired", error(400, "invalid_grant")];
    return ["token", reply(200, { access_token: entry.bearer, token_type: "Bearer", expires_in: expiresIn, scope: entry.scope },
      { pragma: "no-cache" })];
  }

  async function route(request) {
    const { method, path, headers } = request;
    if (!object(headers) || typeof path !== "string" || typeof method !== "string") return ["shape", refused(400)];
    for (const [name, value] of Object.entries(headers)) {
      if (name !== name.toLowerCase() || typeof value !== "string" || value.length > 4096) return ["headers", refused(400)];
    }
    if (headers.host !== publicHost) return ["host", refused(421)];
    // Only requests that reached the tunnel edge over HTTPS; nothing here downgrades.
    if (headers["x-forwarded-proto"] !== "https") return ["not_https", refused(400)];
    const mark = path.indexOf("?");
    const bare = mark === -1 ? path : path.slice(0, mark), query = mark === -1 ? null : path.slice(mark + 1);
    if (bare === EDGE_PATHS.mcp) {
      if (query !== null) return ["query", refused(404)];
      const response = await gateway.handle(request);
      if (auth && response?.status === 401) {
        return ["mcp_401", { ...response, headers: { ...response.headers,
          "www-authenticate": `Bearer resource_metadata="${origin}${EDGE_PATHS.resourceMetadata}"` } }];
      }
      return ["mcp", response];
    }
    if (!auth || !Object.values(EDGE_PATHS).includes(bare)) return ["path", refused(404)];
    if (query !== null && !(bare === EDGE_PATHS.authorize && method === "GET")) return ["query", refused(404)];
    const at = now();
    expire(at);
    if (limited(at)) return ["rate", refused(429)];
    if (bare === EDGE_PATHS.resourceMetadata || bare === EDGE_PATHS.serverMetadata) {
      if (method !== "GET") return ["method", refused(405)];
      return bare === EDGE_PATHS.resourceMetadata
        ? ["resource_metadata", reply(200, { resource, authorization_servers: [origin], scopes_supported: [...EDGE_SCOPES],
          bearer_methods_supported: ["header"] })]
        : ["server_metadata", reply(200, serverMetadata())];
    }
    if (bare === EDGE_PATHS.authorize) {
      if (method === "GET") return authorizePage(query ?? "", at);
      if (method === "POST") return authorizeSubmit(request, at);
      return ["method", refused(405)];
    }
    if (method !== "POST") return ["method", refused(405)];
    return token(request, at);
  }

  async function handle(request) {
    const number = ++requests;
    let reason, response;
    if (off()) [reason, response] = ["off", refused(503)];
    else {
      try {
        [reason, response] = await route(request ?? {});
      } catch {
        [reason, response] = ["error", refused(500)];
      }
      // A kill switch engaged while we waited withholds the answer.
      if (reason !== "mcp" && reason !== "mcp_401" && off()) [reason, response] = ["off", refused(503)];
    }
    log({ request: number, status: response.status, reason });
    return response;
  }

  return Object.freeze({ handle,
    /** Counts only: no code, bearer, state or request ID. */
    stats: () => Object.freeze({ pending: pending.size, codes: codes.size }) });
}
