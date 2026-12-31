// Local synthetic HTTP adapter for the two existing Account routes, with the
// contracts of account-worker.mjs: GET /api/workspace and POST /auth/logout.
// Loopback only, off by default, no login, no provider, no credential.
//
// It derives the account from the verified session alone and hands the services
// only SHA-256 digests. It logs nothing.

import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { accountUi } from "./account-ui.mjs";
import { LOGIN_MS } from "./account-login-admission.mjs";
import { SYNTHETIC_AUTHORIZE } from "./portable-google-synthetic-provider.mjs";
import { CALLBACK_PATH } from "./office-account-oidc.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";
import { scopeId } from "./office-account-read.mjs";

const COOKIE = "__Host-office-account-test";
const CSRF_COOKIE = "__Host-office-csrf-test";
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const WORKSPACE = "/api/workspace";
const LOGOUT = "/auth/logout";
const ASSETS = new Map([["/account", "document"], ["/account/style.css", "style"], ["/account/app.js", "script"]]);
const OFFICE_ASSETS = new Map([["/", "document"], ["/preview.js", "script"],
  ["/office_motion.js", "script"]]);
const STATUS = { unauthenticated: 401, forbidden: 403 };
// The synthetic Google login, only when a login service is injected.
const LOGIN_COOKIE = "__Host-office-google-test";
const GOOGLE_START = "/auth/google/start";
const TEST_LOGIN = "/auth/google/test-login";
const TEST_LOGIN_SCRIPT = "/auth/google/test-login.js";
const CONSENT = "/auth/google/synthetic-authorize";
const SIGNED_IN = "/account";
const SIGNIN_FAILED = "/account?signin=failed";
const FAILED_PAGE = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>合成 Test 登入未完成</title>
</head><body><h1>合成 Test 登入未完成</h1><p>這次合成 Test 登入沒有完成，也沒有建立新的登入狀態。</p>
<p><a href="${TEST_LOGIN}">重新開始合成 Test 登入</a></p></body></html>`;
const SESSION_SECONDS = 43_200;
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'none'; connect-src 'self'; form-action 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'";
const LOGIN_PAGE = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>合成 Test 登入</title>
<script src="${TEST_LOGIN_SCRIPT}" defer></script></head><body>
<h1>合成 Test 登入</h1><p>本機 Test · 合成身分，不是 Google，也不會連到任何外部網站。</p>
<button id="start" type="button">以合成 Test 身分登入</button><p id="status" role="status"></p></body></html>`;
const LOGIN_SCRIPT = `const status = document.getElementById("status");
document.getElementById("start").addEventListener("click", async () => {
  status.textContent = "";
  try {
    const boot = await fetch("${GOOGLE_START}", { headers: { Accept: "application/json" } });
    if (!boot.ok) throw Error();
    const { csrf } = await boot.json();
    const started = await fetch("${GOOGLE_START}", { method: "POST", headers: { Accept: "application/json", "X-Account-CSRF": csrf } });
    if (!started.ok) throw Error();
    const next = new URL((await started.json()).location, location.origin);
    if (next.origin !== location.origin || next.pathname !== "${CONSENT}") throw Error();
    location.assign(next.href);
  } catch { status.textContent = "無法開始，請稍後再試。"; }
});
`;
const consentPage = state => `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>合成 Test 登入</title>
</head><body><h1>合成 Test 登入</h1><p>以合成 Test 身分繼續。這不是 Google 帳號。</p>
<form method="post" action="${CONSENT}"><input type="hidden" name="state" value="${state}">
<button type="submit">繼續</button></form></body></html>`;

const digest = value => createHash("sha256").update(value).digest("hex");
const cleared = (name, httpOnly) => name + "=; Path=/; Max-Age=0; Secure" + (httpOnly ? "; HttpOnly" : "") + "; SameSite=Lax";

function reply(res, status, body, headers = {}) {
  const json = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    ...(body === null ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) }),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Connection": "close",
    ...headers,
  });
  res.end(json);
}
const refuse = (res, status, error, headers) => reply(res, status, { error }, headers);

/**
 * Whether the request shows it was meant for this origin. A browser says so with
 * Fetch Metadata: only a same-origin fetch() passes, never a navigation, frame,
 * image or another site, even one that carries the cookie. A client that sends
 * no metadata at all must name this exact Origin (checked by the caller).
 */
function intended(headers) {
  const [site, mode, dest, user] = ["site", "mode", "dest", "user"].map(name => headers["sec-fetch-" + name]);
  if (!site && !mode && !dest && !user) return Boolean(headers.origin);
  const is = (values, ...allowed) => values?.length === 1 && allowed.includes(values[0]);
  return is(site, "same-origin") && is(dest, "empty") && (!mode || is(mode, "cors", "same-origin")) && !user;
}

function intendedAsset(headers, dest) {
  const [site, mode, target, user] = ["site", "mode", "dest", "user"].map(name => headers["sec-fetch-" + name]);
  const is = (values, ...allowed) => values?.length === 1 && allowed.includes(values[0]);
  if (!site && !mode && !target && !user) return dest === "document" || Boolean(headers.origin);
  if (dest === "document") {
    return is(target, dest) && is(mode, "navigate") &&
      is(site, "none", "same-origin", "same-site", "cross-site") && (!user || is(user, "?1"));
  }
  return is(site, "same-origin") && is(target, dest) && is(mode, "cors", "no-cors", "same-origin") && !user;
}

/** The one value of the named cookie in the one Cookie header, or null. */
function cookieValue(values, name) {
  if (values?.length !== 1) return null;
  const matches = values[0].split(";").map(part => part.trim()).filter(part => part.startsWith(name + "="));
  const token = matches.length === 1 ? matches[0].slice(name.length + 1) : "";
  return OPAQUE.test(token) ? token : null;
}
const sessionToken = values => cookieValue(values, COOKIE);
const setCookie = (name, value, seconds, httpOnly = true) =>
  name + "=" + value + "; Path=/; Max-Age=" + seconds + "; Secure" + (httpOnly ? "; HttpOnly" : "") + "; SameSite=Lax";

/** A top-level navigation this origin started, or a client that sends no metadata. */
function sameOriginNavigation(headers) {
  const [site, mode, dest, user] = ["site", "mode", "dest", "user"].map(name => headers["sec-fetch-" + name]);
  if (!site && !mode && !dest && !user) return true;
  const is = (values, ...allowed) => values?.length === 1 && allowed.includes(values[0]);
  return is(site, "same-origin") && is(mode, "navigate") && is(dest, "document") && (!user || is(user, "?1"));
}

/**
 * `scope` is the one synthetic office and room this server serves. `reader`,
 * `refresher` and `logouter` are the account read, refresh and logout services.
 * start() binds 127.0.0.1 on an ephemeral port and returns its origin.
 */
export function createPortableAccountServer({ enabled = false, scope, reader, refresher, logouter,
  uiPreview = false, officeShell = false, sceneSvg, requestTimeoutMs = 4000, maxActive = 16, maxConnections = 64,
  googleLogin, syntheticProvider, loginOrigin, ownerSnapshot, listenPort = 0 } = {}) {
  // Still only 127.0.0.1. A fixed port lets a container publish the same number
  // on the host's loopback, so the browser's Host is exactly this server's.
  if (listenPort !== 0 && !(Number.isSafeInteger(listenPort) && listenPort >= 1024 && listenPort <= 65535)) {
    throw new TypeError("The listen port must be 0 or 1024 to 65535");
  }
  const on = enabled === true;
  // The synthetic login is mounted only with all three, and the login state core's own origin.
  const loginOn = on && googleLogin !== undefined;
  if (loginOn && (["bootstrap", "start", "finish"].some(name => typeof googleLogin?.[name] !== "function") ||
      typeof syntheticProvider?.grant !== "function" || typeof syntheticProvider.bind !== "function" || typeof loginOrigin !== "string" ||
      !/^https:\/\/(?:[a-z0-9-]+\.)+invalid$/.test(loginOrigin))) {
    throw new TypeError("The synthetic login needs a login service, its provider and its .invalid origin");
  }
  const officeOn = on && uiPreview === true && officeShell === true;
  const snapshotOn = officeOn && ownerSnapshot !== undefined;
  if (snapshotOn && (typeof ownerSnapshot?.read !== "function" || ownerSnapshot.scope?.environment !== "test" ||
      ownerSnapshot.scope.officeId !== scope?.officeId || ownerSnapshot.scope.roomId !== scope?.roomId)) {
    throw new TypeError("An owner snapshot reader for the fixed test scope is required");
  }
  if (on && (scopeId(scope?.officeId) === null || scopeId(scope?.roomId) === null ||
      typeof reader?.readSession !== "function" || typeof refresher?.readWorkspaceAndRefresh !== "function" ||
      typeof logouter?.logout !== "function")) {
    throw new TypeError("A server scope and the three account services are required");
  }
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 10000) {
    throw new TypeError("The deadline must be 1 to 10000 ms");
  }
  if (![maxActive, maxConnections].every(limit => Number.isSafeInteger(limit) && limit >= 1 && limit <= 256)) {
    throw new TypeError("The limits must be 1 to 256");
  }
  // Counted until the service work settles, not only until the answer is sent.
  let active = 0;
  const officeId = on ? scope.officeId : "", roomId = on ? scope.roomId : "";
  // The only two spellings that name this server's room.
  const exact = [WORKSPACE, `${WORKSPACE}?${new URLSearchParams({ officeId, roomId })}`];

  let origin, starting, closing, officeAssets, officeCsp;

  async function handle(req, res) {
    const headers = req.headersDistinct;
    const address = server.address();
    if (!address || headers.host?.length !== 1 || headers.host[0] !== `127.0.0.1:${address.port}` ||
        (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== origin))) {
      return refuse(res, 403, "forbidden");
    }
    const officeAsset = officeOn && OFFICE_ASSETS.get(req.url);
    const officeSnapshot = officeOn && req.url === "/snapshot";
    if (officeAsset || officeSnapshot) {
      const headersOut = { "Content-Security-Policy": officeCsp };
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { ...headersOut, Allow: "GET" });
      if (officeAsset ? !intendedAsset(headers, officeAsset) : !intended(headers)) {
        return refuse(res, 403, "forbidden", headersOut);
      }
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        return refuse(res, 400, "invalid_request", headersOut);
      }
      if (officeSnapshot) {
        const token = snapshotOn && sessionToken(headers.cookie);
        if (!token) return reply(res, 401, { available: false }, headersOut);
        if (active >= maxActive) return reply(res, 503, { available: false }, headersOut);
        try {
          const result = await withinDeadline(requestTimeoutMs, async signal => {
            active++;
            try {
              const snapshot = await ownerSnapshot.read(digest(token));
              return signal.aborted ? null : snapshot;
            } finally { active--; }
          });
          // The reader deliberately collapses missing sessions, denied roles,
          // invalid state and unavailable storage to the same unknown result.
          if (result?.available !== true) return reply(res, 401, { available: false }, headersOut);
          return reply(res, 200, { available: true, meeting: result.meeting, task: null, quota: [],
            instance: "local-account", checkedAt: new Date().toISOString() }, headersOut);
        } catch {
          return reply(res, 503, { available: false }, headersOut);
        }
      }
      const [type, body] = officeAssets.get(req.url);
      res.writeHead(200, {
        ...headersOut, "Content-Type": type, "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff", Connection: "close",
      });
      return res.end(body);
    }
    if (loginOn && (req.url === GOOGLE_START || req.url === TEST_LOGIN || req.url === TEST_LOGIN_SCRIPT || req.url === SIGNIN_FAILED ||
        req.url === CONSENT || req.url.startsWith(CONSENT + "?") || req.url.startsWith(CALLBACK_PATH + "?") ||
        req.url === CALLBACK_PATH)) {
      return handleLogin(req, res, headers);
    }
    const asset = on && uiPreview === true && ASSETS.get(req.url);
    if (asset) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intendedAsset(headers, asset)) return refuse(res, 403, "forbidden");
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        return refuse(res, 400, "invalid_request");
      }
      const response = accountUi(req.url, true, { localPreview: true, syntheticLogin: loginOn, officeLink: snapshotOn });
      const body = await response.text();
      res.writeHead(200, { ...Object.fromEntries(response.headers), "Content-Length": Buffer.byteLength(body), Connection: "close" });
      return res.end(body);
    }
    const workspace = req.url === WORKSPACE || req.url.startsWith(WORKSPACE + "?");
    const method = !on ? null : workspace ? "GET" : req.url === LOGOUT ? "POST" : null;
    if (!method) return refuse(res, 404, "not_found");
    if (req.method !== method) return refuse(res, 405, "method_not_allowed", { Allow: method });
    // Before any service call: reading the room also extends the idle deadline.
    if (!intended(headers)) return refuse(res, 403, "forbidden");
    // Neither route takes a body.
    if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
      return refuse(res, 400, "invalid_request");
    }
    const token = sessionToken(headers.cookie);
    if (!token) return refuse(res, 401, "unauthenticated");

    let proof;
    if (!workspace) {
      const csrf = headers["x-account-csrf"];
      // Writes need this exact Origin, not merely the absence of another one.
      if (!headers.origin || csrf?.length !== 1 || !OPAQUE.test(csrf[0])) return refuse(res, 403, "forbidden");
      proof = digest(csrf[0]);
    }

    if (active >= maxActive) return refuse(res, 503, "unavailable");
    let result;
    try {
      const tokenHash = digest(token);
      const serve = async signal => {
        const session = await reader.readSession({ tokenHash });
        if (session === null) return { status: "unauthenticated" };
        // Nothing is started once the request was given up.
        if (signal.aborted) throw new Error("Abandoned");
        const { accountId } = session;
        if (!workspace) return logouter.logout({ tokenHash, accountId, csrfHash: proof });
        // Another room is refused without reading or extending anything.
        if (!exact.includes(req.url)) return { status: "forbidden" };
        return refresher.readWorkspaceAndRefresh({ tokenHash, accountId, officeId, roomId });
      };
      result = await withinDeadline(requestTimeoutMs, signal => {
        active++;
        return serve(signal).finally(() => { active--; });
      });
    } catch {
      // The outcome may be unknown, so no cookie is touched.
      return refuse(res, 503, "unavailable");
    }

    if (workspace && result?.status === "ok") {
      const { synthetic, title, status, revision } = result.workspace;
      return reply(res, 200, { synthetic, officeId, roomId, title, status, revision });
    }
    if (!workspace && result?.status === "logged_out") {
      return reply(res, 204, null, { "Set-Cookie": [cleared(COOKIE, true), cleared(CSRF_COOKIE, false)] });
    }
    const status = STATUS[result?.status];
    return status ? refuse(res, status, result.status) : refuse(res, 503, "unavailable");
  }

  const noBody = req => req.headers["transfer-encoding"] === undefined && Number(req.headers["content-length"] ?? 0) === 0;
  const page = (res, type, body, extra = {}) => {
    res.writeHead(200, { "Content-Type": type + "; charset=utf-8", "Content-Length": Buffer.byteLength(body),
      "Content-Security-Policy": PAGE_CSP, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff", Connection: "close", ...extra });
    res.end(body);
  };
  const go = (res, location, cookies) => reply(res, 303, null, { Location: location, ...(cookies ? { "Set-Cookie": cookies } : {}) });
  /** Runs login work within the deadline and the active bound; null when it was refused for load. */
  async function bounded(work) {
    if (active >= maxActive) return null;
    return withinDeadline(requestTimeoutMs, () => {
      active++;
      return Promise.resolve().then(work).finally(() => { active--; });
    });
  }
  /** A small urlencoded body with exactly one state, or null. */
  async function formState(req) {
    const type = req.headers["content-type"];
    const length = Number(req.headers["content-length"]);
    if (type !== "application/x-www-form-urlencoded" || req.headers["transfer-encoding"] !== undefined ||
        !Number.isSafeInteger(length) || length < 1 || length > 256) return null;
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 256) return null;
    }
    const form = new URLSearchParams(text);
    const state = form.get("state");
    return [...form.keys()].length === 1 && form.getAll("state").length === 1 && OPAQUE.test(state ?? "") ? state : null;
  }

  async function handleLogin(req, res, headers) {
    const url = req.url;
    if (url === TEST_LOGIN || url === TEST_LOGIN_SCRIPT || url === SIGNIN_FAILED) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intendedAsset(headers, url === TEST_LOGIN_SCRIPT ? "script" : "document")) return refuse(res, 403, "forbidden");
      if (!noBody(req)) return refuse(res, 400, "invalid_request");
      if (url === SIGNIN_FAILED) return page(res, "text/html", FAILED_PAGE);
      return url === TEST_LOGIN ? page(res, "text/html", LOGIN_PAGE) : page(res, "text/javascript", LOGIN_SCRIPT);
    }
    const browser = cookieValue(headers.cookie, LOGIN_COOKIE);
    const priorToken = sessionToken(headers.cookie);
    // Who may consent to a state: the browser and prior session that opened it.
    const who = browser && { browserHash: digest(browser), priorHash: priorToken && digest(priorToken) };

    if (url === GOOGLE_START) {
      if (req.method !== "GET" && req.method !== "POST") return refuse(res, 405, "method_not_allowed", { Allow: "GET, POST" });
      if (!intended(headers)) return refuse(res, 403, "forbidden");
      if (!noBody(req)) return refuse(res, 400, "invalid_request");
      if (req.method === "GET") {
        // An anonymous signed value; nothing is stored.
        let issued;
        try {
          issued = await bounded(() => googleLogin.bootstrap());
        } catch {
          return refuse(res, 503, "unavailable");
        }
        if (!issued) return refuse(res, 503, "unavailable");
        return reply(res, 200, { csrf: issued.browser }, { "Set-Cookie": setCookie(LOGIN_COOKIE, issued.browser, LOGIN_MS / 1000) });
      }
      const csrf = headers["x-account-csrf"];
      // The value must come back both as the cookie and as the header, from this exact Origin.
      if (!headers.origin || !browser || csrf?.length !== 1 || csrf[0] !== browser) return refuse(res, 403, "forbidden");
      let result;
      try {
        result = await bounded(() => googleLogin.start({ browser, priorToken }));
      } catch {
        return refuse(res, 503, "unavailable");
      }
      if (result?.status === "opened") {
        // Only the fixed synthetic provider is mapped, onto this origin; nothing else is followed.
        if (typeof result.location !== "string" || !result.location.startsWith(SYNTHETIC_AUTHORIZE + "?")) {
          return refuse(res, 503, "unavailable");
        }
        const query = new URLSearchParams(result.location.slice(SYNTHETIC_AUTHORIZE.length + 1));
        if (query.getAll("state").length !== 1 || !syntheticProvider.bind(query.get("state"), who)) {
          return refuse(res, 503, "unavailable");
        }
        return reply(res, 200, { location: CONSENT + result.location.slice(SYNTHETIC_AUTHORIZE.length) });
      }
      if (result?.status === "stale") return refuse(res, 409, "stale_login");
      if (result?.status === "busy") return refuse(res, 409, "login_in_progress");
      if (result?.status === "limited") return refuse(res, 429, "rate_limited", { "Retry-After": String(LOGIN_MS / 1000) });
      return refuse(res, 503, "unavailable");
    }

    if (url === CONSENT || url.startsWith(CONSENT + "?")) {
      if (req.method === "GET") {
        if (!sameOriginNavigation(headers)) return refuse(res, 403, "forbidden");
        if (!noBody(req)) return refuse(res, 400, "invalid_request");
        const query = new URLSearchParams(url.slice(CONSENT.length + 1));
        const state = query.get("state");
        if (url === CONSENT || query.getAll("state").length !== 1 || !OPAQUE.test(state ?? "")) {
          return refuse(res, 400, "invalid_request");
        }
        // The form posts with this origin's Origin header, which no-referrer would hide.
        return page(res, "text/html", consentPage(state), { "Referrer-Policy": "same-origin" });
      }
      if (req.method !== "POST" || url !== CONSENT) return refuse(res, 405, "method_not_allowed", { Allow: "GET, POST" });
      if (!headers.origin || !sameOriginNavigation(headers) || !browser) return refuse(res, 403, "forbidden");
      const state = await formState(req);
      if (!state) return refuse(res, 400, "invalid_request");
      let code;
      try {
        code = await bounded(() => syntheticProvider.grant(state, who));
      } catch {
        return refuse(res, 503, "unavailable");
      }
      if (!code) return go(res, SIGNIN_FAILED);
      return go(res, CALLBACK_PATH + "?" + new URLSearchParams({ state, code }));
    }

    // The callback.
    if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
    if (!sameOriginNavigation(headers)) return refuse(res, 403, "forbidden");
    if (!noBody(req)) return refuse(res, 400, "invalid_request");
    if (!browser) return go(res, SIGNIN_FAILED);
    let result;
    try {
      // The one fixed mapping: this exact path and query, under the login core's origin.
      result = await bounded(() => googleLogin.finish({ browser, priorToken, callback: loginOrigin + url }));
    } catch {
      // The outcome may be unknown, so no cookie is set or cleared.
      return refuse(res, 503, "unavailable");
    }
    if (result === null) return refuse(res, 503, "unavailable");
    if (result.status !== "signed_in") return go(res, SIGNIN_FAILED);
    return go(res, SIGNED_IN, [setCookie(COOKIE, result.token, SESSION_SECONDS),
      setCookie(CSRF_COOKIE, result.csrf, SESSION_SECONDS, false), setCookie(LOGIN_COOKIE, "", 0)]);
  }

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 2000, requestTimeout: 5000,
    connectionsCheckingInterval: 500 }, (req, res) => {
    req.on("error", () => {});
    void handle(req, res).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      refuse(res, 500, "internal_error");
    });
  });

  server.maxConnections = maxConnections;

  return Object.freeze({
    async start() {
      if (starting || closing) throw new Error("Server already started or closed");
      starting = (async () => {
        if (officeOn) {
          const { loadPortableOfficeAssets, OFFICE_PREVIEW_CSP } = await import("./portable-office-preview.mjs");
          officeAssets = await loadPortableOfficeAssets({ sceneSvg, accountLink: true, accountSnapshot: snapshotOn });
          officeCsp = OFFICE_PREVIEW_CSP;
        }
        const listening = once(server, "listening");
        server.listen(listenPort, "127.0.0.1");
        await listening;
        origin = `http://127.0.0.1:${server.address().port}`;
        return origin;
      })();
      return starting;
    },
    /** Requests in flight finish within the request deadline. */
    close() {
      closing ??= Promise.resolve(starting).catch(() => {}).then(() => new Promise((resolve, reject) => {
        server.close(error => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve());
      }));
      return closing;
    },
  });
}
