// The public edge in front of the real-seat Test MCP gateway, as a request
// handler only. Default off and not imported by any runtime, server or Worker.
// It opens no socket, binds no port, names no domain, reads no env or secret on
// its own and calls no provider. TLS ends at the tunnel edge in front of it;
// whoever wires it must make the tunnel its only peer (see EXTERNAL-TEST-CONNECTOR.md).
//
// What it adds to the gateway:
// - one exact public Host and an exact path allowlist, with no decoding, no
//   trailing slash and no query except on GET /authorize;
// - POST/DELETE /mcp go to the injected gateway unchanged, so the gateway keeps
//   every check it already makes (and its own Host check must name the same host);
// - optionally, for the Claude seat and Claude's hosted connector client only,
//   the smallest OAuth front that client needs: protected resource metadata,
//   authorization server metadata, a consent page and a token endpoint. It mints
//   nothing. The token it hands out is the Claude seat bearer the local operator
//   already issued, sealed under a one-time pairing code that only the person at
//   the operator terminal sees. Before it gives out an authorization code, and
//   again at the token exchange, the trusted seat gate (the core gate's inspect)
//   must say the bearer is valid now, belongs to the Claude seat, holds exactly
//   the four seat scopes, and when it expires. No dynamic client registration,
//   no client ID metadata fetch, no refresh token.
//
// A second, separate client can be configured for the Dot seat (ChatGPT, package J): its own pre-registered
// client ID, the exact OpenAI callback from config (on an OpenAI domain), its own pairing store, the Test room
// fixed by the server for that client, and the same seat gate check with seat "dot". The two clients never share
// a client ID, pairing store, pairing record or code, and a request cannot choose a seat, tenant or room.
//
// A pairing is spent at most once: consuming it is serialized in this process,
// the store removes exactly the record that was read (a replacement or a
// restored copy fails closed), and spent pairing IDs are remembered until they
// expire.
//
// The log gets a request number, a status and a fixed reason, never a header,
// query, form field, code, bearer, state or body.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as FS, promises as fs } from "node:fs";
import { dirname, join } from "node:path";

export const EDGE_PATHS = Object.freeze({
  mcp: "/mcp",
  resourceMetadata: "/.well-known/oauth-protected-resource/mcp",
  serverMetadata: "/.well-known/oauth-authorization-server",
  authorize: "/authorize",
  token: "/token",
});
// The only redirect URI accepted: the one Claude's hosted apps (web, desktop,
// mobile, Duet) register, from Anthropic's connector authentication
// documentation. Claude Code (loopback) and every other client are refused.
export const CLAUDE_HOSTED_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
export const OAUTH_SEAT = "claude";
export const DOT_OAUTH_SEAT = "dot";
// The Dot client's callback must be exactly the configured value, on one of OpenAI's own domains. The exact
// callback comes from the client registration; nothing here guesses it.
export const OPENAI_REDIRECT_DOMAINS = Object.freeze(["chatgpt.com", "openai.com"]);
const SEAL_SEATS = [OAUTH_SEAT, DOT_OAUTH_SEAT];
const ROOM_KEYS = "officeId,roomId,tenant";
export const EDGE_SCOPES = Object.freeze(["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"]);
export const OAUTH_LIMIT_BOUNDS = Object.freeze({
  pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 8, maxAttempts: 5, requestsPerMinute: 60, maxFormBytes: 4096,
  callTimeoutMs: 8000,
});
export const PAIRING_MAX_TTL_MS = 15 * 60000;
// A token is handed out only if the seat credential has at least this long left.
export const MIN_TOKEN_LIFETIME_MS = 60000;

const BEARER = /^aot_[A-Za-z0-9_-]{43}$/;
const PAIRING_CODE = /^aop_[A-Za-z0-9_-]{22}$/;
const PAIRING_ID = /^[A-Za-z0-9_-]{22}$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{8,64}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MINUTE = 60000;
const INFO = "ai-office-test-pairing-v1";
const NO_STORE = Object.freeze({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
const REDIRECT_ORIGIN = new URL(CLAUDE_HOSTED_REDIRECT_URI).origin;

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value, min) => Number.isSafeInteger(value) && value >= min;
const b64 = buffer => Buffer.from(buffer).toString("base64url");
const sha256 = value => createHash("sha256").update(value).digest();
const sameText = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const escape = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const uid = () => typeof process.getuid === "function" ? process.getuid() : null;
const fullScopes = scopes => Array.isArray(scopes) && scopes.length === EDGE_SCOPES.length &&
  new Set(scopes).size === scopes.length && EDGE_SCOPES.every(scope => scopes.includes(scope));

function keyFor(code, salt, id) {
  return Buffer.from(hkdfSync("sha256", Buffer.from(code, "utf8"), salt, Buffer.from(`${INFO}|${id}`, "utf8"), 32));
}
const aadOf = record => Buffer.from(JSON.stringify({ v: record.v, id: record.id, seat: record.seat,
  clientId: record.clientId, expiresAt: record.expiresAt }), "utf8");

/**
 * Operator side, on the local terminal only. Seals a Claude seat bearer that
 * the operator already issued under a fresh one-time pairing code. The record
 * holds no bearer in the clear and no digest of the code; only someone with the
 * code can open it. The label "claude" is not trusted: the edge asks the seat
 * gate which seat the bearer really belongs to before it uses it.
 */
export function sealPairing({ bearer, bearerExpiresAt, clientId, ttlMs, now, random = size => randomBytes(size), seat = OAUTH_SEAT } = {}) {
  if (typeof now !== "function" || typeof random !== "function") throw new TypeError("A clock and randomness are required");
  const at = now();
  if (typeof bearer !== "string" || !BEARER.test(bearer) || typeof clientId !== "string" || !CLIENT_ID.test(clientId) ||
    !count(ttlMs, 1) || ttlMs > PAIRING_MAX_TTL_MS || !count(bearerExpiresAt, 1) || bearerExpiresAt <= at + ttlMs ||
    !SEAL_SEATS.includes(seat)) {
    throw new TypeError("A seat bearer that outlives the pairing, a client ID and a pairing of at most 15 minutes are required");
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
export function openPairing(record, code, { clientId, now, seat = OAUTH_SEAT }) {
  const fail = () => { throw Object.assign(new Error("E_PAIRING"), { code: "E_PAIRING" }); };
  if (!object(record) || record.v !== 1 || typeof record.id !== "string" || !PAIRING_ID.test(record.id) ||
    !SEAL_SEATS.includes(seat) || record.seat !== seat || record.clientId !== clientId || !count(record.expiresAt, 1) ||
    now() >= record.expiresAt ||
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

/**
 * Pairing store interface: read() -> { record, handle } | null, and
 * consume(id, handle) -> true only for the one caller that removed exactly the
 * record it read. This one keeps the record in memory.
 */
export function createMemoryPairingStore(record = null) {
  let held = record === null ? null : { record, handle: Symbol("pairing") };
  return {
    read: async () => held && { record: held.record, handle: held.handle },
    consume: async (id, handle) => {
      if (!held || held.record?.id !== id || held.handle !== handle) return false;
      held = null;
      return true;
    },
    put: next => { held = next === null ? null : { record: next, handle: Symbol("pairing") }; },
  };
}

async function privateDirectory(dir) {
  const stat = await fs.lstat(dir);
  return stat.isDirectory() && (stat.mode & 0o077) === 0 && (uid() === null || stat.uid === uid());
}
const privateFile = stat => stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600 &&
  (uid() === null || stat.uid === uid());

/**
 * A pairing store over one file the operator writes: a 0600 regular file with
 * one link, owned by this process's user, in an owner-only directory, opened
 * without following links. consume() moves the file aside atomically, checks it
 * is the very file that was read, and only then removes it. If the moved file
 * is anything else (a replacement or a restored copy written in between), it is
 * left where it was moved, nothing is deleted, and consume() answers false.
 */
export function createFilePairingStore(path, { random = size => randomBytes(size) } = {}) {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) throw new TypeError("An absolute path is required");
  const dir = dirname(path);
  async function load(file) {
    const handle = await fs.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!privateFile(stat) || stat.size > 4096) return null;
      return { record: JSON.parse(await handle.readFile("utf8")),
        // Inode numbers are reused after a delete; the birth time (kept across rename) tells a new file apart.
        handle: Object.freeze({ dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs, size: stat.size,
          mtimeMs: stat.mtimeMs }) };
    } finally {
      await handle.close();
    }
  }
  return {
    path,
    async read() {
      try {
        if (!await privateDirectory(dir)) return null;
        return await load(path);
      } catch {
        return null;
      }
    },
    async consume(id, handle) {
      if (typeof id !== "string" || !object(handle)) return false;
      const aside = join(dir, `.pairing-consumed-${Buffer.from(random(12)).toString("hex")}`);
      try {
        if (!await privateDirectory(dir)) return false;
        await fs.rename(path, aside);
      } catch {
        return false; // Someone else already moved it, or it is gone.
      }
      let moved;
      try {
        moved = await load(aside);
      } catch {
        return false;
      }
      if (!moved || moved.record?.id !== id ||
        !["dev", "ino", "birthtimeMs", "size", "mtimeMs"].every(key => moved.handle[key] === handle[key])) return false;
      await fs.rm(aside, { force: true });
      return true;
    },
  };
}

function page(title, lines, extra = "", consent = false) {
  // The document meta policy must agree with the HTTP header on the consent form;
  // a no-referrer meta otherwise overrides same-origin and can turn POST Origin into null.
  const referrerPolicy = consent ? "same-origin" : "no-referrer";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="${referrerPolicy}">` +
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

const sameRoom = (a, b) => object(a) && object(b) && Object.keys(a).sort().join() === ROOM_KEYS &&
  Object.keys(b).sort().join() === ROOM_KEYS && a.tenant === b.tenant && a.officeId === b.officeId && a.roomId === b.roomId;
const validRoom = value => object(value) && Object.keys(value).sort().join() === ROOM_KEYS && typeof value.tenant === "string" &&
  /^tenant-[a-z0-9-]{1,48}$/.test(value.tenant) && /^office-test-[a-z0-9-]{1,48}$/.test(value.officeId ?? "") &&
  /^room-test-[a-z0-9-]{1,48}$/.test(value.roomId ?? "");

/** The Dot client's profile, from server config only. */
function dotProfile(dotOauth, { room, sleep, claude }) {
  const fail = reason => { throw new TypeError("Dot OAuth: " + reason); };
  if (!object(dotOauth) || Object.keys(dotOauth).sort().join() !== "clientId,enabled,inspect,limits,pairings,redirectUri,room") {
    fail("exactly enabled, clientId, redirectUri, pairings, inspect, limits and room are required");
  }
  if (dotOauth.enabled !== true || typeof dotOauth.clientId !== "string" || !CLIENT_ID.test(dotOauth.clientId)) fail("enabled true and a client ID");
  let redirect;
  try { redirect = new URL(dotOauth.redirectUri); } catch { redirect = null; }
  if (!redirect || redirect.protocol !== "https:" || redirect.href !== dotOauth.redirectUri || redirect.search || redirect.hash ||
    redirect.username || redirect.password || redirect.port ||
    !OPENAI_REDIRECT_DOMAINS.some(domain => redirect.hostname === domain || redirect.hostname.endsWith("." + domain))) {
    fail("the exact registered https callback on an OpenAI domain");
  }
  if (typeof dotOauth.inspect !== "function" || typeof sleep !== "function") fail("the seat gate's inspect and sleep");
  if (typeof dotOauth.pairings?.read !== "function" || typeof dotOauth.pairings?.consume !== "function") fail("a pairing store");
  const limits = dotOauth.limits;
  if (!object(limits) || Object.keys(limits).length !== Object.keys(OAUTH_LIMIT_BOUNDS).length ||
    !Object.entries(OAUTH_LIMIT_BOUNDS).every(([name, max]) => count(limits[name], 1) && limits[name] <= max)) fail("every limit");
  // The server names the room this edge's gateway serves; the Dot client must be configured for that same room.
  if (!validRoom(dotOauth.room) || !validRoom(room) || !sameRoom(dotOauth.room, room)) fail("the server's own Test room, the same for the client");
  if (claude) {
    if (dotOauth.clientId === claude.clientId) fail("a client ID of its own");
    if (dotOauth.pairings === claude.pairings || (typeof dotOauth.pairings.path === "string" && dotOauth.pairings.path === claude.pairings.path)) {
      fail("a pairing store of its own");
    }
    if (!Object.keys(OAUTH_LIMIT_BOUNDS).every(name => limits[name] === claude.limits[name])) fail("the same limits as the Claude client");
  }
  return { limits: Object.freeze({ ...limits }), profile: Object.freeze({ key: DOT_OAUTH_SEAT, seat: DOT_OAUTH_SEAT, clientId: dotOauth.clientId,
    redirectUri: dotOauth.redirectUri, redirectOrigin: redirect.origin, pairings: dotOauth.pairings, inspect: dotOauth.inspect, label: "Dot",
    room: Object.freeze({ ...dotOauth.room }) }) };
}

/**
 * `gateway` is the object createOfficeMcpGateway returns (its `handle` only).
 * `publicHost` is the one hostname the tunnel routes here, lower case, no port.
 * `killSwitch()` must return exactly false to run; it is read on every request
 * and again after every wait.
 * `oauth`, when given, must be exactly `{ enabled: true, clientId, pairings, inspect, limits }`, where
 * `inspect(bearer, { signal })` is the trusted seat gate's inspect and must answer
 * `{ seat, scopes, expiresAt }` for a credential valid now, or throw.
 * `sleep(ms, signal)` bounds each inspect call.
 * `dotOauth`, when given, must be exactly `{ enabled: true, clientId, redirectUri, pairings, inspect, limits, room }`
 * with `room` = `{ tenant, officeId, roomId }`, and `room` (the Test room this edge's gateway serves) must be the same.
 */
export function createConnectorEdge({ enabled = false, killSwitch, publicHost, gateway, now, sleep,
  random = size => randomBytes(size), log = () => {}, oauth, dotOauth, room } = {}) {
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
    if (!object(oauth) || Object.keys(oauth).sort().join() !== "clientId,enabled,inspect,limits,pairings" ||
      oauth.enabled !== true || typeof oauth.clientId !== "string" || !CLIENT_ID.test(oauth.clientId) ||
      typeof oauth.inspect !== "function" || typeof sleep !== "function" ||
      typeof oauth.pairings?.read !== "function" || typeof oauth.pairings?.consume !== "function" ||
      !object(oauth.limits) || Object.keys(oauth.limits).length !== Object.keys(OAUTH_LIMIT_BOUNDS).length ||
      !Object.entries(OAUTH_LIMIT_BOUNDS).every(([name, max]) => count(oauth.limits[name], 1) && oauth.limits[name] <= max)) {
      throw new TypeError("OAuth needs exactly enabled true, a client ID, a pairing store, the seat gate's inspect, sleep and every limit");
    }
    auth = Object.freeze({ clientId: oauth.clientId, pairings: oauth.pairings, inspect: oauth.inspect,
      limits: Object.freeze({ ...oauth.limits }) });
  }
  const profiles = [];
  if (auth) {
    profiles.push(Object.freeze({ key: OAUTH_SEAT, seat: OAUTH_SEAT, clientId: auth.clientId, redirectUri: CLAUDE_HOSTED_REDIRECT_URI,
      redirectOrigin: REDIRECT_ORIGIN, pairings: auth.pairings, inspect: auth.inspect, label: "Claude" }));
  }
  if (dotOauth !== undefined) {
    const dot = dotProfile(dotOauth, { room, sleep, claude: auth });
    profiles.push(dot.profile);
    auth ??= Object.freeze({ limits: dot.limits });
  }

  const pending = new Map(), codes = new Map(), failures = new Map(), spent = new Map();
  let requests = 0, window = { minute: -1, count: 0 }, queue = Promise.resolve();
  const reply = (status, body, headers = {}, type = "application/json") => ({ status,
    headers: { ...NO_STORE, ...(body === undefined ? {} : { "content-type": type }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const refused = status => reply(status, { error: "Request refused" });
  const html = (status, body, headers = {}, profile = profiles[0]) => reply(status, body, {
    "content-security-policy": `default-src 'none'; form-action 'self' ${profile.redirectOrigin}; frame-ancestors 'none'; base-uri 'none'`,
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
  class Stop extends Error {}
  /** After any wait: an engaged kill switch ends the request with nothing handed out. */
  const stillOn = () => { if (off()) throw new Stop(); };
  const expire = at => {
    for (const [key, entry] of pending) if (at - entry.createdAt >= auth.limits.pendingTtlMs) pending.delete(key);
    for (const [key, entry] of codes) if (at - entry.createdAt >= auth.limits.codeTtlMs) codes.delete(key);
    for (const [key, until] of spent) if (at >= until) spent.delete(key);
  };
  const limited = at => {
    const minute = Math.floor(at / MINUTE);
    if (window.minute !== minute) window = { minute, count: 0 };
    return ++window.count > auth.limits.requestsPerMinute;
  };
  /** One pairing read-and-consume at a time in this process. */
  const exclusive = work => {
    const run = queue.then(work, work);
    queue = run.catch(() => {});
    return run;
  };

  /**
   * The trusted seat gate decides: valid now, the Claude seat, exactly the four
   * seat scopes, and a real expiry far enough ahead. Anything else, a throw or a
   * timeout included, is a refusal.
   */
  async function seatCheck(bearer, profile) {
    const timer = new AbortController(), cancel = new AbortController();
    const timeout = Promise.resolve(sleep(auth.limits.callTimeoutMs, timer.signal)).then(() => {
      if (!timer.signal.aborted) { cancel.abort(); throw new Error("E_TIMEOUT"); }
    });
    let seen;
    try {
      seen = await Promise.race([Promise.resolve().then(() => profile.inspect(bearer, { signal: cancel.signal })), timeout]);
    } catch {
      seen = null;
    } finally {
      timer.abort();
    }
    stillOn();
    const at = now();
    if (!object(seen) || seen.seat !== profile.seat || !fullScopes(seen.scopes) || !Number.isFinite(seen.expiresAt) ||
      seen.expiresAt - at < MIN_TOKEN_LIFETIME_MS) return null;
    return { expiresAt: seen.expiresAt, scope: EDGE_SCOPES.join(" ") };
  }

  /** The configured client whose ID matches exactly (compared in constant time), or null. */
  function profileFor(clientId) {
    let found = null;
    for (const profile of profiles) if (sameText(clientId, profile.clientId)) found = profile;
    return found;
  }

  function serverMetadata() {
    // No registration endpoint and no client ID metadata documents: the client ID is pre-registered.
    return { issuer: origin, authorization_endpoint: origin + EDGE_PATHS.authorize, token_endpoint: origin + EDGE_PATHS.token,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...EDGE_SCOPES], authorization_response_iss_parameter_supported: true };
  }

  async function authorizePage(query, at) {
    const params = strictParams(query, 12);
    // The client ID alone picks the profile: seat, callback, pairing store and room come from server config.
    const profile = params ? profileFor(params.client_id) : null;
    // A bad client or redirect URI is never redirected to (RFC 6749 4.1.2.1).
    if (!profile || params.redirect_uri !== profile.redirectUri) {
      return ["client", html(400, page("Request refused", ["This sign-in request is not for this connector."]))];
    }
    // The credential carries all four scopes, so a request for fewer would be a fiction: refused.
    const scopes = params.scope === undefined ? [...EDGE_SCOPES] : params.scope.split(" ");
    if (params.response_type !== "code" || params.code_challenge_method !== "S256" ||
      !CHALLENGE.test(params.code_challenge ?? "") || typeof params.state !== "string" || !/^[\x21-\x7e]{1,512}$/.test(params.state) ||
      (params.resource !== undefined && params.resource !== resource) || !fullScopes(scopes)) {
      return ["params", html(400, page("Request refused", ["This sign-in request is incomplete or does not match what this connector grants."]), {}, profile)];
    }
    const held = await profile.pairings.read();
    stillOn();
    const record = held?.record;
    if (!object(record) || record.seat !== profile.seat || record.clientId !== profile.clientId || !count(record.expiresAt, 1) ||
      at >= record.expiresAt || spent.has(record.id)) {
      return ["no_pairing", html(409, page("No pairing is open", ["Ask the operator to issue a seat credential and a pairing code, then start again."]), {}, profile)];
    }
    if (pending.size >= auth.limits.maxPending) return ["pending_full", html(429, page("Too many sign-ins", ["Try again in a few minutes."]), {}, profile)];
    const id = b64(random(16));
    pending.set(id, { challenge: params.code_challenge, state: params.state, createdAt: at, profile: profile.key });
    const form = `<form method="post" action="${EDGE_PATHS.authorize}"><input type="hidden" name="request" value="${escape(id)}">` +
      `<label>Pairing code <input name="pairing_code" autocomplete="off" spellcheck="false" required></label> ` +
      `<button type="submit">Connect</button></form>`;
    // The actual consent form must retain its browser-generated same-origin POST Origin.
    // "no-referrer" can serialize it as null. Other HTML and the 302 remain no-referrer;
    // this policy never sends a referrer to another origin.
    return ["authorize_page", html(200, page(`Connect the AI Office Test ${profile.label} seat`, [
      `Seat: ${profile.seat}. Test data only.`,
      `After you enter the pairing code, you go back to ${new URL(profile.redirectUri).host}, which then holds this seat's credential until it expires.`,
      `Scopes: ${EDGE_SCOPES.join(", ")}.`,
    ], form, true), { "referrer-policy": "same-origin" }, profile)];
  }

  async function authorizeSubmit(request) {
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
    const profile = profiles.find(candidate => candidate.key === entry.profile);
    const view = (status, body) => html(status, body, {}, profile);
    return exclusive(async () => {
      stillOn();
      const held = await profile.pairings.read();
      stillOn();
      const record = held?.record, at = now();
      const refusedPairing = () => ["pairing_refused", view(400, page("Pairing code refused", ["Start the connection again and check the code."]))];
      if (!object(record) || !PAIRING_ID.test(record.id ?? "") || spent.has(record.id)) return refusedPairing();
      let opened;
      try {
        opened = openPairing(record, form.pairing_code.trim(), { clientId: profile.clientId, now: () => at, seat: profile.seat });
      } catch {
        const attempts = (failures.get(record.id) ?? 0) + 1;
        failures.set(record.id, attempts);
        if (attempts >= auth.limits.maxAttempts) {
          failures.delete(record.id);
          spent.set(record.id, record.expiresAt);
          await profile.pairings.consume(record.id, held.handle);
        }
        return refusedPairing();
      }
      // Spend the pairing first: whatever happens next, this code never opens it again.
      failures.delete(record.id);
      spent.set(record.id, record.expiresAt);
      if (await profile.pairings.consume(record.id, held.handle) !== true) {
        return ["pairing_race", view(409, page("Pairing already used", ["Ask the operator for a new pairing code."]))];
      }
      stillOn();
      const seat = await seatCheck(opened.bearer, profile);
      if (!seat) return ["seat_refused", view(403, page("Seat credential refused", [`The credential in this pairing is not a valid ${profile.label} seat credential. Ask the operator to issue a new one.`]))];
      const code = b64(random(32));
      codes.set(b64(sha256(code)), { bearer: opened.bearer, challenge: entry.challenge, createdAt: now(), profile: profile.key });
      const location = new URL(profile.redirectUri);
      location.search = new URLSearchParams({ code, state: entry.state, iss: origin }).toString();
      return ["authorized", reply(302, undefined, { location: location.href, "referrer-policy": "no-referrer" })];
    });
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

  async function token(request, at) {
    const error = (status, code) => reply(status, { error: code }, { pragma: "no-cache" });
    // Server-to-server only. Origin or browser site metadata is not expected.
    if (request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined) return ["origin", error(400, "invalid_request")];
    if (request.headers.authorization !== undefined) return ["client_auth", error(401, "invalid_client")];
    const form = formOf(request);
    if (!form) return ["form", error(400, "invalid_request")];
    if (form.grant_type !== "authorization_code") return ["grant_type", error(400, "unsupported_grant_type")];
    const client = profileFor(form.client_id);
    if (!client) return ["client", error(401, "invalid_client")];
    const key = typeof form.code === "string" && form.code.length <= 64 ? b64(sha256(form.code)) : null;
    const entry = key && codes.get(key);
    if (key) codes.delete(key); // A code is spent by its first use, right or wrong.
    // A code is bound to the client that started it: another client's ID, even a configured one, is refused.
    if (!entry || entry.profile !== client.key || at - entry.createdAt >= auth.limits.codeTtlMs || form.redirect_uri !== client.redirectUri ||
      (form.resource !== undefined && form.resource !== resource) || typeof form.code_verifier !== "string" ||
      !VERIFIER.test(form.code_verifier) || !sameText(b64(sha256(form.code_verifier)), entry.challenge)) {
      return ["grant", error(400, "invalid_grant")];
    }
    // Revoked, rotated, expired or not the Claude seat since the consent: no token.
    const seat = await seatCheck(entry.bearer, client);
    if (!seat) return ["seat_refused", error(400, "invalid_grant")];
    return ["token", reply(200, { access_token: entry.bearer, token_type: "Bearer",
      expires_in: Math.floor((seat.expiresAt - now()) / 1000), scope: seat.scope }, { pragma: "no-cache" })];
  }

  async function route(request) {
    const { method, path, headers } = request;
    if (!object(headers) || typeof path !== "string" || typeof method !== "string") return ["shape", refused(400)];
    for (const [name, value] of Object.entries(headers)) {
      if (name !== name.toLowerCase() || typeof value !== "string" || value.length > 4096) return ["headers", refused(400)];
    }
    if (headers.host !== publicHost) return ["host", refused(421)];
    // Set by the tunnel, which must be this process's only peer; a guard, not proof on its own.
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
      if (method === "POST") return authorizeSubmit(request);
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
      } catch (error) {
        [reason, response] = error instanceof Stop ? ["off", refused(503)] : ["error", refused(500)];
      }
      // A kill switch engaged while we waited withholds the answer.
      if (reason !== "mcp" && reason !== "mcp_401" && off()) [reason, response] = ["off", refused(503)];
    }
    log({ request: number, status: response.status, reason });
    return response;
  }

  return Object.freeze({ handle,
    /** Counts only: no code, bearer, state or request ID. */
    stats: () => Object.freeze({ pending: pending.size, codes: codes.size, spent: spent.size }) });
}
